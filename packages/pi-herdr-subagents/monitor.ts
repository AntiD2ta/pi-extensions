import { setTimeout as sleep } from "node:timers/promises";

import { failedWith, type Verdict } from "./acceptance.ts";
import type { Notice } from "./children.ts";
import type { ChildRef, HostOps } from "./host.ts";

/** How long one host wait blocks before it answers "still working". */
const WAIT_SEC = 240;
/** Host failures in a row before the child counts as lost. */
const MAX_HOST_FAILURES = 3;
/** Pauses, in cycles, between questions about a child that stays stopped without a result: 5 s, 15 s, 60 s, then every 240 s. */
const BACKOFF = [1, 3, 12, 48];

/** What the watch does next, once what it saw is decided. */
type Next = "done" | "next" | "gap" | { pause: number };

interface Watch {
	child: ChildRef;
	ops: HostOps;
	/** The shortest time between two host waits, and the first pause when a stopped child is asked about again. */
	cycleMs: number;
	signal: AbortSignal;
	/** The notice already sent for the child's current stop, so a reload does not send it again. */
	notice: Notice | undefined;
	/**
	 * Run `decide` in the child's queue, after what is queued before it, with the child's session file read there and
	 * not before: a steer or a stop that came first has changed what the file means. It does not run, and the answer is
	 * "stale", when this watch was replaced or ended, the runtime shut down, or a steer started a new round meanwhile.
	 * `finished` is whether the reply the file holds is already out (queued, sent or read). A final reply written after the one
	 * that went out is not, and settles again.
	 */
	commit(decide: (verdict: Verdict, finished: boolean) => Next | Promise<Next>): Promise<Next | "stale">;
	/** What the host said when it reported the child stopped, for a child with no result yet. */
	onNote(note: string | undefined): void;
	/** The child is blocked or in error. Called once per episode. */
	onNotice(notice: Notice, note: string | undefined, verdict: Verdict): void;
	/** The child works again, which ends the episode. */
	onWorking(): void;
	/** The child has a result, or a final reply after the one it had, or is lost to the host. Called with a complete or failed verdict. */
	onSettled(verdict: Verdict): void;
	/** The host says the child's program is over: it exited, or the host no longer has it. Called once like `onSettled`. */
	onGone(verdict: Verdict): Promise<void>;
}

/**
 * Watch one child without ever holding a tool call open. The host wait returns when the child stops working or
 * after WAIT_SEC. A stop that settles nothing is not polled: the TUI waits for the child to work again, and the App
 * asks again after a growing pause. A child that is blocked or in error is reported once. One in error fails when
 * the host no longer shows it working after that. One that exited or is gone is over, and settles with its result,
 * or as failed when it has none. After a result, the watch goes on for the end of the child and for a final reply written
 * after it, which settles again as an update. A host that fails meanwhile is asked again after a growing pause, never
 * given up on.
 *
 * What the host says is asked outside the child's queue, so a steer or a stop never waits for a host wait. What it
 * means is decided inside it, in `commit`.
 */
