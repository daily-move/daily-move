// The public API files: what a program is given, and what it is never given.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openApi, scoreApi, writeApi } from "../src/api.ts";
import type { Forecast } from "../src/patterns.ts";

const NOW = new Date("2026-12-08T00:10:00Z");
const LATER = Math.floor(NOW.getTime() / 1000) + 3600;

function forecast(over: Partial<Forecast> & { id: string }): Forecast {
  return {
    pool: { name: `${over.id} / SOL`, address: `addr-${over.id}`, link: `https://www.geckoterminal.com/solana/pools/addr-${over.id}` },
    madeAt: "2026-12-08T00:06:00.000Z",
    day: "2026-12-08 00:00 UTC",
    checkDay: "2026-12-08 03:00 UTC",
    pattern: { id: "spike", label: "volume at least 3 times the average of its previous hours" },
    probabilityPct: 60,
    cases: 100,
    hits: 70,
    basePct: 37,
    statement: "60% likely that this pool's volume falls below half.",
    status: "open",
    grain: "1h",
    checkStart: LATER,
    rules: 2,
    learnedPct: 70,
    ...over,
  } as Forecast;
}

test("open.json lists only forecasts still waiting, surest first, and says what they are not", () => {
  const ledger = [
    forecast({ id: "A", probabilityPct: 61 }),
    forecast({ id: "B", probabilityPct: 77 }),
    forecast({ id: "DONE", status: "hit", probabilityPct: 90 }),
    forecast({ id: "OLD", rules: undefined, probabilityPct: 95 }), // made under the first rules: not listed
  ];
  const api = openApi(ledger, NOW);
  assert.deepEqual(api.forecasts.map((f) => f.id), ["B", "A"]);
  assert.equal(api.count, 2);
  assert.equal(api.asOf, NOW.toISOString());
  assert.match(api.notice, /never about prices\. Not advice to buy or sell/);
  assert.match(api.data, /CoinGecko API/);
  assert.equal(api.forecasts[0].expects, "below half");
  assert.equal(api.forecasts[0].historyAlonePct, 70);
  assert.equal(api.forecasts[0].anyPoolPct, 37);
  assert.equal(api.forecasts[0].checkedAfter, new Date((LATER + 3600) * 1000).toISOString());
  // Only what the page already shows: no proof rows, no request addresses, nothing internal.
  assert.deepEqual(Object.keys(api.forecasts[0]).sort(), ["anyPoolPct", "checkedAfter", "expects", "historyAlonePct", "id", "madeAt", "modelPct", "pattern", "pool", "probabilityPct", "statement", "statisticsPct"]);
});

test("score.json gives the agent's error beside the three plain guesses, and claims nothing when nothing is checked", () => {
  const checked = [
    ...Array.from({ length: 14 }, (_, i) => forecast({ id: `h${i}`, status: "hit", probabilityPct: 80 })),
    ...Array.from({ length: 6 }, (_, i) => forecast({ id: `m${i}`, status: "miss", probabilityPct: 35 })),
    forecast({ id: "open" }),
  ];
  const api = scoreApi(checked, NOW);
  assert.equal(api.made, 21);
  assert.equal(api.checked, 20);
  assert.equal(api.happened, 14);
  assert.deepEqual(api.plainGuesses.map((g) => g.id), ["coin", "usual", "own", "speed"]);
  assert.equal(api.plainGuesses[0].error, 25);
  assert.ok(api.agentError! < Math.min(...api.plainGuesses.map((g) => g.error)));
  assert.ok(api.closerThanBestPlainGuessPct! > 0);

  const empty = scoreApi([forecast({ id: "open" })], NOW);
  assert.equal(empty.agentError, null);
  assert.equal(empty.closerThanBestPlainGuessPct, null);
  assert.deepEqual(empty.plainGuesses, []);
});

test("the two files are written where the publishing step looks, as valid JSON", () => {
  const site = mkdtempSync(join(tmpdir(), "daily-move-api-"));
  writeApi(site, [forecast({ id: "A" })], NOW);
  assert.equal(JSON.parse(readFileSync(join(site, "api", "v1", "open.json"), "utf8")).count, 1);
  assert.equal(JSON.parse(readFileSync(join(site, "api", "v1", "score.json"), "utf8")).made, 1);
});
