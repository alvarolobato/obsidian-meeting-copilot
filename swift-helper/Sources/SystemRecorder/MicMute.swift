import Foundation
import AppKit
import ApplicationServices

// MARK: - Zoom mute detection + microphone mute control (issue #178)
//
// Two optional pieces, each on its OWN serial queue so a hung Zoom (slow AX
// IPC) can never delay a manual mute/unmute, the audio callbacks, or the
// stop-file ticker in main.swift:
//
//  * ZoomMuteProbe — reads the Zoom desktop app's mute state from its menu bar
//    through the Accessibility API. During a call Zoom's "Meeting" menu holds
//    either "Mute audio" (you're live) or "Unmute audio" (you're muted); with no
//    call neither exists. Changes are reported as
//    {"status":"zoom-mute","state":"muted|unmuted|unknown|no-permission"}.
//
//  * The control file — the plugin writes one of:
//      "auto"  — no manual override: follow Zoom's detected state. The helper
//                applies it itself the moment it's detected (no plugin round
//                trip), so muting in Zoom silences the mic within ~1 s.
//      "muted" / "live" — the user's manual override.
//    The plugin owns the override rules (src/recordings/micMute.ts); it writes
//    "auto" again once Zoom's state next flips. Every applied change of the
//    effective mute is reported as {"status":"mic","muted":true|false}.
//
// While muted the mixer writes silence of the same length in place of mic
// buffers (keeps `.me` frame-aligned with `.them`). Those zeros also count as
// silence for the plugin's silence auto-stop, which is intended: a muted user
// in an otherwise silent room *is* silence.

enum ZoomMuteState: String {
    case muted
    case unmuted
    /// Zoom not running, not in a call, or menu titles we don't recognize.
    /// (A *failed* read is never reported as unknown — see ZoomProbeResult.)
    case unknown
    /// Zoom is running but Obsidian (the responsible process) lacks the
    /// Accessibility grant. Never reported when Zoom isn't running, so users
    /// without Zoom aren't nagged for a permission they don't need.
    case noPermission = "no-permission"
}

/// Pure title classification. Mirrored in TS (`classifyZoomMenuTitles` in
/// src/recordings/micMute.ts, unit-tested there) — keep the two in sync.
enum ZoomMenuClassifier {
    static let muteTitle = "mute audio"      // shown while you're live
    static let unmuteTitle = "unmute audio"  // shown while you're muted

    /// Exact (case-insensitive, trimmed) matches only — "Mute audio" is a
    /// substring of "Unmute audio", so a contains-check would misread a muted
    /// call as unmuted.
    static func classify(_ titles: [String]) -> ZoomMuteState {
        var sawMute = false
        var sawUnmute = false
        for raw in titles {
            let title = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if title == unmuteTitle { sawUnmute = true }
            if title == muteTitle { sawMute = true }
        }
        if sawUnmute && !sawMute { return .muted }
        if sawMute && !sawUnmute { return .unmuted }
        return .unknown
    }
}

/// One probe outcome. `failed` (an AX error, timeout or the walk deadline) is
/// kept apart from `absent` (the walk completed and no mute item exists), so a
/// transient Accessibility hiccup never reads as "call ended" — which in
/// "auto" mode would un-mute the mic (fail-open).
enum ZoomProbeResult: Equatable {
    case definite(ZoomMuteState)   // .muted or .unmuted
    case absent                    // Zoom running, no mute item (no call)
    case notRunning
    case noPermission
    case failed
}

/// Stateful so it can remember which menu held the mute item and query only
/// that one on later polls (a full menu-bar walk is ~10× the AX calls).
final class ZoomMuteProbe {
    static let bundleIdentifier = "us.zoom.xos"
    /// Per-element AX messaging timeout (the AX default is ~6 s).
    private static let elementTimeout: Float = 0.3
    /// Whole-walk budget, checked before every AX call: past it the walk
    /// stops and the poll counts as `failed`.
    private static let walkDeadline: TimeInterval = 0.8

    private(set) var cachedPid: pid_t?
    private var cachedMenu: AXUIElement?
    /// Per-walk state: the deadline and whether any AX call failed.
    private var deadline = Date.distantFuture
    private var walkFailed = false

    func read() -> ZoomProbeResult {
        // Zoom first: no Zoom → notRunning, never noPermission.
        guard let app = NSRunningApplication
            .runningApplications(withBundleIdentifier: Self.bundleIdentifier)
            .first(where: { !$0.isTerminated }) else {
            invalidate()
            return .notRunning
        }
        guard AXIsProcessTrusted() else {
            invalidate()
            return .noPermission
        }
        let pid = app.processIdentifier
        if pid != cachedPid { invalidate() }
        cachedPid = pid
        deadline = Date().addingTimeInterval(Self.walkDeadline)
        walkFailed = false

        // Fast path: only the menu that held the mute item last time.
        if let menu = cachedMenu {
            let state = ZoomMenuClassifier.classify(titles(in: menu))
            if walkFailed { return .failed }
            if state != .unknown { return .definite(state) }
            cachedMenu = nil // call ended or menus changed; rediscover below
        }

        let axApp = AXUIElementCreateApplication(pid)
        guard let menuBar: AXUIElement = attribute(axApp, kAXMenuBarAttribute) else {
            return walkFailed ? .failed : .absent
        }
        for barItem in children(menuBar) {
            if walkFailed { return .failed }
            // Each menu bar item has a single AXMenu child holding the items.
            for menu in children(barItem) {
                if walkFailed { return .failed }
                let state = ZoomMenuClassifier.classify(titles(in: menu))
                if walkFailed { return .failed }
                if state != .unknown {
                    cachedMenu = menu
                    return .definite(state)
                }
            }
        }
        return walkFailed ? .failed : .absent
    }

