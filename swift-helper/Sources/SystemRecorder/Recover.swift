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
/// - One `recover` per work dir at a time (`recover.lock`, O_EXCL with the
///   holder's pid; a stale lock from a dead/foreign pid is taken over). A
///   second run reports `{"status":"error","code":"busy"}`.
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

    let lockURL = workDir.appendingPathComponent("recover.lock")
    guard acquireRecoverLock(lockURL) else {
        emitJSON(["status": "error", "code": "busy", "message": "Another recovery is already running for this recording"])
        exit(3)
    }
    func finish(_ dict: [String: Any], code: Int32) -> Never {
        try? FileManager.default.removeItem(at: lockURL)
        emitJSON(dict)
        exit(code)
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
        duration = try mixer.finalize()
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

/// O_EXCL lock holding our pid. A lock whose pid is dead, or is not a
/// recorder helper (pid reuse), is stale and taken over.
private func acquireRecoverLock(_ url: URL) -> Bool {
    let me = getpid()
    for _ in 0..<2 {
        let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL, 0o644)
        if fd >= 0 {
            let text = "\(me)\n"
            _ = text.withCString { write(fd, $0, strlen($0)) }
            close(fd)
            return true
        }
        guard errno == EEXIST else { return false }
        if let raw = try? String(contentsOf: url, encoding: .utf8),
           let pid = Int32(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
           pid > 0, pid != me, isLiveRecorderProcess(pid) {
            return false
        }
        try? FileManager.default.removeItem(at: url)
    }
    return false
}

/// Whether `pid` is alive and runs the same executable as this process.
private func isLiveRecorderProcess(_ pid: Int32) -> Bool {
    guard kill(pid, 0) == 0 || errno == EPERM else { return false }
    var buf = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 else { return false }
    let theirs = URL(fileURLWithPath: String(cString: buf)).lastPathComponent
    let mine = URL(fileURLWithPath: CommandLine.arguments[0]).lastPathComponent
    return theirs == mine
}
