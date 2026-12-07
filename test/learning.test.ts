import assert from "node:assert/strict";
import { test } from "node:test";
import { Coingecko } from "../src/coingecko.ts";
import { mergeHistory } from "../src/history.ts";
import { record, resolve, score } from "../src/ledger.ts";

test("history only grows: a pool that left today's lists is still remembered", () => {
  const old = { collectedAt: iso(T0 + 5 * DAY), pools: [burst("gone", T0), steady("kept", T0, 3)], calls: [] };
  const fresh = { collectedAt: iso(T0 + 9 * DAY), pools: [steady("kept", T0 + 2 * DAY, 4), steady("new", T0)], calls: [] };
  const merged = mergeHistory(old, fresh);
  assert.deepEqual(merged.pools.map((p) => p.address).sort(), ["gone", "kept", "new"]);
  const kept = merged.pools.find((p) => p.address === "kept")!;
  assert.equal(kept.candles.length, 6); // days 0-2 from before, 2-5 from now, day 2 counted once
  assert.ok(kept.candles.every((c, i) => i === 0 || c[0] > kept.candles[i - 1][0]));
  assert.equal(merged.collectedAt, fresh.collectedAt);
});
import { SETTINGS, beats, casesOf, forecastsFor, halfOf, learn, viewOf, type Forecast, type PoolHistory } from "../src/patterns.ts";

const DAY = 86_400;
const T0 = Date.UTC(2026, 9, 1) / 1000; // 1 Oct 2026, 00:00 UTC
const iso = (t: number) => new Date(t * 1000).toISOString();
const candle = (t: number, volume: number, open = 1, close = 1) => [t, open, Math.max(open, close), Math.min(open, close), close, volume];

/** A pool that opens with a huge first day and then dies down. */
function burst(address: string, start: number): PoolHistory {
  return {
    address,
    name: `BURST${address} / SOL`,
    createdAt: iso(start + 3600),
    candles: [candle(start, 5_000_000), candle(start + DAY, 900_000), candle(start + 2 * DAY, 200_000), candle(start + 3 * DAY, 40_000), candle(start + 4 * DAY, 15_000)],
  };
}

/** An old pool that trades about the same every day. */
function steady(address: string, start: number, days = 12): PoolHistory {
  return {
    address,
    name: `STEADY${address} / SOL`,
    createdAt: iso(start - 200 * DAY),
    candles: Array.from({ length: days }, (_, i) => candle(start + i * DAY, 300_000 + (i % 3) * 20_000)),
  };
}

function world(): PoolHistory[] {
  const pools: PoolHistory[] = [];
  for (let i = 0; i < 80; i++) pools.push(burst(`b${i}`, T0 + (i % 10) * DAY));
  for (let i = 0; i < 40; i++) pools.push(steady(`s${i}`, T0));
  return pools;
}
const NOW = iso(T0 + 40 * DAY + 3600);

test("a case is only counted once its outcome day is over", () => {
  const pool = burst("x", T0);
  const early = casesOf(pool, iso(T0 + 3 * DAY + 60)); // outcome day of the first candle is still running
  assert.equal(early.length, 0);
  const later = casesOf(pool, iso(T0 + 4 * DAY + 60));
  assert.equal(later.length, 1);
  assert.equal(later[0].hit, true); // 40,000 is below half of 5,000,000
});

test("a day with no candle counts as no trading", () => {
  const pool: PoolHistory = { address: "gone", name: "GONE / SOL", createdAt: null, candles: [candle(T0, 2_000_000)] };
  const cases = casesOf(pool, NOW);
  assert.equal(cases[0].laterVolume, 0);
  assert.equal(cases[0].hit, true);
});

test("days quieter than the floor are ignored", () => {
  const pool: PoolHistory = { address: "q", name: "Q / SOL", createdAt: null, candles: [candle(T0, SETTINGS.minVolumeUsd - 1), candle(T0 + 3 * DAY, 1)] };
  assert.equal(casesOf(pool, NOW).length, 0);
});

test("pool age comes from the creation date, and earlier days stop at a gap", () => {
  const pool: PoolHistory = {
    address: "a",
    name: "A / SOL",
    createdAt: iso(T0 + 100),
    candles: [candle(T0, 10), candle(T0 + DAY, 20), candle(T0 + 3 * DAY, 30), candle(T0 + 4 * DAY, 40)],
  };
  assert.equal(viewOf(pool, 0)!.ageDays, 0);
  assert.equal(viewOf(pool, 3)!.ageDays, 4);
  assert.deepEqual(viewOf(pool, 3)!.earlierVolumes, [30]); // the day before the gap is not "directly before"
});

