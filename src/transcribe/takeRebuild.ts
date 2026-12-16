/**
 * Queue plumbing for the multi-take manual re-transcribe (issue #186).
 *
 * A note that owns several recording takes is rebuilt by transcribing every
 * take and writing the joined transcript once, all-or-nothing. These helpers
 * keep that flow visible in the background-tasks popover — one row per take,
 * all enqueued up front so the user sees the whole job, plus the pending
 * enrichment — while keeping the write semantics intact. They're Obsidian-free
 * so the ordering, cancellation and gating logic is unit-testable.
 */
import { TaskCancelledError, type QueueTask } from "./queue";

/** The slice of {@link TaskQueue} the rebuild needs (keeps tests light). */
export interface RebuildQueue {
	enqueue(task: QueueTask): Promise<void>;
	cancel(id: string): void;
	has(id: string): boolean;
}

/**
 * The queue label for each take: `fmt(label, i, n)` for a multi-take rebuild,
 * the plain meeting label when there's only one take.
 */
export function takeLabels(
	label: string,
	count: number,
	fmt: (label: string, index: number, total: number) => string
): string[] {
	if (count <= 1) return Array.from({ length: count }, () => label);
	return Array.from({ length: count }, (_, i) => fmt(label, i + 1, count));
}

/**
 * Enqueues every take as its own transcribe task, up front and contiguously (so
 * they still run in order), and returns one promise per take that resolves to
 * that take's result or rejects if the take was cancelled / threw.
 *
 * The rebuild writes all-or-nothing, so once any take is cancelled (the user's
 * X on its row, running or waiting) or throws, the rest are wasted work: every
 * sibling take task is cancelled too. A take that *completes* — whatever its
 * result — leaves the others alone; the caller decides what a non-text result
 * means.
 *
 * Each returned promise is marked handled, so a caller that stops awaiting
 * after the first rejection doesn't leave unhandled rejections behind.
 *
 * Take ids must be unique: a repeated id would dedupe onto the first task in
 * the queue and never produce its own result, so it throws up front instead
 * (before anything is enqueued).
 */
export function enqueueRebuildTakes<T, R>(
	queue: RebuildQueue,
	takes: readonly { id: string; label: string; take: T }[],
	run: (take: T, label: string, signal: AbortSignal) => Promise<R>
): Promise<R>[] {
	const ids = new Set<string>();
	for (const t of takes) {
		if (ids.has(t.id)) throw new Error(`Duplicate take in rebuild: ${t.id}`);
		ids.add(t.id);
	}
	let aborted = false;
	const cancelSiblings = (): void => {
		if (aborted) return;
		aborted = true;
		for (const t of takes) queue.cancel(t.id);
	};
	return takes.map(({ id, label, take }) => {
		const holder: { ran: boolean; value: R | undefined } = {
			ran: false,
			value: undefined,
		};
		const p = queue
			.enqueue({
				id,
				label,
				kind: "transcribe",
				run: async (signal) => {
					holder.value = await run(take, label, signal);
					holder.ran = true;
				},
			})
			.then(
				() => {
					// Settled without our run (deduped onto someone else's task):
					// there's no result for this take, so treat it as a failure.
					if (!holder.ran) throw new Error(`Take did not run: ${id}`);
					return holder.value as R;
				},
				(e: unknown) => {
					cancelSiblings();
					throw e;
				}
			);
		p.catch(() => {});
		return p;
	});
}

/**
 * A one-shot gate the rebuild opens after its write: `open(transcript)` once
 * the combined transcript is in the note, `open(null)` on any exit that didn't
 * write. Only the first call counts, so a `finally { open(null) }` safety net
 * can't override a real value.
 */
export function createGate<T>(): {
	promise: Promise<T | null>;
	open: (value: T | null) => void;
} {
	let resolve!: (value: T | null) => void;
	let opened = false;
	const promise = new Promise<T | null>((res) => {
		resolve = res;
	});
	return {
		promise,
		open: (value) => {
			if (opened) return;
			opened = true;
			resolve(value);
		},
	};
}

