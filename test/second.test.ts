// The model's second opinion: asked only while the outcome is entirely ahead,
// stored beside the statistics, sealed, and scored on its own.

import assert from "node:assert/strict";
import { test } from "node:test";
import { extendChain, checkChain, sealed } from "../src/chain.ts";
import type { Finding } from "../src/find.ts";
import type { Forecast } from "../src/patterns.ts";
import { keepDiary, type DiaryEntry } from "../src/ledger.ts";
import { SAY, SAY_KEY, keepSay, modelHasSay, secondBlock, secondOpinions, secondScore, type Opine } from "../src/second.ts";

const AT = "2026-12-08T01:06:00.000Z";
const snapshot = { collectedAt: AT, sol: { priceUsd: { value: 100 }, change24hPct: { value: 1 }, change7dPct: { value: 2 } } } as any;

function forecast(over: Partial<Forecast> & { id: string }): Forecast {
  return {
    pool: { name: `${over.id} / SOL`, address: `addr-${over.id}`, link: "" },
    madeAt: AT,
    day: "2026-12-08 01:00 UTC",
    checkDay: "2026-12-08 04:00 UTC",
    pattern: { id: "spike", label: "a spike" },
    probabilityPct: 60,
    cases: 100,
    hits: 70,
    basePct: 37,
    statement: "60% likely that this pool's volume falls below half.",
    status: "open",
    grain: "1h",
    checkStart: Math.floor(Date.parse(AT) / 1000) + 3 * 3600, // the hour that decides it starts three hours from now
    rules: 2,
    ...over,
  } as Forecast;
}

const finding = (f: Forecast, facts = 2, over: Partial<Finding> = {}): Finding =>
  ({ rule: "spike", pool: { name: f.pool.name, address: f.pool.address, dex: "", link: "" }, what: "A spike.", facts: Array.from({ length: facts }, (_, i) => ({ label: `fact ${i}`, value: i, unit: "count", window: "1h", calls: [] })), strength: 1, weak: false, forecast: f, ...over }) as any;

