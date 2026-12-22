import { describe, expect, it } from "vitest";
import {
	applyIgnoreMic,
	emptyTakeAction,
	rebuildTakeOutcome,
	shouldSplitRecording,
	ignoreMicFromNoteText,
	IGNORE_MIC_KEY,
	isIgnoringMic,
	planTakeTranscription,
	type TakePlanInput,
} from "./micPolicy";

const base: TakePlanInput = {
	recordingPath: "Meetings/Recordings/2026-12-15 Room.m4a",
	themPath: "Meetings/Recordings/2026-12-15 Room.them.m4a",
	themExists: true,
	ignoreMic: false,
	mode: "auto",
	separationEnabled: true,
};

describe("isIgnoringMic", () => {
	it("accepts true / True / \"true\", nothing else", () => {
		expect(isIgnoringMic({ [IGNORE_MIC_KEY]: true })).toBe(true);
		expect(isIgnoringMic({ [IGNORE_MIC_KEY]: "true" })).toBe(true);
		expect(isIgnoringMic({ [IGNORE_MIC_KEY]: "True" })).toBe(true);
		expect(isIgnoringMic({ [IGNORE_MIC_KEY]: " TRUE " })).toBe(true);
		expect(isIgnoringMic({ [IGNORE_MIC_KEY]: "yes" })).toBe(false);
		expect(isIgnoringMic({ [IGNORE_MIC_KEY]: 1 })).toBe(false);
		expect(isIgnoringMic({ [IGNORE_MIC_KEY]: false })).toBe(false);
		expect(isIgnoringMic({})).toBe(false);
		expect(isIgnoringMic(undefined)).toBe(false);
		expect(isIgnoringMic(null)).toBe(false);
	});
});

describe("applyIgnoreMic", () => {
	it("sets the key on and deletes it off (round-trips)", () => {
		const fm: Record<string, unknown> = { title: "x" };
		applyIgnoreMic(fm, true);
		expect(fm[IGNORE_MIC_KEY]).toBe(true);
		expect(isIgnoringMic(fm)).toBe(true);
		applyIgnoreMic(fm, false);
		expect(IGNORE_MIC_KEY in fm).toBe(false);
		expect(fm).toEqual({ title: "x" });
	});
});

describe("planTakeTranscription", () => {
	it("flag off keeps the existing routing", () => {
		expect(planTakeTranscription(base)).toEqual({
			sourcePath: base.recordingPath,
			diarize: true,
			themOnly: false,
			ignoreMicUnavailable: false,
		});
		expect(
			planTakeTranscription({ ...base, separationEnabled: false }).diarize
		).toBe(false);
		expect(planTakeTranscription({ ...base, mode: "mixed" }).diarize).toBe(false);
		expect(
			planTakeTranscription({ ...base, mode: "diarized", separationEnabled: false })
				.diarize
		).toBe(true);
	});

	it("fresh take (auto) with the flag transcribes only the them sidecar", () => {
		const plan = planTakeTranscription({ ...base, ignoreMic: true });
		expect(plan).toEqual({
			sourcePath: base.themPath,
			diarize: false,
			themOnly: true,
			ignoreMicUnavailable: false,
		});
	});

	// A manual re-transcribe (single take, or each take of a multi-take
	// rebuild) forces "diarized" or "mixed". Both must honor the note's flag.
	it.each(["diarized", "mixed"] as const)(
		"manual re-transcribe (%s) honors the flag",
		(mode) => {
			const plan = planTakeTranscription({ ...base, ignoreMic: true, mode });
			expect(plan.sourcePath).toBe(base.themPath);
			expect(plan.themOnly).toBe(true);
			expect(plan.diarize).toBe(false);
		}
	);

	it("manual re-transcribe after turning the flag off brings the mic back", () => {
		const plan = planTakeTranscription({ ...base, ignoreMic: false, mode: "diarized" });
		expect(plan.sourcePath).toBe(base.recordingPath);
		expect(plan.diarize).toBe(true);
		expect(plan.themOnly).toBe(false);
	});

	it("falls back to the normal routing when there's no them sidecar", () => {
		const plan = planTakeTranscription({
			...base,
			ignoreMic: true,
			themExists: false,
			mode: "mixed",
		});
		expect(plan).toEqual({
			sourcePath: base.recordingPath,
			diarize: false,
			themOnly: false,
			ignoreMicUnavailable: true,
		});
	});
});

describe("flag read from note frontmatter (what every re-transcribe reads)", () => {
	it("reads the managed key from raw note text", async () => {
		const { parseFrontmatter } = await import("../notes/frontmatter");
		const on = "---\ntitle: Room\nignore_mic: true\n---\n# Room\n";
		const off = "---\ntitle: Room\n---\n# Room\n";
		// Hand-edited capitalised value: our raw parse keeps it a string,
		// Obsidian's YAML makes it boolean — both must read as on.
		expect(isIgnoringMic(parseFrontmatter("---\nignore_mic: True\n---\n"))).toBe(true);
		expect(isIgnoringMic(parseFrontmatter(on))).toBe(true);
		expect(isIgnoringMic(parseFrontmatter(off))).toBe(false);
		// A manual re-transcribe of a take whose note carries the flag routes
		// to the them sidecar in both forced modes.
		for (const mode of ["diarized", "mixed"] as const) {
			const plan = planTakeTranscription({
				...base,
				mode,
				ignoreMic: isIgnoringMic(parseFrontmatter(on)),
			});
			expect(plan.sourcePath).toBe(base.themPath);
		}
	});
});