test("a pool always lands in the same half", () => {
  assert.equal(halfOf("abc"), halfOf("abc"));
  assert.notEqual(halfOf("a"), halfOf("b"));
});

test("a pattern must clearly beat the base rate", () => {
  assert.equal(beats({ cases: 40, hits: 36, rate: 0.9 }, { cases: 400, hits: 160, rate: 0.4 }), true);
  assert.equal(beats({ cases: 40, hits: 18, rate: 0.45 }, { cases: 400, hits: 160, rate: 0.4 }), false);
  assert.equal(beats({ cases: 0, hits: 0, rate: 0 }, { cases: 400, hits: 160, rate: 0.4 }), false);
});

test("the agent learns the pattern that is really there, and confirms it on pools kept aside", () => {
  const learned = learn(world(), NOW);
  const fade = learned.questions.find((q) => q.id === "fade3")!;
  const young = fade.patterns.find((p) => p.id === "young")!;
  assert.equal(young.holds, true);
  assert.ok(young.confirmed.cases >= SETTINGS.minHoldout);
  assert.ok(young.confirmed.pools >= SETTINGS.minPools);
  assert.ok(young.confirmed.rate > fade.base.confirmed.rate);
  assert.equal(fade.patterns[0].holds, true); // patterns that hold are listed first
});

test("two conditions together are not trusted when they say no more than one alone", () => {
  const fade = learn(world(), NOW).questions.find((q) => q.id === "fade3")!;
  const pair = fade.patterns.find((p) => p.id === "young+heavy")!;
  assert.ok(pair.confirmed.rate > fade.base.confirmed.rate); // it looks good...
  assert.equal(pair.holds, false); // ...but "young" alone already says it
});

test("a pattern with too few cases is not trusted, however good it looks", () => {
  const few = [...Array.from({ length: 6 }, (_, i) => burst(`b${i}`, T0)), ...Array.from({ length: 40 }, (_, i) => steady(`s${i}`, T0))];
  const learned = learn(few, NOW);
  assert.equal(learned.questions.some((q) => q.patterns.some((p) => p.holds)), false);
});

test("a pattern that never occurred does not hold", () => {
  const learned = learn(world(), NOW);
  const halved = learned.questions[0].patterns.find((p) => p.id === "halved")!;
  assert.equal(halved.found.cases, 0);
  assert.equal(halved.holds, false);
});

test("a forecast is made only for a pool that matches a confirmed pattern today", () => {
  const learned = learn(world(), NOW);
  const today = T0 + 40 * DAY;
  const fresh: PoolHistory = { address: "new1", name: "NEW / SOL", createdAt: iso(today + 60), candles: [candle(today, 7_700_000)] };
  const made = forecastsFor(fresh, learned, NOW);
  assert.deepEqual(made.map((f) => f.horizonDays), [1, 3]); // one forecast per horizon, never two for the same day
  const forecast = made[1];
  assert.equal(forecast.status, "open");
  assert.equal(forecast.day, iso(today).slice(0, 10));
  assert.equal(forecast.checkDay, iso(today + 3 * DAY).slice(0, 10));
  assert.ok(forecast.probabilityPct > forecast.basePct);
  assert.ok(forecast.probabilityPct < 100); // never certainty
  assert.ok(forecast.statement.includes(String(forecast.probabilityPct)));

  const old = steady("old1", today - 11 * DAY, 12);
  assert.deepEqual(forecastsFor(old, learned, NOW), []);
});

test("no forecast from yesterday's candle", () => {
  const learned = learn(world(), NOW);
  const today = T0 + 40 * DAY;
  const stale: PoolHistory = { address: "stale", name: "STALE / SOL", createdAt: iso(today - DAY), candles: [candle(today - DAY, 9_000_000)] };
  assert.deepEqual(forecastsFor(stale, learned, NOW), []);
});

// ---------- the record of forecasts ----------

