/**
 * Per-meeting "Ignore my microphone" policy (pure, no Obsidian imports).
 *
 * When the user joins from a meeting room, the room system carries everyone's
 * voice — including the user's — through the meeting app, so the local mic
 * only duplicates what the system-audio ("them") stream already has. The note
 * opts out of the mic by carrying the managed frontmatter flag below.
 *
 * The flag affects TRANSCRIPTION ONLY: recording is unchanged (the `.me`
 * sidecar is still written), so turning the flag off and re-transcribing
 * brings the mic back. Every transcription of a take — the fresh pass after a
 * stop, a manual re-transcribe in either mode, and the multi-take rebuild —
 * routes through {@link planTakeTranscription}, so all of them honor it.
 */
/** How a take is transcribed: follow the setting, or force a mode. */
export type TranscribeModeLike = "auto" | "diarized" | "mixed";

/** Managed frontmatter key on the meeting note. `true` = ignore the mic. */
export const IGNORE_MIC_KEY = "ignore_mic";

/** True when the note's frontmatter opts out of the local microphone. */
export function isIgnoringMic(
	fm: Record<string, unknown> | null | undefined
): boolean {
	return fm?.[IGNORE_MIC_KEY] === true;
}

/**
 * Applies a toggle to a frontmatter object in place (for `processFrontMatter`).
 * Turning it off deletes the key rather than writing `false`, so a note that
 * never used the feature and one that turned it back off look the same.
 */
export function applyIgnoreMic(fm: Record<string, unknown>, on: boolean): void {
	if (on) fm[IGNORE_MIC_KEY] = true;
	else delete fm[IGNORE_MIC_KEY];
}

export interface TakePlanInput {
	/** Vault path of the take's mixed recording (`<base>.<ext>`). */
	recordingPath: string;
	/** Vault path of the take's `.them` sidecar (system audio). */
	themPath: string;
	/** Whether the `.them` sidecar exists on disk. */
	themExists: boolean;
	/** The owning note's flag (see {@link isIgnoringMic}). */
	ignoreMic: boolean;
	/**
	 * How the caller asked to transcribe: "auto" (fresh take, follow the
	 * setting), or a manual re-transcribe forcing "diarized" / "mixed".
	 */
	mode: TranscribeModeLike;
	/** The speaker-separation setting/probe (used only for "auto"). */
	separationEnabled: boolean;
}

export interface TakePlan {
	/** Vault path of the audio to transcribe. */
	sourcePath: string;
	/** Run the me/them speaker-separated pass on the recording's sidecars. */
	diarize: boolean;
	/** True when the mic is being ignored (transcribing `.them` alone). */
	themOnly: boolean;
	/**
	 * The note asked to ignore the mic but the take has no `.them` sidecar
	 * (recorded without speaker separation), so the mixed track — which
	 * includes the mic — is used instead. The caller tells the user.
	 */
	ignoreMicUnavailable: boolean;
}

/**
 * Decides what audio a take is transcribed from. With the flag on and a
 * `.them` sidecar present, the mode is irrelevant: a manual "with speaker
 * separation" or "without" re-transcribe both produce the system-audio-only
 * transcript (there is only one speaker side left to separate).
 */
export function planTakeTranscription(input: TakePlanInput): TakePlan {
	if (input.ignoreMic && input.themExists) {
		return {
			sourcePath: input.themPath,
			diarize: false,
			themOnly: true,
			ignoreMicUnavailable: false,
		};
	}
	const diarize =
		input.mode === "diarized" ||
		(input.mode === "auto" && input.separationEnabled);
	return {
		sourcePath: input.recordingPath,
		diarize,
		themOnly: false,
		ignoreMicUnavailable: input.ignoreMic && !input.themExists,
	};
}
