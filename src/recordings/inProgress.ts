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
export const SESSION_CLAIM = "claim.json";
export const SESSION_TRANSCRIBED = "transcribed.json";
export const SESSION_FAILED = "failed.json";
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
 * Parses one `LC_ALL=C ps -p <pid> -o lstart= -o command=` line: a fixed
 * `Tue Dec 15 08:35:50 2026` local start time, then the command line.
 */
export function parsePsLine(line: string): ProcessInfo | null {
	const m = /^\s*\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})\s+(.+?)\s*$/.exec(line);
	if (!m) return null;
	const month = MONTHS.indexOf(m[1] ?? "");
	if (month < 0) return null;
	const startedAtMs = new Date(
		Number(m[6]),
		month,
		Number(m[2]),
		Number(m[3]),
		Number(m[4]),
		Number(m[5])
	).getTime();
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
 * Whether a live process is *this session's* helper run — not just any
 * process that happens to hold the pid. A pid can be reused within one boot
 * (by an unrelated process, this instance's own live helper, or a
 * `transcribe` run), so all of these must hold: the executable is our helper,
 * the command line runs `subcommand` against this session's folder, and (when
 * `expectedStartMs` is given) the process started around then.
 */
export function isSessionHelperProcess(
	info: ProcessInfo,
	expect: { dir: string; subcommand: "start" | "recover"; expectedStartMs?: number },
	startToleranceMs = 120_000
): boolean {
	// The executable path may contain spaces, so locate the subcommand and
	// treat everything before it as the executable.
	const at = info.command.indexOf(` ${expect.subcommand} `);
	if (at < 0 || !isRecorderHelperCommand(info.command.slice(0, at))) return false;
	// `--work-dir <dir>` as a whole argument (not a prefix of a longer path).
	const flag = `--work-dir ${expect.dir}`;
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

/** Injected process inspection (`ps`), plus the current boot epoch. */
export interface ProcessDeps {
	inspect: (pid: number) => InspectResult;
	currentBootEpochMs: number;
}

/** A pid recorded in another boot is never alive (pids are reused). */
function sameBoot(bootEpochMs: number, current: number, toleranceMs = 120_000): boolean {
	return !(bootEpochMs > 0 && Math.abs(current - bootEpochMs) > toleranceMs);
}

/**
 * Whether the session's own `start` helper is still running: `true`,
 * `false`, or `"unknown"` when its pid exists but couldn't be inspected
 * (then recovery must wait — never touch raw streams a live helper may still
 * be writing — and never signal the pid). "Alive but not our helper" is
 * dead: see {@link isSessionHelperProcess}.
 */
export function isHelperAlive(
	manifest: Pick<SessionManifest, "helperPid" | "bootEpochMs" | "startedAt">,
	dir: string,
	deps: ProcessDeps
): boolean | "unknown" {
	const pid = manifest.helperPid;
	if (!pid || pid <= 1) return false;
	if (!sameBoot(manifest.bootEpochMs, deps.currentBootEpochMs)) return false;
	const info = deps.inspect(pid);
	if (info === "unknown") return "unknown";
	if (!info) return false;
	return isSessionHelperProcess(info, {
		dir,
		subcommand: "start",
		expectedStartMs: manifest.startedAt || undefined,
	});
}

// MARK: - Claims (one handler per session folder)

/**
 * `claim.json`: which plugin instance is handling (adopting/recovering) a
 * session folder. Prevents a reloaded plugin from running a second `recover`
 * (or a second adoption) on a folder an earlier instance is still on.
 */
export interface SessionClaim {
	ownerPid: number;
	instanceId: string;
	bootEpochMs: number;
	claimedAt: number;
	/** The `recover` child this claim is running, if any. */
	recoverPid: number | null;
}

export function parseSessionClaim(raw: string): SessionClaim | null {
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(v)) return null;
	if (typeof v.ownerPid !== "number" || typeof v.instanceId !== "string") return null;
	return {
		ownerPid: v.ownerPid,
		instanceId: v.instanceId,
		bootEpochMs: typeof v.bootEpochMs === "number" ? v.bootEpochMs : 0,
		claimedAt: typeof v.claimedAt === "number" ? v.claimedAt : 0,
		recoverPid: typeof v.recoverPid === "number" ? v.recoverPid : null,
	};
}

/**
 * Whether a claim still binds. Ours (same process + instance) always does.
 * Another instance in *this* process is an unloaded predecessor — stale,
 * except while the `recover` child it started is verifiably still running
 * (unload kills it; this covers a kill that didn't take). A claim from
 * another live process binds; one from a dead process or earlier boot
 * doesn't.
 */
