/**
 * Filesystem side of the durable in-progress session folders (see
 * `inProgress.ts` for the model). Synchronous node `fs` on purpose: the
 * writes are tiny, and the manifest must be on disk before the helper spawns
 * and the pid right after, with no await window for a crash to slip into.
 */
import * as fs from "fs";
import * as nodePath from "path";
import {
	SESSION_MANIFEST,
	SESSION_RESULT,
	SESSION_STREAMS,
	isHelperAlive,
	parseSessionManifest,
	parseSessionResult,
	repairWavFile,
	type SessionManifest,
	type SessionSnapshot,
} from "./inProgress";

export class InProgressSessions {
	constructor(readonly root: string) {}

	/** Creates the session folder and writes its manifest. Returns the folder. */
	create(sessionId: string, manifest: SessionManifest): string {
		const dir = nodePath.join(this.root, sessionId);
		fs.mkdirSync(dir, { recursive: true });
		this.writeManifest(dir, manifest);
		return dir;
	}

	writeManifest(dir: string, manifest: SessionManifest): void {
		const dest = nodePath.join(dir, SESSION_MANIFEST);
		const tmp = `${dest}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
		fs.renameSync(tmp, dest);
	}

	readManifest(dir: string): SessionManifest | null {
		try {
			return parseSessionManifest(
				fs.readFileSync(nodePath.join(dir, SESSION_MANIFEST), "utf8")
			);
		} catch {
			return null;
		}
	}

	/** Records the helper pid right after spawn (best effort). */
	setHelperPid(dir: string, pid: number): void {
		const m = this.readManifest(dir);
		if (!m) return;
		try {
			this.writeManifest(dir, { ...m, helperPid: pid });
		} catch {
			/* the boot/age checks still bound a missing pid */
		}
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

	snapshot(
		dir: string,
		deps: { kill: (pid: number, sig: 0) => void; currentBootEpochMs: number }
	): SessionSnapshot {
		const manifest = this.readManifest(dir);
		let result = null;
		try {
			result = parseSessionResult(
				fs.readFileSync(nodePath.join(dir, SESSION_RESULT), "utf8")
			);
		} catch {
			/* no result yet */
		}
		let rawStreamBytes = 0;
		for (const name of SESSION_STREAMS) {
			try {
				rawStreamBytes += fs.statSync(nodePath.join(dir, name)).size;
			} catch {
				/* stream never opened */
			}
		}
		let mixFile: string | null = null;
		if (manifest) {
			const mix = nodePath.join(dir, `recording.${manifest.format}`);
			if (fs.existsSync(mix)) mixFile = mix;
		}
		return {
			manifest,
			result,
			rawStreamBytes,
			mixFile,
			helperAlive: manifest ? isHelperAlive(manifest, deps) : false,
			resultFileExists: result ? fs.existsSync(result.file) : false,
		};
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
