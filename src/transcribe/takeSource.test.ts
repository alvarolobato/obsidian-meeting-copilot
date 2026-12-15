import { beforeAll, describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { transcribeAudio } from "./TranscriptionService";
import type { JobResult, TranscribeRequest, TranscriptionBackend } from "./backend";
import {
	IGNORE_MIC_KEY,
	isIgnoringMic,
	resolveTakeSource,
	toggleIgnoreMicInFrontmatter,
	type TakeSourceDeps,
} from "./micPolicy";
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

function file(path: string): TFile {
	const f = new TFile();
	f.path = path;
	f.name = path.split("/").pop() ?? path;
	return f;
}

/** Records which file each transcribe call was handed. */
function fakeBackend(seen: string[]): TranscriptionBackend {
	return {
		id: "openai-compatible",
		validateConfig: () => Promise.resolve({ ok: true } as never),
		transcribe: (req: TranscribeRequest): Promise<JobResult[]> => {
			for (const job of req.jobs) seen.push(job.file.path);
			return Promise.resolve(req.jobs.map((j) => ({ id: j.id, text: "hello" })));
		},
	};
}

function deps(over: Partial<TakeSourceDeps<TFile>> = {}): TakeSourceDeps<TFile> {
	return {
		readIgnoreMic: () => Promise.resolve(true),
		exists: (p) => Promise.resolve(p === THEM),
		resolve: (p) => Promise.resolve(p === THEM ? file(THEM) : null),
		...over,
	};
}

describe("resolveTakeSource wiring", () => {
	it("reads the flag from the caller-supplied note, not a recording-link lookup", async () => {
		// Fresh path: the caller passes the note it already holds. The lookup
		// via the recording link (which can lag right after a stop) must not be
		// what decides — model that as a reader that would say "off".
		const lookupByLink = vi.fn(() => Promise.resolve(false));
		const fromNote = vi.fn(() => Promise.resolve(true));
		const note = file("Meetings/Room.md") as TFile | null;
		const { plan, source } = await resolveTakeSource(file(REC), THEM, "auto", true, {
			...deps(),
			readIgnoreMic: () => (note ? fromNote() : lookupByLink()),
		});
		expect(fromNote).toHaveBeenCalledOnce();
		expect(lookupByLink).not.toHaveBeenCalled();
		expect(plan.themOnly).toBe(true);
		expect(source.path).toBe(THEM);
	});

	it("primary pass and every fallback transcribe the them source", async () => {
		const { source } = await resolveTakeSource(file(REC), THEM, "diarized", false, deps());
		const seen: string[] = [];
		// main.ts runs the primary mixed pass, the local→remote retry and the
		// endpoint fallback all as transcribeAudio(source, <backend>).
		await transcribeAudio(source, fakeBackend(seen)); // primary
		await transcribeAudio(source, fakeBackend(seen)); // local→remote
		await transcribeAudio(source, fakeBackend(seen)); // endpoint fallback
		expect(seen).toEqual([THEM, THEM, THEM]);
	});

	it("falls back to the mixed file (not an error) when .them can't be resolved", async () => {
		const res = await resolveTakeSource(file(REC), THEM, "auto", true, {
			...deps(),
			resolve: () => Promise.resolve(null), // index lag / timeout
		});
		expect(res.fallback).toBe("unreadable");
		expect(res.source.path).toBe(REC);
		expect(res.plan.themOnly).toBe(false);
		expect(res.plan.diarize).toBe(true);
		const seen: string[] = [];
		await transcribeAudio(res.source, fakeBackend(seen));
		expect(seen).toEqual([REC]);
	});

	it("reports no-tracks when the sidecar isn't on disk", async () => {
		const res = await resolveTakeSource(file(REC), THEM, "mixed", false, {
			...deps(),
			exists: () => Promise.resolve(false),
		});
		expect(res.fallback).toBe("no-tracks");
		expect(res.source.path).toBe(REC);
	});

	it("flag off: no disk checks, normal routing", async () => {
		const exists = vi.fn(() => Promise.resolve(true));
		const res = await resolveTakeSource(file(REC), THEM, "auto", true, {
			...deps(),
			readIgnoreMic: () => Promise.resolve(false),
			exists,
		});
		expect(exists).not.toHaveBeenCalled();
		expect(res).toMatchObject({ fallback: null, plan: { diarize: true, themOnly: false } });
		expect(res.source.path).toBe(REC);
	});
});

describe("toggle write (processFrontMatter callback)", () => {
	/** Serializes callbacks like Obsidian's processFrontMatter does. */
	function fakeProcess(fm: Record<string, unknown>) {
		let chain = Promise.resolve();
		return (cb: (fm: Record<string, unknown>) => void) =>
			(chain = chain.then(() => cb(fm)));
	}

	it("decides the new state inside the callback, so back-to-back toggles don't race", async () => {
		const fm: Record<string, unknown> = { title: "Room" };
		const process = fakeProcess(fm);
		const results: boolean[] = [];
		await Promise.all([
			process((f) => void results.push(toggleIgnoreMicInFrontmatter(f))),
			process((f) => void results.push(toggleIgnoreMicInFrontmatter(f))),
		]);
		expect(results).toEqual([true, false]);
		expect(IGNORE_MIC_KEY in fm).toBe(false);
	});

	it("turns a hand-edited truthy value off", () => {
		const fm: Record<string, unknown> = { [IGNORE_MIC_KEY]: "True" };
		expect(isIgnoringMic(fm)).toBe(true);
		expect(toggleIgnoreMicInFrontmatter(fm)).toBe(false);
		expect(IGNORE_MIC_KEY in fm).toBe(false);
	});
});
