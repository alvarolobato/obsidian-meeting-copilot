import { describe, it, expect } from "vitest";
import {
	computeWavPatch,
	isHelperAlive,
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
		expect(parseSessionResult('{"status":"error","file":"/v/a.m4a"}')).toBeNull();
		expect(parseSessionResult('{"status":"stopped"}')).toBeNull();
		expect(parseSessionResult("{")).toBeNull();
	});
});

describe("isHelperAlive", () => {
	const alive = { kill: () => undefined, currentBootEpochMs: 500_000 };
	const dead = {
		kill: () => {
			throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
		},
		currentBootEpochMs: 500_000,
	};

	it("is alive when the pid exists in the same boot", () => {
		expect(isHelperAlive(manifest, alive)).toBe(true);
	});

	it("is dead when the pid is gone", () => {
		expect(isHelperAlive(manifest, dead)).toBe(false);
	});

	it("treats EPERM (exists, not ours) as alive", () => {
		const eperm = {
			kill: () => {
				throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			},
			currentBootEpochMs: 500_000,
		};
		expect(isHelperAlive(manifest, eperm)).toBe(true);
	});

	it("is dead for a pid from a previous boot, even if that pid exists now", () => {
		expect(isHelperAlive(manifest, { ...alive, currentBootEpochMs: 9_000_000 })).toBe(false);
	});

	it("is dead without a usable pid", () => {
		expect(isHelperAlive({ ...manifest, helperPid: null }, alive)).toBe(false);
		expect(isHelperAlive({ ...manifest, helperPid: 1 }, alive)).toBe(false);
	});
});

describe("planSessionAction", () => {
	const snap = (over: Partial<SessionSnapshot>): SessionSnapshot => ({
		manifest,
		result: null,
		rawStreamBytes: 0,
		mixFile: null,
		helperAlive: false,
		resultFileExists: false,
		...over,
	});
	const result = { status: "stopped" as const, file: "/vault/Meetings/Recordings/a.m4a" };

	it("skips unreadable manifests and other vaults", () => {
		expect(planSessionAction(snap({ manifest: null }), "/vault")).toEqual({ kind: "skip", reason: "invalid" });
		expect(planSessionAction(snap({}), "/other")).toEqual({ kind: "skip", reason: "foreign-vault" });
	});

	it("adopts a finished take whose file exists, even if the helper pid looks alive", () => {
		expect(
			planSessionAction(snap({ result, resultFileExists: true, helperAlive: true }), "/vault")
		).toEqual({ kind: "adopt", resultFile: result.file });
	});

	it("waits while the helper is still running", () => {
		expect(planSessionAction(snap({ helperAlive: true, rawStreamBytes: 10_000_000 }), "/vault")).toEqual({
			kind: "wait",
		});
	});

	it("recovers raw streams a dead helper left behind", () => {
		expect(planSessionAction(snap({ rawStreamBytes: 10_000_000 }), "/vault")).toEqual({ kind: "recover" });
		// A result whose file has since vanished falls back to raw recovery.
		expect(
			planSessionAction(snap({ result, resultFileExists: false, rawStreamBytes: 10_000_000 }), "/vault")
		).toEqual({ kind: "recover" });
	});

	it("moves an unmoved mix when the streams are gone", () => {
		expect(planSessionAction(snap({ mixFile: "/w/recording.m4a" }), "/vault")).toEqual({
			kind: "move-mix",
			mixFile: "/w/recording.m4a",
		});
	});

	it("discards a session with nothing salvageable (header-only streams)", () => {
		expect(planSessionAction(snap({ rawStreamBytes: 4096 }), "/vault")).toEqual({ kind: "discard" });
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
