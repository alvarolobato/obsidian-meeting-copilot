/**
 * Filesystem side of the durable in-progress session folders (see
 * `inProgress.ts` for the model). Synchronous node `fs` on purpose: the
 * writes are tiny, and the manifest must be on disk before the helper spawns
 * and the pid right after, with no await window for a crash to slip into.
 */
import * as fs from "fs";
import * as nodePath from "path";
import { execFileSync } from "child_process";
import {
	SESSION_FAILED,
	SESSION_MANIFEST,
	SESSION_MIX_COMPLETE,
	SESSION_NOTIFIED,
	SESSION_RESULT,
	SESSION_STREAMS,
	SESSION_TRANSCRIBED,
	isHelperAlive,
	parsePsLine,
	parseSessionManifest,
	parseSessionResult,
	repairWavFile,
	type InspectResult,
	type SessionFailure,
	type SessionManifest,
	type SessionResult,
	type SessionSnapshot,
} from "./inProgress";

/**
 * `ps` for one pid (C locale so `lstart` month names parse). `null` only when
 * the process verifiably doesn't exist; any other failure (timeout, ps
 * missing, unparseable output) is `"unknown"`.
 */
export function inspectProcess(pid: number): InspectResult {
	let out: string;
	try {
		out = execFileSync("ps", ["-p", String(pid), "-o", "lstart=", "-o", "command="], {
			encoding: "utf8",
			timeout: 2000,
			// C locale so month names parse; UTC so DST/zone can't skew it.
			env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
		});
	} catch (e) {
		// ps exits 1 with no output for a pid that doesn't exist; confirm with
		// kill(0) so a ps failure for a live pid stays "unknown".
		const status = (e as { status?: number }).status;
		if (status === 1 && !pidExists(pid)) return null;
		return pidExists(pid) ? "unknown" : null;
	}
	const line = out.split("\n").find((l) => l.trim());
	if (!line) return pidExists(pid) ? "unknown" : null;
	return parsePsLine(line) ?? "unknown";
}

function pidExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

export class InProgressSessions {
	constructor(
		readonly root: string,
		private readonly inspect: (pid: number) => InspectResult = inspectProcess
	) {}

	/** Creates the session folder and writes its manifest. Returns the folder. */
	create(sessionId: string, manifest: SessionManifest): string {
		const dir = nodePath.join(this.root, sessionId);
		fs.mkdirSync(dir, { recursive: true });
		this.writeManifest(dir, manifest);
		return dir;
	}

	writeManifest(dir: string, manifest: SessionManifest): void {
		writeJsonAtomic(nodePath.join(dir, SESSION_MANIFEST), manifest);
	}

	readManifest(dir: string): SessionManifest | null {
		return readJson(nodePath.join(dir, SESSION_MANIFEST), parseSessionManifest);
	}

	/** Records the helper pid right after spawn (best effort). */
	setHelperPid(dir: string, pid: number): void {
		this.updateManifest(dir, (m) => ({ ...m, helperPid: pid }));
	}

