import { describe, it, expect } from "vitest";
import {
	computeWavPatch,
	isClaimLive,
	isHelperAlive,
	isSessionHelperProcess,
	parsePsLine,
	parseSessionClaim,
	type ProcessInfo,
	newSessionId,
	parseSessionManifest,
	parseSessionResult,
	planSessionAction,
	repairWavFile,
	sessionWorkRoot,
	vaultRelative,
	type SessionManifest,
	type SessionSnapshot,
} from "./inProgress";

const manifest: SessionManifest = {
	version: 1,
	vaultBasePath: "/vault",
	recordingPath: "Meetings/Recordings/2026-12-15 0800 Day 2.m4a",
	notePath: "Meetings/2026-12-15 0800 Day 2.md",
	eventId: "ev1",
	format: "m4a",
	split: true,
	startedAt: 1000,
	bootEpochMs: 500_000,
	helperPid: 4242,
};

describe("session manifest/result parsing", () => {
	it("round-trips a manifest", () => {
		expect(parseSessionManifest(JSON.stringify(manifest))).toEqual(manifest);
	});

	it("rejects garbage, wrong versions and missing essentials", () => {
		expect(parseSessionManifest("not json")).toBeNull();
		expect(parseSessionManifest("[]")).toBeNull();
		expect(parseSessionManifest(JSON.stringify({ ...manifest, version: 2 }))).toBeNull();
		expect(parseSessionManifest(JSON.stringify({ ...manifest, recordingPath: "" }))).toBeNull();
		expect(parseSessionManifest(JSON.stringify({ ...manifest, format: "mp3" }))).toBeNull();
		expect(parseSessionManifest(JSON.stringify({ ...manifest, vaultBasePath: 3 }))).toBeNull();
	});

	it("normalizes optional fields", () => {
		const m = parseSessionManifest(
			JSON.stringify({ ...manifest, notePath: "", eventId: null, helperPid: "x", split: "yes" })
		);
		expect(m).toMatchObject({ notePath: null, eventId: null, helperPid: null, split: false });
	});

	it("parses only a stopped result with a file", () => {
		expect(parseSessionResult('{"status":"stopped","file":"/v/a.m4a","duration":12}')).toEqual({
			status: "stopped",
			file: "/v/a.m4a",
			duration: 12,
			reason: undefined,
		});
		expect(parseSessionResult('{"status":"stopped","file":"/v/a.m4a","unreadable":["/w/mic.wav",3]}')?.unreadable).toEqual([
			"/w/mic.wav",
		]);
		expect(parseSessionResult('{"status":"error","file":"/v/a.m4a"}')).toBeNull();
		expect(parseSessionResult('{"status":"stopped"}')).toBeNull();
		expect(parseSessionResult("{")).toBeNull();
	});
});

describe("parsePsLine", () => {
	it("parses lstart + command", () => {
		const info = parsePsLine(
			"Tue Dec 15 08:35:50 2026     /vault/plugins/mc/system-recorder start --output /v/a.m4a --work-dir /w/s1"
		);
		expect(info?.startedAtMs).toBe(new Date(2026, 11, 15, 8, 35, 50).getTime());
		expect(info?.command).toBe("/vault/plugins/mc/system-recorder start --output /v/a.m4a --work-dir /w/s1");
	});

	it("rejects junk", () => {
		expect(parsePsLine("")).toBeNull();
		expect(parsePsLine("Tue Foo 15 08:35:50 2026 x")).toBeNull();
	});
});

describe("isSessionHelperProcess", () => {
	const start = new Date(2026, 11, 15, 8, 35, 50).getTime();
	const info = (command: string, startedAtMs = start) => ({ startedAtMs, command });
	const cmd = "/My Vault/plugins/mc/system-recorder start --output /v/a b.m4a --stop-file /t/s --split --work-dir /w/s1";

	it("accepts this session's helper (spaces in paths are fine)", () => {
		expect(isSessionHelperProcess(info(cmd), { dir: "/w/s1", subcommand: "start", expectedStartMs: start + 2000 })).toBe(true);
	});

	it("rejects another session's helper, a prefix-matching folder, or a transcribe run", () => {
		expect(isSessionHelperProcess(info(cmd), { dir: "/w/s", subcommand: "start" })).toBe(false);
		expect(isSessionHelperProcess(info(cmd), { dir: "/w/s2", subcommand: "start" })).toBe(false);
		expect(
			isSessionHelperProcess(info("/p/system-recorder transcribe --manifest /w/s1/m.json"), { dir: "/w/s1", subcommand: "start" })
		).toBe(false);
		expect(isSessionHelperProcess(info(cmd), { dir: "/w/s1", subcommand: "recover" })).toBe(false);
	});

	it("rejects an unrelated executable and a reused pid that started much later", () => {
		expect(isSessionHelperProcess(info("/bin/zsh start --work-dir /w/s1"), { dir: "/w/s1", subcommand: "start" })).toBe(false);
		expect(
			isSessionHelperProcess(info(cmd, start + 3600_000), { dir: "/w/s1", subcommand: "start", expectedStartMs: start })
		).toBe(false);
	});
});