export async function watchChild(watch: Watch): Promise<void> {
	let failures = 0;
	let notice = watch.notice;
	/** How far into BACKOFF a child that stays stopped has got. */
	let step = 0;
	let lastStatus: string | undefined;
	/**
	 * Asking when a stopped child works again, not when it stops. An error episode that began before this watch is
	 * resumed the same way: the child may have recovered meanwhile, and a plain wait would answer at once.
	 */
	let forWork = notice === "error" && watch.ops.canWaitForWork;
	const pause = (ms: number) => sleep(Math.max(0, ms), undefined, { signal: watch.signal }).catch(() => {});

	while (!watch.signal.aborted) {
		const startedAt = Date.now();
		let hostWait = await watch.ops.wait(watch.child, WAIT_SEC, watch.signal, forWork);
		if (watch.signal.aborted) return;
		// The notice said the child may recover, and a wait for work that ran out of time can have missed it working.
		// Before that counts against the child, the host is asked once more. A probe that gives no answer is unknown, and
		// not a sign that the child is idle.
		let unknown = false;
		if (forWork && notice === "error" && hostWait.timedOut) {
			const status = await watch.ops.status?.(watch.child, watch.signal);
			if (watch.signal.aborted) return;
			if (status === undefined) unknown = true;
			else hostWait = { ...hostWait, status };
		}

		// Working: the host says so, or the wait for a stop ran out of time, or the wait for work ended.
		const working = hostWait.status === "working" || (forWork ? !hostWait.timedOut && !hostWait.error : hostWait.timedOut);
		// The program is over when the host says it exited, or answers a failed wait with "no such child".
		let over = !working && hostWait.exited ? `the child ${hostWait.exited}` : undefined;
		if (!working && hostWait.error) {
			const reason = await watch.ops.gone(watch.child, watch.signal);
			if (watch.signal.aborted) return;
			if (reason !== undefined) over = `gone (${reason})`;
		}

		const next = await watch.commit(async (verdict, finishedAlready) => {
			let finished = finishedAlready;
			if (working) {
				if (notice) {
					notice = undefined;
					watch.onWorking();
				}
				watch.onNote(undefined);
				failures = 0;
				step = 0;
				forWork = false;
				return "gap";
			}

			// A wait for work that did not end in work found the child still stopped, and has nothing new to say.
			const unchanged = forWork;
			if (!unchanged) watch.onNote(hostWait.note);
			failures = hostWait.error ? failures + 1 : 0;

			// A result in the file still wins over an exit.
			if (over) {
				await watch.onGone(verdict.status === "pending" ? failedWith(verdict, over) : verdict);
				return "done";
			}

			// A provider error Pi may retry shows in the file before Pi retries it, so it is not a result yet.
			const retrying = verdict.status === "failed" && verdict.transient === true;
			// A result in the file is the child's result, whatever the host manages to say.
			if (!finished && verdict.status !== "pending" && !retrying) {
				watch.onSettled(verdict);
				finished = true;
			}

			if (hostWait.error) {
				if (failures >= MAX_HOST_FAILURES && !finished) {
					watch.onSettled(failedWith(verdict, `lost contact with the host (${hostWait.error})`));
					return "done";
				}
				// With the result out, the child's end is all that is left to see, so a host that keeps failing is asked again, less and less often.
				return finished ? { pause: BACKOFF[Math.min(failures - 1, BACKOFF.length - 1)] * watch.cycleMs } : "gap";
			}

			const { status } = hostWait;
			if (!finished) {
				if (notice === "error") {
					// The notice said the child may recover. It has not worked since, so it did not, unless the host could not say.
					if (!unknown) watch.onSettled(retrying ? verdict : failedWith(verdict, `the child is in error and not working${hostWait.note ? ` (${hostWait.note})` : ""}`));
				} else if (!unchanged) {
					if (status !== lastStatus) {
						lastStatus = status;
						step = 0;
					}
					// The episode the parent was told about is over once the status is something else.
					if (notice && status !== notice) {
						notice = undefined;
						watch.onWorking();
					}
					if (status === "error" || retrying) {
						notice = "error";
						watch.onNotice("error", hostWait.note, verdict);
					} else if (status === "blocked" && notice !== "blocked") {
						notice = "blocked";
						watch.onNotice("blocked", hostWait.note, verdict);
					}
				}
			}

			if (unchanged) return "gap";
			if (watch.ops.canWaitForWork) {
				forWork = true;
				return "next";
			}
			const wait = BACKOFF[Math.min(step, BACKOFF.length - 1)] * watch.cycleMs;
			step += 1;
			return { pause: wait };
		});

		if (next === "stale" || next === "done") return;
		if (next === "gap") await pause(watch.cycleMs - (Date.now() - startedAt));
		else if (next !== "next") await pause(next.pause);
	}
}
