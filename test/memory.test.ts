import assert from "node:assert/strict";
import { test } from "node:test";
import type { Draft } from "../src/card.ts";
import { Coingecko } from "../src/coingecko.ts";
import { learn, type Forecast, type PoolHistory } from "../src/patterns.ts";
import { runOnce, type Memory } from "../src/run.ts";

const DAY = 86_400;
const NOW = new Date(); // collect() stamps snapshots with the real clock, so the fake market is built around it
const TODAY = Math.floor(NOW.getTime() / 1000 / DAY) * DAY;
const iso = (t: number) => new Date(t * 1000).toISOString();
const candle = (t: number, volume: number) => [t, 1, 1, 1, 1, volume];

function pastWorld(): PoolHistory[] {
  const start = TODAY - 60 * DAY;
  const pools: PoolHistory[] = [];
  for (let i = 0; i < 80; i++) {
    const s = start + (i % 10) * DAY;
    pools.push({ address: `b${i}`, name: `B${i} / SOL`, createdAt: iso(s + 60), candles: [candle(s, 5_000_000), candle(s + DAY, 800_000), candle(s + 2 * DAY, 100_000), candle(s + 3 * DAY, 30_000)] });
  }
  for (let i = 0; i < 40; i++) {
    pools.push({ address: `s${i}`, name: `S${i} / SOL`, createdAt: iso(start - 300 * DAY), candles: Array.from({ length: 12 }, (_, d) => candle(start + d * DAY, 300_000)) });
  }
  return pools;
}

function market(checkCandles: number[][] = []) {
  const pool = {
    attributes: {
      address: "NEWPOOL",
      name: "NEW / SOL",
      pool_created_at: iso(TODAY + 60),
      base_token_price_usd: "0.002",
      reserve_in_usd: "61864.2",
      volume_usd: { h24: "7740473.19" },
      price_change_percentage: { h24: "2333.3" },
      transactions: { h24: { buys: 107340, sells: 75061 } },
    },
    relationships: { dex: { data: { id: "pumpswap" } } },
  };
  const fetchImpl = (async (url: string) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.includes("/coins/markets")) return json([{ current_price: 56.33, price_change_percentage_24h_in_currency: -10.78, price_change_percentage_7d_in_currency: -19.5, total_volume: 10_111_895_145 }]);
    if (url.includes("/trending_pools")) return json({ data: [pool] });
    if (url.includes("/pools/NEWPOOL/ohlcv/day")) return json({ data: { attributes: { ohlcv_list: [candle(TODAY, 7_000_000)] } } });
    if (url.includes("/pools/OLDPOOL/ohlcv/day")) return json({ data: { attributes: { ohlcv_list: checkCandles } } });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return new Coingecko({ fetchImpl });
}

const brief = { product: "A course on reading Solana pools.", audience: "People who trade new Solana tokens." };

test("a full run with memory: the forecast reaches the card, the record, and the model may cite it", async () => {
  const memory: Memory = { learned: learn(pastWorld(), NOW.toISOString()), ledger: [] };
  let seen = "";
  const ask = async (_system: string, user: string): Promise<Draft> => {
    seen = user;
    const cited = user.match(/In (\d+) of (\d+) past cases/)!;
    return {
      move: "TEACH",
      finding: 0,
      why_today: "A pool one day old is trading far more than it holds.",
      posts: [`NEW / SOL is brand new and trading heavily. In ${cited[1]} of ${cited[2]} similar past cases, daily volume fell below half within 3 days.`],
      visual_title: "Volume against liquidity",
      visual_facts: [0, 1],
      visual_caption: "Volume and liquidity, same scale.",
      measure: "Saves on this post.",
      follow_up: "Report back in 3 days on what happened.",
      revisit_signal: "",
    };
  };
  const run = await runOnce(brief, market(), ask, () => NOW, memory);

  assert.match(seen, /track record: this pool matches a pattern the agent has measured/);
  assert.equal(run.forecasts.length, 2); // one for tomorrow, one for three days out
  assert.equal(run.card.move, "TEACH");
  assert.equal(run.card.writtenBy, "model");
  assert.equal(run.card.forecast?.pool.address, "NEWPOOL");
  assert.equal(memory.ledger.length, 2);
  assert.equal(memory.ledger[0].status, "open");
  assert.equal(run.score?.made, 2);
  assert.ok(run.diary.some((entry) => entry.kind === "adopted"));
  assert.ok(run.steps.some((s) => s.startsWith("Applied what it has learned")));
});

test("PLANTED FAKE: a track record the agent does not have is rejected", async () => {
  const memory: Memory = { learned: learn(pastWorld(), NOW.toISOString()), ledger: [] };
  const ask = async (): Promise<Draft> => ({
    move: "TEACH",
    finding: 0,
    why_today: "A pool one day old is trading far more than it holds.",
    posts: ["NEW / SOL is brand new. In 97 of 98 similar cases the volume collapsed."],
    visual_title: "Volume against liquidity",
    visual_facts: [0, 1],
    visual_caption: "Volume and liquidity, same scale.",
    measure: "Saves on this post.",
    follow_up: "Report back.",
    revisit_signal: "",
  });
  const run = await runOnce(brief, market(), ask, () => NOW, memory);
  assert.equal(run.card.move, "SKIP");
  assert.equal(run.card.writtenBy, "code");
  assert.equal(run.card.forecast, null);
  assert.equal(memory.ledger.length, 2); // the forecasts themselves are still on the record: they came from code
});

test("a run settles the forecasts that are due, before doing anything else", async () => {
  const old: Forecast = {
    id: "old:OLDPOOL",
    pool: { name: "OLD / SOL", address: "OLDPOOL", link: "https://www.geckoterminal.com/solana/pools/OLDPOOL" },
    madeAt: iso(TODAY - 5 * DAY + 3600),
    day: iso(TODAY - 5 * DAY).slice(0, 10),
    checkDay: iso(TODAY - 2 * DAY).slice(0, 10),
    pattern: { id: "young+heavy", label: "young and heavy" },
    probabilityPct: 80,
    cases: 40,
    hits: 32,
    basePct: 40,
    statement: "80% likely.",
    status: "open",
  };
  const memory: Memory = { learned: null, ledger: [old] };
  const client = market([candle(TODAY - 2 * DAY, 100_000), candle(TODAY - 5 * DAY, 4_000_000)]);
  const run = await runOnce(brief, client, async () => { throw new Error("no model in this test"); }, () => NOW, memory);

  assert.equal(run.settled.length, 1);
  assert.equal(memory.ledger[0].status, "hit");
  assert.equal(run.score?.hits, 1);
  assert.match(run.steps[0], /Checked 1 earlier forecast\(s\): 1 came true, 0 did not\./);
});

test("without memory the agent still runs, with no forecasts", async () => {
  const run = await runOnce(brief, market(), async () => { throw new Error("no model"); }, () => NOW);
  assert.equal(run.forecasts.length, 0);
  assert.equal(run.score, null);
  assert.equal(run.card.move, "SKIP");
});