	/** Rewrites the manifest through `fn` (best effort; false when unreadable). */
	updateManifest(dir: string, fn: (m: SessionManifest) => SessionManifest): boolean {
		const m = this.readManifest(dir);
		if (!m) return false;
		try {
			this.writeManifest(dir, fn(m));
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Vault paths (without extension) that live or unfinished sessions of this
	 * vault will write to, except `exceptDir`'s own. A recording keeps its
	 * output in its session folder until stop, so the vault alone can't show
	 * the path is taken; new recordings and recoveries must avoid these.
	 */
	reservedStems(vaultBasePath: string, exceptDir?: string): Set<string> {
		const out = new Set<string>();
		for (const dir of this.list()) {
			if (dir === exceptDir) continue;
			const m = this.readManifest(dir);
			if (!m || nodePath.resolve(m.vaultBasePath) !== nodePath.resolve(vaultBasePath)) continue;
			out.add(m.recordingPath.replace(/\.(wav|m4a)$/i, ""));
		}
		return out;
	}

	/** Session folders under the root (empty when the root doesn't exist). */
	list(): string[] {
		try {
			return fs
				.readdirSync(this.root, { withFileTypes: true })
				.filter((d) => d.isDirectory())
				.map((d) => nodePath.join(this.root, d.name))
				.sort();
		} catch {
			return [];
		}
	}

	snapshot(dir: string): SessionSnapshot {
		const manifest = this.readManifest(dir);
		const result = readJson(nodePath.join(dir, SESSION_RESULT), parseSessionResult);
		let rawStreamBytes = 0;
		for (const name of SESSION_STREAMS) {
			try {
				rawStreamBytes += fs.statSync(nodePath.join(dir, name)).size;
			} catch {
				/* stream never opened */
			}
		}
		let mixFile: string | null = null;
		const formats = manifest ? [manifest.format] : ["m4a", "wav"];
		for (const fmt of formats) {
			for (const stem of ["recording", "recovered"]) {
				const mix = nodePath.join(dir, `${stem}.${fmt}`);
				if (fs.existsSync(mix)) mixFile = mix;
			}
		}
		let completedMix: string | null = null;
		let completedUnreadable: string[] = [];
		const marker = readMixComplete(dir);
		if (marker) {
			completedUnreadable = marker.unreadable;
			const p = nodePath.join(dir, marker.mix);
			if (fs.existsSync(p)) completedMix = p;
		}
		let helperAliveMemo: boolean | "unknown" | undefined;
		return {
			manifest,
			result,
			rawStreamBytes,
			mixFile,
			mixCompleteMarker: marker !== null,
			completedMix,
			completedUnreadable,
			helperAlive: () => {
				if (helperAliveMemo === undefined) {
					helperAliveMemo = manifest ? isHelperAlive(manifest, dir, this.inspect) : false;
				}
				return helperAliveMemo;
			},
			resultFileExists: result ? fs.existsSync(result.file) : false,
			recordingExists: manifest
				? fs.existsSync(nodePath.join(manifest.vaultBasePath, manifest.recordingPath))
				: false,
			transcribed: fs.existsSync(nodePath.join(dir, SESSION_TRANSCRIBED)),
			failure: this.readFailure(dir),
			vaultExists: manifest ? fs.existsSync(manifest.vaultBasePath) : false,
			notified: fs.existsSync(nodePath.join(dir, SESSION_NOTIFIED)),
		};
	}

	// MARK: markers

	/** Records where a finished take lives (as the helper's own result.json does). */
	writeResult(dir: string, result: SessionResult & { unreadable?: string[] }): void {
		writeJsonAtomic(nodePath.join(dir, SESSION_RESULT), result);
	}

	/** The take was linked and its fresh transcription settled. */
	markTranscribed(dir: string): void {
		try {
			writeJsonAtomic(nodePath.join(dir, SESSION_TRANSCRIBED), { at: Date.now() });
		} catch {
			/* removal follows; the marker only covers a failed removal */
		}
	}

	readFailure(dir: string): SessionFailure | null {
		return readJson(nodePath.join(dir, SESSION_FAILED), (raw) => {
			try {
				const v = JSON.parse(raw) as Partial<SessionFailure>;
				return typeof v.message === "string"
					? {
							at: typeof v.at === "number" ? v.at : 0,
							message: v.message,
							transient: v.transient === true,
							notified: v.notified === true,
						}
					: null;
			} catch {
				return null;
			}
		});
	}

	/** Keeps the folder for the user / a later retry. */
	markFailed(dir: string, failure: Omit<SessionFailure, "at">): void {
		try {
			writeJsonAtomic(nodePath.join(dir, SESSION_FAILED), { at: Date.now(), ...failure });
		} catch {
			/* best effort */
		}
	}

	/** Forgets a failure so the next scan tries the folder again. */
	clearFailure(dir: string): void {
		try {
			fs.unlinkSync(nodePath.join(dir, SESSION_FAILED));
		} catch {
			/* none */
		}
	}

	/** Remembers that the user was told about an orphaned folder. */
	markNotified(dir: string): void {
		try {
			writeJsonAtomic(nodePath.join(dir, SESSION_NOTIFIED), { at: Date.now() });
		} catch {
			/* worst case: told again next load */
		}
	}

	/**
	 * Removes every file of a session folder except `keep` (absolute paths),
	 * e.g. the unreadable raw stream of a partial recovery.
	 */
	pruneExcept(dir: string, keep: string[]): void {
		const keepSet = new Set(keep.map((k) => nodePath.resolve(k)));
		let names: string[] = [];
		try {
			names = fs.readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const p = nodePath.join(dir, name);
			if (
				keepSet.has(nodePath.resolve(p)) ||
				name === SESSION_MANIFEST ||
				name === SESSION_FAILED ||
				name === SESSION_NOTIFIED
			) {
				continue;
			}
			try {
				fs.rmSync(p, { recursive: true, force: true });
			} catch {
				/* best effort */
			}
		}
	}

	/** Repairs the raw stream WAV headers a killed helper left unfinalized. */
	repairStreams(dir: string): void {
		for (const name of SESSION_STREAMS) {
			const p = nodePath.join(dir, name);
			if (!fs.existsSync(p)) continue;
			try {
				repairWavFile(p, nodeWavFs);
			} catch {
				/* recover reports an unreadable stream */
			}
		}
	}

	remove(dir: string): void {
		// Only ever delete inside our own root.
		const rel = nodePath.relative(this.root, dir);
		if (!rel || rel.startsWith("..") || nodePath.isAbsolute(rel)) return;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			/* retried on the next scan */
		}
	}
}

function readJson<T>(file: string, parse: (raw: string) => T | null): T | null {
	try {
		return parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

/**
 * Durable atomic JSON write: temp file, fsync, rename over the destination,
 * then fsync the folder so the rename itself survives a power loss.
 */
function writeJsonAtomic(dest: string, value: unknown): void {
	const tmp = `${dest}.tmp`;
	const fd = fs.openSync(tmp, "w");
	try {
		fs.writeSync(fd, JSON.stringify(value, null, 2));
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(tmp, dest);
	fsyncDir(nodePath.dirname(dest));
}

function fsyncDir(dir: string): void {
	try {
		const fd = fs.openSync(dir, "r");
		try {
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		/* best effort (not every fs allows fsync on a directory) */
	}
}

/**
 * The helper's `mix-complete.json`, if it parses and names a file inside the
 * folder (same rule as the helper's own check). An empty/corrupt marker is
 * treated as absent by both sides.
 */
function readMixComplete(dir: string): { mix: string; unreadable: string[] } | null {
	return readJson(nodePath.join(dir, SESSION_MIX_COMPLETE), (raw) => {
		try {
			const v = JSON.parse(raw) as { mix?: unknown; unreadable?: unknown };
			if (typeof v.mix !== "string" || !v.mix || v.mix.includes("/") || v.mix.includes("..")) {
				return null;
			}
			return {
				mix: v.mix,
				unreadable: Array.isArray(v.unreadable)
					? v.unreadable.filter((x): x is string => typeof x === "string")
					: [],
			};
		} catch {
			return null;
		}
	});
}

/**
 * Moves a file, staging a cross-volume copy at `<to>.partial` (fsynced) and
 * renaming it into place, so the destination only ever appears complete —
 * an interrupted copy can't leave a truncated take that a later scan adopts.
 * The source is removed only after the destination is in place.
 */
export function moveFileDurably(from: string, to: string): void {
	try {
		fs.renameSync(from, to);
		return;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
	}
	const staging = `${to}.partial`;
	try {
		fs.rmSync(staging, { force: true });
		fs.copyFileSync(from, staging);
		const fd = fs.openSync(staging, "r+");
		try {
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(staging, to);
		fsyncDir(nodePath.dirname(to));
	} catch (e) {
		fs.rmSync(staging, { force: true });
		throw e;
	}
	fs.unlinkSync(from);
}

const nodeWavFs = {
	size: (p: string): number => fs.statSync(p).size,
	readHead: (p: string, bytes: number): Uint8Array => {
		const fd = fs.openSync(p, "r");
		try {
			const buf = Buffer.alloc(bytes);
			const n = fs.readSync(fd, buf, 0, bytes, 0);
			return buf.subarray(0, n);
		} finally {
			fs.closeSync(fd);
		}
	},
	writeAt: (p: string, position: number, data: Uint8Array): void => {
		const fd = fs.openSync(p, "r+");
		try {
			fs.writeSync(fd, data, 0, data.length, position);
		} finally {
			fs.closeSync(fd);
		}
	},
};
