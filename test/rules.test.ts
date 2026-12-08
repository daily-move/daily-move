// The rules of 6 Dec 2026, made after an independent review: finished periods
// only, cautious percentages, one forecast per pool and speed, a fair score,
// a sealed record, and a server that answers only its own page.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkChain, extendChain, type Seal } from "../src/chain.ts";
import { checkUp, namesSetIn } from "../src/doctor.ts";
import { liveRecord, score, underCurrentRules, underFirstRules } from "../src/ledger.ts";
import { judgedOf, meter, modelTrail, rivalBlock, verdictOf, watchBlock, watchList, watchText } from "../src/page.ts";
import { RULES, SETTINGS, forecastsFor, learn, type Forecast, type PoolHistory } from "../src/patterns.ts";
import { makeServer } from "../src/serve.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 1) / 1000;
const iso = (t: number) => new Date(t * 1000).toISOString();
const bar = (t: number, volume: number) => [t, 1, 1, 1, 1, volume];

function bursty(address: string, start: number): PoolHistory {
  const hours = [0, 1, 2, 3].map((i) => bar(start + i * HOUR, 4_000));
  hours.push(bar(start + 4 * HOUR, 90_000), bar(start + 5 * HOUR, 6_000), bar(start + 6 * HOUR, 4_000), bar(start + 7 * HOUR, 4_000), bar(start + 8 * HOUR, 4_000));
  return { address, name: `B${address} / SOL`, createdAt: iso(start - 90 * DAY), candles: [], hours };
}
const flat = (address: string): PoolHistory => ({ address, name: `F${address} / SOL`, createdAt: iso(T0 - 90 * DAY), candles: [], hours: Array.from({ length: 14 }, (_, i) => bar(T0 + i * HOUR, 4_000)) });
const hourWorld = () => [...Array.from({ length: 80 }, (_, i) => bursty(`b${i}`, T0 + (i % 5) * HOUR)), ...Array.from({ length: 40 }, (_, i) => flat(`f${i}`))];

const RUNNING = T0 + 3 * DAY + 14 * HOUR; // the 14:00 hour is still running
const NOW = iso(RUNNING + 20 * 60);
const quietThenBurst = (address: string, burstAt: number): PoolHistory => ({
  address,
  name: `${address} / SOL`,
  createdAt: iso(T0 - 90 * DAY),
  candles: [],
  hours: [...[5, 4, 3, 2, 1].map((i) => bar(burstAt - i * HOUR, 4_000)), bar(burstAt, 70_000), ...(burstAt < RUNNING ? [bar(RUNNING, 900)] : [])],
});
const NONE = new Map<string, { settled: number; hits: number }>();

test("current rules: a forecast is about the last finished hour, never the one still running", () => {
  const learned = learn(hourWorld(), NOW);
  const finished = forecastsFor(quietThenBurst("DONE", RUNNING - HOUR), learned, NOW, new Set(), NONE);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].day, "2026-11-04 13:00 UTC");
  assert.match(finished[0].id, /^2026-11-04 13:00 UTC:DONE:\dh:r2$/);
  assert.equal(finished[0].rules, RULES);

  // A burst in the hour that is still running is not judged yet.
  const running = forecastsFor(quietThenBurst("LIVE", RUNNING), learned, NOW, new Set(), NONE);
  assert.ok(running.every((f) => f.day !== "2026-11-04 14:00 UTC"));
  // The first rules did judge it: that path is kept so the first forecasts can be reproduced.
  assert.ok(forecastsFor(quietThenBurst("LIVE", RUNNING), learned, NOW).some((f) => f.day === "2026-11-04 14:00 UTC" && f.rules === undefined));
});

test("current rules: a forecast is only about a period that has not begun", () => {
  const learned = learn(hourWorld(), NOW);
  const made = forecastsFor(quietThenBurst("DONE", RUNNING - HOUR), learned, NOW, new Set(), NONE);
  assert.ok(made.length > 0);
  assert.ok(made.every((f) => (f.checkStart ?? 0) > RUNNING), "the hour that decides it starts after the hour now running");
  assert.ok(made.every((f) => (f.checkStart ?? 0) * 1000 > Date.parse(f.madeAt)));
});

