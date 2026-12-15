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


describe("InProgressSessions", () => {
	let root: string;
	let store: InProgressSessions;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "mc-sessions-"));
		// No live processes: nothing is "alive" unless a test says so.
		store = new InProgressSessions(path.join(root, "in-progress"), () => null);
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it("lists nothing when the root doesn't exist yet", () => {
		expect(store.list()).toEqual([]);
	});

	it("creates a session, records the pid, and snapshots it", () => {
		const dir = store.create("100-abc", manifest);
		store.setHelperPid(dir, 777);
		expect(store.list()).toEqual([dir]);
		const snap = store.snapshot(dir);
		expect(snap.manifest).toEqual({ ...manifest, helperPid: 777 });
		expect(snap).toMatchObject({ result: null, rawStreamBytes: 0, mixFile: null });
		expect(snap.helperAlive()).toBe(false);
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
		const snap = store.snapshot(dir);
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

	it("tracks transcribed/failed markers and prunes all but kept files", () => {
		const dir = store.create("100-abc", manifest);
		fs.writeFileSync(path.join(dir, "mic.wav"), Buffer.alloc(9000));
		fs.writeFileSync(path.join(dir, "system.wav"), Buffer.alloc(9000));
		store.markTranscribed(dir);
		expect(store.snapshot(dir).transcribed).toBe(true);
		store.markFailed(dir, { message: "partial recovery", transient: false, notified: true });
		store.pruneExcept(dir, [path.join(dir, "mic.wav")]);
		expect(fs.readdirSync(dir).sort()).toEqual(["failed.json", "mic.wav", "session.json"]);
		expect(store.snapshot(dir).failure).toMatchObject({ message: "partial recovery", transient: false, notified: true });
		store.clearFailure(dir);
		expect(store.snapshot(dir).failure).toBeNull();
	});

	it("reads the helper's mix-complete marker (only for a mix inside the folder)", () => {
		const dir = store.create("100-abc", manifest);
		fs.writeFileSync(path.join(dir, "mix-complete.json"), JSON.stringify({ mix: "recovered.m4a" }));
		expect(store.snapshot(dir).completedMix).toBeNull(); // mix not there
		fs.writeFileSync(path.join(dir, "recovered.m4a"), "x");
		expect(store.snapshot(dir).completedMix).toBe(path.join(dir, "recovered.m4a"));
		fs.writeFileSync(
			path.join(dir, "mix-complete.json"),
			JSON.stringify({ mix: "recovered.m4a", unreadable: [path.join(dir, "mic.wav")] })
		);
		expect(store.snapshot(dir).completedUnreadable).toEqual([path.join(dir, "mic.wav")]);
		fs.rmSync(path.join(dir, "recovered.m4a"));
		// Mix already moved away: the unreadable list survives.
		expect(store.snapshot(dir).completedMix).toBeNull();
		expect(store.snapshot(dir).completedUnreadable).toEqual([path.join(dir, "mic.wav")]);
		fs.writeFileSync(path.join(dir, "mix-complete.json"), JSON.stringify({ mix: "../escape.m4a" }));
		expect(store.snapshot(dir).completedMix).toBeNull();
	});

	it("reserves the output stems of this vault's other sessions", () => {
		const a = store.create("100-a", { ...manifest, recordingPath: "Meetings/Recordings/a.m4a" });
		store.create("100-b", { ...manifest, recordingPath: "Meetings/Recordings/b.wav" });
		store.create("100-c", { ...manifest, vaultBasePath: "/other", recordingPath: "Meetings/Recordings/c.m4a" });
		expect([...store.reservedStems("/vault")].sort()).toEqual(["Meetings/Recordings/a", "Meetings/Recordings/b"]);
		expect([...store.reservedStems("/vault", a)]).toEqual(["Meetings/Recordings/b"]);
	});

	it("updates the manifest (note renamed mid-recording)", () => {
		const dir = store.create("100-abc", manifest);
		store.updateManifest(dir, (m) => (m.notePath === "Meetings/a.md" ? { ...m, notePath: "Meetings/b.md" } : m));
		expect(store.readManifest(dir)?.notePath).toBe("Meetings/b.md");
	});

	it("sees the recording at its vault path", () => {
		const vault = path.join(root, "vault");
		fs.mkdirSync(path.join(vault, "Meetings/Recordings"), { recursive: true });
		fs.writeFileSync(path.join(vault, "Meetings/Recordings/a.m4a"), "x");
		const dir = store.create("100-abc", { ...manifest, vaultBasePath: vault });
		expect(store.snapshot(dir).recordingExists).toBe(true);
	});

	it("notified marker and vault existence", () => {
		const dir = store.create("100-abc", { ...manifest, vaultBasePath: path.join(root, "gone") });
		expect(store.snapshot(dir)).toMatchObject({ vaultExists: false, notified: false });
		store.markNotified(dir);
		expect(store.snapshot(dir).notified).toBe(true);
	});

	it("an empty or corrupt mix-complete marker counts as absent", () => {
		const dir = store.create("100-abc", manifest);
		fs.writeFileSync(path.join(dir, "mix-complete.json"), "");
		expect(store.snapshot(dir).mixCompleteMarker).toBe(false);
		fs.writeFileSync(path.join(dir, "mix-complete.json"), JSON.stringify({ mix: "" }));
		expect(store.snapshot(dir).mixCompleteMarker).toBe(false);
		fs.writeFileSync(path.join(dir, "mix-complete.json"), JSON.stringify({ mix: "recording.m4a" }));
		expect(store.snapshot(dir).mixCompleteMarker).toBe(true);
	});
});

describe("moveFileDurably", () => {
	it("moves a file (same volume: rename)", async () => {
		const { moveFileDurably } = await import("./inProgressStore");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-move-"));
		try {
			fs.writeFileSync(path.join(dir, "a"), "data");
			moveFileDurably(path.join(dir, "a"), path.join(dir, "b"));
			expect(fs.readFileSync(path.join(dir, "b"), "utf8")).toBe("data");
			expect(fs.existsSync(path.join(dir, "a"))).toBe(false);
			expect(fs.existsSync(path.join(dir, "b.partial"))).toBe(false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
