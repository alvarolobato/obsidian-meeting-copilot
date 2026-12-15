/**
 * Durable in-progress recording sessions (quit/crash/reboot safety).
 *
 * Every recording gets its own session folder under a durable work root (NOT
 * the OS temp folder, which macOS empties at boot, and NOT the vault, which
 * would sync and index hours of growing raw PCM). The plugin writes
 * `session.json` there before the helper starts; the helper keeps its raw
 * per-stream temps (`system.wav`, `mic.wav`) and unmoved mix in the same
 * folder and drops a `result.json` once the take reached its vault path.
 *
 * A session folder that outlives its plugin instance (Obsidian quit, crash,
 * plugin reload, power loss) is adopted on the next load: a finished take is
 * linked to its note and transcribed as a fresh take, and raw streams a dead
 * helper never finalized are rebuilt with `system-recorder recover` first.
 * The folder is removed once the take is handed off, so its mere presence
 * means "not finished yet".
 *
 * Everything here is pure or takes its filesystem through a small seam, so
 * the decision logic is unit-testable without Electron/Obsidian.
 */
import * as nodePath from "path";
import type { RecordingFormat } from "../transcribe/sidecar";

export const SESSION_MANIFEST = "session.json";
export const SESSION_RESULT = "result.json";
export const SESSION_TRANSCRIBED = "transcribed.json";
export const SESSION_FAILED = "failed.json";
/** The user was told about an orphaned (unadoptable) folder. */
export const SESSION_NOTIFIED = "notified.json";
/** Helper's commit point between mixing and deleting raw inputs. */
export const SESSION_MIX_COMPLETE = "mix-complete.json";
/** Raw per-stream PCM temps; must match AudioMixer.workDir*StreamName. */
export const SESSION_STREAMS = ["system.wav", "mic.wav"] as const;

export interface SessionManifest {
	version: 1;
	/** Absolute vault base path: sessions of another vault are left alone. */
	vaultBasePath: string;
	/** Vault-relative path the recording is written to on stop. */
	recordingPath: string;
	/** Vault-relative path of the owning meeting note. */
	notePath: string | null;
	eventId: string | null;
	format: RecordingFormat;
	split: boolean;
	/** Epoch ms the recording started. */
	startedAt: number;
	/**
	 * Epoch ms the machine booted when the recording started. A pid from a
	 * previous boot can't be our helper, however alive that pid looks now.
	 */
	bootEpochMs: number;
	/** The helper's pid, recorded right after spawn (null until then). */
	helperPid: number | null;
}

export interface SessionResult {
	status: "stopped";
	/** Absolute path of the finished recording. */
	file: string;
	duration?: number;
	reason?: string;
}

/** Durable root for session folders (Application Support survives reboots). */
export function sessionWorkRoot(homeDir: string): string {
	return nodePath.join(
		homeDir,
		"Library",
		"Application Support",
		"Meeting Copilot",
		"in-progress"
	);
}