test("current rules: a speed the agent stopped makes no forecasts", () => {
  const learned = learn(hourWorld(), NOW);
  const pool = quietThenBurst("DONE", RUNNING - HOUR);
  assert.ok(forecastsFor(pool, learned, NOW, new Set(), NONE).some((f) => f.grain === "1h"));
  assert.equal(forecastsFor(pool, learned, NOW, new Set(["speed:1h"]), NONE).filter((f) => f.grain === "1h").length, 0);
});

test("current rules: one forecast per pool and speed, where the first rules made one per horizon", () => {
  const learned = learn(hourWorld(), NOW);
  const pool = quietThenBurst("DONE", RUNNING - HOUR);
  assert.ok(forecastsFor({ ...pool, hours: pool.hours!.slice(0, -1) }, learned, iso(RUNNING - HOUR + 60)).length > 1);
  assert.equal(forecastsFor(pool, learned, NOW, new Set(), NONE).length, 1);
});

test("current rules: the stated percentage starts between the plain rate and the learned one", () => {
  const learned = learn(hourWorld(), NOW);
  const [f] = forecastsFor(quietThenBurst("DONE", RUNNING - HOUR), learned, NOW, new Set(), NONE);
  assert.ok(f.learnedPct !== undefined);
  const [low, high] = [Math.min(f.basePct, f.learnedPct!), Math.max(f.basePct, f.learnedPct!)];
  assert.ok(f.probabilityPct > low && f.probabilityPct < high, `${f.basePct} < ${f.probabilityPct} < ${f.learnedPct}`);
  assert.ok(Math.abs(f.probabilityPct - f.basePct) >= SETTINGS.minEdgePct);
  assert.match(f.statement, new RegExp(`^${f.probabilityPct}% likely`));
});

test("current rules: live results move the percentage, and with nothing to add the agent says nothing", () => {
  const learned = learn(hourWorld(), NOW);
  const pool = quietThenBurst("DONE", RUNNING - HOUR);
  const [before] = forecastsFor(pool, learned, NOW, new Set(), NONE);
  const key = `${before.question}/${before.pattern.id}`;
  const base = before.basePct / 100;

  // Ten live results against it pull the percentage toward what happened.
  const moved = forecastsFor(pool, learned, NOW, new Set(), new Map([[key, { settled: 10, hits: before.probabilityPct > before.basePct ? 0 : 10 }]]));
  const same = moved.find((f) => `${f.question}/${f.pattern.id}` === key);
  assert.ok(!same || Math.abs(same.probabilityPct - before.basePct) < Math.abs(before.probabilityPct - before.basePct));

  // Many live results exactly at the plain rate: the pattern adds nothing, so it makes no forecast.
  const silent = forecastsFor(pool, learned, NOW, new Set(), new Map([[key, { settled: 2000, hits: Math.round(2000 * base) }]]));
  assert.ok(silent.every((f) => `${f.question}/${f.pattern.id}` !== key));
});

test("current rules: daily forecasts are made only in the first hours of the day, about the day that just ended", () => {
  const today = T0 + 60 * DAY;
  const candle = bar;
  const start = today - 60 * DAY;
  const pools: PoolHistory[] = [];
  for (let i = 0; i < 80; i++) {
    const s = start + (i % 10) * DAY;
    pools.push({ address: `b${i}`, name: `B${i} / SOL`, createdAt: iso(s + 60), candles: [candle(s, 5_000_000), candle(s + DAY, 800_000), candle(s + 2 * DAY, 100_000), candle(s + 3 * DAY, 30_000)] });
  }
  for (let i = 0; i < 40; i++) pools.push({ address: `s${i}`, name: `S${i} / SOL`, createdAt: iso(start - 300 * DAY), candles: Array.from({ length: 12 }, (_, d) => candle(start + d * DAY, 300_000)) });
  const early = iso(today + 2 * HOUR);
  const learned = learn(pools, early);
  const fresh: PoolHistory = { address: "new1", name: "NEW / SOL", createdAt: iso(today - DAY + 60), candles: [candle(today - DAY, 7_700_000), candle(today, 50_000)] };

  const made = forecastsFor(fresh, learned, early, new Set(), NONE);
  assert.equal(made.length, 1);
  assert.equal(made[0].day, iso(today - DAY).slice(0, 10));
  assert.match(made[0].id, /:new1:\dd:r2$/);
  assert.equal(forecastsFor(fresh, learned, iso(today + (SETTINGS.dailyWindowHours + 1) * HOUR), new Set(), NONE).length, 0);
});

