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

export function parseSessionResult(raw: string): SessionResult | null {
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
	};
}

/**
 * Whether the session's helper may still be running. Conservative: an
 * unknown pid on the same boot counts as alive only while it exists. A pid
 * recorded in a previous boot is always dead (pids are reused after reboot).
 * `kill(pid, 0)` throwing EPERM means "exists, not ours" — still alive.
 */
export function isHelperAlive(
	manifest: Pick<SessionManifest, "helperPid" | "bootEpochMs">,
	deps: { kill: (pid: number, sig: 0) => void; currentBootEpochMs: number },
	bootToleranceMs = 120_000
): boolean {
	const pid = manifest.helperPid;
	if (!pid || pid <= 1) return false;
	if (
		manifest.bootEpochMs > 0 &&
		Math.abs(deps.currentBootEpochMs - manifest.bootEpochMs) > bootToleranceMs
	) {
		return false;
	}
	try {
		deps.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

/**
 * Whether a `ps -o comm=` value is our recorder helper (the shipped
 * `system-recorder`, or a dev build's `SystemRecorder`). Guards the orphan
 * nudge so a pid reused by an unrelated process is never signalled.
 */
export function isRecorderHelperCommand(comm: string): boolean {
	const base = comm.trim().split("/").pop() ?? "";
	return base === "system-recorder" || base === "SystemRecorder";
}

export type SessionAction =
	/** Not ours to touch (other vault / unreadable manifest). */
	| { kind: "skip"; reason: "foreign-vault" | "invalid" }
	/** Helper still running (finalizing after a quit): look again later. */
	| { kind: "wait" }
	/** Finished take at `resultFile`: link + transcribe, then remove. */
	| { kind: "adopt"; resultFile: string }
	/** Dead helper left raw streams: repair + `recover`, then adopt. */
	| { kind: "recover" }
	/** Dead helper left a finished mix it never moved into the vault. */
	| { kind: "move-mix"; mixFile: string }
	/** Nothing salvageable (capture never produced audio): remove. */
	| { kind: "discard" };

export interface SessionSnapshot {
	manifest: SessionManifest | null;
	result: SessionResult | null;
	/** Total bytes in the raw stream temps (0 = none or header-only). */
	rawStreamBytes: number;
	/** Name of an unmoved mix (`recording.<ext>`) left in the folder, if any. */
	mixFile: string | null;
	helperAlive: boolean;
	/** Whether the finished file named by `result` still exists. */
	resultFileExists: boolean;
}

/** A WAV header alone is well under this; anything more holds audio. */
const MIN_AUDIO_BYTES = 4096 + 1024;

export function planSessionAction(
	snap: SessionSnapshot,
	vaultBasePath: string
): SessionAction {
	const m = snap.manifest;
	if (!m) return { kind: "skip", reason: "invalid" };
	if (nodePath.resolve(m.vaultBasePath) !== nodePath.resolve(vaultBasePath)) {
		return { kind: "skip", reason: "foreign-vault" };
	}
	if (snap.result && snap.resultFileExists) {
		return { kind: "adopt", resultFile: snap.result.file };
	}
	if (snap.helperAlive) return { kind: "wait" };
	if (snap.rawStreamBytes > MIN_AUDIO_BYTES) return { kind: "recover" };
	if (snap.mixFile) return { kind: "move-mix", mixFile: snap.mixFile };
	return { kind: "discard" };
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
