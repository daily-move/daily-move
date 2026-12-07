// Every checked forecast keeps the request that decided it and the rows it
// returned, and the page shows them together with a request anyone can repeat.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Coingecko } from "../src/coingecko.ts";
import { publicRequest, resolve } from "../src/ledger.ts";
import { proofBlock, renderPage } from "../src/page.ts";
import type { Forecast } from "../src/patterns.ts";
import { renderRecord } from "../src/record.ts";

const HOUR = 3600;
const START = Date.UTC(2026, 11, 6, 13) / 1000; // 6 Dec 2026, 13:00 UTC
const hour = (t: number, volume: number) => [t, 1, 1, 1, 1, volume];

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
    start: START,
    checkStart: START + HOUR,
    ...over,
  };
}

test("a checked forecast keeps its request and only the rows that decided it", async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ data: { attributes: { ohlcv_list: [hour(START + 2 * HOUR, 999), hour(START + HOUR, 30_000), hour(START, 100_000), hour(START - HOUR, 5)] } } }), { status: 200 })) as typeof fetch;
  const ledger = [forecast()];
  await resolve(ledger, new Coingecko({ fetchImpl }), new Date((START + 2 * HOUR + 60) * 1000));
  const [checked] = ledger;
  assert.equal(checked.status, "hit");
  assert.match(checked.proof!.url, /\/pools\/POOL\/ohlcv\/hour\?limit=/);
  assert.doesNotMatch(checked.proof!.url, /key/i);
  assert.deepEqual(checked.proof!.rows, [[START, 100_000], [START + HOUR, 30_000]]);
  assert.ok(!Number.isNaN(Date.parse(checked.proof!.fetchedAt)));
});

test("the request anyone can repeat is pinned to the periods compared", () => {
  assert.equal(publicRequest(forecast()), `https://api.geckoterminal.com/api/v2/networks/solana/pools/POOL/ohlcv/hour?before_timestamp=${START + HOUR}&limit=2`);
  const threeHours = forecast({ horizonLabel: "3 hours", checkStart: START + 3 * HOUR });
  assert.equal(publicRequest(threeHours), `https://api.geckoterminal.com/api/v2/networks/solana/pools/POOL/ohlcv/hour?before_timestamp=${START + 3 * HOUR}&limit=4`);
  const block = forecast({ grain: "6h", horizonLabel: "6 hours", start: START - HOUR, checkStart: START + 5 * HOUR }); // 12:00 and 18:00
  assert.equal(publicRequest(block), `https://api.geckoterminal.com/api/v2/networks/solana/pools/POOL/ohlcv/hour?before_timestamp=${START + 10 * HOUR}&limit=12`);
  const days = forecast({ grain: undefined, horizonLabel: undefined, horizonDays: 3, day: "2026-12-05", checkDay: "2026-12-08", start: undefined, checkStart: undefined });
  assert.equal(publicRequest(days), `https://api.geckoterminal.com/api/v2/networks/solana/pools/POOL/ohlcv/day?before_timestamp=${Date.UTC(2026, 11, 8) / 1000}&limit=4`);
});

test("the proof shows the request, the rows marked before and after, and never for an open forecast", () => {
  assert.equal(proofBlock(forecast()), "");
  const done = forecast({ status: "hit", dayVolumeUsd: 100_000, checkVolumeUsd: 30_000, proof: { url: 'https://pro-api.coingecko.com/api/v3/x?limit=14"><script>x</script>', fetchedAt: "2026-12-06T17:05:19.276Z", rows: [[START, 100_000], [START + HOUR, 30_000]] } });
  const html = proofBlock(done);
  assert.match(html, /<button class="btn sm" data-proof aria-expanded="false">See the proof ▾<\/button>/);
  assert.match(html, /The request the agent sent<\/b> on 6 Dec at 17:05:19 UTC/);
  assert.match(html, /<td class="num">2026-12-06 13:00 UTC<\/td><td class="num">\$100,000<\/td><td>before<\/td>/);
  assert.match(html, /<td class="num">2026-12-06 14:00 UTC<\/td><td class="num">\$30,000<\/td><td>after<\/td>/);
  assert.match(html, /<a href="https:\/\/api\.geckoterminal\.com\/api\/v2\/networks\/solana\/pools\/POOL\/ohlcv\/hour\?before_timestamp=\d+&amp;limit=2" rel="noopener">Repeat the request yourself<\/a>/);
  assert.doesNotMatch(html, /<script>x/);

  const old = proofBlock(forecast({ status: "miss", proof: { url: "https://pro-api.coingecko.com/api/v3/x", fetchedAt: "2026-12-06T16:05:19.000Z", rows: [] } }));
  assert.match(old, /The rows it returned were not kept for this one/);
  assert.match(proofBlock(forecast({ status: "miss" })), /The agent's own request was not kept for this one/);
});

test("both pages carry the proof, and the run page lists every request it made", () => {
  const done = forecast({ status: "hit", resolvedAt: "2026-12-06T17:05:10.000Z", dayVolumeUsd: 100_000, checkVolumeUsd: 30_000, proof: { url: "https://pro-api.coingecko.com/api/v3/onchain/x", fetchedAt: "2026-12-06T17:05:19.276Z", rows: [[START, 100_000], [START + HOUR, 30_000]] } });
  const record = renderRecord({ ledger: [done, forecast({ id: "open" })], diary: [], now: new Date("2026-12-06T17:30:00Z") });
  assert.equal(record.match(/data-proof aria-expanded/g)?.length, 1);

  const calls = [
    { id: "c1", provider: "coingecko" as const, path: "/onchain/networks/solana/pools/POOL/ohlcv/hour", params: { limit: "14" }, url: "https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/POOL/ohlcv/hour?limit=14", status: 200, fetchedAt: "2026-12-06T17:05:19.276Z" },
    { id: "c2", provider: "coingecko" as const, path: "/onchain/<b>", params: {}, url: "https://pro-api.coingecko.com/api/v3/onchain/x", status: 429, fetchedAt: "2026-12-06T17:05:20.000Z" },
  ];
  const card = { status: "in_review" as const, date: "2026-12-06", move: "SKIP" as const, whyToday: "Nothing.", subject: null, evidence: [], posts: [], visual: null, productLink: null, measure: "", followUp: "", revisitSignal: null, forecast: null, report: null, writtenBy: "code" as const };
  const page = renderPage({ run: { startedAt: "2026-12-06T17:05:00.000Z", finishedAt: "2026-12-06T17:06:00.000Z", steps: [], calls, findings: 0, card, forecasts: [], settled: [done], score: null, diary: [], stats: { pools: 1, requests: 2, contrasts: 0, thin: 0, trusted: 0, retired: 0, cases: 0, added: 0 } }, ledger: [done], now: new Date("2026-12-06T17:30:00Z") });
  assert.match(page, /See all 2 requests ▾/);
  assert.match(page, /<span class="num">17:05:19<\/span> <code>\/onchain\/networks\/solana\/pools\/POOL\/ohlcv\/hour\?limit=14<\/code>/);
  assert.match(page, /<code>\/onchain\/&lt;b&gt;<\/code> <span class="tag miss">429<\/span>/);
  assert.match(page, /See the proof ▾/);
});