function forecast(over: Partial<Forecast> = {}): Forecast {
  return {
    id: "a", pool: { name: "P / SOL", address: "POOL", link: "https://www.geckoterminal.com/solana/pools/POOL" }, madeAt: "2026-12-06T19:05:00.000Z", day: "2026-12-06 18:00 UTC", checkDay: "2026-12-06 19:00 UTC",
    pattern: { id: "spike", label: "a burst" }, probabilityPct: 70, cases: 40, hits: 32, basePct: 40, statement: "70% likely.", status: "open", question: "1h-fade1", expect: "below", baseLabel: "any pool in any hour", ...over,
  };
}

test("only forecasts made under the current rules count toward a pattern's live record", () => {
  const ledger = [forecast({ id: "old1", status: "miss" }), forecast({ id: "old2", status: "hit" }), forecast({ id: "new1", status: "hit", rules: RULES }), forecast({ id: "new2", status: "open", rules: RULES })];
  assert.deepEqual([...liveRecord(ledger)], [["1h-fade1/spike", { settled: 1, hits: 1 }]]);
  assert.equal(underCurrentRules(ledger).length, 2);
  assert.equal(underFirstRules(ledger).length, 2);
  // The page scores the current rules once there is a forecast under them; the first ones stay, apart.
  assert.equal(judgedOf(ledger).judged.length, 2);
  assert.equal(judgedOf(ledger).earlier.length, 2);
  assert.equal(judgedOf(ledger.slice(0, 2)).judged.length, 2);
});

test("the score compares the percentages with a plain guess, and is not shown on a handful of results", () => {
  const many = (status: "hit" | "miss", n: number, probabilityPct?: number) => Array.from({ length: n }, (_, i) => forecast({ id: `${status}${i}`, status, ...(probabilityPct ? { probabilityPct } : {}) }));
  assert.equal(score([]).skill, null);
  // Saying the same 70% every time when 70% happen is no better than a fixed guess: no credit for that.
  const flat = score([...many("hit", 14, 70), ...many("miss", 6, 70)]);
  assert.ok(Math.abs(flat.skill!) < 1e-9);
  // Credit comes from telling the cases apart: higher where it happened, lower where it did not.
  const good = score([...many("hit", 14, 80), ...many("miss", 6, 35)]);
  assert.ok(good.skill! > 0);
  assert.match(verdictOf(good), /^Over 20 checked forecasts its percentages were \d+% closer to what happened than a plain guess\.$/);
  assert.match(meter(good), /class="meter up"/);
  const bad = score([...many("hit", 2), ...many("miss", 18)]);
  assert.ok(bad.skill! < 0);
  assert.match(verdictOf(bad), /further from what happened than a plain guess\. The misses stay on the record\./);
  assert.match(meter(bad), /class="meter down"/);
  // The plain guess is scored beside the agent on the same forecasts, and the page says who is ahead either way.
  assert.match(rivalBlock(good), /The agent is ahead of all three\./);
  assert.match(rivalBlock(good), /Always saying 50%/);
  assert.match(rivalBlock(bad), /The plain guess is ahead\. The agent says so here\./);
  assert.equal(rivalBlock(score([])), "");
  const few = score(many("hit", 3));
  assert.match(verdictOf(few), /Only 3 forecasts checked so far: too few to score\./);
  assert.match(meter(few), /class="meter none"/);
});

