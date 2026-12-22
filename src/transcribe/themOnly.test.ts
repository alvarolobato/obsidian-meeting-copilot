import { beforeAll, describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { transcribeThemOnly } from "./TranscriptionService";
import { runJobsSequentially, type JobResult, type TranscribeRequest, type TranscriptionBackend } from "./backend";
import { renderSingleStream, type DiarSegment } from "./diarize";
import {
	remoteThemOnlyGateUsable,
	resolveThemOnlyGate,
	themOnlyGate,
	type ThemOnlyGateDeps,
} from "./themOnly";
import { initializeTranslations } from "./vendor/i18n/index";
import en from "./vendor/i18n/translations/en";
import ja from "./vendor/i18n/translations/ja";
import ko from "./vendor/i18n/translations/ko";
import zh from "./vendor/i18n/translations/zh";

beforeAll(() => {
	initializeTranslations({ en, ja, ko, zh });
});

const REC = "Meetings/Recordings/Room.m4a";
const THEM = "Meetings/Recordings/Room.them.m4a";
const ME = "Meetings/Recordings/Room.me.m4a";
const SPEECH = "Meetings/Recordings/Room.speech.json";

function fakeFile(path: string): TFile {
	const f = new TFile();
	f.path = path;
	f.name = path;
	return f;
}

function seg(text: string, start: number, end: number, extra: Partial<DiarSegment> = {}): DiarSegment {
	return { text, start, end, ...extra };
}

/** Gate deps over an in-memory disk; records every path touched. */
function gateDeps(opts: {
	vad?: Array<[number, number]> | undefined;
	speechJson?: string | null;
	touched: string[];
}): ThemOnlyGateDeps {
	return {
		ensureVad: vi.fn(() => Promise.resolve()),
		vadWindows: (path) => {
			opts.touched.push(path);
			return Promise.resolve(opts.vad);
		},
		readText: (path) => {
			opts.touched.push(path);
			return Promise.resolve(path === SPEECH ? (opts.speechJson ?? null) : null);
		},
	};
}

describe("resolveThemOnlyGate", () => {
	it("never reads the .me track: VAD runs on .them only, speech.json only for its them side", async () => {
		const touched: string[] = [];
		const gate = await resolveThemOnlyGate(
			REC,
			gateDeps({
				vad: [[10, 20]],
				speechJson: JSON.stringify({ me: [[0, 100]], them: [[50, 60]] }),
				touched,
			})
		);
		expect(touched).toEqual([THEM, SPEECH]);
		expect(touched.some((p) => p.includes(".me."))).toBe(false);
		expect(touched).not.toContain(ME);
		expect(gate).toEqual({ windows: [[10, 20]], source: "vad" });
	});

	it("ignores speech.json's me windows even when them is empty there", async () => {
		const touched: string[] = [];
		const gate = await resolveThemOnlyGate(
			REC,
			gateDeps({
				vad: undefined,
				speechJson: JSON.stringify({ me: [[0, 100]], them: [] }),
				touched,
			})
		);
		expect(gate.windows).toBeUndefined();
		expect(gate.source).toBe("none");
	});

	it("ensures fvad before running VAD", async () => {
		const order: string[] = [];
		await resolveThemOnlyGate(REC, {
			ensureVad: () => {
				order.push("ensure");
				return Promise.resolve();
			},
			vadWindows: () => {
				order.push("vad");
				return Promise.resolve(undefined);
			},
			readText: () => Promise.resolve(null),
		});
		expect(order).toEqual(["ensure", "vad"]);
	});

	it("falls back to the recorder's RMS them windows when VAD couldn't run", async () => {
		const gate = await resolveThemOnlyGate(
			REC,
			gateDeps({
				vad: undefined,
				speechJson: JSON.stringify({ me: [], them: [[5, 9]] }),
				touched: [],
			})
		);
		expect(gate).toEqual({ windows: [[5, 9]], source: "rms" });
	});

	it("a throwing VAD falls back to RMS instead of failing the take", async () => {
		const gate = await resolveThemOnlyGate(REC, {
			ensureVad: () => Promise.resolve(),
			vadWindows: () => Promise.reject(new Error("resolve timeout")),
			readText: () => Promise.resolve(JSON.stringify({ me: [], them: [[5, 9]] })),
		});
		expect(gate).toEqual({ windows: [[5, 9]], source: "rms" });
	});

	it("an unreadable speech.json just means no RMS fallback", async () => {
		const gate = await resolveThemOnlyGate(REC, {
			ensureVad: () => Promise.resolve(),
			vadWindows: () => Promise.resolve(undefined),
			readText: () => Promise.reject(new Error("EACCES")),
		});
		expect(gate).toEqual({ windows: undefined, source: "none" });
	});
});

describe("themOnlyGate (detector merge)", () => {
	it("uses the RMS windows as a full-pass filter when VAD ran but heard nothing", () => {
		// Same as the diarized them stream: windows for the merge filter, but no
		// pre-gate (VAD found zero while the cruder gate found some).
		expect(themOnlyGate([], [[5, 9]])).toEqual({ windows: [[5, 9]], source: "none" });
	});

	it("has no windows when neither detector found speech", () => {
		expect(themOnlyGate([], [])).toEqual({ windows: undefined, source: "none" });
		expect(themOnlyGate(undefined, undefined)).toEqual({ windows: undefined, source: "none" });
	});

	it("prefers VAD over RMS", () => {
		expect(themOnlyGate([[1, 2]], [[5, 9]])).toEqual({ windows: [[1, 2]], source: "vad" });
	});
});

function backendReturning(result: Omit<JobResult, "id">): TranscriptionBackend & { requests: TranscribeRequest[] } {
	const backend = {
		id: "openai-compatible" as const,
		requests: [] as TranscribeRequest[],
		validateConfig: () => Promise.resolve({ ok: true }),
		transcribe: (req: TranscribeRequest): Promise<JobResult[]> => {
			backend.requests.push(req);
			return runJobsSequentially(req, (job) => Promise.resolve({ id: job.id, ...result }));
		},
	};
	return backend;
}

describe("transcribeThemOnly", () => {
	const them = fakeFile(THEM);

	it("with no windows at all runs today's ungated pass", async () => {
		const backend = backendReturning({ text: "raw text" });
		const text = await transcribeThemOnly(them, backend, { windows: undefined, source: "none" });
		expect(text).toBe("raw text");
		expect(backend.requests[0]?.jobs).toEqual([{ id: "mixed", file: them, wantSegments: false }]);
	});

	it("an undefined gate is ungated too", async () => {
		const backend = backendReturning({ text: "raw text" });
		await transcribeThemOnly(them, backend, undefined);
		expect(backend.requests[0]?.jobs[0]?.speechWindows).toBeUndefined();
	});

	it("pre-gates the .them job to VAD windows and asks for segments", async () => {
		const backend = backendReturning({ text: "", segments: [seg("Hello there.", 10, 12)] });
		const text = await transcribeThemOnly(them, backend, { windows: [[10, 20]], source: "vad" });
		expect(backend.requests[0]?.jobs).toEqual([
			{ id: "them", file: them, wantSegments: true, speechWindows: [[10, 20]], windowSource: "vad" },
		]);
		expect(text).toBe("Hello there.");
		expect(text).not.toMatch(/^(Me|Them):/m);
	});

	it("pre-gates with RMS windows when VAD was unavailable", async () => {
		const backend = backendReturning({ text: "", segments: [] });
		await transcribeThemOnly(them, backend, { windows: [[5, 9]], source: "rms" });
		expect(backend.requests[0]?.jobs[0]).toMatchObject({ speechWindows: [[5, 9]], windowSource: "rms" });
	});

	it("runs a full pass (no pre-gate) but still filters when VAD heard nothing and RMS did", async () => {
		const backend = backendReturning({
			text: "",
			segments: [seg("Ghost filler.", 100, 102), seg("Real line.", 6, 8)],
		});
		const text = await transcribeThemOnly(them, backend, { windows: [[5, 9]], source: "none" });
		expect(backend.requests[0]?.jobs).toEqual([{ id: "them", file: them, wantSegments: true }]);
		expect(text).toBe("Real line.");
	});

	it("drops silence-only hallucination lines", async () => {
		const backend = backendReturning({
			text: "",
			segments: [
				seg("Thanks for watching!", 0, 2),
				seg("Let's start with the roadmap.", 10, 13),
				// Low-confidence filler over silence inside a window.
				seg("you", 14, 15, { noSpeechProb: 0.9, avgLogprob: -1.5 }),
				// Outside every speech window: a ghost.
				seg("Bye.", 300, 301),
			],
		});
		const text = await transcribeThemOnly(them, backend, { windows: [[0, 20]], source: "vad" });
		expect(text).toBe("Let's start with the roadmap.");
	});

	it("a take whose segments are all hallucinations comes back empty", async () => {
		const backend = backendReturning({
			text: "Thanks for watching!",
			segments: [seg("Thanks for watching!", 1, 3)],
		});
		const text = await transcribeThemOnly(them, backend, { windows: [[0, 5]], source: "vad" });
		expect(text).toBe("");
	});

	it("an endpoint without timestamps yields its (pre-gated) text", async () => {
		const backend = backendReturning({ text: "Plain text.", segments: [] });
		const text = await transcribeThemOnly(them, backend, { windows: [[0, 5]], source: "vad" });
		expect(text).toBe("Plain text.");
	});

	it("throws on a missing result rather than reporting silence", async () => {
		const backend: TranscriptionBackend = {
			id: "openai-compatible",
			validateConfig: () => Promise.resolve({ ok: true }),
			transcribe: () => Promise.resolve([]),
		};
		await expect(transcribeThemOnly(them, backend, { windows: [[0, 5]], source: "vad" })).rejects.toThrow(
			/no result/
		);
	});
});

describe("renderSingleStream", () => {
	it("joins nearby segments and breaks lines on a pause", () => {
		const text = renderSingleStream([
			seg("First part,", 0, 2),
			seg("second part.", 2.5, 4),
			seg("After a pause.", 10, 12),
		]);
		expect(text).toBe("First part, second part.\nAfter a pause.");
	});

	it("keeps everything when there are no windows (Whisper beats a crude gate)", () => {
		expect(renderSingleStream([seg("Quiet but real.", 50, 52)], [])).toBe("Quiet but real.");
	});

	it("drops a stock phrase split across adjacent segments", () => {
		expect(renderSingleStream([seg("Thanks for", 0, 1), seg("watching!", 1, 2)])).toBe("");
	});

	it("de-dupes a chunk-overlap duplicate", () => {
		expect(renderSingleStream([seg("Same words here.", 0, 3), seg("Same words here.", 1, 3.5)])).toBe(
			"Same words here."
		);
	});
});

describe("remoteThemOnlyGateUsable", () => {
	const base = { model: "whisper-1-ts", dictionaryCorrectionEnabled: false, postProcessingEnabled: false };

	it("gates a probe-confirmed timestamped Whisper engine", () => {
		expect(remoteThemOnlyGateUsable(base)).toBe(true);
	});

	it("stays ungated for engines without segment timestamps", () => {
		expect(remoteThemOnlyGateUsable({ ...base, model: "whisper-1" })).toBe(false);
		expect(remoteThemOnlyGateUsable({ ...base, model: "gpt-4o-transcribe" })).toBe(false);
	});

	it("stays ungated when dictionary correction or post-processing would be lost", () => {
		expect(remoteThemOnlyGateUsable({ ...base, dictionaryCorrectionEnabled: true })).toBe(false);
		expect(remoteThemOnlyGateUsable({ ...base, postProcessingEnabled: true })).toBe(false);
	});
});