describe("ignoreMicFromNoteText (fresh read used by every transcription)", () => {
	// A minimal stand-in for Obsidian's getFrontMatterInfo + parseYaml that
	// behaves like a raw-scalar reader: the worst case for inline comments.
	const rawYaml = {
		frontmatterOf: (content: string) => {
			const m = content.match(/^---\n([\s\S]*?)\n---/);
			return { exists: !!m, frontmatter: m?.[1] ?? "" };
		},
		parse: (yaml: string): Record<string, string> =>
			Object.fromEntries<string>(
				yaml
					.split("\n")
					.map((l) => l.match(/^([\w-]+):\s*(.*)$/))
					.filter((m): m is RegExpMatchArray => !!m)
					.map((m): [string, string] => [m[1] ?? "", m[2] ?? ""])
			),
	};

	it("honors an inline comment after the value (regression)", () => {
		expect(isIgnoringMic({ [IGNORE_MIC_KEY]: "true # room audio" })).toBe(true);
		expect(
			ignoreMicFromNoteText("---\nignore_mic: true # room audio\n---\nbody", rawYaml)
		).toBe(true);
		expect(ignoreMicFromNoteText("---\nignore_mic: 'true'\n---\n", rawYaml)).toBe(true);
	});

	it("a real YAML boolean from the parser counts", () => {
		const parsed = { frontmatterOf: rawYaml.frontmatterOf, parse: () => ({ ignore_mic: true }) };
		expect(ignoreMicFromNoteText("---\nignore_mic: true\n---\n", parsed)).toBe(true);
	});

	it("returns null (use the cache) for no frontmatter or a parse error", () => {
		expect(ignoreMicFromNoteText("# no frontmatter", rawYaml)).toBeNull();
		const broken = {
			frontmatterOf: rawYaml.frontmatterOf,
			parse: () => {
				throw new Error("bad yaml");
			},
		};
		expect(ignoreMicFromNoteText("---\n: :\n---\n", broken)).toBeNull();
	});

	it("off when the key is absent", () => {
		expect(ignoreMicFromNoteText("---\ntitle: x\n---\n", rawYaml)).toBe(false);
	});
});

describe("shouldSplitRecording", () => {
	it("splits when separation is on, or when the note ignores the mic", () => {
		expect(shouldSplitRecording(true, false)).toBe(true);
		expect(shouldSplitRecording(false, true)).toBe(true);
		expect(shouldSplitRecording(true, true)).toBe(true);
		expect(shouldSplitRecording(false, false)).toBe(false);
	});
});

describe("emptyTakeAction", () => {
	const base = { fresh: true, discardEnabled: true, themOnly: true, hasSpeech: false };
	it("discards a fresh them-only take when neither stream had speech", () => {
		expect(emptyTakeAction(base)).toBe("discard");
	});
	it("keeps it (with the ignore-mic notice) when .me had speech", () => {
		expect(emptyTakeAction({ ...base, hasSpeech: true })).toBe("keep-ignore-mic");
	});
	it("never discards a manual re-transcribe or with discard off", () => {
		expect(emptyTakeAction({ ...base, fresh: false })).toBe("keep-ignore-mic");
		expect(emptyTakeAction({ ...base, discardEnabled: false })).toBe("keep-ignore-mic");
	});
	it("keeps a fresh them-only take when there is no speech.json (mic unknown)", () => {
		expect(emptyTakeAction({ ...base, hasSpeech: null })).toBe("keep-ignore-mic");
	});
	it("flag off keeps the old behavior", () => {
		expect(emptyTakeAction({ ...base, themOnly: false })).toBe("discard");
		expect(emptyTakeAction({ ...base, themOnly: false, hasSpeech: null })).toBe("discard");
		expect(emptyTakeAction({ ...base, themOnly: false, hasSpeech: true })).toBe("keep");
	});
});

describe("rebuildTakeOutcome", () => {
	it("skips an empty them-only take instead of failing the rebuild", () => {
		expect(rebuildTakeOutcome({ kind: "empty", themOnly: true })).toBe("skip");
	});
	it("still fails on other non-text outcomes", () => {
		expect(rebuildTakeOutcome({ kind: "empty" })).toBe("fail");
		expect(rebuildTakeOutcome({ kind: "partial" })).toBe("fail");
		expect(rebuildTakeOutcome({ kind: "error" })).toBe("fail");
		expect(rebuildTakeOutcome(null)).toBe("fail");
		expect(rebuildTakeOutcome({ kind: "text" })).toBe("text");
	});
});
