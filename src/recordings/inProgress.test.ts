import { describe, it, expect } from "vitest";
import {
	computeWavPatch,
	helperSubcommand,
	isTransientRecoverFailure,
	isHelperAlive,
	isSessionHelperProcess,
	parsePsLine,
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
	it("parses lstart (UTC) + command", () => {
		const info = parsePsLine(
			"Tue Dec 15 08:35:50 2026     /vault/plugins/mc/system-recorder start --output /v/a.m4a --work-dir /w/s1"
		);
		expect(info?.startedAtMs).toBe(Date.UTC(2026, 11, 15, 8, 35, 50));
		expect(info?.command).toBe("/vault/plugins/mc/system-recorder start --output /v/a.m4a --work-dir /w/s1");
	});

	it("rejects junk", () => {
		expect(parsePsLine("")).toBeNull();
		expect(parsePsLine("Tue Foo 15 08:35:50 2026 x")).toBeNull();
	});
});

describe("helperSubcommand", () => {
	it("reads the token right after the helper executable (paths may have spaces)", () => {
		expect(helperSubcommand("/My Vault/p/system-recorder start --work-dir /w")).toBe("start");
		expect(helperSubcommand("/p/SystemRecorder recover --work-dir /w")).toBe("recover");
		expect(helperSubcommand("/p/system-recorder transcribe --manifest /w/m.json")).toBe("transcribe");
		// Subcommand words inside the vault path don't confuse it.
		expect(
			helperSubcommand("/Users/me/My start recover Vault/plugins/mc/system-recorder recover --work-dir /w")
		).toBe("recover");
	});

	it("is null for other programs or unknown subcommands", () => {
		expect(helperSubcommand("/bin/zsh start --work-dir /w")).toBeNull();
		expect(helperSubcommand("/p/system-recorder-evil start")).toBeNull();
		expect(helperSubcommand("/p/system-recorder startx")).toBeNull();
	});
});