describe("isHelperAlive", () => {
	const dir = "/w/s1";
	const live = {
		startedAtMs: 1000,
		command: "/p/system-recorder start --output /v/a.m4a --work-dir /w/s1",
	};
	const deps = (inspect: ProcessInfo | null, boot = 500_000) => ({
		inspect: () => inspect,
		currentBootEpochMs: boot,
	});

	it("is alive only when the pid is verifiably this session's helper", () => {
		expect(isHelperAlive(manifest, dir, deps(live))).toBe(true);
		expect(isHelperAlive(manifest, dir, deps(null))).toBe(false);
		expect(isHelperAlive(manifest, dir, deps({ ...live, command: "/usr/bin/vim notes" }))).toBe(false);
	});

	it("is unknown (not dead) when inspection fails", () => {
		expect(isHelperAlive(manifest, dir, { inspect: () => "unknown", currentBootEpochMs: 500_000 })).toBe("unknown");
	});

	it("is dead for a pid from a previous boot", () => {
		expect(isHelperAlive(manifest, dir, deps(live, 9_000_000))).toBe(false);
	});

	it("is dead without a usable pid", () => {
		expect(isHelperAlive({ ...manifest, helperPid: null }, dir, deps(live))).toBe(false);
		expect(isHelperAlive({ ...manifest, helperPid: 1 }, dir, deps(live))).toBe(false);
	});
});

describe("isClaimLive", () => {
	const self = { pid: 100, instanceId: "me" };
	const base = { ownerPid: 100, instanceId: "me", bootEpochMs: 500_000, claimedAt: 1, recoverPid: null };
	const deps = (over: Partial<{ inspect: (pid: number) => ProcessInfo | null | "unknown"; pidExists: (pid: number) => boolean }> = {}) => ({
		inspect: () => null,
		pidExists: () => true,
		currentBootEpochMs: 500_000,
		...over,
	});

	it("our own claim binds", () => {
		expect(isClaimLive(base, self, "/w/s1", deps())).toBe(true);
	});

	it("an unloaded predecessor in this process is stale…", () => {
		expect(isClaimLive({ ...base, instanceId: "old" }, self, "/w/s1", deps())).toBe(false);
	});

	it("…unless its recover child is verifiably still running", () => {
		const inspect = () => ({ startedAtMs: 0, command: "/p/system-recorder recover --work-dir /w/s1 --output /v/x.m4a" });
		expect(isClaimLive({ ...base, instanceId: "old", recoverPid: 55 }, self, "/w/s1", deps({ inspect }))).toBe(true);
	});

	it("an uninspectable recover child keeps the claim binding", () => {
		expect(
			isClaimLive({ ...base, instanceId: "old", recoverPid: 55 }, self, "/w/s1", deps({ inspect: () => "unknown" }))
		).toBe(true);
	});

	it("another live process binds; a dead one or an earlier boot doesn't", () => {
		expect(isClaimLive({ ...base, ownerPid: 200 }, self, "/w/s1", deps())).toBe(true);
		expect(isClaimLive({ ...base, ownerPid: 200 }, self, "/w/s1", deps({ pidExists: () => false }))).toBe(false);
		expect(isClaimLive({ ...base, ownerPid: 200, bootEpochMs: 1 }, self, "/w/s1", deps())).toBe(false);
	});

	it("parses claims", () => {
		expect(parseSessionClaim(JSON.stringify(base))).toEqual(base);
		expect(parseSessionClaim("{}")).toBeNull();
		expect(parseSessionClaim("x")).toBeNull();
	});
});

