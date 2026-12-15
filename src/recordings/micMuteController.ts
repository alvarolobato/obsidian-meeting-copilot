import {
    initialMicMuteState,
    isMicMuted,
    micControlCommand,
    micMuteSource,
    onZoomState,
    parseZoomMuteState,
    toggleMicMute,
    type MicControlCommand,
    type MicMuteSource,
    type MicMuteState,
} from "./micMute";

/** What the controller needs from the plugin; injected so it's unit-tested. */
export interface MicMuteDeps {
    /** Write the helper's control file; false when it failed (or not recording). */
    writeControl: (command: MicControlCommand) => boolean;
    /** Repaint the indicator. */
    render: (view: { muted: boolean; source: MicMuteSource }) => void;
    /** A change couldn't be delivered to the helper. */
    onWriteFailed: () => void;
    /** Following Zoom needs Accessibility; called at most once per controller. */
    onPermissionNeeded: () => void;
    log?: (event: string, data: Record<string, unknown>) => void;
}

/**
 * The plugin-side mic-mute owner for the running recording (#178): keeps the
 * state machine (recordings/micMute.ts), sends the helper a new control
 * command only when it changes, reverts a change the helper never received,
 * and reconciles with the helper's "mic" confirmations.
 */
export class MicMuteController {
    private state: MicMuteState = initialMicMuteState(false);
    private permissionNoticeShown = false;

    constructor(private readonly deps: MicMuteDeps) {}

    get muted(): boolean {
        return isMicMuted(this.state);
    }

    /** A new recording: mic live, no override. Repaints. */
    reset(followZoom: boolean): void {
        this.state = initialMicMuteState(followZoom);
        this.render();
    }

    /** Ribbon click / command. */
    toggle(): void {
        this.adopt(toggleMicMute(this.state));
    }

    /** Helper `zoom-mute` status. */
    onZoomStatus(raw: unknown): void {
        const zoom = parseZoomMuteState(raw);
        if (!zoom) return;
        this.deps.log?.("zoom mute state", { state: zoom });
        if (zoom === "no-permission" && !this.permissionNoticeShown) {
            this.permissionNoticeShown = true;
            this.deps.onPermissionNeeded();
        }
        this.adopt(onZoomState(this.state, zoom));
    }

    /**
     * Helper `mic` confirmation — the source of truth for what's recorded.
     * The helper applies Zoom's state itself in "auto", so it can briefly lead
     * the plugin; a mismatch that survives is logged for diagnosis.
     */
    onMicStatus(muted: unknown): void {
        if (typeof muted !== "boolean") return;
        this.deps.log?.("mic mute applied", { muted, expected: this.muted });
    }

    render(): void {
        this.deps.render({ muted: this.muted, source: micMuteSource(this.state) });
    }

    private adopt(next: MicMuteState): void {
        const prevCommand = micControlCommand(this.state);
        const nextCommand = micControlCommand(next);
        if (nextCommand !== prevCommand && !this.deps.writeControl(nextCommand)) {
            // The helper never got it: keep the old state so the indicator
            // keeps telling the truth about what's being recorded.
            this.deps.onWriteFailed();
            this.render();
            return;
        }
        this.state = next;
        this.render();
    }
}
