import { describe, it, expect } from "vitest";
import { TaskCancelledError, TaskQueue, type QueueSnapshot } from "./queue";
import {
	awaitGate,
	createGate,
	enqueueRebuildTakes,
	runTakeRebuild,
	takeLabels,
} from "./takeRebuild";

function deferred<T = void>(): {
	promise: Promise<T>;
	resolve: (v: T) => void;
	reject: (e: unknown) => void;
} {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Let the queue's pump (which hops microtasks between tasks) settle. */
async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

const fmt = (name: string, i: number, n: number): string => `${name} · take ${i}/${n}`;

/** A take whose run we control; rejects with TaskCancelledError on abort. */
function controllableRun(): {
	run: (take: string, label: string, signal: AbortSignal) => Promise<string>;
	pending: Map<string, ReturnType<typeof deferred<string>>>;
	started: string[];
} {
	const pending = new Map<string, ReturnType<typeof deferred<string>>>();
	const started: string[] = [];
	return {
		pending,
		started,
		run: (take, _label, signal) => {
			started.push(take);
			const d = deferred<string>();
			pending.set(take, d);
			signal.addEventListener("abort", () => d.reject(new TaskCancelledError()));
			return d.promise;
		},
	};
}

function takes(n: number): { id: string; label: string; take: string }[] {
	const labels = takeLabels("Standup", n, fmt);
	return Array.from({ length: n }, (_, i) => ({
		id: `rec-${i + 1}.m4a`,
		label: labels[i]!,
		take: `rec-${i + 1}.m4a`,
	}));
}

describe("takeLabels", () => {
	it("numbers each take of a multi-take rebuild", () => {
		expect(takeLabels("Standup", 3, fmt)).toEqual([
			"Standup · take 1/3",
			"Standup · take 2/3",
			"Standup · take 3/3",
		]);
	});

	it("keeps the plain label for a single take", () => {
		expect(takeLabels("Standup", 1, fmt)).toEqual(["Standup"]);
		expect(takeLabels("Standup", 0, fmt)).toEqual([]);
	});
});

describe("enqueueRebuildTakes", () => {
	it("enqueues every take up front: one running, the rest waiting, in order", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const results = enqueueRebuildTakes(q, takes(3), c.run);
		await flush();

		const snap: QueueSnapshot = q.snapshot();
		expect(snap.running).toEqual({
			id: "rec-1.m4a",
			label: "Standup · take 1/3",
			kind: "transcribe",
		});
		expect(snap.waiting.map((w) => w.label)).toEqual([
			"Standup · take 2/3",
			"Standup · take 3/3",
		]);

		c.pending.get("rec-1.m4a")!.resolve("one");
		await flush();
		expect(q.snapshot().running?.id).toBe("rec-2.m4a");
		c.pending.get("rec-2.m4a")!.resolve("two");
		await flush();
		c.pending.get("rec-3.m4a")!.resolve("three");

		expect(await Promise.all(results)).toEqual(["one", "two", "three"]);
		expect(c.started).toEqual(["rec-1.m4a", "rec-2.m4a", "rec-3.m4a"]);
	});

	it("cancelling a waiting take cancels the whole rebuild (running one aborted too)", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const results = enqueueRebuildTakes(q, takes(3), c.run);
		await flush();

		q.cancel("rec-3.m4a");
		await flush();

		for (const r of results) await expect(r).rejects.toBeInstanceOf(TaskCancelledError);
		expect(q.snapshot()).toEqual({ running: null, waiting: [] });
		expect(c.started).toEqual(["rec-1.m4a"]);
	});

	it("cancelling the running take drops the waiting ones", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const results = enqueueRebuildTakes(q, takes(3), c.run);
		await flush();

		q.cancel("rec-1.m4a");
		await flush();

		await expect(results[0]).rejects.toBeInstanceOf(TaskCancelledError);
		await expect(results[1]).rejects.toBeInstanceOf(TaskCancelledError);
		await expect(results[2]).rejects.toBeInstanceOf(TaskCancelledError);
		expect(c.started).toEqual(["rec-1.m4a"]);
		expect(q.snapshot()).toEqual({ running: null, waiting: [] });
	});

	it("a take that throws cancels the remaining takes", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const results = enqueueRebuildTakes(q, takes(2), c.run);
		await flush();

		c.pending.get("rec-1.m4a")!.reject(new Error("boom"));
		await flush();

		await expect(results[0]).rejects.toThrow("boom");
		await expect(results[1]).rejects.toBeInstanceOf(TaskCancelledError);
		expect(c.started).toEqual(["rec-1.m4a"]);
	});

	it("a completed take with a non-text result doesn't stop the others", async () => {
		const q = new TaskQueue();
		const results = enqueueRebuildTakes(q, takes(2), async (take) =>
			take === "rec-1.m4a" ? { kind: "empty" as const } : { kind: "text" as const }
		);
		expect(await Promise.all(results)).toEqual([{ kind: "empty" }, { kind: "text" }]);
	});

	it("leaves unrelated tasks queued behind it alone on cancel", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const results = enqueueRebuildTakes(q, takes(2), c.run);
		const other = deferred();
		const otherDone = q.enqueue({
			id: "other.m4a",
			label: "Other",
			kind: "transcribe",
			run: () => other.promise,
		});
		await flush();

		q.cancel("rec-2.m4a");
		await flush();
		await expect(results[0]).rejects.toBeInstanceOf(TaskCancelledError);
		expect(q.snapshot().running?.id).toBe("other.m4a");
		other.resolve();
		await otherDone;
	});
});

