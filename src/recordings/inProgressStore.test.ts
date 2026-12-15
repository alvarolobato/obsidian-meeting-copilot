import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { InProgressSessions } from "./inProgressStore";
import type { SessionManifest } from "./inProgress";

const manifest: SessionManifest = {
	version: 1,
	vaultBasePath: "/vault",
	recordingPath: "Meetings/Recordings/a.m4a",
	notePath: "Meetings/a.md",
	eventId: null,
	format: "m4a",
	split: true,
	startedAt: 1,
	bootEpochMs: 0,
	helperPid: null,
};
const deadDeps = {
	kill: () => {
		throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
	},
	currentBootEpochMs: 0,
};

describe("InProgressSessions", () => {
	let root: string;
	let store: InProgressSessions;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "mc-sessions-"));
		store = new InProgressSessions(path.join(root, "in-progress"));
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it("lists nothing when the root doesn't exist yet", () => {
		expect(store.list()).toEqual([]);
	});

	it("creates a session, records the pid, and snapshots it", () => {
		const dir = store.create("100-abc", manifest);
		store.setHelperPid(dir, 777);
		expect(store.list()).toEqual([dir]);
		const snap = store.snapshot(dir, deadDeps);
		expect(snap.manifest).toEqual({ ...manifest, helperPid: 777 });
		expect(snap).toMatchObject({ result: null, rawStreamBytes: 0, mixFile: null, helperAlive: false });
	});

	it("sees raw streams, an unmoved mix and a result", () => {
		const dir = store.create("100-abc", manifest);
		fs.writeFileSync(path.join(dir, "system.wav"), Buffer.alloc(3000));
		fs.writeFileSync(path.join(dir, "mic.wav"), Buffer.alloc(5000));
		fs.writeFileSync(path.join(dir, "recording.m4a"), "x");
		const done = path.join(root, "done.m4a");
		fs.writeFileSync(done, "x");
		fs.writeFileSync(
			path.join(dir, "result.json"),
			JSON.stringify({ status: "stopped", file: done })
		);
		const snap = store.snapshot(dir, deadDeps);
		expect(snap.rawStreamBytes).toBe(8000);
		expect(snap.mixFile).toBe(path.join(dir, "recording.m4a"));
		expect(snap.result?.file).toBe(done);
		expect(snap.resultFileExists).toBe(true);
	});

	it("removes only folders inside its root", () => {
		const dir = store.create("100-abc", manifest);
		const outside = fs.mkdtempSync(path.join(root, "outside-"));
		store.remove(outside);
		store.remove(store.root);
		expect(fs.existsSync(outside)).toBe(true);
		expect(fs.existsSync(store.root)).toBe(true);
		store.remove(dir);
		expect(fs.existsSync(dir)).toBe(false);
	});
});