describe("planSessionAction", () => {
	const snap = (over: Partial<SessionSnapshot>): SessionSnapshot => ({
		manifest,
		result: null,
		rawStreamBytes: 0,
		mixFile: null,
		completedMix: null,
		completedUnreadable: [],
		helperAlive: false,
		resultFileExists: false,
		recordingExists: false,
		claimedElsewhere: false,
		transcribed: false,
		failure: null,
		ageMs: 0,
		...over,
	});
	const result = { status: "stopped" as const, file: "/vault/Meetings/Recordings/a.m4a" };

	it("never deletes a session with an unreadable manifest (however old); skips other vaults", () => {
		expect(planSessionAction(snap({ manifest: null }), "/vault")).toEqual({ kind: "skip", reason: "invalid" });
		expect(planSessionAction(snap({ manifest: null, ageMs: 365 * 24 * 3600_000 }), "/vault")).toEqual({
			kind: "skip",
			reason: "invalid",
		});
		expect(planSessionAction(snap({}), "/other")).toEqual({ kind: "skip", reason: "foreign-vault" });
	});

	it("leaves a folder claimed by another live instance alone", () => {
		expect(planSessionAction(snap({ claimedElsewhere: true, rawStreamBytes: 1e7 }), "/vault")).toEqual({
			kind: "skip",
			reason: "claimed",
		});
	});

	it("keeps failed/partial sessions for the user", () => {
		expect(
			planSessionAction(snap({ failure: { at: 1, message: "x" }, transcribed: true }), "/vault")
		).toEqual({ kind: "skip", reason: "failed" });
	});

	it("removes a session whose take was already transcribed (never re-transcribes)", () => {
		expect(
			planSessionAction(snap({ transcribed: true, result, resultFileExists: true }), "/vault")
		).toEqual({ kind: "discard", reason: "done" });
	});

	it("keeps a partial recovery's unreadable audio even once transcribed", () => {
		expect(
			planSessionAction(
				snap({ transcribed: true, result: { ...result, unreadable: ["/w/mic.wav"] }, resultFileExists: true }),
				"/vault"
			)
		).toEqual({ kind: "keep-partial", unreadable: ["/w/mic.wav"] });
	});

	it("moves a completed mix rather than re-mixing leftover (possibly half-deleted) inputs", () => {
		expect(
			planSessionAction(
				snap({ completedMix: "/w/recovered.m4a", completedUnreadable: ["/w/mic.wav"], rawStreamBytes: 10_000_000 }),
				"/vault"
			)
		).toEqual({ kind: "move-mix", mixFile: "/w/recovered.m4a", unreadable: ["/w/mic.wav"] });
	});

	it("adopts a finished take whose file exists, even if the helper pid looks alive", () => {
		expect(
			planSessionAction(snap({ result: { ...result, unreadable: ["/w/mic.wav"] }, resultFileExists: true, helperAlive: true }), "/vault")
		).toEqual({ kind: "adopt", resultFile: result.file, unreadable: ["/w/mic.wav"] });
	});

	it("waits while the helper is still running", () => {
		expect(planSessionAction(snap({ helperAlive: true, rawStreamBytes: 10_000_000 }), "/vault")).toEqual({
			kind: "wait",
			signal: true,
		});
	});

	it("only waits (never recovers, never signals) when the helper couldn't be inspected", () => {
		expect(planSessionAction(snap({ helperAlive: "unknown", rawStreamBytes: 10_000_000 }), "/vault")).toEqual({
			kind: "wait",
			signal: false,
		});
	});

	it("recovers raw streams a dead helper left behind", () => {
		expect(planSessionAction(snap({ rawStreamBytes: 10_000_000 }), "/vault")).toEqual({ kind: "recover" });
		expect(
			planSessionAction(snap({ result, resultFileExists: false, rawStreamBytes: 10_000_000 }), "/vault")
		).toEqual({ kind: "recover" });
	});

	it("moves an unmoved mix when the streams are gone", () => {
		expect(planSessionAction(snap({ mixFile: "/w/recording.m4a" }), "/vault")).toEqual({
			kind: "move-mix",
			mixFile: "/w/recording.m4a",
			unreadable: [],
		});
	});

	it("adopts the recording at its vault path when only the result marker is missing", () => {
		expect(planSessionAction(snap({ recordingExists: true }), "/vault")).toEqual({
			kind: "adopt",
			resultFile: "/vault/Meetings/Recordings/2026-12-15 0800 Day 2.m4a",
			unreadable: [],
		});
	});

	it("adopts an already-moved partial recovery instead of re-running recover on its kept stream", () => {
		expect(
			planSessionAction(
				snap({ recordingExists: true, rawStreamBytes: 10_000_000, completedUnreadable: ["/w/mic.wav"] }),
				"/vault"
			)
		).toEqual({
			kind: "adopt",
			resultFile: "/vault/Meetings/Recordings/2026-12-15 0800 Day 2.m4a",
			unreadable: ["/w/mic.wav"],
		});
	});

	it("discards a session with nothing salvageable (header-only streams)", () => {
		expect(planSessionAction(snap({ rawStreamBytes: 4096 }), "/vault")).toEqual({
			kind: "discard",
			reason: "empty",
		});
	});
});

describe("paths", () => {
	it("keeps sessions under Application Support, not the boot-wiped temp folder", () => {
		expect(sessionWorkRoot("/Users/me")).toBe(
			"/Users/me/Library/Application Support/Meeting Copilot/in-progress"
		);
	});

	it("makes sortable unique session ids", () => {
		expect(newSessionId(1700000000000, () => 0.5)).toBe("1700000000000-7fffff");
	});

	it("maps absolute paths into the vault", () => {
		expect(vaultRelative("/vault", "/vault/Meetings/a.m4a")).toBe("Meetings/a.m4a");
		expect(vaultRelative("/vault", "/elsewhere/a.m4a")).toBeNull();
		expect(vaultRelative("/vault", "/vault")).toBeNull();
	});
});

