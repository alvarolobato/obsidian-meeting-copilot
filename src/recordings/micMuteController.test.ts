import { describe, expect, it, vi } from "vitest";
import { MicMuteController, type MicMuteDeps } from "./micMuteController";

function setup(writeOk = true) {
    const timers: Array<() => void> = [];
    const deps = {
        writeControl: vi.fn<MicMuteDeps["writeControl"]>(() => writeOk),
        render: vi.fn<MicMuteDeps["render"]>(),
        onWriteFailed: vi.fn(),
        onPermissionNeeded: vi.fn(),
        setTimer: (fn: () => void) => timers.push(fn),
        clearTimer: (id: number) => {
            timers[id - 1] = () => undefined;
        },
        /** Fire the latest pending settle timer. */
        settle: () => timers[timers.length - 1]?.(),
    };
    const c = new MicMuteController(deps);
    c.reset(true);
    return { c, deps };
}

describe("MicMuteController", () => {
    it("doesn't write while following Zoom (the helper applies it itself)", () => {
        const { c, deps } = setup();
        c.onZoomStatus("muted");
        expect(c.muted).toBe(true);
        expect(deps.writeControl).not.toHaveBeenCalled();
        expect(deps.render).toHaveBeenLastCalledWith({ muted: true, source: "zoom" });
    });

    it("writes the override on toggle and 'auto' once Zoom flips", () => {
        const { c, deps } = setup();
        c.onZoomStatus("unmuted");
        c.toggle();
        expect(deps.writeControl).toHaveBeenLastCalledWith("muted");
        expect(deps.render).toHaveBeenLastCalledWith({ muted: true, source: "manual" });
        c.onZoomStatus("muted");
        expect(deps.writeControl).toHaveBeenLastCalledWith("auto");
        expect(deps.render).toHaveBeenLastCalledWith({ muted: true, source: "zoom" });
    });

    it("keeps the old state when the helper write fails", () => {
        const { c, deps } = setup(false);
        c.toggle();
        expect(deps.onWriteFailed).toHaveBeenCalledOnce();
        expect(c.muted).toBe(false);
        expect(deps.render).toHaveBeenLastCalledWith({ muted: false, source: "zoom-unavailable" });
    });

    it("asks for the Accessibility permission only once", () => {
        const { c, deps } = setup();
        c.onZoomStatus("no-permission");
        c.onZoomStatus("unknown");
        c.onZoomStatus("no-permission");
        c.reset(true);
        c.onZoomStatus("no-permission");
        expect(deps.onPermissionNeeded).toHaveBeenCalledOnce();
    });

    it("ignores unrecognized helper states", () => {
        const { c, deps } = setup();
        deps.render.mockClear();
        c.onZoomStatus("bogus");
        expect(deps.render).not.toHaveBeenCalled();
    });

    it("reset clears any override", () => {
        const { c } = setup();
        c.toggle();
        expect(c.muted).toBe(true);
        c.reset(true);
        expect(c.muted).toBe(false);
    });

    it("keeps what it learned about Zoom when a write fails", () => {
        const { c, deps } = setup();
        c.onZoomStatus("unmuted");
        c.toggle(); // manual mute (write ok)
        deps.writeControl.mockReturnValue(false);
        c.onZoomStatus("muted"); // flip → wants "auto", write fails
        expect(deps.onWriteFailed).toHaveBeenCalledOnce();
        // Override kept, but Zoom's new state is remembered: the indicator
        // still shows muted, and the source is the override.
        expect(c.muted).toBe(true);
        expect(deps.render).toHaveBeenLastCalledWith({ muted: true, source: "manual" });
        // The next Zoom flip is measured from "muted", so it still clears.
        deps.writeControl.mockReturnValue(true);
        c.onZoomStatus("unmuted");
        expect(deps.writeControl).toHaveBeenLastCalledWith("auto");
        expect(c.muted).toBe(false);
    });

    it("repaints from the helper's report when it disagrees after settling", () => {
        const { c, deps } = setup();
        c.toggle(); // plugin expects muted
        c.onMicStatus(false); // helper says it's still live
        deps.settle();
        expect(deps.render).toHaveBeenLastCalledWith({ muted: false, source: "manual" });
    });

    it("doesn't repaint when the helper agrees", () => {
        const { c, deps } = setup();
        c.toggle();
        c.onMicStatus(true);
        deps.render.mockClear();
        deps.settle();
        expect(deps.render).not.toHaveBeenCalled();
    });
});