test("the model is asked only about forecasts whose outcome is still ahead, at most twice, and its number is kept beside the statistics", async () => {
  const fresh = forecast({ id: "FRESH" });
  const looked = forecast({ id: "LOOKED" });
  const third = forecast({ id: "THIRD" });
  const old = forecast({ id: "OLD" }); // not on the record at all
  const begun = forecast({ id: "BEGUN", checkStart: Math.floor(Date.parse(AT) / 1000) - 600 }); // the hour that decides it is already running
  const done = forecast({ id: "DONE", status: "hit" });
  const ledger = [fresh, looked, third, begun, done];
  const asked: string[] = [];
  const opine: Opine = async (system, user) => {
    asked.push(user);
    assert.match(system, /Use only the facts given/);
    return user.includes("LOOKED") ? { probabilityPct: 48, reason: "Most of the last hour's trades were sells." } : { probabilityPct: 60, reason: "Nothing in the facts gives a reason to differ." };
  };
  const steps = await secondOpinions([finding(fresh, 2), finding(looked, 8), finding(third, 1), finding(old, 9), finding(begun, 9), finding(done, 9), finding(forecast({ id: "WEAK" }), 9, { weak: true })], ledger, snapshot, opine, AT, { max: 2 });
  assert.equal(asked.length, 2);
  assert.match(asked[0], /LOOKED \/ SOL/); // the pool it knows most about comes first
  assert.match(asked[0], /The statistics state: 60%\./);
  assert.deepEqual(looked.second, { pct: 48, reason: "Most of the last hour's trades were sells.", at: AT });
  assert.equal(looked.probabilityPct, 60); // the statistics' number is never overwritten
  assert.equal(fresh.second?.pct, 60);
  assert.equal(third.second, undefined);
  assert.equal(old.second, undefined);
  assert.equal(begun.second, undefined); // never asked once the answer has started to show
  assert.match(steps[0], /the statistics said 60%, the model said 48%\. Both are on the record and will be scored\./);
  assert.match(steps[1], /the model kept the statistics' 60%/);
  // Asked again in a later run: nothing left to ask.
  assert.equal((await secondOpinions([finding(looked, 8)], ledger, snapshot, opine, AT)).length, 0);
});

test("a model that fails or answers nonsense leaves the statistics alone, and the run goes on", async () => {
  const a = forecast({ id: "A" });
  const b = forecast({ id: "B" });
  const opine: Opine = async (_, user) => {
    if (user.includes("A / SOL")) throw new Error("Claude Code did not answer");
    return { probabilityPct: 140, reason: "x" };
  };
  const steps = await secondOpinions([finding(a), finding(b)], [a, b], snapshot, opine, AT);
  assert.equal(a.second, undefined);
  assert.equal(b.second, undefined);
  assert.match(steps[0], /could not be had \(Claude Code did not answer\); the statistics stand alone/);
  assert.match(steps[1], /no usable percentage/);
});

test("the second opinion is sealed with the forecast, and old seals are untouched", () => {
  const plain = forecast({ id: "PLAIN" });
  const before = sealed(plain);
  const withSecond = forecast({ id: "WITH", second: { pct: 48, reason: "r", at: AT } });
  assert.equal(sealed(plain), before); // a forecast without one is sealed exactly as before
  assert.match(sealed(withSecond), /\|second:48$/);
  const ledger = [plain, withSecond];
  const chain = [extendChain([], ledger, AT)!];
  assert.equal(checkChain(chain, ledger).intact, true);
  withSecond.second!.pct = 70; // changing the model's number afterwards breaks the seal
  assert.equal(checkChain(chain, ledger).intact, false);
});

test("a second opinion given after its forecast was sealed leaves the old seal alone and is sealed by the next run", () => {
  // What happened on 8 Dec 2026: a forecast sealed at 00:08 got its second opinion at 01:07, and the old seal stopped matching.
  const early = forecast({ id: "EARLY" });
  const chain = [extendChain([], [early], "2026-12-08T00:08:00.000Z")!];
  const head = chain[0].hash;
  early.second = { pct: 45, reason: "r", at: "2026-12-08T01:07:00.000Z" };
  const ledger = [early, forecast({ id: "NEW" })];
  assert.equal(checkChain(chain, ledger).intact, true, "the old seal still matches");
  assert.equal(checkChain(chain, ledger).waiting, 1);

  const next = extendChain(chain, ledger, "2026-12-08T01:08:00.000Z")!;
  assert.deepEqual(next.seconds, ["EARLY"]);
  assert.equal(chain[0].hash, head);
  assert.deepEqual({ intact: checkChain(chain, ledger).intact, waiting: checkChain(chain, ledger).waiting }, { intact: true, waiting: 0 });

  // From then on that opinion cannot be changed or removed without breaking the seal that carries it.
  early.second.pct = 80;
  assert.equal(checkChain(chain, ledger).brokenAt, "2026-12-08T01:08:00.000Z");
  early.second = undefined;
  assert.equal(checkChain(chain, ledger).intact, false);

  // An hour with no new forecast still seals a late opinion, and seals nothing when there is nothing.
  const quiet = [forecast({ id: "Q" })];
  const quietChain = [extendChain([], quiet, "2026-12-08T00:08:00.000Z")!];
  assert.equal(extendChain(quietChain, quiet, "2026-12-08T01:08:00.000Z"), null);
  quiet[0].second = { pct: 50, reason: "r", at: "2026-12-08T02:07:00.000Z" };
  const only = extendChain(quietChain, quiet, "2026-12-08T02:08:00.000Z")!;
  assert.deepEqual({ upTo: only.upTo, seconds: only.seconds }, { upTo: 1, seconds: ["Q"] });
  assert.equal(checkChain(quietChain, quiet).intact, true);
});

test("the model is scored against the statistics on the same forecasts, and the page says who is closer", () => {
  assert.equal(secondBlock([forecast({ id: "none" })]), "");
  const waiting = [forecast({ id: "w", second: { pct: 50, reason: "r", at: AT } })];
  assert.match(secondBlock(waiting), /It has given 1 so far\. None has been checked yet\./);

  // The model lowers the number on the ones that miss and raises it on the ones that hit: closer.
  const better = [
    ...Array.from({ length: 6 }, (_, i) => forecast({ id: `h${i}`, status: "hit", second: { pct: 75, reason: "r", at: AT } })),
    ...Array.from({ length: 6 }, (_, i) => forecast({ id: `m${i}`, status: "miss", second: { pct: 45, reason: "r", at: AT } })),
  ];
  const total = secondScore(better);
  assert.equal(total.checked, 12);
  assert.equal(total.moved, 12);
  assert.ok(total.modelError! < total.statsError!);
  assert.match(secondBlock(better), /the model's numbers are closer to what happened than the statistics/);

  const worse = better.map((f) => ({ ...f, second: { pct: f.status === "hit" ? 40 : 80, reason: "r", at: AT } }));
  assert.match(secondBlock(worse), /further from what happened than the statistics\. It says so here\./);
  assert.match(secondBlock(better.slice(0, 4)), /Only 4 checked so far: too few to say who is closer\./);
});

// ---------- who decides ----------

const opinion = (id: string, status: "hit" | "miss", pct: number) => forecast({ id, status, second: { pct, reason: "r", at: AT } });
/** n checked second opinions where the model was closer than the statistics' 60%: 75% on the hits, 45% on the misses. */
const closer = (n: number) => [...Array.from({ length: n / 2 }, (_, i) => opinion(`h${i}`, "hit", 75)), ...Array.from({ length: n / 2 }, (_, i) => opinion(`m${i}`, "miss", 45))];
const further = (n: number) => closer(n).map((f) => ({ ...f, second: { pct: f.status === "hit" ? 40 : 80, reason: "r", at: AT } }));

test("the model earns the say only after 30 checked second opinions closer than the statistics, and loses it when it falls behind", () => {
  const diary: DiaryEntry[] = [];
  assert.equal(keepSay(diary, closer(SAY.minChecked - 2), "2026-12-09"), null, "too few checked");
  assert.equal(keepSay(diary, further(SAY.minChecked), "2026-12-09"), null, "enough checked, but further");
  assert.equal(keepSay(diary, [forecast({ id: "none" })], "2026-12-09"), null);
  assert.equal(modelHasSay(diary), false);

  const earned = keepSay(diary, closer(SAY.minChecked), "2026-12-09")!;
  assert.deepEqual({ kind: earned.kind, key: earned.key }, { kind: "adopted", key: SAY_KEY });
  assert.match(earned.text, /over 30 checked second opinions its numbers were closer to what happened than the statistics'/);
  assert.equal(modelHasSay(diary), true);
  assert.equal(keepSay(diary, closer(SAY.minChecked), "2026-12-09"), null, "said once, not every run");
  assert.match(secondBlock(closer(SAY.minChecked), diary), /The model decides\.<\/b> Since 2026-12-09/);

  // The diary's keeper of patterns does not mistake this entry for a pattern that stopped holding.
  assert.equal(keepDiary(diary, { questions: [], cases: 0 } as any, [], "2026-12-10").length, 0);
  assert.equal(modelHasSay(diary), true);

  const lost = keepSay(diary, further(SAY.minChecked), "2026-12-10")!;
  assert.equal(lost.kind, "dropped");
  assert.match(lost.text, /Took the say back from the AI model/);
  assert.equal(modelHasSay(diary), false);
  assert.match(secondBlock(further(SAY.minChecked), diary), /The statistics decide\.<\/b>.*It had the say and lost it on 2026-12-10\./s);
  // And it can earn it again.
  assert.equal(keepSay(diary, closer(SAY.minChecked), "2026-12-11")?.kind, "adopted");
});

test("with the say, the model's number becomes the stated one only on forecasts not yet sealed, and the statistics' number is kept and sealed", async () => {
  const older = forecast({ id: "OLDER" });
  const chain = [extendChain([], [older], "2026-12-08T00:08:00.000Z")!];
  const made = forecast({ id: "NEWONE" });
  const same = forecast({ id: "SAMEONE" });
  const ledger = [older, made, same];
  const opine: Opine = async (_, user) => (user.includes("SAMEONE") ? { probabilityPct: 60, reason: "Nothing moved me." } : { probabilityPct: 48, reason: "The hour now running has begun far below the spike." });
  const steps = await secondOpinions([finding(older, 9)], ledger, snapshot, opine, AT, { fresh: new Set(["NEWONE", "SAMEONE"]), decides: true });

  assert.deepEqual({ stated: made.probabilityPct, stats: made.statsPct, model: made.second?.pct }, { stated: 48, stats: 60, model: 48 });
  assert.match(made.statement, /^48% likely that/);
  assert.match(steps[0], /The model decided NEWONE \/ SOL: the statistics said 60%, the agent states the model's 48%\./);
  assert.deepEqual({ stated: same.probabilityPct, stats: same.statsPct }, { stated: 60, stats: 60 });
  assert.match(steps[1], /The model decided SAMEONE \/ SOL: it kept the statistics' 60%\./);
  // A forecast sealed by an earlier run is never rewritten: the model's number sits beside it.
  assert.deepEqual({ stated: older.probabilityPct, stats: older.statsPct, model: older.second?.pct }, { stated: 60, stats: undefined, model: 48 });
  assert.match(older.statement, /^60% likely that/);
  assert.match(steps[2], /Second opinion on OLDER \/ SOL: the statistics said 60%, the model said 48%\./);

  const at = "2026-12-08T01:08:00.000Z";
  extendChain(chain, ledger, at);
  assert.equal(checkChain(chain, ledger).intact, true);
  assert.match(sealed(made, at), /\|48\|37\|48% likely that.*\|stats:60\|second:48$/);
  made.statsPct = 50; // the statistics' number cannot be changed afterwards either
  assert.equal(checkChain(chain, ledger).intact, false);
  made.statsPct = 60;

  // Scored on the same forecast: the statistics by their own number, not by the stated one.
  made.status = "miss";
  const total = secondScore([made]);
  assert.deepEqual({ moved: total.moved, decided: total.decided, stats: total.statsError?.toFixed(2), model: total.modelError?.toFixed(2) }, { moved: 1, decided: 1, stats: "36.00", model: "23.04" });

  // Without the say, a forecast of this run keeps the statistics' number.
  const plain = forecast({ id: "PLAINONE" });
  await secondOpinions([], [plain], snapshot, opine, AT, { fresh: new Set(["PLAINONE"]) });
  assert.deepEqual({ stated: plain.probabilityPct, stats: plain.statsPct, model: plain.second?.pct }, { stated: 60, stats: undefined, model: 48 });
});

test("the model is shown what the statistics do not use: the pool's hours and how earlier forecasts on that pool turned out", async () => {
  const hour = Math.floor(Date.parse(AT) / 3_600_000) * 3600;
  const pool = { name: "HOURS / SOL", address: "addr-HOURS", link: "" };
  const now = forecast({ id: "HOURS", pool });
  const ledger = [forecast({ id: "E1", pool, status: "miss" }), forecast({ id: "E2", pool, status: "hit" }), forecast({ id: "OTHER", status: "hit" }), now];
  const withHours = { ...snapshot, pools: [{ address: "addr-HOURS", hourly: { call: "c", candles: [[hour - 7200, 0, 0, 0, 0, 1000.4], [hour - 3600, 0, 0, 0, 0, 9000], [hour, 0, 0, 0, 0, 120]] } }] } as any;
  const asked: string[] = [];
  const opine: Opine = async (system, user) => {
    asked.push(user);
    assert.match(system, /WHAT THE STATISTICS DO NOT USE/);
    return { probabilityPct: 60, reason: "Nothing moved me." };
  };
  await secondOpinions([], ledger, withHours, opine, AT, { fresh: new Set(["HOURS"]) });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /HOURS \/ SOL/);
  assert.match(asked[0], /finished hours; an hour with no trades is left out\): 23:00 1000, 00:00 9000; the hour now running, 6 minutes in: 120/);
  assert.match(asked[0], /earlier forecasts of this kind on this same pool: 2 checked, 1 came true \(the statistics had stated about 60% on them\)/);
  assert.match(asked[0], /The statistics state: 60%\.$/);
});
