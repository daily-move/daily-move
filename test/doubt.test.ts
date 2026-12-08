// The agent's own reasons to doubt its score: the range luck allows, the score at each speed,
// which checked forecasts were on Solana before their outcome, and which were written down late.

import assert from "node:assert/strict";
import { test } from "node:test";
import { extendChain } from "../src/chain.ts";
import { bySpeed, doubtBlock, lateLine, madeLate, rangeOf, stampedBefore, stampedBlock } from "../src/doubt.ts";
import type { Forecast } from "../src/patterns.ts";
import type { Stamp } from "../src/solana.ts";

const AT = "2026-12-08T01:06:00.000Z";
const SECONDS = Math.floor(Date.parse(AT) / 1000);

function forecast(over: Partial<Forecast> & { id: string }): Forecast {
  return {
    pool: { name: `${over.id} / SOL`, address: `addr-${over.id}`, link: "" },
    madeAt: AT,
    day: "2026-12-08 00:00 UTC",
    checkDay: "2026-12-08 03:00 UTC",
    pattern: { id: "spike", label: "a spike" },
    probabilityPct: 60,
    cases: 100,
    hits: 70,
    basePct: 37,
    statement: "60% likely that this pool's volume falls below half.",
    status: "open",
    grain: "1h",
    start: SECONDS - 3960,
    checkStart: SECONDS + 2 * 3600 - 360, // 03:00 UTC, two hours ahead
    rules: 2,
    ...over,
  } as Forecast;
}

/** Twelve pools, five forecasts each; the agent says 80% when it happens and 20% when it does not, with some misses. */
function ledgerOf(wrongEvery: number): Forecast[] {
  const ledger: Forecast[] = [];
  for (let pool = 0; pool < 12; pool++)
    for (let n = 0; n < 5; n++) {
      const happens = (pool + n) % 2 === 0;
      const wrong = (pool * 5 + n) % wrongEvery === 0;
      ledger.push(forecast({ id: `P${pool}-${n}`, pool: { name: `P${pool} / SOL`, address: `addr-${pool}`, link: "" }, probabilityPct: happens !== wrong ? 80 : 20, status: happens ? "hit" : "miss" }));
    }
  return ledger;
}

test("the range draws whole pools again, is the same every time, and is not given for a handful of results", () => {
  const ledger = ledgerOf(7);
  const range = rangeOf(ledger);
  assert.ok(range);
  assert.equal(range.pools, 12);
  assert.ok(range.low < range.high);
  assert.ok(range.low > 0, "an agent that is mostly right stays above zero");
  assert.deepEqual(rangeOf(ledger), range);
  assert.equal(rangeOf(ledger.slice(0, 5)), null); // one pool
  assert.equal(rangeOf([]), null);
  assert.match(doubtBlock(ledger), /lands between <b class="num">\+\d+%<\/b> and <b class="num">\+\d+%<\/b> in 19 draws out of 20\. That range stays above zero\./);
});

test("a lead that luck could explain is called that, by the agent itself", () => {
  // Every forecast says 55% and half come true in every pool: no better than a coin.
  const flat = ledgerOf(7).map((f) => ({ ...f, probabilityPct: 55 }));
  assert.match(doubtBlock(flat), /That range (includes zero: the lead may still be luck\. The agent says so here|is not above zero: the agent is not ahead of a plain guess)\./);
});

test("the score is shown at each speed, and a speed with a handful of results is not scored", () => {
  const ledger = [...ledgerOf(7), forecast({ id: "SIX", grain: "6h", status: "hit" }), forecast({ id: "DAY", grain: undefined, status: "miss" })];
  assert.deepEqual(bySpeed(ledger).map((s) => [s.id, s.score.settled]), [["1h", 60], ["6h", 1], ["day", 1]]);
  const html = doubtBlock(ledger);
  assert.match(html, /Hour by hour: <b class="num">\+\d+%<\/b> against a plain guess, over 60 forecasts\./);
  assert.match(html, /In six-hour blocks: only 1 forecast checked, too few to score\./);
  assert.equal(doubtBlock([]), "");
});

test("a forecast counts as on Solana before its outcome only when a matching stamp was sent before its period ended", () => {
  const due = (SECONDS + 3 * 3600 - 360) * 1000; // 04:00 UTC
  const ledger = [forecast({ id: "A", status: "hit" }), forecast({ id: "B", status: "miss" }), forecast({ id: "C", status: "hit" }), forecast({ id: "OPEN" })];
  const chain = [];
  const first = extendChain(chain, ledger.slice(0, 2), AT);
  assert.ok(first);
  chain.push(first);
  const second = extendChain(chain, ledger, "2026-12-08T05:00:00.000Z");
  assert.ok(second);
  chain.push(second);
  const stamp = (seal: { hash: string; upTo: number }, at: number): Stamp => ({ at: new Date(at).toISOString(), hash: seal.hash, upTo: seal.upTo, signature: "sig", address: "wallet" });

  // The first stamp went out before 04:00 and covers A and B. The second covers C too, but after C was decided.
  const stamps = [stamp(first, due - 60_000), stamp(second, due + 3_600_000)];
  assert.deepEqual(stampedBefore(ledger, chain, stamps).map((f) => f.id), ["A", "B"]);
  // A stamp whose fingerprint matches no seal proves nothing.
  assert.deepEqual(stampedBefore(ledger, chain, [{ ...stamps[0], hash: "not-a-seal" }]), []);
  // A stamp sent after the period ended proves nothing about order.
  assert.deepEqual(stampedBefore(ledger, chain, [stamp(first, due + 1)]), []);

  assert.match(stampedBlock(ledger, chain, stamps), /on Solana before their outcome: <span class="num">2<\/span>.*too few to score/s);
  assert.equal(stampedBlock(ledger, chain, []), "");
});

test("forecasts written down after their period began are counted and named, first rules apart", () => {
  const ahead = forecast({ id: "AHEAD" });
  const late = forecast({ id: "LATE", checkStart: SECONDS - 360 }); // the hour that decides it began six minutes ago
  const lateDay = forecast({ id: "LATEDAY", grain: undefined, checkStart: undefined, checkDay: "2026-12-08" });
  const aheadDay = forecast({ id: "AHEADDAY", grain: undefined, checkStart: undefined, checkDay: "2026-12-09" });
  const old = forecast({ id: "OLD", checkStart: SECONDS - 360, rules: undefined });
  assert.deepEqual(madeLate([ahead, late, lateDay, aheadDay, old]).map((f) => f.id), ["LATE", "LATEDAY"]);
  assert.match(lateLine([ahead, late, lateDay]), /only forecasts periods that have not begun\. Before that, 2 forecasts under the current rules were written down after their period had started/);
  assert.equal(lateLine([ahead, aheadDay]), "");
});