/**
 * Waits for a gate while honouring a task's abort signal: resolves with the
 * gate's value, or rejects with {@link TaskCancelledError} if the task is
 * cancelled first (so a cancelled enrich row never sits on the queue's single
 * running slot waiting for a write).
 */
export function awaitGate<T>(gate: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(new TaskCancelledError());
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => reject(new TaskCancelledError());
		signal.addEventListener("abort", onAbort, { once: true });
		gate.then(
			(v) => {
				signal.removeEventListener("abort", onAbort);
				resolve(v);
			},
			(e: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(e instanceof Error ? e : new Error(String(e)));
			}
		);
	});
}

/** Enrichment hooks for {@link runTakeRebuild}; omit when enrich-on-transcribe is off. */
export interface RebuildEnrich {
	/** The note's enrich task id, to detect an enrichment already queued/running. */
	taskId: string;
	/**
	 * Enqueue the enrichment now, waiting behind `dependsOn` and parked on
	 * `gate` (the combined transcript once written, or null to drop quietly).
	 */
	enqueueGated: (dependsOn: string, gate: Promise<string | null>) => void;
	/** Enqueue the enrichment for an already-written transcript. */
	enqueueAfter: (transcript: string) => void;
}

export interface TakeRebuildDeps<T, R> {
	queue: RebuildQueue;
	takes: readonly { id: string; label: string; take: T }[];
	transcribe: (take: T, label: string, signal: AbortSignal) => Promise<R>;
	/** Handles one take's result, in take order (notices, collecting text). */
	onResult: (result: R, index: number) => void;
	/** After every take: the combined transcript to write, or null to leave the note alone. */
	finish: () => string | null;
	/** Writes the combined transcript to the note. */
	write: (combined: string) => Promise<void>;
	/** A take was cancelled or threw: the rebuild stops without writing. */
	onAbort: (error: unknown) => void;
	enrich?: RebuildEnrich;
}

/**
 * Runs a multi-take rebuild through the queue: enqueues every take up front
 * ({@link enqueueRebuildTakes}), hands their results to `onResult` in order,
 * and writes `finish()`'s combined transcript once, all-or-nothing.
 *
 * Enrichment, when requested, is shown as waiting from the start: enqueued
 * after the takes, `dependsOn` the last one (so a cancelled rebuild drops it)
 * and parked on a gate this function opens with the combined transcript only
 * after `write` succeeds. Every other exit (incomplete, cancelled, a throw from
 * `write`) opens it with null in a `finally`, so the enrichment finishes
 * quietly instead of holding the queue. If an enrichment for the note is
 * already queued/running when the rebuild starts, a gated enqueue would just
 * dedupe onto it and lose the new transcript, so instead the enrichment is
 * enqueued after the write (the old behaviour).
 *
 * Resolves with the written transcript, or null when nothing was written.
 */
export async function runTakeRebuild<T, R>(
	deps: TakeRebuildDeps<T, R>
): Promise<string | null> {
	const gate = createGate<string>();
	try {
		const results = enqueueRebuildTakes(deps.queue, deps.takes, deps.transcribe);
		const lastTake = deps.takes[deps.takes.length - 1];
		let enrichAfterWrite = false;
		if (deps.enrich && lastTake) {
			if (deps.queue.has(deps.enrich.taskId)) enrichAfterWrite = true;
			else deps.enrich.enqueueGated(lastTake.id, gate.promise);
		}
		try {
			for (let i = 0; i < results.length; i++) {
				deps.onResult(await results[i]!, i);
			}
		} catch (e) {
			deps.onAbort(e);
			return null;
		}
		const combined = deps.finish();
		if (combined === null) return null;
		await deps.write(combined);
		gate.open(combined);
		if (enrichAfterWrite) deps.enrich?.enqueueAfter(combined);
		return combined;
	} finally {
		gate.open(null);
	}
}
