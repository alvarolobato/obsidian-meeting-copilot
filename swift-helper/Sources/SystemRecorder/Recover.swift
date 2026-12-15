import Foundation
import AVFoundation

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

    let systemURL = workDir.appendingPathComponent(AudioMixer.workDirSystemStreamName)
    let micURL = workDir.appendingPathComponent(AudioMixer.workDirMicStreamName)
    let mixURL = workDir.appendingPathComponent("recovered.\(format.fileExtension)")

    do {
        let mixer = try AudioMixer(
            recoveringSystem: systemURL, mic: micURL,
            outputURL: mixURL, format: format, split: split
        )
        let duration = try mixer.finalize()
        let finalURL = URL(fileURLWithPath: output)
        try FileManager.default.createDirectory(
            at: finalURL.deletingLastPathComponent(), withIntermediateDirectories: true
        )
        try moveReplacing(from: mixURL, to: finalURL)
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
        let stopped: [String: Any] = [
            "status": "stopped", "duration": Int(duration), "file": output, "reason": "recovered",
        ]
        writeSessionResult(workDir: workDir, stopped)
        emitJSON(stopped)
        exit(0)
    } catch {
        // Leave the raw temps untouched (finalize only deletes them on
        // success) so a later attempt — or the user — can still get at them.
        try? FileManager.default.removeItem(at: mixURL)
        emitJSON(["status": "error", "message": "Failed to recover recording: \(error.localizedDescription)"])
        exit(1)
    }
}
