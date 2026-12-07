// The model decides where to look closer; the code fetches, computes and keeps
// the trail. These tests play the model's part by hand.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Draft } from "../src/card.ts";
import { Coingecko } from "../src/coingecko.ts";
import { MAX_LOOKS, type Investigator } from "../src/investigate.ts";
import { runOnce } from "../src/run.ts";

const DAY = 86_400;
const NOW = new Date();
const TODAY = Math.floor(NOW.getTime() / 1000 / DAY) * DAY;
const iso = (t: number) => new Date(t * 1000).toISOString();

function market(options: { tradesFail?: boolean } = {}) {
  const pool = (address: string, name: string, trades: number) => ({
    attributes: {
      address,
      name,
      pool_created_at: iso(TODAY - 400 * DAY),
      base_token_price_usd: "0.002",
      reserve_in_usd: "61864.2",
      volume_usd: { h24: "7740473.19" },
      price_change_percentage: { h24: "12.5" },
      transactions: { h24: { buys: trades, sells: trades } },
    },
    relationships: { dex: { data: { id: "pumpswap" } }, base_token: { data: { id: `solana_TOKEN${address}` } } },
  });
  const trade = (usd: number, kind: string, wallet: string) => ({ attributes: { volume_in_usd: String(usd), kind, tx_from_address: wallet } });
  const fetchImpl = (async (url: string) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.includes("/coins/markets")) return json([{ current_price: 56.33, price_change_percentage_24h_in_currency: -1.2, price_change_percentage_7d_in_currency: -3.5, total_volume: 10_111_895_145 }]);
    if (url.includes("/trending_pools")) return json({ data: [pool("BIG", "BIG / SOL", 90_000), pool("THIN", "THIN / SOL", 20)] });
    if (url.includes("/pools/BIG/trades")) {
      if (options.tradesFail) return new Response("{}", { status: 500 });
      return json({ data: [trade(60_000, "buy", "w1"), trade(25_000, "sell", "w1"), trade(10_000, "buy", "w2"), trade(5_000, "sell", "w3")] });
    }
    if (url.includes("/tokens/TOKENBIG/info")) return json({ data: { attributes: { holders: { count: 4210, distribution_percentage: { top_10: "71.4" } } } } });
    if (url.includes("/ohlcv/hour")) return json({ data: { attributes: { ohlcv_list: [] } } });
    return json({ data: { attributes: { ohlcv_list: [] } } });
  }) as typeof fetch;
  return new Coingecko({ fetchImpl });
}

const brief = { product: "A course on reading Solana pools.", audience: "People who trade new Solana tokens." };
const draft = (post: string): Draft => ({
  move: "TEACH",
  finding: 0,
  why_today: "A pool traded many times its own liquidity.",
  posts: [post],
  visual_title: "Volume against liquidity",
  visual_facts: [0, 1],
  visual_caption: "Volume and liquidity, same scale.",
  measure: "Saves on this post.",
  follow_up: "Report back.",
  revisit_signal: "",
});

test("the model looks closer, and what it finds can be cited and is shown as evidence", async () => {
  const answers: string[] = [];
  const investigator: Investigator = async (_system, user, tools, call) => {
    assert.match(user, /FINDINGS/);
    assert.deepEqual(tools.map((t) => t.name), ["recent_trades", "hourly_volume", "token_holders", "onchain_activity"]);
    answers.push(await call("recent_trades", { finding: 0 }));
    answers.push(await call("token_holders", { finding: 0 }));
  };
  let seen = "";
  const ask = async (_system: string, user: string) => {
    seen = user;
    return draft("BIG / SOL traded $7.7M on $61.9k of liquidity. A closer look: the 3 largest of its last 4 trades were 95% of that volume, and 10 wallets hold 71.4% of the token.");
  };
  const run = await runOnce(brief, market(), ask, () => NOW, null, { investigator });

  assert.match(answers[0], /Share of that volume from the 3 largest trades = 95 share/);
  assert.match(seen, /Share of the token held by the 10 largest holders = 71.4 share/);
  assert.equal(run.card.writtenBy, "model");
  assert.ok(run.card.evidence.some((e) => e.text.includes("3 largest trades: 95%")));
  assert.ok(run.steps.includes("Looked closer at BIG / SOL: read its most recent trades (6 new facts)."));
  assert.ok(run.steps.includes("Looked closer at BIG / SOL: read who holds the token (2 new facts)."));
  assert.ok(run.calls.some((c) => c.path.endsWith("/pools/BIG/trades"))); // the look is on the request record like any other
});

test("PLANTED FAKE: a figure the closer look did not return is still rejected", async () => {
  const investigator: Investigator = async (_s, _u, _t, call) => void (await call("recent_trades", { finding: 0 }));
  const run = await runOnce(brief, market(), async () => draft("BIG / SOL traded $7.7M. Just 2 wallets were behind 99% of it."), () => NOW, null, { investigator });
  assert.equal(run.card.move, "SKIP");
  assert.equal(run.card.writtenBy, "code");
});

test("the model cannot look at weak findings, repeat itself, or go past its budget", async () => {
  const answers: string[] = [];
  const investigator: Investigator = async (_s, user, _t, call) => {
    const weak = Number(user.match(/\[(\d+)\] THIN \/ SOL/)![1]);
    answers.push(await call("recent_trades", { finding: weak }));
    answers.push(await call("recent_trades", { finding: 99 }));
    answers.push(await call("delete_everything", { finding: 0 }));
    answers.push(await call("recent_trades", { finding: 0 }));
    answers.push(await call("recent_trades", { finding: 0 }));
    answers.push(await call("hourly_volume", { finding: 0 }));
  };
  const run = await runOnce(brief, market(), async () => draft("BIG / SOL traded $7.7M on $61.9k of liquidity."), () => NOW, null, { investigator });
  assert.match(answers[0], /marked weak/);
  assert.match(answers[1], /no finding 99/);
  assert.match(answers[2], /no tool called delete_everything/);
  assert.match(answers[4], /already have that/);
  assert.match(answers[5], /not available/);
  assert.ok(run.steps.some((s) => s.includes("there was nothing to read")));
  assert.ok(MAX_LOOKS <= 6);
});

test("a look that fails, or a model that cannot be reached, never stops the run", async () => {
  const failing: Investigator = async (_s, _u, _t, call) => void (await call("recent_trades", { finding: 0 }));
  const first = await runOnce(brief, market({ tradesFail: true }), async () => draft("BIG / SOL traded $7.7M on $61.9k of liquidity."), () => NOW, null, { investigator: failing });
  assert.equal(first.card.writtenBy, "model");
  assert.ok(first.steps.some((s) => s.includes("the data could not be read")));

  const unreachable: Investigator = async () => {
    throw new Error("no credentials");
  };
  const second = await runOnce(brief, market(), async () => draft("BIG / SOL traded $7.7M on $61.9k of liquidity."), () => NOW, null, { investigator: unreachable });
  assert.equal(second.card.writtenBy, "model");
  assert.ok(second.steps.some((s) => s.startsWith("Could not look closer today (no credentials)")));
});
