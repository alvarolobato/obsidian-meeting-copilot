/**
 * Microphone-mute state for the running recording (issue #178): follows Zoom's
 * own mute state (reported by the helper) and lets the user override it from
 * the ribbon indicator or a command.
 *
 * Precedence, kept deliberately simple and predictable:
 *  - Effective state = the manual override if one is set, else Zoom's state
 *    (muted only when Zoom says "muted"; unknown/no-permission = mic live).
 *  - A click sets a manual override to the opposite of what's shown, and
 *    re-baselines flip detection on Zoom's state at that moment.
 *  - The override lasts until Zoom's detected state next flips between
 *    muted and unmuted (compared with the last definite state, so a brief
 *    "unknown" in between doesn't hide a flip) — from then on Zoom is
 *    followed again. Moving to or from "unknown"/"no-permission" (call
 *    ended, Zoom quit) doesn't clear it, so a manual mute outside a Zoom call
 *    stays put.
 *  - Every recording starts fresh: no override, mic live until Zoom says
 *    otherwise.
 *
 * Pure: no Obsidian/Node imports, so it's unit-tested directly.
 */

/** Zoom's mute state as the helper reports it; "off" = following disabled. */
export type ZoomMuteState = "muted" | "unmuted" | "unknown" | "no-permission" | "off";

export interface MicMuteState {
    zoom: ZoomMuteState;
    /** Manual override (true = muted, false = live); null = follow Zoom. */
    manual: boolean | null;
    /**
     * Zoom's last *definite* state, so a flip is still noticed across an
     * unknown blip (muted → unknown → unmuted clears an override).
     */
    lastDefinite: "muted" | "unmuted" | null;
}

/** Where the effective state comes from — drives the tooltip. */
export type MicMuteSource = "manual" | "zoom" | "zoom-unavailable" | "zoom-no-permission" | "zoom-off";

export function initialMicMuteState(followZoom: boolean): MicMuteState {
    return { zoom: followZoom ? "unknown" : "off", manual: null, lastDefinite: null };
}

export function isMicMuted(state: MicMuteState): boolean {
    return state.manual ?? state.zoom === "muted";
}

/** Parse the helper's `zoom-mute` status `state` field; null if unrecognized. */
export function parseZoomMuteState(raw: unknown): ZoomMuteState | null {
    return raw === "muted" || raw === "unmuted" || raw === "unknown" || raw === "no-permission"
        ? raw
        : null;
}

/** Apply a newly detected Zoom state (see precedence rules above). */
export function onZoomState(state: MicMuteState, zoom: ZoomMuteState): MicMuteState {
    if (state.zoom === "off" || zoom === "off") return state; // following disabled
    if (zoom !== "muted" && zoom !== "unmuted") return { ...state, zoom };
    const flipped = state.lastDefinite !== null && state.lastDefinite !== zoom;
    return { zoom, manual: flipped ? null : state.manual, lastDefinite: zoom };
}

/** A user click/command: override to the opposite of the current effective state. */
export function toggleMicMute(state: MicMuteState): MicMuteState {
    // Re-baseline flip detection on Zoom's *current* state: the override must
    // survive until Zoom changes after the click, not be cleared by a change
    // relative to some older state (e.g. muted → call ends → manual mute →
    // join unmuted must keep the manual mute).
    const current = state.zoom === "muted" || state.zoom === "unmuted" ? state.zoom : null;
    return { ...state, manual: !isMicMuted(state), lastDefinite: current };
}

export function micMuteSource(state: MicMuteState): MicMuteSource {
    if (state.manual !== null) return "manual";
    switch (state.zoom) {
        case "muted":
        case "unmuted":
            return "zoom";
        case "no-permission":
            return "zoom-no-permission";
        case "off":
            return "zoom-off";
        default:
            return "zoom-unavailable";
    }
}

/**
 * The control-file payload for the helper: "auto" (no override — the helper
 * applies Zoom's detected state itself, with no plugin round trip) or the
 * manual override "muted"/"live".
 */
export type MicControlCommand = "auto" | "muted" | "live";

export function micControlCommand(state: MicMuteState): MicControlCommand {
    if (state.manual === null) return "auto";
    return state.manual ? "muted" : "live";
}

/**
 * Classify Zoom menu item titles. Mirror of the helper's
 * `ZoomMenuClassifier.classify` (swift-helper/.../MicMute.swift), kept here so
 * the rule is unit-tested — keep the two in sync. Exact, case-insensitive,
 * trimmed matches only: "Mute audio" is a substring of "Unmute audio", so a
 * contains-check would misread a muted call as unmuted.
 */
export function classifyZoomMenuTitles(titles: readonly string[]): "muted" | "unmuted" | "unknown" {
    let sawMute = false;
    let sawUnmute = false;
    for (const raw of titles) {
        const title = raw.trim().toLowerCase();
        if (title === "unmute audio") sawUnmute = true;
        if (title === "mute audio") sawMute = true;
    }
    if (sawUnmute && !sawMute) return "muted";
    if (sawMute && !sawUnmute) return "unmuted";
    return "unknown";
}