describe("isSessionHelperProcess", () => {
	const start = Date.UTC(2026, 11, 15, 8, 35, 50);
	const info = (command: string, startedAtMs = start) => ({ startedAtMs, command });
	const cmd = "/My Vault/plugins/mc/system-recorder start --output /v/a b.m4a --stop-file /t/s --split --work-dir /w/s1";

	it("accepts this session's helper (spaces in paths are fine)", () => {
		expect(isSessionHelperProcess(info(cmd), { dir: "/w/s1", subcommand: "start", expectedStartMs: start + 2000 })).toBe(true);
	});

	it("rejects another session's helper, a prefix-matching folder, or a transcribe run", () => {
		expect(isSessionHelperProcess(info(cmd), { dir: "/w/s", subcommand: "start" })).toBe(false);
		expect(isSessionHelperProcess(info(cmd), { dir: "/w/s2", subcommand: "start" })).toBe(false);
		expect(
			isSessionHelperProcess(info("/p/system-recorder transcribe --manifest /w/s1/m.json --work-dir /w/s1"), {
				dir: "/w/s1",
				subcommand: "start",
			})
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

	it("is alive only when the pid is verifiably this session's helper", () => {
		expect(isHelperAlive(manifest, dir, () => live)).toBe(true);
		expect(isHelperAlive(manifest, dir, () => null)).toBe(false);
		expect(isHelperAlive(manifest, dir, () => ({ ...live, command: "/usr/bin/vim notes" }))).toBe(false);
	});

	it("is unknown (not dead) when inspection fails", () => {
		expect(isHelperAlive(manifest, dir, () => "unknown")).toBe("unknown");
	});

	it("has no boot-epoch shortcut: a verified live helper is alive", () => {
		expect(isHelperAlive({ ...manifest, startedAt: 1000 }, dir, () => live)).toBe(true);
	});

	it("is dead without a usable pid", () => {
		expect(isHelperAlive({ ...manifest, helperPid: null }, dir, () => live)).toBe(false);
		expect(isHelperAlive({ ...manifest, helperPid: 1 }, dir, () => live)).toBe(false);
	});
});

describe("isTransientRecoverFailure", () => {
	it("retries helper/environment trouble", () => {
		expect(isTransientRecoverFailure({ code: "busy" })).toBe(true);
		expect(isTransientRecoverFailure({ message: "Usage: system-recorder start …" })).toBe(true);
		expect(isTransientRecoverFailure({ message: "Recovering the recording timed out" })).toBe(true);
		expect(isTransientRecoverFailure({ message: "spawn ENOENT" })).toBe(true);
		expect(
			isTransientRecoverFailure({ message: "Recovered the recording but could not move it into the vault (x)" })
		).toBe(true);
	});

	it("keeps audio-level failures permanent", () => {
		expect(isTransientRecoverFailure({ message: "Failed to recover recording: No audio was captured" })).toBe(false);
	});
});

describe("planSessionAction", () => {
	const snap = (over: Partial<SessionSnapshot> & { alive?: boolean | "unknown" }): SessionSnapshot => {
		const { alive = false, ...rest } = over;
		return {
			manifest,
			result: null,
			rawStreamBytes: 0,
			mixFile: null,
			mixCompleteMarker: false,
			completedMix: null,
			completedUnreadable: [],
			helperAlive: () => alive,
			resultFileExists: false,
			recordingExists: false,
			transcribed: false,
			failure: null,
			vaultExists: true,
			notified: false,
			...rest,
		};
	};
	const result = { status: "stopped" as const, file: "/vault/Meetings/Recordings/a.m4a" };
	const failure = (transient: boolean) => ({ at: 1, message: "x", transient, notified: true });

	it("never deletes a session with an unreadable manifest; notifies once if it holds audio", () => {
		expect(planSessionAction(snap({ manifest: null }), "/vault")).toEqual({ kind: "skip", reason: "invalid" });
		expect(planSessionAction(snap({ manifest: null, rawStreamBytes: 1e7 }), "/vault")).toEqual({
			kind: "notify-orphan",
			reason: "invalid",
		});
		expect(planSessionAction(snap({ manifest: null, rawStreamBytes: 1e7, notified: true }), "/vault")).toEqual({
			kind: "skip",
			reason: "invalid",
		});
	});

	it("leaves other vaults alone, but reports one whose vault is gone (once)", () => {
		expect(planSessionAction(snap({ rawStreamBytes: 1e7 }), "/other")).toEqual({ kind: "skip", reason: "foreign-vault" });
		expect(planSessionAction(snap({ rawStreamBytes: 1e7, vaultExists: false }), "/other")).toEqual({
			kind: "notify-orphan",
			reason: "vault-gone",
			vault: "/vault",
		});
		expect(
			planSessionAction(snap({ rawStreamBytes: 1e7, vaultExists: false, notified: true }), "/other")
		).toEqual({ kind: "skip", reason: "foreign-vault" });
	});

	it("keeps permanent failures; retries transient ones unless suppressed this load", () => {
		expect(planSessionAction(snap({ failure: failure(false), rawStreamBytes: 1e7 }), "/vault")).toEqual({
			kind: "skip",
			reason: "failed",
		});
		expect(planSessionAction(snap({ failure: failure(true), rawStreamBytes: 1e7 }), "/vault")).toEqual({
			kind: "recover",
		});
		expect(
			planSessionAction(snap({ failure: failure(true), rawStreamBytes: 1e7 }), "/vault", { retryTransient: false })
		).toEqual({ kind: "skip", reason: "failed" });
	});

	it("removes a transcribed session — but keeps any partial recovery's unreadable audio", () => {
		expect(planSessionAction(snap({ transcribed: true, result, resultFileExists: true }), "/vault")).toEqual({
			kind: "discard",
			reason: "done",
		});
		expect(
			planSessionAction(snap({ transcribed: true, result: { ...result, unreadable: ["/w/a.wav"] } }), "/vault")
		).toEqual({ kind: "keep-partial", unreadable: ["/w/a.wav"] });
		// Listed only by the mix-complete marker (result.json never written).
		expect(planSessionAction(snap({ transcribed: true, completedUnreadable: ["/w/mic.wav"] }), "/vault")).toEqual({
			kind: "keep-partial",
			unreadable: ["/w/mic.wav"],
		});
	});

	it("adopts a finished take without asking ps", () => {
		let asked = false;
		const s = snap({ result: { ...result, unreadable: ["/w/mic.wav"] }, resultFileExists: true });
		s.helperAlive = () => {
			asked = true;
			return true;
		};
		expect(planSessionAction(s, "/vault")).toEqual({ kind: "adopt", resultFile: result.file, unreadable: ["/w/mic.wav"] });
		expect(asked).toBe(false);
	});

	it("adopts a take already at its vault path (with the marker's unreadable list) before raw recovery", () => {
		expect(
			planSessionAction(snap({ recordingExists: true, rawStreamBytes: 1e7, completedUnreadable: ["/w/mic.wav"] }), "/vault")
		).toEqual({
			kind: "adopt",
			resultFile: "/vault/Meetings/Recordings/2026-12-15 0800 Day 2.m4a",
			unreadable: ["/w/mic.wav"],
		});
	});

	it("waits while the helper is alive; only signals a verified one", () => {
		expect(planSessionAction(snap({ alive: true, rawStreamBytes: 1e7 }), "/vault")).toEqual({ kind: "wait", signal: true });
		expect(planSessionAction(snap({ alive: "unknown", rawStreamBytes: 1e7 }), "/vault")).toEqual({
			kind: "wait",
			signal: false,
		});
	});

	it("moves a completed mix rather than re-mixing leftover inputs", () => {
		expect(
			planSessionAction(
				snap({ mixCompleteMarker: true, completedMix: "/w/recovered.m4a", completedUnreadable: ["/w/mic.wav"], rawStreamBytes: 1e7 }),
				"/vault"
			)
		).toEqual({ kind: "move-mix", mixFile: "/w/recovered.m4a", unreadable: ["/w/mic.wav"] });
	});

	it("never rebuilds from leftovers once the mix completed but went missing", () => {
		expect(planSessionAction(snap({ mixCompleteMarker: true, rawStreamBytes: 1e7 }), "/vault")).toMatchObject({
			kind: "fail",
			transient: false,
		});
	});

	it("recovers raw streams, moves an unmarked mix, or discards an empty session", () => {
		expect(planSessionAction(snap({ rawStreamBytes: 1e7 }), "/vault")).toEqual({ kind: "recover" });
		expect(planSessionAction(snap({ mixFile: "/w/recording.m4a" }), "/vault")).toEqual({
			kind: "move-mix",
			mixFile: "/w/recording.m4a",
			unreadable: [],
		});
		expect(planSessionAction(snap({ rawStreamBytes: 4096 }), "/vault")).toEqual({ kind: "discard", reason: "empty" });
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
