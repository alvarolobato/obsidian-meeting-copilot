import Foundation
import AVFoundation

// MARK: - Argument parsing

let usage = "Usage: system-recorder start --output <path> --stop-file <path> [--split] [--format \(RecordingFormat.usageList)] [--input-device <uid>] [--work-dir <dir>]\n       system-recorder recover --work-dir <dir> --output <path> [--format \(RecordingFormat.usageList)] [--split]\n       system-recorder list-devices\n       system-recorder transcribe --manifest <path>"

// A closed stdout (the plugin's Obsidian process quit or crashed) must never
// kill the helper mid-meeting: the default SIGPIPE action terminates the
// process on the next status line, leaving the meeting as raw temps that were
// never mixed. Ignore it so writes just fail with EPIPE and the recording
// carries on to a proper finalize (see parent-death handling below).
signal(SIGPIPE, SIG_IGN)

// MARK: - JSON output helper

func emitJSON(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict),
       let str = String(data: data, encoding: .utf8) {
        writeStdoutIgnoringErrors(str + "\n")
    }
}

/// POSIX write to stdout that tolerates a vanished reader. FileHandle.write
/// raises an Objective-C exception on EPIPE (crashing the helper the moment
/// Obsidian quits); a status line nobody can read is simply dropped instead.
func writeStdoutIgnoringErrors(_ text: String) {
    writeIgnoringErrors(STDOUT_FILENO, text)
}

/// stderr counterpart: the plugin pipes stderr too, so after Obsidian exits a
/// FileHandle.standardError write would raise on EPIPE just the same — and a
/// diagnostic must never abort a parent-death finalize.
func writeStderrIgnoringErrors(_ text: String) {
    writeIgnoringErrors(STDERR_FILENO, text)
}

private func writeIgnoringErrors(_ fd: Int32, _ text: String) {
    var bytes = Array(text.utf8)
    var offset = 0
    while offset < bytes.count {
        let n = bytes.withUnsafeMutableBytes { raw in
            write(fd, raw.baseAddress!.advanced(by: offset), raw.count - offset)
        }
        if n > 0 {
            offset += n
        } else if n < 0 && errno == EINTR {
            continue
        } else {
            return
        }
    }
}

/// Name of the "mix complete" marker in a durable session work dir.
let mixCompleteMarkerName = "mix-complete.json"

/// fsync a file or folder by path (best effort for folders; throws for files).
func fsyncPath(_ path: String, isDirectory: Bool = false) throws {
    let fd = open(path, O_RDONLY)
    guard fd >= 0 else {
        if isDirectory { return }
        throw MixerError.writeFailed("could not open \(path) to sync it")
    }
    defer { close(fd) }
    if fsync(fd) != 0 && !isDirectory {
        throw MixerError.writeFailed("could not sync \(path) to disk")
    }
}

/// Commit point between mixing and deleting the raw inputs: names the
/// finished mix (its sidecars follow by naming convention) and any raw
/// streams that could not be read (partial recovery; kept for the user).
/// First fsyncs the mix and its sidecars, then writes the marker atomically
/// (fsynced temp file + rename(2) + folder fsync), so after a power loss the
/// marker never exists without the audio it vouches for. Throws when any of
/// it can't be persisted, so the caller keeps every input. A session carrying
/// it is resumed by moving that mix, never by re-mixing (possibly
/// half-deleted) inputs.
func writeMixComplete(workDir: URL?, mix: URL, unreadable: [String] = []) throws {
    guard let workDir else { return }
    try fsyncPath(mix.path)
    let sidecars = AudioMixer.sidecarURLs(forBase: mix)
    for url in [sidecars.me, sidecars.them, sidecars.speech]
    where FileManager.default.fileExists(atPath: url.path) {
        try fsyncPath(url.path)
    }
    let data = try JSONSerialization.data(withJSONObject: [
        "mix": mix.lastPathComponent, "unreadable": unreadable,
    ])
    let tmp = workDir.appendingPathComponent(mixCompleteMarkerName + ".tmp")
    let dest = workDir.appendingPathComponent(mixCompleteMarkerName)
    try data.write(to: tmp)
    try fsyncPath(tmp.path)
    guard rename(tmp.path, dest.path) == 0 else {
        let err = String(cString: strerror(errno))
        try? FileManager.default.removeItem(at: tmp)
        throw MixerError.writeFailed("could not record the finished mix (\(err))")
    }
    try fsyncPath(workDir.path, isDirectory: true)
}

