// The fast speed: the same learning and the same honesty, in 6-hour blocks,
// so that forecasts come due within hours.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Coingecko } from "../src/coingecko.ts";
import { reportFinding } from "../src/find.ts";
import { resolve, score } from "../src/ledger.ts";
import { SIX_HOURS, casesOf, forecastsFor, learn, QUESTIONS, toBlocks, viewOf, type Forecast, type PoolHistory } from "../src/patterns.ts";

const HOUR = 3600;
const BLOCK = 6 * HOUR;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 1) / 1000; // 1 Nov 2026, 00:00 UTC
const iso = (t: number) => new Date(t * 1000).toISOString();
const block = (t: number, volume: number) => [t, 1, 1, 1, 1, volume];
const fade1 = QUESTIONS.find((q) => q.id === "6h-fade1")!;

test("hourly candles add up into 6-hour blocks aligned to UTC", () => {
  const hourly = [
    [T0 + 7 * HOUR, 2, 5, 2, 4, 100],
    [T0 + 6 * HOUR, 1, 3, 0.5, 2, 50], // given newest first, as the API does
    [T0 + 12 * HOUR, 4, 4, 4, 4, 7],
  ];
  const blocks = toBlocks(hourly);
  assert.deepEqual(blocks, [
    [T0 + 6 * HOUR, 1, 5, 0.5, 4, 150],
    [T0 + 12 * HOUR, 4, 4, 4, 4, 7],
  ]);
});

/** Quiet blocks, then one burst block, then quiet again. */
function bursty(address: string, start: number): PoolHistory {
  const blocks = [0, 1, 2, 3].map((i) => block(start + i * BLOCK, 20_000));
  blocks.push(block(start + 4 * BLOCK, 400_000), block(start + 5 * BLOCK, 30_000), block(start + 6 * BLOCK, 20_000), block(start + 7 * BLOCK, 20_000));
  return { address, name: `B${address} / SOL`, createdAt: iso(start - 90 * DAY), candles: [], blocks };
}
function flat(address: string, start: number): PoolHistory {
  return { address, name: `F${address} / SOL`, createdAt: iso(start - 90 * DAY), candles: [], blocks: Array.from({ length: 12 }, (_, i) => block(start + i * BLOCK, 20_000)) };
}
function world(): PoolHistory[] {
  return [...Array.from({ length: 80 }, (_, i) => bursty(`b${i}`, T0 + (i % 4) * BLOCK)), ...Array.from({ length: 40 }, (_, i) => flat(`f${i}`, T0))];
}
const NOW = iso(T0 + 10 * DAY + 13 * HOUR); // inside the 12:00 block

test("a block is a case once the block that decides it is over; the dollar floor is a quarter of the daily one", () => {
  const pool = bursty("x", T0);
  const early = casesOf(pool, iso(T0 + 5 * BLOCK + 60), fade1); // the block after the burst is still running
  assert.equal(early.some((c) => c.day.t === T0 + 4 * BLOCK), false);
  const later = casesOf(pool, NOW, fade1);
  const burst = later.find((c) => c.day.t === T0 + 4 * BLOCK)!;
  assert.equal(burst.hit, true); // 30,000 is below half of 400,000
  assert.equal(burst.laterVolume, 30_000);

  const quiet: PoolHistory = { address: "q", name: "Q / SOL", createdAt: null, candles: [], blocks: [block(T0, 2_400), block(T0 + BLOCK, 1)] };
  assert.equal(casesOf(quiet, NOW, fade1).length, 0); // 2,400 is under the 2,500 floor
});

test("the view of a block uses the blocks before it, and the pool's age in days", () => {
  const view = viewOf(bursty("x", T0), 4, SIX_HOURS)!;
  assert.deepEqual(view.earlierVolumes, [20_000, 20_000, 20_000, 20_000]);
  assert.equal(view.ageDays, 91); // created 90 days before, burst on the second day
});