describe("enqueueRebuildTakes duplicates", () => {
	it("throws on a repeated take id before enqueuing anything", () => {
		const q = new TaskQueue();
		const t = takes(1)[0]!;
		expect(() => enqueueRebuildTakes(q, [t, t], async () => "x")).toThrow(/Duplicate take/);
		expect(q.snapshot()).toEqual({ running: null, waiting: [] });
	});

	it("rejects (not undefined) when a take dedupes onto someone else's task", async () => {
		const q = new TaskQueue();
		const other = deferred();
		const otherDone = q.enqueue({
			id: "rec-1.m4a",
			label: "Other",
			kind: "transcribe",
			run: () => other.promise,
		});
		const [result] = enqueueRebuildTakes(q, takes(1), async () => "mine");
		other.resolve();
		await otherDone;
		await expect(result).rejects.toThrow(/did not run/);
	});
});

describe("runTakeRebuild", () => {
	type Res = { kind: "text"; text: string } | { kind: "empty" };

	/**
	 * Drives runTakeRebuild the way main.ts does: text results are collected,
	 * any non-text result makes finish() return null, and the enrich hooks
	 * enqueue a real queue task whose run awaits the gate (mirroring
	 * enqueueEnrichTask's gated run).
	 */
	function harness(
		q: TaskQueue,
		n: number,
		transcribe: (take: string, label: string, signal: AbortSignal) => Promise<Res>,
		opts: { write?: (combined: string) => Promise<void>; enrich?: boolean } = {}
	) {
		const log: string[] = [];
		const enrichRuns: (Promise<void> | undefined)[] = [];
		const enriched: string[] = [];
		const segments: string[] = [];
		let allText = true;
		const enrichTask = (
			dependsOn: string | undefined,
			transcript: (signal: AbortSignal) => Promise<string | null>
		) => {
			const p = q.enqueue({
				id: "enrich:note.md",
				label: "Standup",
				kind: "enrich",
				dependsOn,
				run: async (signal) => {
					const value = await transcript(signal);
					if (value === null) {
						log.push("enrich:dropped");
						return;
					}
					enriched.push(value);
					log.push("enrich:ran");
				},
			});
			p.catch(() => {});
			enrichRuns.push(p);
		};
		const done = runTakeRebuild<string, Res>({
			queue: q,
			takes: takes(n),
			transcribe,
			onResult: (res, i) => {
				log.push(`result:${i}`);
				if (res.kind === "text") segments.push(res.text);
				else allText = false;
			},
			onAbort: (e) => log.push(`abort:${e instanceof TaskCancelledError ? "cancelled" : "error"}`),
			finish: () => (allText && segments.length > 0 ? segments.join("\n") : null),
			write:
				opts.write ??
				(async (combined) => {
					log.push(`write:${combined}`);
				}),
			enrich:
				opts.enrich === false
					? undefined
					: {
							taskId: "enrich:note.md",
							enqueueGated: (dependsOn, gate) => {
								log.push("enrich:gated");
								enrichTask(dependsOn, (signal) => awaitGate(gate, signal));
							},
							enqueueAfter: (transcript) => {
								log.push("enrich:after");
								enrichTask(undefined, async () => transcript);
							},
						},
		});
		return { done, log, enrichRuns, enriched };
	}

	const text = (t: string): Res => ({ kind: "text", text: t });

	it("shows the enrichment waiting from the start and enriches only after the write", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const h = harness(q, 2, async (take, label, signal) => text(await c.run(take, label, signal)));
		await flush();

		expect(q.snapshot().waiting.map((w) => [w.kind, w.label])).toEqual([
			["transcribe", "Standup · take 2/2"],
			["enrich", "Standup"],
		]);
		c.pending.get("rec-1.m4a")!.resolve("one");
		await flush();
		c.pending.get("rec-2.m4a")!.resolve("two");

		expect(await h.done).toBe("one\ntwo");
		await h.enrichRuns[0];
		expect(h.log).toEqual([
			"enrich:gated",
			"result:0",
			"result:1",
			"write:one\ntwo",
			"enrich:ran",
		]);
		expect(h.enriched).toEqual(["one\ntwo"]);
	});

	it("drops the enrichment quietly when the rebuild is incomplete", async () => {
		const q = new TaskQueue();
		const h = harness(q, 2, async (take) =>
			take === "rec-1.m4a" ? { kind: "empty" } : text("two")
		);
		expect(await h.done).toBeNull();
		await expect(h.enrichRuns[0]).resolves.toBeUndefined();
		expect(h.log).toEqual(["enrich:gated", "result:0", "result:1", "enrich:dropped"]);
		expect(q.snapshot()).toEqual({ running: null, waiting: [] });
	});

	it("opens the gate with null when the write throws, so the queue isn't held", async () => {
		const q = new TaskQueue();
		const h = harness(q, 2, async (take) => text(take), {
			write: () => Promise.reject(new Error("disk full")),
		});
		await expect(h.done).rejects.toThrow("disk full");
		await expect(h.enrichRuns[0]).resolves.toBeUndefined();
		expect(h.log).toContain("enrich:dropped");
		expect(h.enriched).toEqual([]);
		expect(q.snapshot()).toEqual({ running: null, waiting: [] });
	});

	it("stops at a cancelled take: no further results, no write, enrichment dropped", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const h = harness(q, 3, async (take, label, signal) => text(await c.run(take, label, signal)));
		await flush();

		q.cancel("rec-2.m4a");
		expect(await h.done).toBeNull();
		await expect(h.enrichRuns[0]).rejects.toBeInstanceOf(TaskCancelledError);
		expect(h.log).toEqual(["enrich:gated", "abort:cancelled"]);
		expect(c.started).toEqual(["rec-1.m4a"]);
		expect(q.snapshot()).toEqual({ running: null, waiting: [] });
	});

	it("enqueues the enrichment after the write when one is already queued for the note", async () => {
		const q = new TaskQueue();
		const blocker = deferred();
		// An earlier enrich for the same note is still running.
		const earlier = q.enqueue({
			id: "enrich:note.md",
			label: "Standup",
			kind: "enrich",
			run: () => blocker.promise,
		});
		await flush();
		const h = harness(q, 2, async (take) => text(take));
		await flush();
		// No gated task: it would have deduped onto the earlier one.
		expect(h.log).not.toContain("enrich:gated");

		blocker.resolve();
		await earlier;
		expect(await h.done).toBe("rec-1.m4a\nrec-2.m4a");
		await h.enrichRuns[0];
		expect(h.log).toEqual([
			"result:0",
			"result:1",
			"write:rec-1.m4a\nrec-2.m4a",
			"enrich:after",
			"enrich:ran",
		]);
		expect(h.enriched).toEqual(["rec-1.m4a\nrec-2.m4a"]);
	});

	it("cancelling the enrichment row leaves the takes running and still writes", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const h = harness(q, 2, async (take, label, signal) => text(await c.run(take, label, signal)));
		await flush();

		q.cancel("enrich:note.md");
		await expect(h.enrichRuns[0]).rejects.toBeInstanceOf(TaskCancelledError);
		expect(q.snapshot().running?.id).toBe("rec-1.m4a");

		c.pending.get("rec-1.m4a")!.resolve("one");
		await flush();
		c.pending.get("rec-2.m4a")!.resolve("two");
		expect(await h.done).toBe("one\ntwo");
		expect(h.enriched).toEqual([]);
	});

	it("skips enrichment entirely when not requested", async () => {
		const q = new TaskQueue();
		const h = harness(q, 2, async (take) => text(take), { enrich: false });
		expect(await h.done).toBe("rec-1.m4a\nrec-2.m4a");
		expect(h.enrichRuns).toEqual([]);
	});

	it("a cancel while the enrichment is parked on the gate frees the queue", async () => {
		const q = new TaskQueue();
		const writing = deferred();
		const h = harness(q, 1, async () => text("one"), { write: () => writing.promise });
		await flush();
		expect(q.snapshot().running?.kind).toBe("enrich");

		q.cancel("enrich:note.md");
		await expect(h.enrichRuns[0]).rejects.toBeInstanceOf(TaskCancelledError);
		expect(q.snapshot().running).toBeNull();
		writing.resolve();
		expect(await h.done).toBe("one");
	});
});

describe("createGate / awaitGate", () => {
	it("only the first open counts", async () => {
		const gate = createGate<string>();
		gate.open("text");
		gate.open(null);
		expect(await gate.promise).toBe("text");
	});

	it("rejects immediately on an already-aborted signal", async () => {
		const ac = new AbortController();
		ac.abort();
		await expect(awaitGate(Promise.resolve("x"), ac.signal)).rejects.toBeInstanceOf(
			TaskCancelledError
		);
	});

	it("passes the gate's value through", async () => {
		const ac = new AbortController();
		await expect(awaitGate(Promise.resolve(null), ac.signal)).resolves.toBeNull();
	});
});
