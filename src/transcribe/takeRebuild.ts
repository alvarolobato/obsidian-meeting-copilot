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
 */
export function enqueueRebuildTakes<T, R>(
	queue: RebuildQueue,
	takes: readonly { id: string; label: string; take: T }[],
	run: (take: T, label: string, signal: AbortSignal) => Promise<R>
): Promise<R>[] {
	let aborted = false;
	const cancelSiblings = (): void => {
		if (aborted) return;
		aborted = true;
		for (const t of takes) queue.cancel(t.id);
	};
	return takes.map(({ id, label, take }) => {
		const holder: { value: R | undefined } = { value: undefined };
		const p = queue
			.enqueue({
				id,
				label,
				kind: "transcribe",
				run: async (signal) => {
					holder.value = await run(take, label, signal);
				},
			})
			.then(
				() => holder.value as R,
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