/// The mix a parseable `mix-complete.json` names (a bare file name inside
/// the folder), or nil when the marker is absent, empty or corrupt — the
/// same rule the plugin applies, so both sides agree on what "complete" is.
func readMixComplete(workDir: URL) -> String? {
    let url = workDir.appendingPathComponent(mixCompleteMarkerName)
    guard let data = try? Data(contentsOf: url),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let mix = obj["mix"] as? String, !mix.isEmpty,
          !mix.contains("/"), !mix.contains("..") else { return nil }
    return mix
}

/// Atomically writes `result.json` into a durable session work dir once the
/// recording reached its final path, so a plugin that was not around to read
/// the "stopped" status line (quit/crash/reload) can adopt the take on its
/// next load. Best effort: the recording itself is already safe.
func writeSessionResult(workDir: URL?, _ dict: [String: Any]) {
    guard let workDir,
          let data = try? JSONSerialization.data(withJSONObject: dict) else { return }
    let tmp = workDir.appendingPathComponent("result.json.tmp")
    let dest = workDir.appendingPathComponent("result.json")
    do {
        try data.write(to: tmp)
        if FileManager.default.fileExists(atPath: dest.path) {
            try FileManager.default.removeItem(at: dest)
        }
        try FileManager.default.moveItem(at: tmp, to: dest)
    } catch {
        try? data.write(to: dest)
    }
}

// Emit through JSONSerialization, not string interpolation: messages carry
// localizedDescriptions, and a stray quote must not produce invalid JSON for
// the plugin's line parser.
func fail(_ message: String) -> Never {
    emitJSON(["status": "error", "message": message])
    exit(1)
}

let args = CommandLine.arguments

// `list-devices`: enumerate input (microphone) devices as JSON for the
// settings picker, then exit. No capture, no permissions needed.
if args.count >= 2, args[1] == "list-devices" {
    let devices = AudioDevices.inputDevices().map { ["uid": $0.uid, "name": $0.name] }
    emitJSON(["devices": devices])
    exit(0)
}

// `transcribe`: on-device Whisper transcription (issue #34). Reads a JSON
// manifest (model path + audio jobs), streams NDJSON progress/result/done, then
// exits. Placed before the `start` guard so it never falls through into
// recording. runTranscribe(...) never returns.
if args.count >= 2, args[1] == "transcribe" {
    runTranscribe(Array(args.dropFirst(2)))
}

// `recover`: rebuild a recording from the raw stream temps a dead helper left
// in a durable work dir. Placed before the `start` guard; never returns.
if args.count >= 2, args[1] == "recover" {
    if #available(macOS 13.0, *) {
        runRecover(Array(args.dropFirst(2)))
    } else {
        fail("macOS 13.3 or later is required")
    }
}

guard args.count >= 6,
      args[1] == "start",
      args[2] == "--output",
      args[4] == "--stop-file" else {
    fail(usage)
}

let finalOutputPath = args[3]
let stopFilePath = args[5]

