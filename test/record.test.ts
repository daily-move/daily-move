// The public record shows everything, misses included, and the creator's edit
// of a post may change the words but never the figures.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Card } from "../src/card.ts";
import { renderPage } from "../src/page.ts";
import type { Forecast } from "../src/patterns.ts";
import { ROWS_SHOWN, renderRecord } from "../src/record.ts";
import type { Run } from "../src/run.ts";
import { decide, editPost, makeServer, readEdits } from "../src/serve.ts";

const NOW = new Date("2026-12-06T17:30:00.000Z");
const at = (iso: string) => Date.parse(iso) / 1000;

function forecast(over: Partial<Forecast> = {}): Forecast {
  return {
    id: "a",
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
const settled = (status: "hit" | "miss", id: string, over: Partial<Forecast> = {}) => forecast({ id, status, resolvedAt: "2026-12-06T16:05:10.000Z", dayVolumeUsd: 125_255.4, checkVolumeUsd: status === "hit" ? 30_494.6 : 110_000, ...over });

const card: Card = {
  status: "in_review", date: "2026-12-06", move: "TEACH", whyToday: "A forecast came true.", subject: "ACR / SOL", evidence: [],
  posts: ["I gave ACR / SOL a 71% chance of losing half its hourly volume.\n\nIt did: $125,255 fell to $30,495. More: https://example.com/p"],
  visual: null, productLink: null, measure: "Replies.", followUp: "", revisitSignal: null, forecast: null, report: null, writtenBy: "model",
};
const run = (over: Partial<Run> = {}): Run => ({
  startedAt: "2026-12-06T17:05:00.000Z", finishedAt: "2026-12-06T17:06:00.000Z", steps: [], calls: [], findings: 0, card, forecasts: [], settled: [], score: null, diary: [],
  stats: { pools: 100, requests: 341, contrasts: 80, thin: 0, trusted: 48, retired: 2, cases: 12551, added: 30 },
  ...over,
});

function folder(r: Run): string {
  const root = mkdtempSync(join(tmpdir(), "daily-move-"));
  mkdirSync(join(root, "data", "runs"), { recursive: true });
  writeFileSync(join(root, "data", "runs", `${r.startedAt.slice(0, 13)}.json`), JSON.stringify(r));
  return root;
}

test("the record lists hits, misses and open forecasts, with the counts of all of them", () => {
  const ledger = [settled("hit", "h"), settled("miss", "m1"), settled("miss", "m2", { pool: { name: "<b>X</b>", address: "X", link: "javascript:alert(1)" } }), forecast({ id: "o" }), forecast({ id: "v", status: "void" })];
  const html = renderRecord({ ledger, diary: [{ date: "2026-12-06", kind: "retired", key: "1h-fade1/young", text: "Retired a pattern because its live forecasts kept missing." }, { date: "2026-12-06", kind: "adopted", key: "fade3/spike", text: "Started trusting a pattern." }], now: NOW });
  assert.match(html, /too early to score/);
  assert.match(html, /Checked <b class="num">3<\/b>/);
  assert.match(html, /Happened <b class="num">1<\/b>/);
  assert.match(html, /Did not happen <b class="num">2<\/b>/);
  assert.match(html, /Open <b class="num">1<\/b>/);
  assert.equal(html.match(/<li data-s="miss">/g)?.length, 2);
  assert.equal(html.match(/<li data-s="open">/g)?.length, 1);
  assert.match(html, /1 forecast could not be checked/);
  assert.match(html, /<span class="tag miss">✕<\/span> Retired a pattern because/);
  assert.match(html, /Show the 1 pattern it started trusting/);
  assert.match(html, /too few to score/);
  assert.match(html, /On-chain data provided by <a href="https:\/\/www\.geckoterminal\.com">GeckoTerminal<\/a>/);
  assert.doesNotMatch(html, /<b>X<\/b>/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /class="btn go" data-decide|<form class="editor"/);
});

test("an empty record claims no score, and a long one says it is cut", () => {
  const empty = renderRecord({ ledger: [forecast()], diary: [], now: NOW });
  assert.match(empty, /there is no score\. The agent does not claim one/);
  assert.doesNotMatch(empty, /Was it honest about its confidence/);

  const many = Array.from({ length: ROWS_SHOWN + 5 }, (_, i) => settled("miss", `m${i}`));
  const long = renderRecord({ ledger: many, diary: [], now: NOW });
  assert.equal(long.match(/<li data-s="miss">/g)?.length, ROWS_SHOWN);
  assert.match(long, new RegExp(`Did not happen <b class="num">${ROWS_SHOWN + 5}</b>`));
  assert.match(long, /Showing the latest 200 of each kind/);
  assert.match(long, /further from what happened than a plain guess/);
});

test("PLANTED FAKE: an edit may change the words, never the figures or the links", () => {
  const root = folder(run());
  assert.equal(editPost(root, "ACR / SOL lost most of its hourly volume: $125,255 down to $30,495. I had said 71%.", NOW).ok, true);
  assert.match(readEdits(root)["2026-12-06T17:05:00.000Z"].text, /I had said 71%/);

  const fake = editPost(root, "I gave ACR / SOL a 95% chance. It did: $125,255 fell to $30,495.", NOW);
  assert.deepEqual(fake, { ok: false, why: "Not saved: 95 is not a figure the agent checked. Keep the figures from the draft." });
  assert.equal(editPost(root, "It fell to $3,049.", NOW).ok, false);
  assert.equal(editPost(root, "It fell from $125k to $30k.", NOW).ok, true); // rounding a checked figure is allowed
  assert.equal(editPost(root, "It fell. See https://evil.example/x", NOW).ok, false);
  assert.equal(editPost(root, "It fell. More: https://example.com/p", NOW).ok, true);
  assert.equal(editPost(root, "   ", NOW).ok, false);
  assert.match((editPost(root, "x".repeat(281), NOW) as { why: string }).why, /281 characters\. The limit is 280/);
  assert.doesNotMatch(readEdits(root)["2026-12-06T17:05:00.000Z"].text, /95%|evil/);

  assert.equal(decide(root, "approved", NOW).ok, true);
  assert.deepEqual(editPost(root, "Words only.", NOW), { ok: false, why: "This post was already decided." });
  assert.equal(editPost(folder(run({ card: { ...card, posts: [] } })), "Words.", NOW).ok, false);
});

test("the page offers Edit only while the post is undecided, and shows the edited wording", () => {
  const asks = renderPage({ run: run(), ledger: [], now: NOW, canDecide: true });
  assert.match(asks, /id="editopen">Edit<\/button>/);
  assert.match(asks, /<textarea id="edittext" rows="7" maxlength="280">I gave ACR/);
  const edited = renderPage({ run: run(), ledger: [], now: NOW, canDecide: true, edit: { text: 'My words </textarea><script>x</script> $30,495', at: "2026-12-06T17:20:00.000Z" } });
  assert.match(edited, /You edited this at 17:20 UTC\. Its figures were checked again\./);
  assert.match(edited, /<span class="fig num">\$30,495<\/span>/);
  assert.doesNotMatch(edited, /<script>x/);
  assert.doesNotMatch(edited, /I gave ACR/);
  const publicView = renderPage({ run: run(), ledger: [], now: NOW });
  assert.doesNotMatch(publicView, /id="editopen"|id="editor"/);
  const done = renderPage({ run: run(), ledger: [], now: NOW, canDecide: true, decision: { choice: "skipped", at: "2026-12-06T17:25:00.000Z" } });
  assert.doesNotMatch(done, /id="editopen"|id="editor"/);
});

test("the server serves the record and takes an edit only from its own page", async () => {
  const root = folder(run());
  writeFileSync(join(root, "data", "forecasts.json"), JSON.stringify([settled("hit", "h"), forecast({ id: "o" })]));
  const server = makeServer(root, () => NOW);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const record = await (await fetch(`${base}/record`)).text();
    assert.match(record, /Every forecast the agent has made/);
    assert.match(record, /<a href="\/" *>Last run<\/a><a href="\/record" aria-current="page">Full record<\/a>/);
    const send = (text: string, origin: string) => fetch(`${base}/post`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ text }) });
    assert.equal((await send("Words only.", "https://elsewhere.example")).status, 403);
    const refused = await send("Now 99% sure.", base);
    assert.equal(refused.status, 422);
    assert.match(((await refused.json()) as { why: string }).why, /99 is not a figure the agent checked/);
    assert.equal((await send("In my words: it fell to $30,495.", base)).status, 200);
    assert.match(await (await fetch(base)).text(), /In my words: it fell to <span class="fig num">\$30,495<\/span>/);
  } finally {
    server.close();
  }
});
