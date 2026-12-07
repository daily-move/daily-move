// The fastest speed: hour by hour. Same rules as the other two.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Coingecko } from "../src/coingecko.ts";
import { reportFinding } from "../src/find.ts";
import { resolve, score } from "../src/ledger.ts";
import { HOURLY, casesOf, forecastsFor, learn, QUESTIONS, type PoolHistory } from "../src/patterns.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 1) / 1000; // 1 Nov 2026, 00:00 UTC
const iso = (t: number) => new Date(t * 1000).toISOString();
const hour = (t: number, volume: number) => [t, 1, 1, 1, 1, volume];

/** Quiet hours, one burst hour, quiet again. */
function bursty(address: string, start: number): PoolHistory {
  const hours = [0, 1, 2, 3].map((i) => hour(start + i * HOUR, 4_000));
  hours.push(hour(start + 4 * HOUR, 90_000), hour(start + 5 * HOUR, 6_000), hour(start + 6 * HOUR, 4_000), hour(start + 7 * HOUR, 4_000), hour(start + 8 * HOUR, 4_000));
  return { address, name: `B${address} / SOL`, createdAt: iso(start - 90 * DAY), candles: [], hours };
}
const flat = (address: string): PoolHistory => ({ address, name: `F${address} / SOL`, createdAt: iso(T0 - 90 * DAY), candles: [], hours: Array.from({ length: 14 }, (_, i) => hour(T0 + i * HOUR, 4_000)) });
const world = () => [...Array.from({ length: 80 }, (_, i) => bursty(`b${i}`, T0 + (i % 5) * HOUR)), ...Array.from({ length: 40 }, (_, i) => flat(`f${i}`))];
const NOW = iso(T0 + 3 * DAY + 14 * HOUR + 20 * 60); // 14:20, inside the 14:00 hour

test("an hour is a case once the hour that decides it is over, and hours under $500 are ignored", () => {
  const fade = QUESTIONS.find((q) => q.id === "1h-fade1")!;
  const pool = bursty("x", T0);
  assert.equal(casesOf(pool, iso(T0 + 5 * HOUR + 60), fade).some((c) => c.day.t === T0 + 4 * HOUR), false);
  const burst = casesOf(pool, NOW, fade).find((c) => c.day.t === T0 + 4 * HOUR)!;
  assert.equal(burst.hit, true); // 6,000 is below half of 90,000

  const quiet: PoolHistory = { address: "q", name: "Q / SOL", createdAt: null, candles: [], hours: [hour(T0, 499), hour(T0 + HOUR, 1)] };
  assert.equal(casesOf(quiet, NOW, fade).length, 0);
});

test("the agent learns hour by hour only when it has hours to learn from, and says so in hours", () => {
  const blocksOnly: PoolHistory = { address: "d", name: "D / SOL", createdAt: null, candles: [], blocks: [hour(T0, 50_000)] };
  assert.equal(learn([blocksOnly], NOW).questions.some((q) => q.grain === "1h"), false);

  const learned = learn(world(), NOW);
  const one = learned.questions.find((q) => q.id === "1h-fade1")!;
  const three = learned.questions.find((q) => q.id === "1h-fade3")!;
  assert.equal(one.horizonLabel, "1 hour");
  assert.equal(three.horizonLabel, "3 hours");
  assert.match(one.outcome, /hourly volume 1 hour later was below half of that hour's volume/);
  const spike = one.patterns.find((p) => p.id === "spike")!;
  assert.equal(spike.holds, true);
  assert.match(spike.label, /average of its previous hours/);
  assert.ok(learned.hourCases > 0);
});

test("an hourly forecast names its two hours and is settled an hour later, from hourly candles", async () => {
  const learned = learn(world(), NOW);
  const current = T0 + 3 * DAY + 14 * HOUR;
  const live: PoolHistory = { address: "LIVE", name: "LIVE / SOL", createdAt: iso(T0 - 90 * DAY), candles: [], hours: [...[4, 3, 2, 1].map((i) => hour(current - i * HOUR, 4_000)), hour(current, 70_000)] };
  const made = forecastsFor(live, learned, NOW);
  const one = made.find((f) => f.horizonLabel === "1 hour")!;
  assert.equal(one.grain, "1h");
  assert.equal(one.id, "2026-11-04 14:00 UTC:LIVE:1h");
  assert.match(one.statement, /volume in the hour from 2026-11-04 15:00 UTC is below half of its volume in the hour from 2026-11-04 14:00 UTC\./);
  assert.ok(made.some((f) => f.horizonLabel === "3 hours"));
  assert.equal(new Set(made.map((f) => f.id)).size, made.length);

  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify({ data: { attributes: { ohlcv_list: [hour(current + HOUR, 90_000), hour(current, 100_000)] } } }), { status: 200 });
  }) as typeof fetch;
  const ledger = [one];
  const client = new Coingecko({ fetchImpl });
  assert.equal((await resolve(ledger, client, new Date((current + 2 * HOUR - 60) * 1000))).length, 0); // 15:59, the 15:00 hour is still running
  await resolve(ledger, client, new Date((current + 2 * HOUR + 60) * 1000));
  assert.match(urls[0], /\/ohlcv\/hour/);
  assert.equal(ledger[0].status, "miss"); // 90,000 is not below half of 100,000
  assert.equal(ledger[0].dayVolumeUsd, 100_000);

  const finding = reportFinding(ledger[0], score(ledger))!;
  assert.match(finding.what, /1 hour later\. The forecast did not come true\./);
  assert.match(finding.facts[0].label, /Volume in the hour from 2026-11-04 14:00 UTC/);
  assert.equal(HOURLY.seconds, HOUR);
});
