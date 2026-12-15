import { describe, it, expect } from "vitest";
import { TaskCancelledError, TaskQueue, type QueueSnapshot } from "./queue";
import { awaitGate, createGate, enqueueRebuildTakes, takeLabels } from "./takeRebuild";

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

describe("rebuild enrichment gate", () => {
	/** Mirrors main.ts: an enrich task that dependsOn the last take and awaits the gate. */
	function enqueueGatedEnrich(
		q: TaskQueue,
		lastTake: string,
		gate: Promise<string | null>,
		enriched: string[]
	): Promise<void> {
		return q.enqueue({
			id: "enrich:note.md",
			label: "Standup",
			kind: "enrich",
			dependsOn: lastTake,
			run: async (signal) => {
				const value = await awaitGate(gate, signal);
				if (value === null) return;
				enriched.push(value);
			},
		});
	}

	it("shows the enrichment waiting from the start and runs it only after the write", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const gate = createGate<string>();
		const enriched: string[] = [];
		const results = enqueueRebuildTakes(q, takes(2), c.run);
		const enrichDone = enqueueGatedEnrich(q, "rec-2.m4a", gate.promise, enriched);
		await flush();

		expect(q.snapshot().waiting.map((w) => w.kind)).toEqual(["transcribe", "enrich"]);

		c.pending.get("rec-1.m4a")!.resolve("one");
		await flush();
		c.pending.get("rec-2.m4a")!.resolve("two");
		await flush();
		// The queue has already started the enrich task, but it's parked on the
		// gate until the rebuild has written the note.
		expect(q.snapshot().running?.kind).toBe("enrich");
		expect(enriched).toEqual([]);

		const texts = await Promise.all(results);
		gate.open(texts.join("\n"));
		await enrichDone;
		expect(enriched).toEqual(["one\ntwo"]);
	});

	it("drops quietly when the rebuild doesn't write", async () => {
		const q = new TaskQueue();
		const gate = createGate<string>();
		const enriched: string[] = [];
		const results = enqueueRebuildTakes(q, takes(2), async () => ({ kind: "error" }));
		const enrichDone = enqueueGatedEnrich(q, "rec-2.m4a", gate.promise, enriched);
		await Promise.all(results);
		gate.open(null);
		await expect(enrichDone).resolves.toBeUndefined();
		expect(enriched).toEqual([]);
		expect(q.snapshot()).toEqual({ running: null, waiting: [] });
	});

	it("is dropped when a take is cancelled", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const gate = createGate<string>();
		const enriched: string[] = [];
		void enqueueRebuildTakes(q, takes(2), c.run);
		const enrichDone = enqueueGatedEnrich(q, "rec-2.m4a", gate.promise, enriched);
		await flush();

		q.cancel("rec-1.m4a");
		await expect(enrichDone).rejects.toBeInstanceOf(TaskCancelledError);
		expect(enriched).toEqual([]);
	});

	it("cancelling the enrichment row leaves the takes running", async () => {
		const q = new TaskQueue();
		const c = controllableRun();
		const gate = createGate<string>();
		const results = enqueueRebuildTakes(q, takes(2), c.run);
		const enrichDone = enqueueGatedEnrich(q, "rec-2.m4a", gate.promise, []);
		await flush();

		q.cancel("enrich:note.md");
		await expect(enrichDone).rejects.toBeInstanceOf(TaskCancelledError);
		expect(q.snapshot().running?.id).toBe("rec-1.m4a");

		c.pending.get("rec-1.m4a")!.resolve("one");
		await flush();
		c.pending.get("rec-2.m4a")!.resolve("two");
		expect(await Promise.all(results)).toEqual(["one", "two"]);
	});

	it("a cancel while parked on the gate frees the queue", async () => {
		const q = new TaskQueue();
		const gate = createGate<string>();
		const results = enqueueRebuildTakes(q, takes(1), async () => "one");
		const enrichDone = enqueueGatedEnrich(q, "rec-1.m4a", gate.promise, []);
		await Promise.all(results);
		await flush();
		expect(q.snapshot().running?.kind).toBe("enrich");

		q.cancel("enrich:note.md");
		await expect(enrichDone).rejects.toBeInstanceOf(TaskCancelledError);
		expect(q.snapshot().running).toBeNull();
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
