import { describe, expect, it } from "vitest";
import {
    initialMicMuteState,
    isMicMuted,
    micControlCommand,
    micMuteSource,
    onZoomState,
    parseZoomMuteState,
    toggleMicMute,
    type MicMuteState,
    type ZoomMuteState,
} from "./micMute";

function apply(state: MicMuteState, ...zoom: ZoomMuteState[]): MicMuteState {
    return zoom.reduce(onZoomState, state);
}

describe("micMute state", () => {
    it("starts live with no override", () => {
        const s = initialMicMuteState(true);
        expect(isMicMuted(s)).toBe(false);
        expect(micMuteSource(s)).toBe("zoom-unavailable");
    });

    it("follows Zoom's mute state", () => {
        const s = apply(initialMicMuteState(true), "muted");
        expect(isMicMuted(s)).toBe(true);
        expect(micMuteSource(s)).toBe("zoom");
        expect(isMicMuted(onZoomState(s, "unmuted"))).toBe(false);
    });

    it("treats unknown and no-permission as live", () => {
        expect(isMicMuted(apply(initialMicMuteState(true), "unknown"))).toBe(false);
        const np = apply(initialMicMuteState(true), "no-permission");
        expect(isMicMuted(np)).toBe(false);
        expect(micMuteSource(np)).toBe("zoom-no-permission");
    });

    it("a click overrides to the opposite of what's shown", () => {
        const muted = apply(initialMicMuteState(true), "muted");
        const live = toggleMicMute(muted);
        expect(isMicMuted(live)).toBe(false);
        expect(micMuteSource(live)).toBe("manual");
        expect(isMicMuted(toggleMicMute(live))).toBe(true);
    });

    it("the override holds while Zoom's state is unchanged", () => {
        const s = toggleMicMute(apply(initialMicMuteState(true), "unmuted"));
        expect(isMicMuted(apply(s, "unmuted", "unmuted"))).toBe(true);
    });

    it("Zoom flipping clears the override", () => {
        const s = toggleMicMute(apply(initialMicMuteState(true), "unmuted"));
        const after = onZoomState(s, "muted");
        expect(after.manual).toBeNull();
        expect(isMicMuted(after)).toBe(true);
        expect(micMuteSource(after)).toBe("zoom");
    });

    it("a flip across an unknown blip still clears the override", () => {
        const s = toggleMicMute(apply(initialMicMuteState(true), "muted"));
        expect(isMicMuted(s)).toBe(false);
        const after = apply(s, "unknown", "unmuted");
        expect(after.manual).toBeNull();
    });

    it("unknown/no-permission transitions keep a manual mute", () => {
        const s = toggleMicMute(initialMicMuteState(true));
        expect(isMicMuted(apply(s, "unknown", "no-permission", "unknown"))).toBe(true);
        // First definite state after a manual mute isn't a flip.
        expect(isMicMuted(apply(s, "unmuted"))).toBe(true);
        // ...but a later flip is.
        expect(isMicMuted(apply(s, "unmuted", "muted", "unmuted"))).toBe(false);
    });

    it("ignores Zoom reports when following is off", () => {
        const s = initialMicMuteState(false);
        expect(micMuteSource(s)).toBe("zoom-off");
        expect(isMicMuted(onZoomState(s, "muted"))).toBe(false);
        expect(isMicMuted(toggleMicMute(s))).toBe(true);
    });

    it("parses helper states", () => {
        expect(parseZoomMuteState("muted")).toBe("muted");
        expect(parseZoomMuteState("no-permission")).toBe("no-permission");
        expect(parseZoomMuteState("off")).toBeNull();
        expect(parseZoomMuteState(42)).toBeNull();
    });

    it("maps to the control-file commands", () => {
        expect(micControlCommand(true)).toBe("muted");
        expect(micControlCommand(false)).toBe("live");
    });
});
