import { describe, expect, it, vi } from "vitest";
import { MicMuteController, type MicMuteDeps } from "./micMuteController";

function setup(writeOk = true) {
    const deps = {
        writeControl: vi.fn<MicMuteDeps["writeControl"]>(() => writeOk),
        render: vi.fn<MicMuteDeps["render"]>(),
        onWriteFailed: vi.fn(),
        onPermissionNeeded: vi.fn(),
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
});