    private func invalidate() {
        cachedPid = nil
        cachedMenu = nil
    }

    private func titles(in menu: AXUIElement) -> [String] {
        var out: [String] = []
        for item in children(menu) {
            if walkFailed { break }
            if let title: String = attribute(item, kAXTitleAttribute), !title.isEmpty {
                out.append(title)
            }
        }
        return out
    }

    /// One bounded AX read. Past the deadline, or on an AX error other than
    /// "no such value/attribute", the whole walk is marked failed.
    private func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
        guard !walkFailed else { return nil }
        guard Date() < deadline else {
            walkFailed = true
            return nil
        }
        // Bound every element we touch, not only the app element.
        AXUIElementSetMessagingTimeout(element, Self.elementTimeout)
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        switch err {
        case .success:
            return value as? T
        case .noValue, .attributeUnsupported:
            return nil // genuinely absent
        default:
            walkFailed = true // timeout, cannotComplete, invalid element, …
            return nil
        }
    }

    private func children(_ element: AXUIElement) -> [AXUIElement] {
        let list: [AXUIElement]? = attribute(element, kAXChildrenAttribute)
        return list ?? []
    }
}

final class MicMuteController {
    private enum Mode: String {
        case auto, muted, live
    }

    private let mixer: AudioMixer
    private let controlFilePath: String?
    private let followZoom: Bool
    private let probe = ZoomMuteProbe()
    /// Separate queues: a slow AX walk must never delay a manual toggle.
    private let controlQueue = DispatchQueue(label: "system-recorder.mic-control")
    private let zoomQueue = DispatchQueue(label: "system-recorder.zoom-probe")
    /// Guards mode/zoomState/effective, shared by both queues.
    private let lock = NSLock()
    private var mode: Mode = .auto
    private var zoomState: ZoomMuteState = .unknown
    private var effective = false
    private var controlTimer: DispatchSourceTimer?
    private var zoomTimer: DispatchSourceTimer?
    private var lastControl: String?
    private var lastReportedZoom: ZoomMuteState?
    /// Full menu walks while no call is detected are throttled to this period.
    private let idleProbeInterval: TimeInterval = 3
    private var lastIdleProbe = Date.distantPast
    private var idleThrottled = false

    init(mixer: AudioMixer, controlFilePath: String?, followZoom: Bool) {
        self.mixer = mixer
        self.controlFilePath = controlFilePath
        self.followZoom = followZoom
    }

    func start() {
        if controlFilePath != nil {
            let t = DispatchSource.makeTimerSource(queue: controlQueue)
            t.schedule(deadline: .now() + 0.25, repeating: 0.25)
            t.setEventHandler { [weak self] in self?.pollControlFile() }
            t.resume()
            controlTimer = t
        }
        if followZoom {
            let t = DispatchSource.makeTimerSource(queue: zoomQueue)
            t.schedule(deadline: .now() + 0.5, repeating: 1.0)
            t.setEventHandler { [weak self] in self?.pollZoom() }
            t.resume()
            zoomTimer = t
        }
    }

    func stop() {
        controlTimer?.cancel()
        zoomTimer?.cancel()
        controlTimer = nil
        zoomTimer = nil
        if let path = controlFilePath {
            try? FileManager.default.removeItem(atPath: path)
        }
    }

    private func pollControlFile() {
        guard let path = controlFilePath,
              let raw = try? String(contentsOfFile: path, encoding: .utf8) else { return }
        let command = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard command != lastControl, let newMode = Mode(rawValue: command) else { return }
        lastControl = command
        lock.lock()
        mode = newMode
        lock.unlock()
        applyEffective()
    }

    private func pollZoom() {
        // While no call is detected (Zoom absent or not in a call), a full
        // menu walk every second is wasted work; throttle it. Never throttle
        // after a failure or while a call is detected.
        if idleThrottled {
            let now = Date()
            guard now.timeIntervalSince(lastIdleProbe) >= idleProbeInterval else { return }
            lastIdleProbe = now
        }
        let state: ZoomMuteState
        switch probe.read() {
        case .definite(let s):
            state = s
            idleThrottled = false
        case .absent, .notRunning:
            state = .unknown
            idleThrottled = true
            lastIdleProbe = Date()
        case .noPermission:
            state = .noPermission
            idleThrottled = true
            lastIdleProbe = Date()
        case .failed:
            // Fail closed: keep the last state (a muted call stays muted)
            // and retry next second.
            idleThrottled = false
            return
        }
        guard state != lastReportedZoom else { return }
        lastReportedZoom = state
        // Report first so the plugin's indicator learns Zoom's state no later
        // than the "mic" confirmation below.
        emitJSON(["status": "zoom-mute", "state": state.rawValue])
        lock.lock()
        zoomState = state
        lock.unlock()
        applyEffective()
    }

    /// Recompute the effective mute from mode + Zoom state and apply it. The
    /// lock is held across the mixer update and the report so the two queues
    /// can't interleave and leave the mixer and the last "mic" line disagreeing.
    private func applyEffective() {
        lock.lock()
        defer { lock.unlock() }
        let muted: Bool
        switch mode {
        case .muted: muted = true
        case .live: muted = false
        case .auto: muted = zoomState == .muted
        }
        guard muted != effective else { return }
        effective = muted
        mixer.setMicMuted(muted)
        emitJSON(["status": "mic", "muted": muted])
    }
}
