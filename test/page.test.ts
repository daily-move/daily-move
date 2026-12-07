// The page says only what the run and the record say, escapes what comes from
// outside, and never offers a decision when there is nothing to decide.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Card } from "../src/card.ts";
import { headline, nextHourlyRun, renderPage, statsOf, upcoming } from "../src/page.ts";
import type { Forecast } from "../src/patterns.ts";
import type { Run } from "../src/run.ts";
import { decide, makeServer, readDecisions } from "../src/serve.ts";

const NOW = new Date("2026-12-06T16:30:00.000Z");
const HOUR = 3600;
const at = (iso: string) => Date.parse(iso) / 1000;

function forecast(over: Partial<Forecast> = {}): Forecast {
  return {
    id: "2026-12-06 13:00 UTC:POOL:1h",
    pool: { name: "P / SOL", address: "POOL", link: "https://www.geckoterminal.com/solana/pools/POOL" },
    madeAt: "2026-12-06T13:19:00.000Z",
    day: "2026-12-06 13:00 UTC",
    checkDay: "2026-12-06 14:00 UTC",
    pattern: { id: "spike", label: "volume at least 3 times the average of its previous hours" },
    probabilityPct: 60,
    cases: 100,
    hits: 60,
    basePct: 29,
    statement: "60% likely that this pool's volume in the hour from 2026-12-06 14:00 UTC is below half of its volume in the hour from 2026-12-06 13:00 UTC.",
    status: "open",
    question: "1h-fade1",
    expect: "below",
    baseLabel: "any pool in any hour",
    grain: "1h",
    horizonLabel: "1 hour",
    start: at("2026-12-06T13:00:00Z"),
    checkStart: at("2026-12-06T14:00:00Z"),
    ...over,
  };
}

const skip: Card = {
  status: "in_review", date: "2026-12-06", move: "SKIP", whyToday: "The writing model was not available, so the agent is not suggesting a post today.", subject: null, evidence: [], posts: [],
  visual: null, productLink: null, measure: "Nothing to measure today.", followUp: "", revisitSignal: "A finding from a pool with enough trading.", forecast: null, report: null, writtenBy: "code",
};

function run(over: Partial<Run> = {}): Run {
  return {
    startedAt: "2026-12-06T16:05:00.000Z", finishedAt: "2026-12-06T16:06:30.000Z", steps: [], calls: [], findings: 0, card: skip, forecasts: [], settled: [], score: null, diary: [],
    stats: { pools: 100, requests: 341, contrasts: 79, thin: 2, trusted: 49, retired: 1, cases: 12551, added: 43 },
    ...over,
  };
}

const settled = (status: "hit" | "miss", over: Partial<Forecast> = {}) => forecast({ status, resolvedAt: "2026-12-06T16:05:10.000Z", dayVolumeUsd: 125_255.4, checkVolumeUsd: status === "hit" ? 30_494.6 : 110_000, ...over });

test("the headline is chosen by rule from what the run did", () => {
  assert.match(headline(run()), /found nothing it could forecast/);
  assert.match(headline(run({ forecasts: [forecast(), forecast({ id: "b" })] })), /made 2 forecasts this hour\. None was due/);
  assert.equal(headline(run({ settled: [settled("hit"), settled("miss"), forecast({ status: "void" })] })), "The agent checked 2 forecasts this hour: 1 happened, 1 did not.");
  const retired = run({ settled: [settled("miss")], diary: [{ date: "2026-12-06", kind: "retired", key: "1h-fade1/young", text: "Retired a pattern." }] });
  assert.equal(headline(retired), "The agent checked 1 forecast, saw one pattern was wrong, and dropped it by itself.");
});

test("the page shows the record as it is: counts, results with their volumes, and misses", () => {
  const hit = settled("hit", { id: "h", probabilityPct: 71 });
  const miss = settled("miss", { id: "m", pool: { name: "M / SOL", address: "M", link: "https://www.geckoterminal.com/solana/pools/M" } });
  const open = forecast({ id: "o" });
  const html = renderPage({ run: run({ settled: [hit, miss], forecasts: [open] }), ledger: [hit, miss, open], now: NOW, nextRunAt: nextHourlyRun(NOW) });
  assert.match(html, /too early to score/);
  assert.match(html, /Only 2 forecasts checked so far: too few to score\./);
  assert.match(html, /<b class="num">3<\/b> forecasts made/);
  assert.match(html, /2 forecasts came due\. What it forecast happened in 1 and did not in 1\./);
  assert.match(html, /✓ Happened/);
  assert.match(html, /– Did not happen/);
  assert.match(html, /\$125,255/);
  assert.match(html, /\$30,495/);
  assert.match(html, /100 pools, 341 data requests/);
  assert.match(html, /1 made, 43 new on the record/);
  assert.match(html, /next 17:05 UTC/);
  assert.match(html, /Data powered by <a href="https:\/\/www\.coingecko\.com\/en\/api">Coingecko API<\/a>/);
  assert.match(html, /not advice to buy or sell/);
});

test("with nothing checked the page claims no score", () => {
  const html = renderPage({ run: run({ forecasts: [forecast()] }), ledger: [forecast()], now: NOW });
  assert.match(html, /No forecast has come due yet, so there is no score/);
  assert.match(html, /No forecast came due this hour\./);
  assert.doesNotMatch(html, /Was it honest about its confidence/);
  assert.doesNotMatch(html, /than a plain guess/);
});