/** A unique, sortable session folder name. */
export function newSessionId(now: number, random: () => number = Math.random): string {
	return `${now}-${Math.floor(random() * 0xffffff)
		.toString(16)
		.padStart(6, "0")}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseSessionManifest(raw: string): SessionManifest | null {
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(v) || v.version !== 1) return null;
	if (typeof v.vaultBasePath !== "string" || !v.vaultBasePath) return null;
	if (typeof v.recordingPath !== "string" || !v.recordingPath) return null;
	if (v.format !== "wav" && v.format !== "m4a") return null;
	const num = (x: unknown): number | null =>
		typeof x === "number" && Number.isFinite(x) ? x : null;
	return {
		version: 1,
		vaultBasePath: v.vaultBasePath,
		recordingPath: v.recordingPath,
		notePath: typeof v.notePath === "string" && v.notePath ? v.notePath : null,
		eventId: typeof v.eventId === "string" && v.eventId ? v.eventId : null,
		format: v.format,
		split: v.split === true,
		startedAt: num(v.startedAt) ?? 0,
		bootEpochMs: num(v.bootEpochMs) ?? 0,
		helperPid: num(v.helperPid),
	};
}

export function parseSessionResult(
	raw: string
): (SessionResult & { unreadable?: string[] }) | null {
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(v) || v.status !== "stopped") return null;
	if (typeof v.file !== "string" || !v.file) return null;
	return {
		status: "stopped",
		file: v.file,
		duration: typeof v.duration === "number" ? v.duration : undefined,
		reason: typeof v.reason === "string" ? v.reason : undefined,
		...(Array.isArray(v.unreadable)
			? { unreadable: v.unreadable.filter((x): x is string => typeof x === "string") }
			: {}),
	};
}

/** What `ps` reports about a live pid (see {@link parsePsLine}). */
export interface ProcessInfo {
	/** Process start, epoch ms (1 s resolution). */
	startedAtMs: number;
	/** Full command line (executable + args). */
	command: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Parses one `LC_ALL=C TZ=UTC ps -p <pid> -o lstart= -o command=` line: a
 * fixed `Tue Dec 15 08:35:50 2026` start time **in UTC** (the caller forces
 * TZ=UTC so a DST change or zone difference can't skew it), then the
 * command line.
 */
export function parsePsLine(line: string): ProcessInfo | null {
	const m = /^\s*\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})\s+(.+?)\s*$/.exec(line);
	if (!m) return null;
	const month = MONTHS.indexOf(m[1] ?? "");
	if (month < 0) return null;
	const startedAtMs = Date.UTC(
		Number(m[6]),
		month,
		Number(m[2]),
		Number(m[3]),
		Number(m[4]),
		Number(m[5])
	);
	return Number.isFinite(startedAtMs) ? { startedAtMs, command: m[7] ?? "" } : null;
}

/**
 * Whether an executable path (or `ps -o comm=` value) is our recorder helper
 * (the shipped `system-recorder`, or a dev build's `SystemRecorder`).
 */
export function isRecorderHelperCommand(comm: string): boolean {
	const base = comm.trim().split("/").pop() ?? "";
	return base === "system-recorder" || base === "SystemRecorder";
}

/**
 * The helper subcommand of a command line: the known subcommand token that
 * immediately follows the helper executable (the first path, possibly with
 * spaces, ending in our helper's name). Null when the command isn't our
 * helper running a known subcommand.
 */
export function helperSubcommand(command: string): string | null {
	const m = /(?:^|\/)(?:system-recorder|SystemRecorder) (start|recover|transcribe|list-devices)(?= |$)/.exec(
		command
	);
	return m ? (m[1] ?? null) : null;
}

/**
 * Whether a live process is *this session's* helper run — not just any
 * process that happens to hold the pid. A pid can be reused (by an unrelated
 * process, this instance's own live helper, or a `transcribe` run), so all of
 * these must hold: the executable is our helper, its subcommand token is
 * exactly `subcommand`, `--work-dir` is exactly this session's folder, and
 * (when `expectedStartMs` is given) the process started around then.
 */
export function isSessionHelperProcess(
	info: ProcessInfo,
	expect: { dir: string; subcommand: "start" | "recover"; expectedStartMs?: number },
	startToleranceMs = 120_000
): boolean {
	if (helperSubcommand(info.command) !== expect.subcommand) return false;
	// `--work-dir <dir>` as a whole argument (not a prefix of a longer path).
	const flag = ` --work-dir ${expect.dir}`;
	const fi = info.command.indexOf(flag);
	if (fi < 0) return false;
	const after = info.command.charAt(fi + flag.length);
	if (after !== "" && after !== " ") return false;
	if (
		expect.expectedStartMs !== undefined &&
		Math.abs(info.startedAtMs - expect.expectedStartMs) > startToleranceMs
	) {
		return false;
	}
	return true;
}

/**
 * `ps` result for one pid: its info, `null` when the process does not exist,
 * or `"unknown"` when inspection itself failed (timeout, ps unavailable) —
 * which must never be mistaken for "dead".
 */
export type InspectResult = ProcessInfo | null | "unknown";

/**
 * Whether the session's own `start` helper is still running: `true`,
 * `false`, or `"unknown"` when its pid exists but couldn't be inspected
 * (then recovery must wait — never touch raw streams a live helper may still
 * be writing — and never signal the pid). "Alive but not our helper" is
 * dead: see {@link isSessionHelperProcess}. No boot-epoch shortcut: the ps
 * identity check (executable + subcommand + work dir + start time) is
 * stricter, and an epoch drift could make a live helper look dead.
 */
export function isHelperAlive(
	manifest: Pick<SessionManifest, "helperPid" | "startedAt">,
	dir: string,
	inspect: (pid: number) => InspectResult
): boolean | "unknown" {
	const pid = manifest.helperPid;
	if (!pid || pid <= 1) return false;
	const info = inspect(pid);
	if (info === "unknown") return "unknown";
	if (!info) return false;
	return isSessionHelperProcess(info, {
		dir,
		subcommand: "start",
		expectedStartMs: manifest.startedAt || undefined,
	});
}

// MARK: - Session planning

/**
 * `failed.json`: the session needs the user, or a later retry. `transient`
 * failures (helper not provisionable offline, timeout, note not indexed /
 * not found yet, move into the vault failed) are retried on later loads and
 * by the "Retry interrupted recordings" command; permanent ones (nothing
 * mixable, partial recovery) are kept for the user.
 */
export interface SessionFailure {
	at: number;
	message: string;
	transient: boolean;
	/** The user was told about this folder (notify once). */
	notified: boolean;
}

export type SessionAction =
	/** Not ours to touch, or nothing to do now. Silent. */
	| { kind: "skip"; reason: "foreign-vault" | "invalid" | "failed" }
	/**
	 * A folder that holds audio but no plugin will ever adopt (unreadable
	 * manifest, or its vault no longer exists): tell the user once.
	 */
	| { kind: "notify-orphan"; reason: "invalid" | "vault-gone"; vault?: string }
	/** Helper still running (finalizing after a quit): look again later. */
	| { kind: "wait"; signal: boolean }
	/** Finished take at `resultFile` (absolute): link + transcribe, then remove. */
	| { kind: "adopt"; resultFile: string; unreadable: string[] }
	/** Dead helper left raw streams: repair + `recover`, then adopt. */
	| { kind: "recover" }
	/**
	 * Dead helper left a finished mix it never moved into the vault.
	 * `unreadable`: raw streams a partial recovery kept for the user.
	 */
	| { kind: "move-mix"; mixFile: string; unreadable: string[] }
	/**
	 * Transcribed, but a partial recovery left unreadable raw streams: keep
	 * those for the user (never re-transcribe, never delete them).
	 */
	| { kind: "keep-partial"; unreadable: string[] }
	/** Can't proceed without the user (kept + notified). */
	| { kind: "fail"; message: string; transient: boolean }
	/** Fully handled already, or nothing salvageable: remove. */
	| { kind: "discard"; reason: "done" | "empty" };

export interface SessionSnapshot {
	manifest: SessionManifest | null;
	result: (SessionResult & { unreadable?: string[] }) | null;
	/** Total bytes in the raw stream temps (0 = none or header-only). */
	rawStreamBytes: number;
	/** An unmoved mix (`recording.<ext>` / `recovered.<ext>`) left in the folder. */
	mixFile: string | null;
	/** A parseable `mix-complete.json` exists. */
	mixCompleteMarker: boolean;
	/** The mix it names, when that file still exists in the folder. */
	completedMix: string | null;
	/**
	 * Unreadable raw streams named by the mix-complete marker (partial
	 * recovery) — kept even after the mix itself was moved away.
	 */
	completedUnreadable: string[];
	/**
	 * Lazy liveness of the session's helper (spawns `ps`), so only sessions
	 * that actually need it pay for it.
	 */
	helperAlive: () => boolean | "unknown";
	/** Whether the finished file named by `result` still exists. */
	resultFileExists: boolean;
	/** Whether `manifest.recordingPath` exists in the vault. */
	recordingExists: boolean;
	/** The take was linked and its fresh transcription settled. */
	transcribed: boolean;
	failure: SessionFailure | null;
	/** Whether the manifest's vault folder still exists. */
	vaultExists: boolean;
	/** The user was already told about this (orphaned) folder. */
	notified: boolean;
}

/** A WAV header alone is well under this; anything more holds audio. */
const MIN_AUDIO_BYTES = 4096 + 1024;

/** Whether the folder holds any audio worth telling the user about. */
function holdsAudio(snap: SessionSnapshot): boolean {
	return snap.rawStreamBytes > MIN_AUDIO_BYTES || !!snap.mixFile || !!snap.completedMix;
}

function union(a: string[] = [], b: string[] = []): string[] {
	return [...new Set([...a, ...b])];
}

/**
 * Decides what to do with one session folder. Cheap checks first; the
 * helper's liveness (a `ps` call) only when the decision depends on it.
 * `retryTransient`: false within a load once a transient failure was just
 * recorded (so the scan doesn't spin on it).
 */
export function planSessionAction(
	snap: SessionSnapshot,
	vaultBasePath: string,
	opts: { retryTransient: boolean } = { retryTransient: true }
): SessionAction {
	const m = snap.manifest;
	// An unreadable manifest can't say which vault owns the folder, and the
	// folder may hold the only copy of a meeting: never delete it on our own,
	// but tell the user once.
	if (!m) {
		return holdsAudio(snap) && !snap.notified
			? { kind: "notify-orphan", reason: "invalid" }
			: { kind: "skip", reason: "invalid" };
	}
	if (nodePath.resolve(m.vaultBasePath) !== nodePath.resolve(vaultBasePath)) {
		// Another vault's plugin owns it — unless that vault is gone, in which
		// case nobody ever will: tell the user once (never delete silently).
		if (!snap.vaultExists && holdsAudio(snap) && !snap.notified) {
			return { kind: "notify-orphan", reason: "vault-gone", vault: m.vaultBasePath };
		}
		return { kind: "skip", reason: "foreign-vault" };
	}
	if (snap.failure && !(snap.failure.transient && opts.retryTransient)) {
		return { kind: "skip", reason: "failed" };
	}
	const unreadable = union(snap.result?.unreadable, snap.completedUnreadable);
	if (snap.transcribed) {
		return unreadable.length
			? { kind: "keep-partial", unreadable }
			: { kind: "discard", reason: "done" };
	}
	if (snap.result && snap.resultFileExists) {
		return { kind: "adopt", resultFile: snap.result.file, unreadable };
	}
	// The take already reached its (reserved, session-unique) vault path —
	// moves land there atomically, so it is complete — but the result marker
	// didn't follow: adopt it rather than re-mix leftovers.
	if (snap.recordingExists) {
		return {
			kind: "adopt",
			resultFile: nodePath.join(m.vaultBasePath, m.recordingPath),
			unreadable,
		};
	}
	const alive = snap.helperAlive();
	// A verified live helper may be asked to finish; an uninspectable one is
	// only waited on.
	if (alive === true) return { kind: "wait", signal: true };
	if (alive === "unknown") return { kind: "wait", signal: false };
	// A completed mix wins over leftover raw bytes: those may be half-deleted
	// inputs (or a partial recovery's unreadable stream), and re-mixing them
	// would replace a finished take with a worse one.
	if (snap.completedMix) {
		return { kind: "move-mix", mixFile: snap.completedMix, unreadable: snap.completedUnreadable };
	}
	if (snap.mixCompleteMarker) {
		// The mix was finished (inputs may be partly deleted) but is neither in
		// the folder nor at its vault path: don't rebuild from leftovers.
		return {
			kind: "fail",
			message: "the finished recording is missing from its expected location",
			transient: false,
		};
	}
	if (snap.rawStreamBytes > MIN_AUDIO_BYTES) return { kind: "recover" };
	if (snap.mixFile) return { kind: "move-mix", mixFile: snap.mixFile, unreadable: [] };
	return { kind: "discard", reason: "empty" };
}

/**
 * Whether a `recover` failure is worth retrying later (helper missing or
 * outdated, spawn/timeout trouble, a move into the vault that failed) rather
 * than a property of the audio itself.
 */
export function isTransientRecoverFailure(status: { message?: string; code?: string }): boolean {
	if (status.code === "busy") return true;
	const msg = status.message ?? "";
	if (/^Usage:/m.test(msg)) return true; // helper too old for `recover`
	if (/timed out|ENOENT|EACCES|spawn|could not move it into the vault|exited with code/i.test(msg)) {
		return true;
	}
	return false;
}

/**
 * Vault-relative form of an absolute path inside the vault, or null when it
 * lies outside it.
 */
export function vaultRelative(vaultBasePath: string, absolute: string): string | null {
	const rel = nodePath.relative(nodePath.resolve(vaultBasePath), nodePath.resolve(absolute));
	if (!rel || rel.startsWith("..") || nodePath.isAbsolute(rel)) return null;
	return rel.split(nodePath.sep).join("/");
}

// MARK: - WAV header repair

export interface WavPatch {
	riffSize: number;
	dataSizeOffset: number;
	dataSize: number;
}

/**
 * Computes the header fix for a WAV whose writer was killed before closing it:
 * the RIFF and `data` chunk sizes are then stale (often 0), so a reader would
 * see an empty or truncated file even though every captured frame is on disk.
 * Walks the chunk list to the `data` chunk and sizes it to the bytes actually
 * present, rounded down to whole frames (`blockAlign` from `fmt `). Returns
 * null when the header isn't a parseable RIFF/WAVE or has no `data` chunk.
 * Pure: `header` is the file's first bytes (enough to reach `data`).
 */
export function computeWavPatch(header: Uint8Array, fileSize: number): WavPatch | null {
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	const tag = (off: number): string =>
		String.fromCharCode(
			header[off] ?? 0,
			header[off + 1] ?? 0,
			header[off + 2] ?? 0,
			header[off + 3] ?? 0
		);
	if (header.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
	let blockAlign = 2;
	let off = 12;
	while (off + 8 <= header.byteLength) {
		const id = tag(off);
		const size = view.getUint32(off + 4, true);
		if (id === "fmt " && off + 8 + 14 <= header.byteLength) {
			const ba = view.getUint16(off + 8 + 12, true);
			if (ba > 0) blockAlign = ba;
		}
		if (id === "data") {
			const dataStart = off + 8;
			if (dataStart > fileSize) return null;
			let dataSize = fileSize - dataStart;
			dataSize -= dataSize % blockAlign;
			dataSize = Math.min(dataSize, 0xffffffff - dataStart);
			// Re-round after the clamp so the size stays whole frames.
			dataSize -= dataSize % blockAlign;
			return {
				riffSize: Math.min(dataStart - 8 + dataSize, 0xffffffff),
				dataSizeOffset: off + 4,
				dataSize,
			};
		}
		// Chunks are word-aligned: odd sizes carry one pad byte.
		off += 8 + size + (size % 2);
	}
	return null;
}

/** Minimal fs seam for {@link repairWavFile}. */
export interface WavRepairFs {
	size(path: string): number;
	readHead(path: string, bytes: number): Uint8Array;
	writeAt(path: string, position: number, data: Uint8Array): void;
}

/**
 * Patches a killed writer's WAV header in place so its audio is readable.
 * Returns false (file untouched) when the header can't be understood.
 */
export function repairWavFile(path: string, fs: WavRepairFs): boolean {
	const size = fs.size(path);
	const head = fs.readHead(path, Math.min(size, 65536));
	const patch = computeWavPatch(head, size);
	if (!patch) return false;
	const u32 = (n: number): Uint8Array => {
		const b = new Uint8Array(4);
		new DataView(b.buffer).setUint32(0, n, true);
		return b;
	};
	fs.writeAt(path, 4, u32(patch.riffSize));
	fs.writeAt(path, patch.dataSizeOffset, u32(patch.dataSize));
	return true;
}
