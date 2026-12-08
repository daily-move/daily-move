// The agent stops forecasting at a speed where its own record is behind a plain guess,
// says so in its diary, and never stops the last speed it has.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PAUSE, keepDiary, pausedSpeeds, speedStandings, type DiaryEntry } from "../src/ledger.ts";
import type { Forecast } from "../src/patterns.ts";

const AT = "2026-12-08T01:06:00.000Z";

function forecast(id: string, grain: string | undefined, probabilityPct: number, status: "hit" | "miss" | "open"): Forecast {
  return {
    id,
    pool: { name: `${id} / SOL`, address: `addr-${id}`, link: "" },
    madeAt: AT,
    day: "2026-12-08 00:00 UTC",
    checkDay: "2026-12-08 03:00 UTC",
    pattern: { id: "spike", label: "a spike" },
    probabilityPct,
    cases: 100,
    hits: 70,
    basePct: 37,
    statement: "",
    status,
    grain,
    rules: 2,
  } as Forecast;
}

/** `count` forecasts at one speed. Good ones say 80% and mostly happen; bad ones say 80% and mostly do not. */
const run = (grain: string | undefined, count: number, good: boolean) =>
  Array.from({ length: count }, (_, i) => forecast(`${grain ?? "day"}-${i}`, grain, 80, (i % 5 === 0) !== good ? "hit" : "miss"));

test("a speed is behind only with enough checked forecasts and a score clearly below a plain guess", () => {
  const ledger = [...run("1h", 40, true), ...run("6h", 40, false), ...run(undefined, PAUSE.minSettled - 1, false)];
  const standing = Object.fromEntries(speedStandings(ledger).map((s) => [s.id, s.behind]));
  assert.deepEqual(standing, { "1h": false, "6h": true, day: false }); // the daily ones are as bad, but too few to judge
  assert.deepEqual([...pausedSpeeds(ledger, [])], ["speed:6h"]);
});

test("a stop is written in the diary once, sticks, and the last speed standing is never stopped", () => {
  const bad = [...run("1h", 40, false), ...run("6h", 40, false), ...run(undefined, 40, false)];
  const paused = pausedSpeeds(bad, []);
  assert.equal(paused.size, 2, "one speed is always kept");

  const ledger = [...run("1h", 40, true), ...run("6h", 40, false)];
  const diary: DiaryEntry[] = [];
  const speeds = (entries: DiaryEntry[]) => entries.filter((entry) => entry.key.startsWith("speed:")); // a pattern may be retired in the same breath
  const added = speeds(keepDiary(diary, null, ledger, "2026-12-08"));
  assert.equal(added.length, 1);
  assert.equal(added[0].key, "speed:6h");
  assert.match(added[0].text, /^Stopped forecasting in six-hour blocks: over 40 checked forecasts its percentages were \d+% further from what happened than a plain guess\. Those forecasts stay on the record and in the score\.$/);
  assert.equal(speeds(keepDiary(diary, null, ledger, "2026-12-09")).length, 0, "said once");

  // Later the speed's score recovers on paper; the stop still stands.
  const recovered = [...run("1h", 40, true), ...run("6h", 400, true)];
  assert.deepEqual([...pausedSpeeds(recovered, diary)], ["speed:6h"]);
  // A change of rules, made by people, gives every speed a fresh start.
  assert.deepEqual([...pausedSpeeds(recovered, [...diary, { date: "2026-12-10", kind: "changed", key: "rules", text: "" }])], []);
});