/** A WAV as a killed AVAudioFile writer leaves it: sizes never finalized. */
function killedWav(opts: { dataBytes: number; fllr?: number; declaredData?: number }): Uint8Array {
	const fllr = opts.fllr ?? 0;
	const headerLen = 12 + 24 + (fllr ? 8 + fllr : 0) + 8;
	const buf = new Uint8Array(headerLen + opts.dataBytes);
	const v = new DataView(buf.buffer);
	const tag = (off: number, s: string) => [...s].forEach((c, i) => (buf[off + i] = c.charCodeAt(0)));
	tag(0, "RIFF");
	v.setUint32(4, 0, true);
	tag(8, "WAVE");
	tag(12, "fmt ");
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true); // PCM
	v.setUint16(22, 1, true); // mono
	v.setUint32(24, 24000, true);
	v.setUint32(28, 48000, true);
	v.setUint16(32, 2, true); // blockAlign
	v.setUint16(34, 16, true);
	let off = 36;
	if (fllr) {
		tag(off, "FLLR");
		v.setUint32(off + 4, fllr, true);
		off += 8 + fllr;
	}
	tag(off, "data");
	v.setUint32(off + 4, opts.declaredData ?? 0, true);
	return buf;
}

describe("computeWavPatch", () => {
	it("sizes the data chunk to the bytes actually on disk", () => {
		const wav = killedWav({ dataBytes: 48000 });
		expect(computeWavPatch(wav, wav.length)).toEqual({
			riffSize: 36 + 48000,
			dataSizeOffset: 40,
			dataSize: 48000,
		});
	});

	it("walks past filler chunks (odd sizes are word-padded)", () => {
		const wav = killedWav({ dataBytes: 100, fllr: 4044 });
		const patch = computeWavPatch(wav, wav.length);
		expect(patch?.dataSizeOffset).toBe(36 + 8 + 4044 + 4);
		expect(patch?.dataSize).toBe(100);
	});

	it("drops a torn trailing half-frame", () => {
		const wav = killedWav({ dataBytes: 101 });
		expect(computeWavPatch(wav, wav.length)?.dataSize).toBe(100);
	});

	it("overrides a stale non-zero size too", () => {
		const wav = killedWav({ dataBytes: 9000, declaredData: 2000 });
		expect(computeWavPatch(wav, wav.length)?.dataSize).toBe(9000);
	});

	it("keeps whole frames after clamping a >4 GB stream", () => {
		const wav = killedWav({ dataBytes: 0 });
		const patch = computeWavPatch(wav, 2 ** 32 + 1000);
		expect(patch?.dataSize).toBe(0xffffffff - 44 - 1);
		expect((patch?.dataSize ?? 1) % 2).toBe(0);
	});

	it("returns null for non-WAV or a header without data", () => {
		expect(computeWavPatch(new Uint8Array(4), 4)).toBeNull();
		const wav = killedWav({ dataBytes: 0 });
		expect(computeWavPatch(wav.subarray(0, 36), 36)).toBeNull();
	});
});

describe("repairWavFile", () => {
	it("patches RIFF and data sizes in place", () => {
		const wav = killedWav({ dataBytes: 480 });
		const fs = {
			size: () => wav.length,
			readHead: (_p: string, n: number) => wav.slice(0, n),
			writeAt: (_p: string, pos: number, data: Uint8Array) => wav.set(data, pos),
		};
		expect(repairWavFile("/x.wav", fs)).toBe(true);
		const v = new DataView(wav.buffer);
		expect(v.getUint32(4, true)).toBe(36 + 480);
		expect(v.getUint32(40, true)).toBe(480);
	});

	it("leaves an unparseable file untouched", () => {
		const junk = new Uint8Array(64).fill(7);
		let wrote = false;
		const fs = {
			size: () => junk.length,
			readHead: () => junk,
			writeAt: () => {
				wrote = true;
			},
		};
		expect(repairWavFile("/x.wav", fs)).toBe(false);
		expect(wrote).toBe(false);
	});
});

describe("isRecorderHelperCommand", () => {
	it("matches only our helper binary", async () => {
		const { isRecorderHelperCommand } = await import("./inProgress");
		expect(isRecorderHelperCommand("/vault/plugins/meeting-copilot/system-recorder")).toBe(true);
		expect(isRecorderHelperCommand("SystemRecorder")).toBe(true);
		expect(isRecorderHelperCommand("/usr/bin/zsh")).toBe(false);
		expect(isRecorderHelperCommand("system-recorder-evil")).toBe(false);
		expect(isRecorderHelperCommand("")).toBe(false);
	});
});