// Optional flags after the required args. All absent = mono 24 kHz WAV, no
// sidecars, system-default input device.
var split = false
var format = RecordingFormat.wav
// Record from a specific input device (by stable UID) instead of the system
// default. Empty/nil = system default; a UID that no longer resolves falls
// back to the default with a warning (see AudioCaptureManager).
var inputDeviceUID: String?
// Durable session folder for the in-progress audio (raw stream temps + the
// unmoved mix). The OS temp folder is wiped at boot, which turned a reboot
// mid-meeting into a lost meeting; the plugin passes a folder under
// Application Support instead. Absent = legacy OS-temp layout.
var workDirURL: URL?
var argIndex = 6
while argIndex < args.count {
    switch args[argIndex] {
    case "--split":
        split = true
        argIndex += 1
    case "--format":
        guard argIndex + 1 < args.count,
              let parsed = RecordingFormat(rawValue: args[argIndex + 1]) else {
            fail(usage)
        }
        format = parsed
        argIndex += 2
    case "--input-device":
        guard argIndex + 1 < args.count else { fail(usage) }
        let uid = args[argIndex + 1]
        inputDeviceUID = uid.isEmpty ? nil : uid
        argIndex += 2
    case "--work-dir":
        guard argIndex + 1 < args.count, !args[argIndex + 1].isEmpty else { fail(usage) }
        workDirURL = URL(fileURLWithPath: args[argIndex + 1], isDirectory: true)
        argIndex += 2
    default:
        fail(usage)
    }
}

// Record to a temp file, then move to final path when done. The extension
// matters: AVAudioFile picks the container from it.
if let workDirURL {
    do {
        try FileManager.default.createDirectory(at: workDirURL, withIntermediateDirectories: true)
    } catch {
        fail("Failed to create the recording work folder: \(error.localizedDescription)")
    }
}
let tempOutputURL = workDirURL.map {
    $0.appendingPathComponent("recording.\(format.fileExtension)")
} ?? URL(fileURLWithPath: NSTemporaryDirectory())
    .appendingPathComponent(
        "system-recorder-\(ProcessInfo.processInfo.processIdentifier).\(format.fileExtension)"
    )

/// Move that survives an existing destination and a cross-volume temp dir,
/// and throws instead of silently dropping the finished recording (issue
/// #10). An existing destination is only removed once its replacement is
/// fully staged next to it, and `source` is kept until the very end, so a
/// failure at any step leaves the recording recoverable (in `source` and/or
/// the `.partial` staging file) rather than deleting the only copy. The
/// staged copy also means a write that dies mid-flight (disk full) never
/// leaves a partial file at the final path for naming-convention discovery
/// to pick up as a recording.
func moveReplacing(from source: URL, to destination: URL) throws {
    let fm = FileManager.default
    // Fast path: nothing to replace, so a plain rename is safe and atomic.
    if !fm.fileExists(atPath: destination.path) {
        do {
            try fm.moveItem(at: source, to: destination)
            return
        } catch {
            // Cross-volume rename isn't allowed; fall through to staged copy.
        }
    }
    // Stage the new content beside the destination before touching the
    // existing file, so a failed copy can't leave the destination missing.
    let staging = destination.appendingPathExtension("partial")
    try? fm.removeItem(at: staging)
    try fm.copyItem(at: source, to: staging)
    if fm.fileExists(atPath: destination.path) {
        try fm.removeItem(at: destination)
    }
    try fm.moveItem(at: staging, to: destination)
    try? fm.removeItem(at: source)
}

// MARK: - Main recording logic

