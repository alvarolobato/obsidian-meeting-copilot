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
    /** Timer seam (tests); defaults to window.setTimeout/clearTimeout. */
    setTimer?: (fn: () => void, ms: number) => number;
    clearTimer?: (id: number) => void;
}

/**
 * How long the helper may lag the plugin before the indicator is repainted
 * from the helper's own report. Generous: a manual change lands within one
 * 250 ms control-file poll.
 */
export const MIC_SETTLE_MS = 1500;

/**
 * The plugin-side mic-mute owner for the running recording (#178): keeps the
 * state machine (recordings/micMute.ts), sends the helper a new control
 * command only when it changes, reverts a change the helper never received,
 * and reconciles with the helper's "mic" confirmations.
 */
export class MicMuteController {
    private state: MicMuteState = initialMicMuteState(false);
    private permissionNoticeShown = false;
    /** What the helper last confirmed it's doing (it starts live). */
    private helperMuted = false;
    private settleTimer: number | null = null;

    constructor(private readonly deps: MicMuteDeps) {}

    get muted(): boolean {
        return isMicMuted(this.state);
    }

    /** A new recording: mic live, no override. Repaints. */
    reset(followZoom: boolean): void {
        this.state = initialMicMuteState(followZoom);
        this.helperMuted = false;
        this.cancelSettle();
        this.render();
    }

    /** Recording over: drop the pending reconciliation. */
    dispose(): void {
        this.cancelSettle();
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
        this.helperMuted = muted;
        this.deps.log?.("mic mute applied", { muted, expected: this.muted });
        this.scheduleSettle();
    }

    render(): void {
        this.deps.render({ muted: this.muted, source: micMuteSource(this.state) });
    }

    /**
     * After the helper has had time to apply the latest change, make the
     * indicator tell the truth about what's being recorded: if the helper's
     * last confirmation disagrees with the plugin's expectation, paint the
     * helper's state.
     */
    private scheduleSettle(): void {
        this.cancelSettle();
        const set = this.deps.setTimer ?? ((fn, ms) => window.setTimeout(fn, ms));
        this.settleTimer = set(() => {
            this.settleTimer = null;
            if (this.helperMuted === this.muted) return;
            this.deps.log?.("mic mute mismatch; showing helper state", {
                helper: this.helperMuted,
                expected: this.muted,
            });
            this.deps.render({ muted: this.helperMuted, source: micMuteSource(this.state) });
        }, MIC_SETTLE_MS);
    }

    private cancelSettle(): void {
        if (this.settleTimer === null) return;
        const clear = this.deps.clearTimer ?? ((id) => window.clearTimeout(id));
        clear(this.settleTimer);
        this.settleTimer = null;
    }

    private adopt(next: MicMuteState): void {
        const prevCommand = micControlCommand(this.state);
        const nextCommand = micControlCommand(next);
        if (nextCommand !== prevCommand && !this.deps.writeControl(nextCommand)) {
            // The helper never got it: keep the old override (the command is
            // derived from it alone) so the indicator tells the truth, but keep
            // what we learned about Zoom.
            this.deps.onWriteFailed();
            this.state = { ...next, manual: this.state.manual };
            this.render();
            return;
        }
        this.state = next;
        this.render();
        // A state change the helper should confirm: check it did.
        this.scheduleSettle();
    }
}
