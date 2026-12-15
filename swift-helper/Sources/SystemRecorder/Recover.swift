import Foundation
import AVFoundation
import Darwin

/// `system-recorder recover --work-dir <dir> --output <path> [--format wav|m4a] [--split]`
///
/// Rebuilds a recording from the raw per-stream PCM temps (`system.wav`,
/// `mic.wav`) that a helper killed before finalize left in its durable work
/// dir — Obsidian force-quit before the parent-death check fired, SIGKILL, or
/// power loss. The plugin repairs WAV headers the killed writer never
/// finalized and picks a free `--output` path in the vault before calling
/// this. Produces the same artifacts as a normal stop (mix + `.me`/`.them` +
/// `.speech.json` when split), writes `result.json` into the work dir, and
/// emits one `stopped` (or `error`) status line. Never returns.
///
/// Safety properties:
/// - One `recover` per work dir at a time: an exclusive `flock` on
///   `recover.lock`, held for the whole run and released by the kernel when
///   the process exits. A second run reports `{"status":"error","code":"busy"}`.
/// - A session whose mix already completed (`mix-complete.json`) is refused
///   (`code: mix-complete`): it is finished by moving that mix.
/// - Raw streams are only deleted after a successful mix (by finalize), and
///   only the ones actually consumed. If the move into the vault then fails,
///   the finished mix (+ sidecars) stays in the work dir and its path is
///   reported, so nothing is ever lost.
@available(macOS 13.0, *)
func runRecover(_ args: [String]) -> Never {
    var workDir: URL?
    var output: String?
    var format = RecordingFormat.wav
    var split = false
    var i = 0
    while i < args.count {
        switch args[i] {
        case "--work-dir":
            guard i + 1 < args.count else { fail(usage) }
            workDir = URL(fileURLWithPath: args[i + 1], isDirectory: true)
            i += 2
        case "--output":
            guard i + 1 < args.count else { fail(usage) }
            output = args[i + 1]
            i += 2
        case "--format":
            guard i + 1 < args.count, let parsed = RecordingFormat(rawValue: args[i + 1]) else { fail(usage) }
            format = parsed
            i += 2
        case "--split":
            split = true
            i += 1
        default:
            fail(usage)
        }
    }
    guard let workDir, let output, !output.isEmpty else { fail(usage) }

    // Kernel-held exclusive lock on a stable file, kept for the whole run and
    // never unlinked: the kernel drops it when this process exits however it
    // exits, so there is no stale-lock judgement to race on.
    let lockFD = open(workDir.appendingPathComponent("recover.lock").path, O_RDWR | O_CREAT, 0o644)
    guard lockFD >= 0, flock(lockFD, LOCK_EX | LOCK_NB) == 0 else {
        emitJSON(["status": "error", "code": "busy", "message": "Another recovery is already running for this recording"])
        exit(3)
    }
    func finish(_ dict: [String: Any], code: Int32) -> Never {
        emitJSON(dict)
        exit(code)
    }
    // A session whose mix already completed is resumed by moving that mix
    // (the plugin's move-mix path), never by re-mixing its inputs, which may
    // be partly deleted. Refuse rather than overwrite it.
    if FileManager.default.fileExists(atPath: workDir.appendingPathComponent(mixCompleteMarkerName).path) {
        finish(["status": "error", "code": "mix-complete", "message": "This recording's mix is already complete; move it instead of recovering"], code: 4)
    }

    let systemURL = workDir.appendingPathComponent(AudioMixer.workDirSystemStreamName)
    let micURL = workDir.appendingPathComponent(AudioMixer.workDirMicStreamName)
    let mixURL = workDir.appendingPathComponent("recovered.\(format.fileExtension)")

    let mixer: AudioMixer
    let duration: Double
    do {
        mixer = try AudioMixer(
            recoveringSystem: systemURL, mic: micURL,
            outputURL: mixURL, format: format, split: split
        )
        duration = try mixer.finalize(beforeDeletingInputs: {
            try writeMixComplete(workDir: workDir, mix: mixURL, unreadable: mixer.unreadableStreamPaths)
        })
    } catch {
        // Mixing failed: finalize only deletes the raw temps on success, so
        // they are intact. Drop the partial mix.
        try? FileManager.default.removeItem(at: mixURL)
        finish(["status": "error", "message": "Failed to recover recording: \(error.localizedDescription)"], code: 1)
    }

    // From here on the mix in the work dir may be the only copy (the consumed
    // raw temps are gone): never delete it unless it reached the vault.
    let finalURL = URL(fileURLWithPath: output)
    do {
        try FileManager.default.createDirectory(
            at: finalURL.deletingLastPathComponent(), withIntermediateDirectories: true
        )
        try moveReplacing(from: mixURL, to: finalURL)
    } catch {
        finish([
            "status": "error",
            "message": "Recovered the recording but could not move it into the vault (\(error.localizedDescription)); it is kept at \(mixURL.path)",
            "kept": mixURL.path,
        ], code: 1)
    }
    if split {
        let finalSidecars = AudioMixer.sidecarURLs(forBase: finalURL)
        for move in [
            (mixer.meSidecarURL, finalSidecars.me),
            (mixer.themSidecarURL, finalSidecars.them),
            (mixer.speechSidecarURL, finalSidecars.speech),
        ] where FileManager.default.fileExists(atPath: move.0.path) {
            try? moveReplacing(from: move.0, to: move.1)
        }
    }
    var stopped: [String: Any] = [
        "status": "stopped", "duration": Int(duration), "file": output, "reason": "recovered",
    ]
    if !mixer.unreadableStreamPaths.isEmpty {
        // Partial recovery: say so, and name the raw audio left in place.
        stopped["unreadable"] = mixer.unreadableStreamPaths
    }
    writeSessionResult(workDir: workDir, stopped)
    finish(stopped, code: 0)
}