if #available(macOS 13.0, *) {
    let captureManager = AudioCaptureManager()
    captureManager.preferredInputDeviceUID = inputDeviceUID
    let mixer: AudioMixer

    do {
        mixer = try AudioMixer(outputURL: tempOutputURL, format: format, split: split, workDir: workDirURL)
    } catch {
        fail("Failed to create audio writer: \(error.localizedDescription)")
    }

    // Wire system audio → mixer. Both sources are wired; only the one that
    // actually starts (process tap on macOS 14.4+, else ScreenCaptureKit)
    // delivers buffers.
    captureManager.onSystemAudio = { sampleBuffer in
        mixer.appendSystemAudio(sampleBuffer)
    }
    captureManager.onSystemAudioPCM = { buffer in
        mixer.appendSystemAudioPCM(buffer)
    }

    // Wire microphone audio → mixer
    captureManager.onMicrophoneAudio = { buffer, _ in
        mixer.appendMicrophoneAudio(buffer)
    }
    // A mic engine replaced after delivering nothing restarts its timeline at
    // frame 0; pad the gap so `.me` stays positionally aligned with `.them`.
    captureManager.onMicrophoneRebuilt = { elapsed in
        mixer.padMicrophoneSilence(toElapsedSeconds: elapsed)
    }

    // Surface non-fatal capture recovery failures (e.g. a device-change restart
    // that didn't take) without ending the recording.
    captureManager.onWarning = { message in
        emitJSON(["status": "warning", "message": message])
    }

    // Fail fast on a dead capture. The mic (AVAudioEngine) delivers buffers
    // continuously from start, even in silence, so if BOTH sources are still at
    // zero frames well past capture start the capture never came up — most often
    // because the helper's Microphone (and, on the tap path, System Audio
    // Recording) TCC grant is missing/invalidated, or an audio device change
    // stopped the SCK path before recovery. (The process tap alone can sit at
    // zero during a silent meeting — it clocks only while audio plays — which is
    // why the guard requires the mic to be silent too.) Without this the user
    // records a whole meeting into the void and only learns at stop.
    //
    // Scheduled only AFTER startCapture() reports "recording" (so a slow
    // SCShareableContent call or a first-run TCC prompt doesn't count against the
    // window) and cancelled the moment stop is requested — a DispatchWorkItem so
    // cancellation is thread-safe and can't race the finalize/exit path.
    let watchdogSeconds = 15.0
    let watchdog = DispatchWorkItem {
        let frames = mixer.capturedFrames
        if frames.system == 0 && frames.mic == 0 {
            // Name the permissions and recovery that actually apply to the
            // source that came up: the tap path needs Microphone + System Audio
            // Recording (no Screen Recording, no device-change dance); the SCK
            // fallback needs Screen Recording + Microphone and is the one
            // susceptible to an app switching the default device after start.
            let message: String
            if captureManager.isUsingProcessTap() {
                message =
                    "No audio captured after \(Int(watchdogSeconds))s. In System Settings → Privacy & Security, grant Obsidian both Microphone (under “Microphone”) and System Audio Recording (under “Screen & System Audio Recording”), then restart Obsidian."
            } else {
                message =
                    "No audio captured after \(Int(watchdogSeconds))s. If a meeting app (e.g. Zoom) started after recording, stop and start recording again once it's running. Otherwise grant Obsidian both Screen Recording and Microphone access in System Settings → Privacy & Security and restart Obsidian."
            }
            fail(message)
        } else if inputDeviceUID != nil && frames.mic == 0 && captureManager.micTapActive() {
            // System audio is flowing and a mic tap is live, but the
            // explicitly-selected input device has delivered nothing (a live tap
            // emits buffers continuously, even in silence, so zero frames means
            // it never fired — not just a quiet user). Rather than silently
            // producing a one-sided recording (no `.me` sidecar, so diarization
            // can't run), surface it so the user can switch input or reconnect
            // the device. Non-fatal: the recording keeps going with system
            // audio. Gated on micTapActive() so a mic intentionally disabled for
            // an unusable format (which already warned) doesn't warn twice.
            // Recover rather than just report: rebuild the mic engine on the
            // system default, which is the path AVAudioEngine negotiates for
            // itself and so the one that doesn't hit the stale-graph-format
            // trap. Warning-only left the rest of the meeting one-sided (no
            // `.me` sidecar, so no diarization) for a fault the user can't see
            // or act on mid-call.
            let recovered = captureManager.fallBackToDefaultInputDevice()
            emitJSON([
                "status": "warning",
                "message": recovered
                    ? "The selected microphone produced no audio after \(Int(watchdogSeconds))s; switched to the system default input for the rest of this recording."
                    : "The selected microphone produced no audio after \(Int(watchdogSeconds))s; recording continues with system audio only. Try selecting “System default” as the input device, or reconnect the microphone.",
            ])
            if recovered {
                // "Switched to the system default" is a promise; the default
                // can be dead too (it may even be the same device, or the
                // selected UID never resolved and we were on the default all
                // along). Check once more so a still-silent mic isn't reported
                // as recovered. The fallback padded the mic stream with
                // silence, so compare against the count right after it, not
                // zero. Guarded on micTapActive(): stopCapture tears the tap
                // down before finalize, so a check landing after stop no-ops.
                let framesAfterFallback = mixer.capturedFrames.mic
                DispatchQueue.global().asyncAfter(deadline: .now() + watchdogSeconds) {
                    guard captureManager.micTapActive(),
                          mixer.capturedFrames.mic <= framesAfterFallback else { return }
                    emitJSON([
                        "status": "warning",
                        "message": "The system default microphone also produced no audio after \(Int(watchdogSeconds))s; recording continues with system audio only. Reconnect the microphone or pick a different input in System Settings → Sound.",
                    ])
                }
            }
        } else if captureManager.isUsingProcessTap() && frames.system == 0 && frames.mic > 0 {
            // Mic audio is flowing (so we're well past start and the Microphone
            // grant is fine), yet the process tap has produced no frames. Usually
            // that's just a quiet meeting — a global tap clocks only while some
            // app plays audio — so this is a non-fatal nudge, deliberately NOT a
            // fallback: we can't distinguish "silent" from a denied System Audio
            // Recording grant (which can let the tap be created yet never deliver
            // IO). Surfacing it keeps a missing grant from being invisible; a
            // genuinely silent meeting can ignore it.
            emitJSON([
                "status": "warning",
                "message": "No system audio captured after \(Int(watchdogSeconds))s. If the meeting is playing sound, grant Obsidian System Audio Recording (under “Screen & System Audio Recording”) in System Settings → Privacy & Security, then restart Obsidian. If it's simply quiet so far, you can ignore this.",
            ])
        }
    }

    // Start capture
    _ = Task {
        do {
            try await captureManager.startCapture()
            emitJSON(["status": "recording", "duration": 0, "silentSeconds": 0])
            DispatchQueue.global().asyncAfter(
                deadline: .now() + watchdogSeconds, execute: watchdog
            )
        } catch {
            emitJSON(["status": "error", "message": "Failed to start capture: \(error.localizedDescription)"])
            exit(1)
        }
    }

    // One finish path for every way a recording can end: the plugin's stop
    // file (the normal stop), the plugin's process going away (Obsidian quit,
    // crash, or a plugin reload that never wrote the stop file), and a polite
    // termination signal (logout/reboot sends SIGTERM before SIGKILL). Each one
    // finalizes into the vault exactly like a normal stop, so quitting Obsidian
    // mid-meeting no longer abandons the audio as unmixed temps.
    let finishLock = NSLock()
    var finishing = false
    let ticker = DispatchSource.makeTimerSource(queue: .global())
    func finish(reason: String) {
        finishLock.lock()
        if finishing {
            finishLock.unlock()
            return
        }
        finishing = true
        finishLock.unlock()

        ticker.cancel()
        // Cancel the no-audio watchdog so it can't fire during finalize.
        watchdog.cancel()
        try? FileManager.default.removeItem(atPath: stopFilePath)
        writeStderrIgnoringErrors("finishing recording: \(reason)\n")

        Task {
            await captureManager.stopCapture()

            do {
                let duration = try mixer.finalize(beforeDeletingInputs: {
                    try writeMixComplete(workDir: workDirURL, mix: tempOutputURL)
                })

                // Move temp file to final destination
                let finalURL = URL(fileURLWithPath: finalOutputPath)
                try moveReplacing(from: tempOutputURL, to: finalURL)

                let stopped: [String: Any] = ["status": "stopped", "duration": Int(duration), "file": finalOutputPath]

                // When split, relocate the sidecars next to the final
                // recording. Discovery downstream is by naming convention,
                // so we don't report the paths back; a missing sidecar is
                // skipped and never fails the recording.
                if split {
                    let finalSidecars = AudioMixer.sidecarURLs(forBase: finalURL)
                    let moves: [(temp: URL, final: URL)] = [
                        (mixer.meSidecarURL, finalSidecars.me),
                        (mixer.themSidecarURL, finalSidecars.them),
                        (mixer.speechSidecarURL, finalSidecars.speech),
                    ]
                    for move in moves {
                        guard FileManager.default.fileExists(atPath: move.temp.path) else { continue }
                        try? moveReplacing(from: move.temp, to: move.final)
                    }
                }

                writeSessionResult(workDir: workDirURL, stopped.merging(["reason": reason]) { a, _ in a })
                emitJSON(stopped)
                exit(0)
            } catch {
                // Name every surviving copy of the audio: the finished mix
                // (present when only the move into the vault failed, since
                // finalize deletes the stream temps on its success path)
                // and the per-stream PCM temps. A failed stop must not
                // leave the only copy of the meeting unfindable.
                var salvage = mixer.salvageablePaths
                if FileManager.default.fileExists(atPath: tempOutputURL.path) {
                    salvage.insert(tempOutputURL.path, at: 0)
                }
                var message = "Failed to finalize recording: \(error.localizedDescription)"
                if !salvage.isEmpty {
                    message += " — captured audio preserved at: \(salvage.joined(separator: ", "))"
                }
                emitJSON(["status": "error", "message": message])
                exit(1)
            }
        }
    }

    // Termination signals finish the recording instead of killing it. The
    // default handlers are disabled so the dispatch sources receive them.
    var signalSources: [DispatchSourceSignal] = []
    for sig in [SIGTERM, SIGHUP, SIGINT] {
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: .global())
        source.setEventHandler { finish(reason: "signal \(sig)") }
        source.resume()
        signalSources.append(source)
    }

    // The plugin's process is our parent. When it goes away we are re-parented
    // to launchd (pid 1) — the one signal that survives a hard Obsidian
    // quit/crash where no stop file was ever written. A window reload or a
    // plugin reload keeps the Obsidian process (our parent) alive, so this
    // doesn't fire then: a reload goes through onunload's stop file, and a
    // helper orphaned anyway is asked to finish by the next plugin
    // instance's recovery scan (SIGTERM, verified by ps first).

    // Duration ticker + stop file / parent check every 0.5 seconds
    let startDate = Date()
    ticker.schedule(deadline: .now() + 0.5, repeating: 0.5)
    ticker.setEventHandler {
        // Check if stop file exists
        if FileManager.default.fileExists(atPath: stopFilePath) {
            finish(reason: "stop file")
            return
        }
        if getppid() == 1 {
            finish(reason: "parent process exited")
            return
        }

        let elapsed = Int(Date().timeIntervalSince(startDate))
        emitJSON([
            "status": "recording",
            "duration": elapsed,
            "silentSeconds": mixer.secondsSinceLoudAudio,
        ])
    }
    ticker.resume()

    // Keep run loop alive (and the signal sources with it).
    withExtendedLifetime(signalSources) {
        RunLoop.current.run(until: Date.distantFuture)
    }

} else {
    // Unreachable in practice: the package targets macOS 13.3 (the whisper
    // framework's floor) and dyld rejects the binary on anything older before
    // main() runs. Kept as a guard for the macOS 13 ScreenCaptureKit APIs, with
    // the message matching the real requirement.
    emitJSON(["status": "error", "message": "macOS 13.3 or later is required"])
    exit(1)
}
