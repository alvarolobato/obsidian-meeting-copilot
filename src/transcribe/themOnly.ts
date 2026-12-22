/**
 * Speech windows for the "Ignore my microphone" (them-only) pass. Pure apart
 * from the injected I/O, so the wiring is unit-testable without Obsidian.
 *
 * Mirrors how the diarized path gates its `them` stream (`tryDiarizedTranscribe`
 * in main.ts): local WebRTC VAD first, the recorder's `<stem>.speech.json`
 * `them` windows as the per-stream fallback ({@link preferWindows}), and the
 * pre-gate provenance from {@link pregateSources}. The `.me` track is never
 * touched: in this mode it may be all zeros (a muted meeting app writes
 * silence) or just duplicate the room audio, so nothing — VAD, speech.json `me`
 * windows — is derived from it.
 */
import {
	preferWindows,
	pregateSources,
	type PregateSource,
	type SpeechWindows,
} from "./diarize";
import { parseSpeechWindows, sidecarPathsFor } from "./sidecar";

/** How the them-only pass is gated. */
export interface ThemOnlyGate {
	/**
	 * `.them` speech windows (absolute seconds). Undefined or empty = no usable
	 * windows: run today's ungated pass rather than risk dropping the take.
	 */
	windows?: Array<[number, number]>;
	/** Which detector produced them (see {@link PregateSource}). */
	source: PregateSource;
}

export interface ThemOnlyGateDeps {
	/** Best-effort, time-boxed fvad.wasm provisioning (never rejects). */
	ensureVad: () => Promise<void>;
	/** Local VAD on one track; undefined when VAD couldn't run. */
	vadWindows: (path: string) => Promise<Array<[number, number]> | undefined>;
	/** Raw text of a file when it exists on disk, else null. */
	readText: (path: string) => Promise<string | null>;
}

/**
 * Computes the them-only gate for a take, from its recording path. Only the
 * `.them` sidecar and `speech.json` are ever read. Never rejects.
 */
export async function resolveThemOnlyGate(
	recordingPath: string,
	deps: ThemOnlyGateDeps
): Promise<ThemOnlyGate> {
	const paths = sidecarPathsFor(recordingPath);
	// Never throws: a failed detector only means less (or no) gating, never a
	// failed take.
	let vadThem: Array<[number, number]> | undefined;
	try {
		await deps.ensureVad();
		vadThem = await deps.vadWindows(paths.them);
	} catch {
		vadThem = undefined;
	}
	let rmsThem: Array<[number, number]> | undefined;
	try {
		const raw = await deps.readText(paths.speech);
		if (raw !== null) rmsThem = parseSpeechWindows(raw)?.them;
	} catch {
		// An unreadable speech.json just means no RMS fallback.
	}
	return themOnlyGate(vadThem, rmsThem);
}

/**
 * Merges the two detectors for the `them` stream exactly as the diarized path
 * does, with an always-empty `me` side so no mic information can leak in.
 */
export function themOnlyGate(
	vadThem: Array<[number, number]> | undefined,
	rmsThem: Array<[number, number]> | undefined
): ThemOnlyGate {
	const vad: SpeechWindows | undefined = vadThem ? { me: [], them: vadThem } : undefined;
	const rms: SpeechWindows | undefined = rmsThem ? { me: [], them: rmsThem } : undefined;
	const windows = preferWindows(vad, rms)?.them;
	return {
		windows: windows && windows.length > 0 ? windows : undefined,
		source: pregateSources(vad, rms).them,
	};
}
