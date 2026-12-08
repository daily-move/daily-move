// The score on top: held to a guess that knows the forecast's speed, and counting only
// forecasts that were on Solana before their outcome once the record is stamped.

import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreApi } from "../src/api.ts";
import { doubtBlock } from "../src/doubt.ts";
import { provenBeforeOutcome, score } from "../src/ledger.ts";
import { PROVEN_BASIS, meter, rivalBlock } from "../src/page.ts";
import type { Forecast } from "../src/patterns.ts";
import { renderRecord } from "../src/record.ts";

const HOUR = 3600;
const CHECK = Date.parse("2026-12-08T05:00:00Z") / 1000; // the hour that decides it

function forecast(over: Partial<Forecast> & { id: string }): Forecast {
  return {
    pool: { name: `${over.id} / SOL`, address: `addr-${over.id}`, link: "" },
    madeAt: "2026-12-08T03:06:00.000Z",
    day: "2026-12-08 02:00 UTC",
    checkDay: "2026-12-08 05:00 UTC",
    pattern: { id: "spike", label: "a spike" },
    probabilityPct: 60,
    cases: 100,
    hits: 70,
    basePct: 37,
    statement: "60% likely that this pool's volume falls below half.",
    status: "hit",
    grain: "1h",
    start: CHECK - 3 * HOUR,
    checkStart: CHECK,
    rules: 2,
    ...over,
  } as Forecast;
}

test("the agent is also held to a guess that knows only how fast the forecast is", () => {
  // Hourly forecasts all came true, six-hourly ones never did, and the agent said 60% on all of them.
  const mixed = [...Array.from({ length: 10 }, (_, i) => forecast({ id: `h${i}` })), ...Array.from({ length: 10 }, (_, i) => forecast({ id: `s${i}`, grain: "6h", status: "miss" }))];
  const total = score(mixed);
  assert.deepEqual(total.rivals.map((r) => r.id), ["coin", "usual", "own", "speed"]);
  assert.equal(total.rivals.find((r) => r.id === "own")!.brier, 0.25);
  assert.equal(total.rivals.find((r) => r.id === "speed")!.brier, 0); // it knows the speed, and the speed decided everything
  assert.ok(total.skill! < 0, "the agent is behind that guess, and the score says so");
  assert.match(rivalBlock(total), /Here are four, scored on the same 20 checked forecasts/);
  assert.match(rivalBlock(total), /The agent is ahead of \d of the 4\. The plain guess is ahead\./);
  // At one speed the fourth guess is the third.
  const hourly = score(mixed.slice(0, 10).map((f, i) => (i < 3 ? { ...f, status: "miss" as const } : f)));
  assert.equal(hourly.rivals.find((r) => r.id === "speed")!.brier, hourly.rivals.find((r) => r.id === "own")!.brier);
});

test("the strictest set: made before its period began, and on Solana before its outcome", () => {
  const late = forecast({ id: "LATE", madeAt: "2026-12-08T05:06:00.000Z" }); // its hour had begun
  const early = forecast({ id: "EARLY" });
  const first = forecast({ id: "FIRSTRULES", rules: undefined });
  const open = forecast({ id: "OPEN", status: "open" });
  const unstamped = forecast({ id: "UNSTAMPED" }); // beyond what any good stamp covers
  const ledger = [late, early, first, open, unstamped];
  const chain = [{ hash: "h1" }];
  const stamps = [
    { hash: "h1", upTo: 4, at: "2026-12-08T03:07:00.000Z", signature: "sig", address: "wallet" },
    { hash: "not-a-seal", upTo: 99, at: "2026-12-08T03:07:00.000Z", signature: "sig", address: "wallet" }, // matches no seal: proves nothing
  ];
  assert.deepEqual(provenBeforeOutcome(ledger, chain, stamps).map((f) => f.id), ["EARLY"]);
  // A stamp sent after the outcome proves nothing about what came first.
  assert.deepEqual(provenBeforeOutcome(ledger, chain, [{ ...stamps[0], at: "2026-12-08T06:30:00.000Z" }]), []);
  assert.deepEqual(provenBeforeOutcome(ledger, chain, []), []);
});

test("once the record is stamped, the score on top is of the strictest set, and the wider count is said beside it", () => {
  // Twelve proven forecasts that the agent got wrong, and forty older ones it got right.
  const older = Array.from({ length: 40 }, (_, i) => forecast({ id: `old${i}`, probabilityPct: i % 4 === 0 ? 30 : 80, status: i % 4 === 0 ? "miss" : "hit" }));
  const proven = Array.from({ length: 12 }, (_, i) => forecast({ id: `new${i}`, probabilityPct: i % 2 ? 80 : 30, status: i % 2 ? "miss" : "hit" }));
  const ledger = [...older, ...proven];
  const chain = [{ at: "2026-12-08T03:07:00.000Z", upTo: 52, hash: "h1" }];
  const stamps = [{ hash: "h1", upTo: 52, at: "2026-12-08T03:07:00.000Z", signature: "sig", address: "wallet" }];
  // Only the last twelve were stamped before their outcome: the older ones were decided two days earlier.
  for (const f of older) Object.assign(f, { madeAt: "2026-12-06T03:06:00.000Z", checkStart: CHECK - 48 * HOUR, start: CHECK - 51 * HOUR });
  assert.equal(provenBeforeOutcome(ledger, chain, stamps).length, 12);

  const page = renderRecord({ ledger, diary: [], now: new Date("2026-12-08T09:00:00Z"), chain: chain as any, stamps });
  assert.match(page, /▼ \d+%/);
  assert.match(page, new RegExp(`12 forecasts checked ${PROVEN_BASIS}`));
  assert.match(page, /Counting all 52 checked forecasts under its current rules, including those from before the hourly Solana stamps began, it was \d+% better than a plain guess\./);
  // Without stamps the page keeps the wider score on top.
  assert.match(renderRecord({ ledger, diary: [], now: new Date("2026-12-08T09:00:00Z") }), /52 forecasts checked under its current rules/);
  assert.match(meter(score(ledger)), /checked under its current rules/);

  const api = scoreApi(ledger, new Date("2026-12-08T09:00:00Z"), chain as any, stamps);
  assert.equal(api.onSolanaBeforeOutcome?.checked, 12);
  assert.ok(api.onSolanaBeforeOutcome!.closerThanBestPlainGuessPct! < 0);
  assert.ok(api.closerThanBestPlainGuessPct! > 0);
  assert.equal(scoreApi(ledger, new Date("2026-12-08T09:00:00Z")).onSolanaBeforeOutcome, null);
});

test("a range whose low end prints as 0% is not said to stay above zero", () => {
  // Barely ahead: the low end of the range rounds to zero or below.
  const barely = Array.from({ length: 60 }, (_, i) => forecast({ id: `b${i}`, pool: { name: `P${i} / SOL`, address: `p${i}`, link: "" }, probabilityPct: 52, status: i % 2 ? "hit" : "miss" }));
  const block = doubtBlock(barely);
  if (/<b class="num">0%<\/b> and/.test(block) || /<b class="num">−\d+%<\/b> and/.test(block)) assert.doesNotMatch(block, /stays above zero/);
});