test("the seal: each run seals what it added, and a changed forecast breaks it", () => {
  const ledger = [forecast({ id: "a" }), forecast({ id: "b" })];
  const chain: Seal[] = [];
  assert.ok(extendChain(chain, ledger, "2026-12-06T19:06:00.000Z"));
  assert.equal(extendChain(chain, ledger, "2026-12-06T20:06:00.000Z"), null); // nothing new, no seal
  ledger.push(forecast({ id: "c" }));
  extendChain(chain, ledger, "2026-12-06T21:06:00.000Z");
  assert.equal(chain.length, 2);
  assert.notEqual(chain[0].hash, chain[1].hash);

  // Settling a forecast adds the outcome and leaves the seal whole.
  ledger[0].status = "hit";
  ledger[0].resolvedAt = "2026-12-06T20:05:00.000Z";
  assert.deepEqual({ ...checkChain(chain, ledger), head: null }, { seals: 2, covered: 3, unsealed: 0, intact: true, brokenAt: null, head: null, since: "2026-12-06T19:06:00.000Z", waiting: 0 });

  // Changing what was said does not.
  const raised = ledger.map((f) => (f.id === "a" ? { ...f, probabilityPct: 95 } : f));
  assert.equal(checkChain(chain, raised).intact, false);
  assert.equal(checkChain(chain, raised).brokenAt, "2026-12-06T19:06:00.000Z");
  const reworded = ledger.map((f) => (f.id === "c" ? { ...f, statement: "Something else." } : f));
  assert.equal(checkChain(chain, reworded).brokenAt, "2026-12-06T21:06:00.000Z");
  assert.equal(checkChain(chain, ledger.slice(0, 2)).intact, false); // a forecast removed
  assert.equal(checkChain(chain, [...ledger, forecast({ id: "d" })]).unsealed, 1);
});

test("the readiness check names what is missing and never shows a key", () => {
  const root = mkdtempSync(join(tmpdir(), "daily-move-doctor-"));
  writeFileSync(join(root, ".env"), "COINGECKO_API_KEY=CG-SECRET-VALUE\nANTHROPIC_API_KEY=\n# NOTE=1\n");
  writeFileSync(join(root, ".gitignore"), ".env\n");
  mkdirSync(join(root, "data"), { recursive: true });
  assert.deepEqual([...namesSetIn(join(root, ".env"))], ["COINGECKO_API_KEY"]);
  const checks = checkUp(root, new Date("2026-12-06T19:10:00Z"), {});
  const by = (name: string) => checks.find((c) => c.name === name)!;
  assert.equal(by("CoinGecko key").ok, true);
  assert.equal(by("A way to reach the writing model").ok, false);
  assert.match(by("A way to reach the writing model").note, /cannot write a post/);
  assert.equal(by("The model wrote the last card").ok, false);
  assert.equal(by("Ran in the last two hours").ok, false);
  assert.equal(by("README").ok, false);
  assert.equal(by("Git repository").ok, false);
  assert.ok(!JSON.stringify(checks).includes("CG-SECRET-VALUE"));
});

test("the server answers only as this computer, only its own page may send a choice, and pages load nothing from elsewhere", async () => {
  const root = mkdtempSync(join(tmpdir(), "daily-move-serve-"));
  const server = makeServer(root).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const page = await fetch(`${base}/record`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    const post = (headers: Record<string, string>) => fetch(`${base}/decision`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ choice: "approved" }) });
    assert.equal((await post({})).status, 403); // no origin: not from the page
    assert.equal((await post({ origin: "https://elsewhere.example" })).status, 403);
    assert.notEqual((await post({ origin: base })).status, 403);
    // Reached under another name (a page elsewhere pointing its own name at this computer): refused.
    const { request } = await import("node:http");
    const status = await new Promise<number>((done, fail) => request({ host: "127.0.0.1", port, path: "/", headers: { host: "evil.example" } }, (r) => { r.resume(); done(r.statusCode ?? 0); }).on("error", fail).end());
    assert.equal(status, 421);
  } finally {
    server.close();
  }
});