export function isClaimLive(
	claim: SessionClaim,
	self: { pid: number; instanceId: string },
	dir: string,
	deps: ProcessDeps & { pidExists: (pid: number) => boolean }
): boolean {
	if (claim.ownerPid === self.pid && claim.instanceId === self.instanceId) return true;
	if (!sameBoot(claim.bootEpochMs, deps.currentBootEpochMs)) return false;
	if (claim.recoverPid) {
		const info = deps.inspect(claim.recoverPid);
		// Can't tell: assume it still runs rather than start a second recover.
		if (info === "unknown") return true;
		if (info && isSessionHelperProcess(info, { dir, subcommand: "recover" })) return true;
	}
	if (claim.ownerPid === self.pid) return false;
	return deps.pidExists(claim.ownerPid);
}

// MARK: - Session planning

/** `failed.json`: recovery failed or was partial; kept for the user. */
export interface SessionFailure {
	at: number;
	message: string;
}

export type SessionAction =
	/** Not ours to touch, or nothing to do yet. Silent. */
	| { kind: "skip"; reason: "foreign-vault" | "invalid" | "claimed" | "failed" }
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
	/** Fully handled already, or nothing salvageable: remove. */
	| { kind: "discard"; reason: "done" | "empty" };

export interface SessionSnapshot {
	manifest: SessionManifest | null;
	result: (SessionResult & { unreadable?: string[] }) | null;
	/** Total bytes in the raw stream temps (0 = none or header-only). */
	rawStreamBytes: number;
	/** An unmoved mix (`recording.<ext>` / `recovered.<ext>`) left in the folder. */
	mixFile: string | null;
	/**
	 * The mix named by the helper's `mix-complete.json` (finished mix +
	 * sidecars; raw inputs may be partly deleted), when it still exists.
	 */
	completedMix: string | null;
	/**
	 * Unreadable raw streams named by the mix-complete marker (partial
	 * recovery) — kept even after the mix itself was moved away.
	 */
	completedUnreadable: string[];
	/** See {@link isHelperAlive}; "unknown" defers recovery without signalling. */
	helperAlive: boolean | "unknown";
	/** Whether the finished file named by `result` still exists. */
	resultFileExists: boolean;
	/** Whether `manifest.recordingPath` exists in the vault. */
	recordingExists: boolean;
	/** A binding claim by another plugin instance. */
	claimedElsewhere: boolean;
	/** The take was linked and its fresh transcription settled. */
	transcribed: boolean;
	failure: SessionFailure | null;
	/** Age of the session folder (ms). */
	ageMs: number;
}

/** A WAV header alone is well under this; anything more holds audio. */
const MIN_AUDIO_BYTES = 4096 + 1024;

export function planSessionAction(
	snap: SessionSnapshot,
	vaultBasePath: string
): SessionAction {
	const m = snap.manifest;
	// An unreadable manifest can't say which vault owns the folder, and the
	// folder may hold the only copy of a meeting: never delete it on our own.
	if (!m) return { kind: "skip", reason: "invalid" };
	if (nodePath.resolve(m.vaultBasePath) !== nodePath.resolve(vaultBasePath)) {
		// Another vault's plugin owns it; leave it alone silently.
		return { kind: "skip", reason: "foreign-vault" };
	}
	if (snap.claimedElsewhere) return { kind: "skip", reason: "claimed" };
	// Failed/partial recoveries are kept for the user (notified once).
	if (snap.failure) return { kind: "skip", reason: "failed" };
	if (snap.transcribed) {
		const unreadable = snap.result?.unreadable ?? [];
		return unreadable.length
			? { kind: "keep-partial", unreadable }
			: { kind: "discard", reason: "done" };
	}
	if (snap.result && snap.resultFileExists) {
		return {
			kind: "adopt",
			resultFile: snap.result.file,
			unreadable: snap.result.unreadable ?? [],
		};
	}
	// A verified live helper may be asked to finish; an uninspectable one is
	// only waited on.
	if (snap.helperAlive === true) return { kind: "wait", signal: true };
	if (snap.helperAlive === "unknown") return { kind: "wait", signal: false };
	// The take already reached its (reserved, session-unique) vault path but
	// the result marker didn't follow (interrupted right after the move):
	// adopt it rather than re-mix leftovers — a partial recovery's unreadable
	// stream would otherwise send it back to a recover that refuses to run.
	if (snap.recordingExists) {
		return {
			kind: "adopt",
			resultFile: nodePath.join(m.vaultBasePath, m.recordingPath),
			unreadable: snap.completedUnreadable,
		};
	}
	// A completed mix wins over leftover raw bytes: those may be half-deleted
	// inputs (or a partial recovery's unreadable stream), and re-mixing them
	// would replace a finished take with a worse one.
	if (snap.completedMix) {
		return { kind: "move-mix", mixFile: snap.completedMix, unreadable: snap.completedUnreadable };
	}
	if (snap.rawStreamBytes > MIN_AUDIO_BYTES) return { kind: "recover" };
	if (snap.mixFile) return { kind: "move-mix", mixFile: snap.mixFile, unreadable: [] };
	return { kind: "discard", reason: "empty" };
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