test("a pool name or a post from outside cannot put markup on the page", () => {
  const evil = settled("hit", { pool: { name: '<img src=x onerror="alert(1)">', address: "E", link: 'javascript:alert(1)"><script>x</script>' } });
  const card: Card = { ...skip, move: "TEACH", posts: ['Volume fell to $30,495 </div><script>alert(2)</script>'], whyToday: "<b>why</b>", writtenBy: "model" };
  const html = renderPage({ run: run({ settled: [evil], forecasts: [evil], card }), ledger: [evil], now: NOW, canDecide: true });
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<script>x/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /<b>why<\/b>/);
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /<span class="fig num">\$30,495<\/span>/);
});

test("the decision buttons appear only when there is a post, a server to take it, and no decision yet", () => {
  const card: Card = { ...skip, move: "TEACH", posts: ["A post with 9 of 35."], writtenBy: "model" };
  const none = renderPage({ run: run(), ledger: [], now: NOW, canDecide: true });
  assert.doesNotMatch(none, /class="btn go" data-decide/);
  assert.match(none, /It did not draft a post this hour\./);
  assert.match(none, /Nothing needs you right now/);

  const still = renderPage({ run: run({ card }), ledger: [], now: NOW });
  assert.doesNotMatch(still, /class="btn go" data-decide/);
  const asks = renderPage({ run: run({ card }), ledger: [], now: NOW, canDecide: true });
  assert.match(asks, /class="btn go" data-decide="approved"/);
  assert.match(asks, /◷ Waiting/);
  assert.match(asks, /waits for you\. Nothing is posted on its own/);
  const done = renderPage({ run: run({ card }), ledger: [], now: NOW, canDecide: true, decision: { choice: "approved", at: "2026-12-06T16:20:00.000Z" } });
  assert.doesNotMatch(done, /class="btn go" data-decide/);
  assert.match(done, /You approved this at 16:20 UTC\. The agent does not publish/);
});

test("when the agent has not run for hours the page says so instead of looking alive", () => {
  const html = renderPage({ run: run(), ledger: [], now: new Date("2026-12-06T20:00:00.000Z"), nextRunAt: new Date("2026-12-06T20:05:00.000Z") });
  assert.match(html, /class="live stale"/);
  assert.match(html, /Not running · last run 6 Dec, 16:06 UTC/);
  assert.doesNotMatch(html, /Next run\./);
});

test("what comes next is read from the open forecasts", () => {
  const rows = upcoming([forecast({ id: "a", checkStart: at("2026-12-06T17:00:00Z") }), forecast({ id: "b", checkStart: at("2026-12-06T18:00:00Z") }), forecast({ id: "c", grain: undefined, horizonLabel: undefined, horizonDays: 1, checkDay: "2026-12-07", start: undefined, checkStart: undefined }), forecast({ id: "d", status: "hit" })], NOW);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].at?.toISOString(), "2026-12-06T18:00:00.000Z"); // the 17:00 hour is over at 18:00
  assert.match(rows[0].text, /2 open forecasts looking 1 hour ahead/);
  assert.equal(rows[1].at?.toISOString(), "2026-12-08T00:00:00.000Z");
  const due = upcoming([forecast({ checkStart: at("2026-12-06T14:00:00Z") })], NOW);
  assert.equal(due[0].at, null);
  assert.equal(nextHourlyRun(new Date("2026-12-06T16:05:00.000Z")).toISOString(), "2026-12-06T17:05:00.000Z");
  assert.equal(HOUR, 3600);
});

test("runs saved before the counts were kept apart are still read", () => {
  const old = run({ stats: undefined, calls: [], steps: ["Read the Solana market: SOL and 100 trending pools (341 requests).", "Looked for contrasts: 79 found, 0 set aside as too thin.", "Applied what it has learned (49 pattern(s) it trusts, 1 retired, from 12551 past pool-days): 151 forecast(s) today, 43 new on the record."] });
  assert.deepEqual(statsOf(old), { pools: 100, requests: 341, contrasts: 79, thin: 0, trusted: 49, retired: 1, cases: 12551, added: 43 });
});

test("a decision is taken once, only for a drafted post, and only from the page itself", async () => {
  const root = mkdtempSync(join(tmpdir(), "daily-move-"));
  mkdirSync(join(root, "data", "runs"), { recursive: true });
  const save = (r: Run) => writeFileSync(join(root, "data", "runs", `${r.startedAt.slice(0, 13)}.json`), JSON.stringify(r));
  save(run());
  assert.deepEqual(decide(root, "approved"), { ok: false, why: "There is no drafted post to decide on." });

  const card: Card = { ...skip, move: "TEACH", posts: ["A post."], writtenBy: "model" };
  save(run({ startedAt: "2026-12-06T17:05:00.000Z", finishedAt: "2026-12-06T17:06:00.000Z", card }));
  assert.equal(decide(root, "publish").ok, false);

  const server = makeServer(root, () => new Date("2026-12-06T17:10:00.000Z"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.match(await (await fetch(base)).text(), /data-decide="approved"/);
    const post = (headers: Record<string, string>) => fetch(`${base}/decision`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ choice: "approved" }) });
    assert.equal((await post({ origin: "https://elsewhere.example" })).status, 403);
    assert.deepEqual(readDecisions(root), {});
    assert.equal((await post({ origin: base })).status, 200);
    assert.equal(readDecisions(root)["2026-12-06T17:05:00.000Z"].choice, "approved");
    assert.equal((await post({ origin: base })).status, 409);
    assert.match(await (await fetch(base)).text(), /You approved this at 17:10 UTC/);
    assert.equal((await fetch(`${base}/data/forecasts.json`)).status, 404);
  } finally {
    server.close();
  }
});
