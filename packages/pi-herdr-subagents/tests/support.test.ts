import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { until } from "./support.ts";

test("until fails at its deadline when the condition never answers", async () => {
	// This wait has a bound of its own, well before the suite's: a condition that hangs is only ended by a deadline raced against it.
	const outcome = await Promise.race([
		until(() => new Promise<boolean>(() => {}), 200).then(
			() => "met",
			(error: Error) => error.message,
		),
		sleep(10_000, "still waiting", { ref: false }),
	]);

	assert.match(outcome, /not met in time/);
});

test("until returns as soon as a condition that answers late holds, and fails when one that answers never holds", async () => {
	let polls = 0;
	await until(async () => {
		await sleep(10);
		return ++polls >= 3;
	});
	assert.equal(polls, 3);

	await assert.rejects(until(() => false, 100), /not met in time/);
});