test("a pattern that held in the past but not in the most recent week is not trusted", () => {
  const later = T0 + 30 * DAY;
  const now = iso(later + 20 * 60);
  const spikeOf = (pools: PoolHistory[]) => learn(pools, now).questions.find((q) => q.id === "1h-fade1")!.patterns.find((p) => p.id === "spike")!;
  assert.equal(spikeOf(hourWorld()).holds, true);
  // In the last week the same burst is followed by volume that stays: the pattern stopped working.
  const stays = (address: string, start: number): PoolHistory => ({
    address, name: `${address} / SOL`, createdAt: iso(start - 90 * DAY), candles: [],
    hours: [...[0, 1, 2, 3].map((i) => bar(start + i * HOUR, 4_000)), ...[4, 5, 6, 7, 8].map((i) => bar(start + i * HOUR, 90_000))],
  });
  const recent = Array.from({ length: 30 }, (_, i) => stays(`r${i}`, later - 2 * DAY + (i % 5) * HOUR));
  const spike = spikeOf([...hourWorld(), ...recent]);
  assert.ok(spike.recent && spike.recent.cases >= SETTINGS.minRecent);
  assert.equal(spike.holds, false);
});

test("the page shows what the model did, and says so when the model was not reached", () => {
  const steps = ["Read the Solana market.", "Looked closer at A / SOL: read its most recent trades (6 new facts).", "Draft 1 rejected by the check: 95 is not in the data", "Draft 2: every figure matched the data.", "Card written by the model and passed the check on attempt 2.", "Saved the card for review."];
  const shown = modelTrail({ steps, card: { writtenBy: "model" } } as any);
  assert.match(shown, /What the AI model did this hour/);
  assert.equal(shown.match(/<li>/g)?.length, 4);
  assert.match(shown, /Draft 1 rejected by the check/); // a thrown-out draft is shown, not hidden
  assert.doesNotMatch(shown, /Read the Solana market/);
  assert.match(modelTrail({ steps, card: { writtenBy: "code" } } as any), /The model was not reached this hour/);
  assert.doesNotMatch(modelTrail({ steps: ["Looked closer at <b>x</b>"], card: { writtenBy: "model" } } as any), /<b>x/);
});

test("what it expects next: the surest open forecasts, one per pool, never one already due", () => {
  const now = new Date("2026-12-08T00:10:00Z");
  const later = Math.floor(now.getTime() / 1000) + 3600;
  const open = (id: string, address: string, probabilityPct: number, checkStart = later) =>
    forecast({ id, rules: 2, status: "open", grain: "1h", checkStart, probabilityPct, statement: `${probabilityPct}% likely that this pool's volume falls below half.`, pool: { name: `${id} / SOL`, address, link: `https://www.geckoterminal.com/solana/pools/${address}` } });
  const ledger = [
    open("A", "a", 61),
    open("B", "b", 77),
    open("B2", "b", 70), // same pool as B: only its surest forecast is listed
    open("C", "c", 66),
    open("D", "d", 58),
    open("LATE", "late", 99, later - 3 * 3600), // its hour is over: waiting to be checked, not something to expect
    forecast({ id: "DONE", rules: 2, status: "hit", probabilityPct: 95 }),
  ];
  assert.deepEqual(watchList(ledger, now).map((f) => f.id), ["B", "C", "A"]);
  const text = watchText(watchList(ledger, now), now);
  assert.match(text, /^Daily Move, volume watch \(/);
  assert.match(text, /1\. B \/ SOL: 77% likely/);
  assert.match(text, /not prices, and not advice/);
  assert.match(text, /record\.html$/);
  const html = watchBlock(ledger, now);
  assert.match(html, /What it is waiting to see/);
  assert.match(html, /Checked after \d+ Dec, \d\d:\d\d UTC\./);
  assert.equal(html.match(/<li>/g)?.length, 3);
  assert.match(html, /They are not advice to buy or sell/);
  assert.equal(watchBlock([], now), ""); // nothing open: the box is not shown
});
