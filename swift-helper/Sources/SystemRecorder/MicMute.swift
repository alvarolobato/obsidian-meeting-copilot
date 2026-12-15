import Foundation
import AppKit
import ApplicationServices

// MARK: - Zoom mute detection + microphone mute control (issue #178)
//
// Two independent, optional pieces, both driven from their own serial queue so
// neither can stall the audio callbacks or the stop-file ticker in main.swift:
//
//  * ZoomMuteProbe — reads the Zoom desktop app's mute state from its menu bar
//    through the Accessibility API. During a call Zoom's "Meeting" menu holds
//    either "Mute audio" (you're live) or "Unmute audio" (you're muted); with no
//    call neither exists. Changes are reported as
//    {"status":"zoom-mute","state":"muted|unmuted|unknown|no-permission"}.
//    The plugin decides what to do with them (manual override precedence lives
//    there, unit-tested) — the helper never mutes on its own.
//
//  * The control file — the plugin writes "muted" or "live" to it; the helper
//    applies that to the mixer, which swaps mic buffers for silence of the same
//    length while muted (keeps `.me` frame-aligned with `.them`). Each applied
//    change is reported as {"status":"mic","muted":true|false}.

enum ZoomMuteState: String {
    case muted
    case unmuted
    /// Zoom not running, not in a call, or menu titles we don't recognize.
    case unknown
    /// Obsidian (the responsible process) lacks the Accessibility grant.
    case noPermission = "no-permission"
}

enum ZoomMuteProbe {
    static let bundleIdentifier = "us.zoom.xos"

    /// Pure: classify the menu item titles found anywhere in Zoom's menu bar.
    /// Exact (case-insensitive) matches only — "Mute audio" is a substring of
    /// "Unmute audio", so a contains-check would misread a muted call.
    static func classify(menuTitles: [String]) -> ZoomMuteState {
        var sawMute = false
        var sawUnmute = false
        for raw in menuTitles {
            let title = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if title == "unmute audio" { sawUnmute = true }
            if title == "mute audio" { sawMute = true }
        }
        if sawUnmute && !sawMute { return .muted }
        if sawMute && !sawUnmute { return .unmuted }
        return .unknown
    }

    static func read() -> ZoomMuteState {
        guard AXIsProcessTrusted() else { return .noPermission }
        guard let app = NSRunningApplication
            .runningApplications(withBundleIdentifier: bundleIdentifier)
            .first(where: { !$0.isTerminated }) else { return .unknown }
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        // A hung Zoom must not wedge the probe queue for the AX default (~6 s).
        AXUIElementSetMessagingTimeout(axApp, 0.5)
        guard let menuBar: AXUIElement = attribute(axApp, kAXMenuBarAttribute) else {
            return .unknown
        }
        var titles: [String] = []
        for barItem in children(menuBar) {
            // Each menu bar item has a single AXMenu child holding the items.
            for menu in children(barItem) {
                for item in children(menu) {
                    if let title: String = attribute(item, kAXTitleAttribute), !title.isEmpty {
                        titles.append(title)
                    }
                }
            }
        }
        return classify(menuTitles: titles)
    }

    private static func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success,
              let value else { return nil }
        return value as? T
    }

    private static func children(_ element: AXUIElement) -> [AXUIElement] {
        let list: [AXUIElement]? = attribute(element, kAXChildrenAttribute)
        return list ?? []
    }
}

final class MicMuteController {
    private let mixer: AudioMixer
    private let controlFilePath: String?
    private let followZoom: Bool
    private let queue = DispatchQueue(label: "system-recorder.mic-mute")
    private var controlTimer: DispatchSourceTimer?
    private var zoomTimer: DispatchSourceTimer?
    private var lastZoomState: ZoomMuteState?
    private var lastControl: String?
    private var applied = false

    init(mixer: AudioMixer, controlFilePath: String?, followZoom: Bool) {
        self.mixer = mixer
        self.controlFilePath = controlFilePath
        self.followZoom = followZoom
    }

    func start() {
        if controlFilePath != nil {
            let t = DispatchSource.makeTimerSource(queue: queue)
            t.schedule(deadline: .now() + 0.25, repeating: 0.25)
            t.setEventHandler { [weak self] in self?.pollControlFile() }
            t.resume()
            controlTimer = t
        }
        if followZoom {
            let t = DispatchSource.makeTimerSource(queue: queue)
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
        guard command != lastControl else { return }
        lastControl = command
        let muted: Bool
        switch command {
        case "muted": muted = true
        case "live": muted = false
        default: return
        }
        guard !applied || mixer.isMicMuted != muted else { return }
        applied = true
        mixer.setMicMuted(muted)
        emitJSON(["status": "mic", "muted": muted])
    }

    private func pollZoom() {
        let state = ZoomMuteProbe.read()
        guard state != lastZoomState else { return }
        lastZoomState = state
        emitJSON(["status": "zoom-mute", "state": state.rawValue])
    }
}
