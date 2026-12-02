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

interface Watch {
	child: ChildRef;
	ops: HostOps;
	/** Judge the child from its session file. */
	judge(): Verdict;
	/** The shortest time between two host waits, and the first pause when a stopped child is asked about again. */
	cycleMs: number;
	signal: AbortSignal;
	/** The notice already sent for the child's current stop, so a reload does not send it again. */
	notice: Notice | undefined;
	/** The child's result is already out (queued, sent or read), so only the end of the child still matters. */
	finished(): boolean;
	/** What the host said when it reported the child stopped, for a child with no result yet. */
	onNote(note: string | undefined): void;
	/** The child is blocked or in error. Called once per episode. */
	onNotice(notice: Notice, note: string | undefined, verdict: Verdict): void;
	/** The child works again, which ends the episode. */
	onWorking(): void;
	/** The child has a result, or is lost to the host. Called once with a complete or failed verdict. */
	onSettled(verdict: Verdict): void;
	/** The host says the child's program is over: it exited, or the host no longer has it. Called once like `onSettled`. */
	onGone(verdict: Verdict): void;
}

/**
 * Watch one child without ever holding a tool call open. The host wait returns when the child stops working or
 * after WAIT_SEC. A stop that settles nothing is not polled: the TUI waits for the child to work again, and the App
 * asks again after a growing pause. A child that is blocked or in error is reported once. One in error fails when
 * the host no longer shows it working after that. One that exited or is gone is over, and settles with its result,
 * or as failed when it has none. After a result, the watch goes on for the end of the child alone, and a host that
 * fails meanwhile is asked again after a growing pause, never given up on.
 */
export async function watchChild(watch: Watch): Promise<void> {
	let failures = 0;
	let notice = watch.notice;
	/** How far into BACKOFF a child that stays stopped has got. */
	let step = 0;
	let lastStatus: string | undefined;
	/** Asking when a stopped child works again, not when it stops. */
	let forWork = false;
	const pause = (ms: number) => sleep(Math.max(0, ms), undefined, { signal: watch.signal }).catch(() => {});

	while (!watch.signal.aborted) {
		const startedAt = Date.now();
		let hostWait = await watch.ops.wait(watch.child, WAIT_SEC, watch.signal, forWork);
		if (watch.signal.aborted) return;
		// The notice said the child may recover, and a wait for work that ran out of time can have missed it working.
		// Before that counts against the child, the host is asked once more.
		if (forWork && notice === "error" && hostWait.timedOut) {
			hostWait = { ...hostWait, status: await watch.ops.status?.(watch.child, watch.signal) };
			if (watch.signal.aborted) return;
		}
		const gap = () => pause(watch.cycleMs - (Date.now() - startedAt));

		// Working: the host says so, or the wait for a stop ran out of time, or the wait for work ended.
		const working = hostWait.status === "working" || (forWork ? !hostWait.timedOut && !hostWait.error : hostWait.timedOut);
		if (working) {
			if (notice) {
				notice = undefined;
				watch.onWorking();
			}
			watch.onNote(undefined);
			failures = 0;
			step = 0;
			forWork = false;
			await gap();
			continue;
		}

		// A wait for work that did not end in work found the child still stopped, and has nothing new to say.
		const unchanged = forWork;
		if (!unchanged) watch.onNote(hostWait.note);
		failures = hostWait.error ? failures + 1 : 0;
		const verdict = watch.judge();
		let finished = watch.finished();

		// The program is over when the host says it exited, or answers a failed wait with "no such child". A result in the file still wins.
		let over = hostWait.exited ? `the child ${hostWait.exited}` : undefined;
		if (hostWait.error) {
			const reason = await watch.ops.gone(watch.child, watch.signal);
			if (watch.signal.aborted) return;
			if (reason !== undefined) over = `gone (${reason})`;
		}
		if (over) return watch.onGone(verdict.status === "pending" ? failedWith(verdict, over) : verdict);

		// A provider error Pi may retry shows in the file before Pi retries it, so it is not a result yet.
		const retrying = verdict.status === "failed" && verdict.transient === true;
		// A result in the file is the child's result, whatever the host manages to say.
		if (!finished && verdict.status !== "pending" && !retrying) {
			watch.onSettled(verdict);
			finished = true;
		}

		if (hostWait.error) {
			if (failures >= MAX_HOST_FAILURES && !finished) return watch.onSettled(failedWith(verdict, `lost contact with the host (${hostWait.error})`));
			// With the result out, the child's end is all that is left to see, so a host that keeps failing is asked again, less and less often.
			await (finished ? pause(BACKOFF[Math.min(failures - 1, BACKOFF.length - 1)] * watch.cycleMs) : gap());
			continue;
		}

		const { status } = hostWait;
		if (!finished) {
			if (notice === "error") {
				// The notice said the child may recover. It has not worked since, so it did not.
				watch.onSettled(retrying ? verdict : failedWith(verdict, `the child is in error and not working${hostWait.note ? ` (${hostWait.note})` : ""}`));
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

		if (unchanged) {
			await gap();
		} else if (watch.ops.canWaitForWork) {
			forWork = true;
		} else {
			await pause(BACKOFF[Math.min(step, BACKOFF.length - 1)] * watch.cycleMs);
			step += 1;
		}
	}
}