function forecast(over: Partial<Forecast> = {}): Forecast {
  return {
    id: "2026-12-05:POOL",
    pool: { name: "P / SOL", address: "POOL", link: "https://www.geckoterminal.com/solana/pools/POOL" },
    madeAt: "2026-12-05T18:00:00.000Z",
    day: "2026-12-05",
    checkDay: "2026-12-08",
    pattern: { id: "young+heavy", label: "young and heavy" },
    probabilityPct: 80,
    cases: 40,
    hits: 32,
    basePct: 40,
    statement: "80% likely.",
    status: "open",
    ...over,
  };
}

function clientWith(list: number[][]) {
  let requests = 0;
  const fetchImpl = (async () => {
    requests++;
    return new Response(JSON.stringify({ data: { attributes: { ohlcv_list: list } } }), { status: 200 });
  }) as typeof fetch;
  return { client: new Coingecko({ fetchImpl }), requests: () => requests };
}
const at = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000;

test("a forecast is not checked before its day is over", async () => {
  const ledger = [forecast()];
  const { client, requests } = clientWith([]);
  const settled = await resolve(ledger, client, new Date("2026-12-08T23:00:00Z"));
  assert.equal(settled.length, 0);
  assert.equal(requests(), 0);
  assert.equal(ledger[0].status, "open");
});

test("a forecast that came true is marked hit, with the figures and the request", async () => {
  const ledger = [forecast()];
  const { client } = clientWith([candle(at("2026-12-08"), 900_000), candle(at("2026-12-05"), 7_700_000)]);
  await resolve(ledger, client, new Date("2026-12-09T08:00:00Z"));
  assert.equal(ledger[0].status, "hit");
  assert.equal(ledger[0].dayVolumeUsd, 7_700_000);
  assert.equal(ledger[0].checkVolumeUsd, 900_000);
  assert.equal(ledger[0].call, "c1");
});

test("a forecast that did not come true is marked miss, not hidden", async () => {
  const ledger = [forecast()];
  const { client } = clientWith([candle(at("2026-12-08"), 6_000_000), candle(at("2026-12-05"), 7_700_000)]);
  await resolve(ledger, client, new Date("2026-12-09T08:00:00Z"));
  assert.equal(ledger[0].status, "miss");
});

test("no trading on the check day counts as a fall; a missing reference day voids the forecast", async () => {
  const quiet = [forecast()];
  await resolve(quiet, clientWith([candle(at("2026-12-05"), 7_700_000)]).client, new Date("2026-12-09T08:00:00Z"));
  assert.equal(quiet[0].status, "hit");
  assert.equal(quiet[0].checkVolumeUsd, 0);

  const lost = [forecast()];
  await resolve(lost, clientWith([candle(at("2026-12-08"), 10)]).client, new Date("2026-12-09T08:00:00Z"));
  assert.equal(lost[0].status, "void");
});

test("a forecast on record is never replaced", () => {
  const ledger = [forecast({ probabilityPct: 80 })];
  const added = record(ledger, [forecast({ probabilityPct: 99 }), forecast({ id: "2026-12-06:OTHER" })]);
  assert.equal(added, 1);
  assert.equal(ledger[0].probabilityPct, 80);
  assert.equal(ledger.length, 2);
});

test("the score counts misses and compares the agent with the plain base rate", () => {
  const ledger = [
    forecast({ id: "1", status: "hit" }),
    forecast({ id: "2", status: "hit" }),
    forecast({ id: "3", status: "miss" }),
    forecast({ id: "4", status: "open" }),
    forecast({ id: "5", status: "void" }),
  ];
  const s = score(ledger);
  assert.equal(s.made, 5);
  assert.equal(s.open, 1);
  assert.equal(s.settled, 3);
  assert.equal(s.hits, 2);
  assert.ok(Math.abs(s.brier! - (0.04 + 0.04 + 0.64) / 3) < 1e-9);
  assert.ok(Math.abs(s.rivals.find((r) => r.id === "usual")!.brier - (0.36 + 0.36 + 0.16) / 3) < 1e-9);
  assert.equal(s.rivals.find((r) => r.id === "coin")!.brier, 0.25);
  assert.ok(Math.abs(s.rivals.find((r) => r.id === "own")!.brier - (2 / 3) * (1 / 3)) < 1e-9); // two of three came true
  assert.equal(s.baseBrier, Math.min(...s.rivals.map((r) => r.brier))); // the agent is held to the best of the three
  assert.equal(score([]).brier, null);
});