test("the agent learns at the fast speed only when it has blocks to learn from", () => {
  const daily: PoolHistory = { address: "d", name: "D / SOL", createdAt: null, candles: [block(T0, 50_000)] };
  assert.equal(learn([daily], NOW).questions.some((q) => q.grain === "6h"), false);

  const learned = learn(world(), NOW);
  const fade = learned.questions.find((q) => q.id === "6h-fade1")!;
  assert.equal(fade.horizonLabel, "6 hours");
  assert.match(fade.outcome, /6-hour volume 6 hours later was below half of that block's volume/);
  const spike = fade.patterns.find((p) => p.id === "spike")!;
  assert.equal(spike.holds, true);
  assert.match(spike.label, /previous 6-hour blocks/);
  assert.ok(learned.blockCases > 0);
});

test("a fast forecast names its two blocks by the hour, and is made once per block", () => {
  const learned = learn(world(), NOW);
  const current = T0 + 10 * DAY + 12 * HOUR;
  const live: PoolHistory = {
    address: "live",
    name: "LIVE / SOL",
    createdAt: iso(T0 - 90 * DAY),
    candles: [],
    blocks: [...[4, 3, 2, 1].map((i) => block(current - i * BLOCK, 20_000)), block(current, 300_000)],
  };
  const made = forecastsFor(live, learned, NOW);
  const six = made.find((f) => f.horizonLabel === "6 hours")!;
  assert.equal(six.grain, "6h");
  assert.equal(six.day, "2026-11-11 12:00 UTC");
  assert.equal(six.checkDay, "2026-11-11 18:00 UTC");
  assert.equal(six.checkStart, current + BLOCK);
  assert.match(six.statement, /volume in the 6 hours from 2026-11-11 18:00 UTC is below half of its volume in the 6 hours from 2026-11-11 12:00 UTC\./);
  assert.equal(six.id, "2026-11-11 12:00 UTC:live:6h");
  assert.equal(new Set(made.map((f) => f.id)).size, made.length);

  const stale = { ...live, blocks: live.blocks!.slice(0, -1) }; // nothing traded in the current block yet
  assert.deepEqual(forecastsFor(stale, learned, NOW), []);
});

// ---------- settling a fast forecast ----------

function fast(over: Partial<Forecast> = {}): Forecast {
  const start = Date.UTC(2026, 11, 6, 12) / 1000;
  return {
    id: "2026-12-06 12:00 UTC:POOL:6h",
    pool: { name: "P / SOL", address: "POOL", link: "https://www.geckoterminal.com/solana/pools/POOL" },
    madeAt: "2026-12-06T13:00:00.000Z",
    day: "2026-12-06 12:00 UTC",
    checkDay: "2026-12-06 18:00 UTC",
    pattern: { id: "spike", label: "volume at least 3 times the average of its previous 6-hour blocks" },
    probabilityPct: 60,
    cases: 50,
    hits: 30,
    basePct: 20,
    statement: "60% likely that this pool's volume in the 6 hours from 2026-12-06 18:00 UTC is below half of its volume in the 6 hours from 2026-12-06 12:00 UTC.",
    status: "open",
    question: "6h-fade1",
    expect: "below",
    baseLabel: "any pool in any 6-hour block",
    grain: "6h",
    horizonLabel: "6 hours",
    start,
    checkStart: start + BLOCK,
    ...over,
  };
}

function hourlyClient(hours: number[][]) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify({ data: { attributes: { ohlcv_list: hours } } }), { status: 200 });
  }) as typeof fetch;
  return { client: new Coingecko({ fetchImpl }), urls };
}
const noon = Date.UTC(2026, 11, 6, 12) / 1000;
const hours = (from: number, volumes: number[]) => volumes.map((v, i) => [from + i * HOUR, 1, 1, 1, 1, v]);

test("a fast forecast is settled from hourly candles, only after its block has ended", async () => {
  const data = [...hours(noon, [100_000, 100_000, 50_000, 50_000, 50_000, 50_000]), ...hours(noon + BLOCK, [10_000, 10_000, 10_000, 10_000, 10_000, 10_000])];

  const early = [fast()];
  const first = hourlyClient(data);
  assert.equal((await resolve(early, first.client, new Date("2026-12-06T23:59:00Z"))).length, 0);
  assert.equal(first.urls.length, 0);

  const ledger = [fast()];
  const second = hourlyClient(data);
  await resolve(ledger, second.client, new Date("2026-12-07T00:05:00Z"));
  assert.match(second.urls[0], /\/pools\/POOL\/ohlcv\/hour/);
  assert.equal(ledger[0].status, "hit");
  assert.equal(ledger[0].dayVolumeUsd, 400_000);
  assert.equal(ledger[0].checkVolumeUsd, 60_000);
});

test("no trading in the block checked is a fall; no data for the block of the forecast voids it", async () => {
  const silent = [fast()];
  await resolve(silent, hourlyClient(hours(noon, [100_000, 100_000])).client, new Date("2026-12-07T00:05:00Z"));
  assert.equal(silent[0].status, "hit");
  assert.equal(silent[0].checkVolumeUsd, 0);

  const lost = [fast()];
  await resolve(lost, hourlyClient(hours(noon + BLOCK, [5, 5])).client, new Date("2026-12-07T00:05:00Z"));
  assert.equal(lost[0].status, "void");
});

test("a pool's daily and fast forecasts are settled separately, each from its own candles", async () => {
  const daily = fast({ id: "d", grain: undefined, start: undefined, checkStart: undefined, horizonLabel: undefined, horizonDays: 1, day: "2026-12-05", checkDay: "2026-12-06", question: "fade1" });
  const ledger = [daily, fast()];
  const { client, urls } = hourlyClient([...hours(noon, [400_000]), ...hours(noon + BLOCK, [300_000])]);
  await resolve(ledger, client, new Date("2026-12-07T00:05:00Z"));
  assert.equal(urls.length, 2);
  assert.ok(urls.some((u) => u.includes("/ohlcv/day")) && urls.some((u) => u.includes("/ohlcv/hour")));
  assert.equal(ledger[1].status, "miss"); // 300,000 is not below half of 400,000
});

test("the report on a fast forecast speaks in hours", () => {
  const settled = fast({ status: "hit", dayVolumeUsd: 400_000, checkVolumeUsd: 60_000, call: "c1" });
  const finding = reportFinding(settled, score([settled]))!;
  assert.match(finding.what, /6 hours later\. The forecast came true\./);
  assert.match(finding.facts[0].label, /Volume in the 6 hours from 2026-12-06 12:00 UTC/);
  assert.equal(finding.facts[2].value, 15);
});
