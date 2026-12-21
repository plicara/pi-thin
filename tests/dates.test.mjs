import test from "node:test";
import assert from "node:assert/strict";

import { formatNow, formatWhen } from "../src/dates.ts";

test("timestamps are shown in local time with weekday and age", () => {
	const now = new Date(2026, 11, 21, 0, 30);
	const when = (...parts) => formatWhen(new Date(...parts).toISOString(), now);
	assert.equal(formatNow(now), "Mon 2026-12-21 00:30");
	assert.equal(when(2026, 11, 21, 0, 5), "Mon 2026-12-21 00:05 (today)");
	assert.equal(when(2026, 11, 20, 23, 55), "Sun 2026-12-20 23:55 (yesterday)");
	assert.equal(when(2026, 11, 8, 11, 4), "Tue 2026-12-08 11:04 (13 days ago)");
	assert.equal(when(2026, 11, 22, 9, 0), "Tue 2026-12-22 09:00");
	assert.equal(formatWhen("", now), "unknown time");
	assert.equal(formatWhen("garbage", now), "unknown time");
});
