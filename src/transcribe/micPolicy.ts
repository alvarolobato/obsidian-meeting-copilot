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
	// Tolerant so the menu (Obsidian's YAML parse, where `True` is a boolean)
	// and transcription (our raw-text parse, where it stays a string) agree on
	// a hand-edited value: true / True / TRUE / "true" all count.
	// A trailing YAML comment (`true # room audio`) is stripped too, for a
	// reader that kept the raw scalar.
	const v = fm?.[IGNORE_MIC_KEY];
	if (v === true) return true;
	if (typeof v !== "string") return false;
	const scalar = v.replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
	return scalar.toLowerCase() === "true";
}

/**
 * Reads the flag from a note's raw text with a real YAML parser (injected:
 * Obsidian's `getFrontMatterInfo` + `parseYaml` at runtime), so it agrees with
 * Obsidian's own metadata cache on every YAML form (inline comments, quoting,
 * `True`). Returns null when the note has no frontmatter or it doesn't parse,
 * so the caller can fall back to the metadata cache.
 */
export function ignoreMicFromNoteText(
	content: string,
	yaml: {
		frontmatterOf: (content: string) => { exists: boolean; frontmatter: string };
		parse: (yaml: string) => unknown;
	}
): boolean | null {
	const info = yaml.frontmatterOf(content);
	if (!info.exists) return null;
	try {
		const fm = yaml.parse(info.frontmatter);
		if (fm === null || fm === undefined) return false;
		if (typeof fm !== "object" || Array.isArray(fm)) return null;
		return isIgnoringMic(fm as Record<string, unknown>);
	} catch {
		return null;
	}
}

/**
 * Toggles the flag inside a `processFrontMatter` callback and returns the new
 * state. Reading and writing in the same callback keeps the toggle atomic
 * (no stale read between a separate read and the write).
 */
export function toggleIgnoreMicInFrontmatter(fm: Record<string, unknown>): boolean {
	const next = !isIgnoringMic(fm);
	applyIgnoreMic(fm, next);
	return next;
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

/** Why a take that asked to ignore the mic is still transcribed with it. */
export type IgnoreMicFallback = "no-tracks" | "unreadable";

export interface TakeSourceDeps<F extends { path: string }> {
	/**
	 * The owning note's flag. The caller reads it from the note it already
	 * holds when it has one (the fresh path right after a stop), so a
	 * metadata-cache lag on the just-written recording link can't hide it.
	 */
	readIgnoreMic: () => Promise<boolean>;
	/** Disk-level existence check (no vault-index lag). */
	exists: (path: string) => Promise<boolean>;
	/** Resolves a path to a vault file; may time out on index lag (null). */
	resolve: (path: string) => Promise<F | null>;
}

export interface TakeSource<F> {
	plan: TakePlan;
	/** The file to run the mixed (non-diarized) pass on — and every fallback. */
	source: F;
	/** Set when the flag is on but the mic couldn't be left out for this take. */
	fallback: IgnoreMicFallback | null;
}

/**
 * Plans a take and resolves the audio to transcribe. Never fails: a `.them`
 * sidecar that exists on disk but can't be resolved to a vault file falls back
 * to the normal routing (with `fallback: "unreadable"`) rather than aborting —
 * a multi-take rebuild must not die on one take's index lag.
 */
export async function resolveTakeSource<F extends { path: string }>(
	recording: F,
	themPath: string,
	mode: TranscribeModeLike,
	separationEnabled: boolean,
	deps: TakeSourceDeps<F>
): Promise<TakeSource<F>> {
	const ignoreMic = await deps.readIgnoreMic();
	const themExists = ignoreMic ? await deps.exists(themPath) : false;
	const plan = planTakeTranscription({
		recordingPath: recording.path,
		themPath,
		themExists,
		ignoreMic,
		mode,
		separationEnabled,
	});
	if (plan.ignoreMicUnavailable) return { plan, source: recording, fallback: "no-tracks" };
	if (!plan.themOnly) return { plan, source: recording, fallback: null };
	const them = await deps.resolve(plan.sourcePath);
	if (them) return { plan, source: them, fallback: null };
	return {
		plan: planTakeTranscription({
			recordingPath: recording.path,
			themPath,
			themExists: false,
			ignoreMic: false,
			mode,
			separationEnabled,
		}),
		source: recording,
		fallback: "unreadable",
	};
}

/**
 * Whether to record with `--split` (separate `.me`/`.them` sidecars). Normally
 * that follows speaker separation, which needs a timestamp-capable endpoint;
 * a note with "Ignore my microphone" on needs the `.them` track regardless —
 * a them-only pass is a plain mono transcription that needs no timestamps.
 */
export function shouldSplitRecording(separationEnabled: boolean, ignoreMic: boolean): boolean {
	return separationEnabled || ignoreMic;
}

/** What to do with a fresh take whose transcript came back empty. */
export type EmptyTakeAction = "discard" | "keep" | "keep-ignore-mic";

/**
 * A fresh, empty take is the "started before anyone joined" throwaway and may
 * be discarded — but only when the recorder's speech detection found no speech
 * on EITHER stream. With "Ignore my microphone" on, an empty `.them`-only
 * transcript says nothing about the mic, so speech on `.me` keeps the audio
 * (and the notice explains the flag caused the empty transcript).
 *
 * A them-only take with NO speech.json (`hasSpeech: null`) is also kept: the
 * mic was never transcribed, so nothing says it was silent, and discarding
 * would trash the `.me` sidecar — making the opt-out irreversible. A normal
 * take without speech.json keeps today's behavior (its empty transcript
 * covered every stream, so it is taken at face value).
 */
export function emptyTakeAction(input: {
	fresh: boolean;
	discardEnabled: boolean;
	themOnly: boolean;
	/**
	 * speech.json found speech on me or them (unreadable/unparsable = true);
	 * null when there is no speech.json at all.
	 */
	hasSpeech: boolean | null;
}): EmptyTakeAction {
	const silent = input.themOnly ? input.hasSpeech === false : input.hasSpeech !== true;
	if (input.fresh && input.discardEnabled && silent) return "discard";
	return input.themOnly ? "keep-ignore-mic" : "keep";
}

/** How a multi-take rebuild treats one take's outcome. */
export type RebuildTakeOutcome = "text" | "skip" | "fail";

/**
 * An empty `.them`-only take (the room said nothing through the meeting app
 * during it) is skipped, not a failure — otherwise a rebuild with the flag on
 * could never complete. Every other non-text outcome still blocks the rebuild
 * so a complete transcript is never replaced by a shorter one.
 */
export function rebuildTakeOutcome(
	res: { kind: "text" | "empty" | "partial" | "error"; themOnly?: boolean } | null
): RebuildTakeOutcome {
	if (res?.kind === "text") return "text";
	if (res?.kind === "empty" && res.themOnly) return "skip";
	return "fail";
}
