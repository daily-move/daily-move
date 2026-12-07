import assert from "node:assert/strict";
import { test } from "node:test";
import { type Brief, type Draft, buildCard, check, figuresIn, grounded, safeSkip, show } from "../src/card.ts";
import type { Snapshot } from "../src/collect.ts";
import type { Finding } from "../src/find.ts";
import { runOnce } from "../src/run.ts";
import { type Ask, write } from "../src/write.ts";
import { Coingecko } from "../src/coingecko.ts";

const f = (value: number, call = "c2") => ({ value, call });

const snapshot: Snapshot = {
  collectedAt: "2026-12-05T18:37:23Z",
  network: "solana",
  sol: { priceUsd: f(56.33, "c1"), change24hPct: f(-10.7826, "c1"), change7dPct: f(-19.51, "c1"), volume24hUsd: f(4e9, "c1") },
  pools: [],
  calls: [],
};

const finding: Finding = {
  rule: "turnover",
  pool: { name: "NIS / SOL", address: "ADDR", dex: "pumpswap", link: "https://www.geckoterminal.com/solana/pools/ADDR" },
  what: "The pool traded many times its own liquidity in a day.",
  facts: [
    { label: "24h volume", value: 7740473.18, unit: "usd", window: "last 24 hours", calls: ["c2"], computed: false },
    { label: "Liquidity in the pool", value: 61864.19, unit: "usd", window: "now", calls: ["c2"], computed: false },
    { label: "Volume as a multiple of liquidity", value: 125.1, unit: "times", window: "last 24 hours", calls: ["c2"], computed: true },
  ],
  strength: 6,
  weak: false,
};
const weakFinding: Finding = { ...finding, pool: { ...finding.pool, name: "THIN / SOL" }, weak: true };

const brief: Brief = { product: "A $19 sheet that tracks liquidity positions.", audience: "People who provide liquidity on Solana.", productUrl: "https://shop.example/sheet", disclosure: "I made it and I sell it." };

const good: Draft = {
  move: "TEACH",
  finding: 0,
  why_today: "NIS / SOL traded about 125 times its own liquidity in the last 24 hours.",
  posts: ["NIS / SOL did $7.7M of volume in 24 hours on about $62k of liquidity. That is roughly 125x the pool turning over in a day. A price chart does not show that."],
  visual_title: "Volume against liquidity",
  visual_facts: [0, 1],
  visual_caption: "One day of trading next to what the pool actually holds.",
  measure: "Saves and reposts on this post.",
  follow_up: "A short thread on how to read pool liquidity.",
  revisit_signal: "",
};

test("figures are read out of text with their precision", () => {
  const read = (text: string) => figuresIn(text).map((x) => [x.value, x.step]);
  assert.deepEqual(read("$7.7M and 125x"), [[7.7e6, 1e5], [125, 1]]);
  assert.deepEqual(read("about 30,000 trades, up 2,333.3%"), [[30000, 10000], [2333.3, 0.1]]);
  assert.deepEqual(read("$62k in 24h"), [[62000, 1000], [24, 1]]);
  assert.deepEqual(read("see https://x.example/pools/123 for more"), []);
});

test("a written figure is grounded only when it is an honest rounding", () => {
  const [m] = figuresIn("$7.7M");
  assert.ok(grounded(m, [7740473.18]));
  assert.ok(!grounded(figuresIn("$7.9M")[0], [7740473.18]));
  assert.ok(grounded(figuresIn("72%")[0], [-72.399])); // a fall written without its sign
  assert.ok(!grounded(figuresIn("75%")[0], [-72.399]));
});

test("a correct card passes the check", () => {
  assert.deepEqual(check(good, [finding], snapshot, brief), []);
});

test("PLANTED FAKE: a figure that is not in the data is rejected", () => {
  const fake = { ...good, posts: [good.posts[0].replace("$7.7M", "$9.4M")] };
  const problems = check(fake, [finding], snapshot, brief);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /"\$9\.4M" is not in the data/);
});

test("a figure from a different finding is rejected too", () => {
  const other: Finding = { ...finding, pool: { ...finding.pool, name: "ZEC / SOL" }, facts: [{ ...finding.facts[0], value: 29516557 }] };
  const borrowed = { ...good, why_today: "NIS / SOL did $29.5M of volume." };
  assert.match(check(borrowed, [finding, other], snapshot, brief).join(), /\$29\.5M/);
});

test("stating a cause is rejected: the data shows what, not why", () => {
  const causal = { ...good, why_today: "NIS / SOL volume jumped because of a listing." };
  assert.match(check(causal, [finding], snapshot, brief).join(), /states a cause/);
});

test("a weak finding, a missing finding and a missing link are rejected", () => {
  assert.match(check({ ...good, finding: 1 }, [finding, weakFinding], snapshot, brief).join(), /marked weak/);
  assert.match(check({ ...good, finding: 7 }, [finding], snapshot, brief).join(), /does not exist/);
  assert.match(check({ ...good, move: "SELL" }, [finding], snapshot, { ...brief, productUrl: undefined }).join(), /needs a product link/);
});

test("SELL adds the disclosure and the link; TEACH adds neither", () => {
  const sell = buildCard({ ...good, move: "SELL" }, [finding], snapshot, brief);
  assert.ok(sell.posts[0].endsWith("I made it and I sell it. https://shop.example/sheet"));
  assert.equal(sell.productLink, "https://shop.example/sheet");
  const teach = buildCard(good, [finding], snapshot, brief);
  assert.equal(teach.productLink, null);
  assert.ok(!teach.posts[0].includes("shop.example"));
});

test("a post too long once the link is added is rejected", () => {
  const long = { ...good, move: "SELL" as const, posts: ["NIS / SOL " + "moved a lot today and it matters. ".repeat(8)] };
  assert.match(check(long, [finding], snapshot, brief).join(), /characters once the link/);
});

test("evidence and chart values come from the data, with date, source and request", () => {
  const card = buildCard(good, [finding], snapshot, brief);
  assert.equal(card.status, "in_review");
  assert.equal(card.evidence.length, 3);
  assert.deepEqual(card.evidence[0], {
    text: "NIS / SOL — 24h volume: $7.74M (last 24 hours)",
    date: "2026-12-05",
    source: "https://www.geckoterminal.com/solana/pools/ADDR",
    calls: ["c2"],
  });
  assert.deepEqual(card.visual!.values.map((v) => v.value), [7740473.18, 61864.19]);
  assert.equal(show({ value: -10.7826, unit: "percent" }), "-10.8%");
});

test("a SKIP needs the signal that would make the story worth revisiting", () => {
  const skip: Draft = { ...good, move: "SKIP", finding: -1, posts: [], visual_facts: [], revisit_signal: "" };
  assert.match(check(skip, [finding], snapshot, brief).join(), /revisit_signal/);
  const ok = { ...skip, why_today: "Nothing today matters to liquidity providers.", revisit_signal: "The same gap in a pool with 1,000 trades a day." };
  assert.deepEqual(check(ok, [finding], snapshot, brief), []);
  const card = buildCard(ok, [finding], snapshot, brief);
  assert.equal(card.visual, null);
  assert.deepEqual(card.posts, []);
});

test("the agent sends a rejected draft back once, with the problems, then accepts the fixed one", async () => {
  const seen: string[] = [];
  const ask: Ask = async (_system, user) => {
    seen.push(user);
    return seen.length === 1 ? { ...good, posts: [good.posts[0].replace("$7.7M", "$9.4M")] } : good;
  };
  const result = await write(brief, [finding], snapshot, ask);
  assert.equal(result.card.writtenBy, "model");
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].problems.length, 1);
  assert.match(seen[1], /REJECTED BY THE CHECK/);
  assert.match(seen[1], /\$9\.4M/);
});

test("if the model keeps inventing, the agent falls back to a safe SKIP and never shows the fake", async () => {
  const ask: Ask = async () => ({ ...good, posts: ["NIS / SOL did $9.4M today."] });
  const result = await write(brief, [finding], snapshot, ask);
  assert.equal(result.card.move, "SKIP");
  assert.equal(result.card.writtenBy, "code");
  assert.ok(!JSON.stringify(result.card).includes("9.4"));
});

test("with no usable finding the model is not called at all", async () => {
  let called = 0;
  const ask: Ask = async () => { called++; return good; };
  const result = await write(brief, [weakFinding], snapshot, ask);
  assert.equal(called, 0);
  assert.equal(result.card.move, "SKIP");
  assert.deepEqual(safeSkip(snapshot, "x").posts, []);
});

test("a model failure ends in a safe SKIP, not a crash", async () => {
  const ask: Ask = async () => { throw new Error("no credentials"); };
  const result = await write(brief, [finding], snapshot, ask);
  assert.equal(result.card.writtenBy, "code");
  assert.match(result.attempts[0].problems[0], /no credentials/);
});

test("a full run records its steps and leaves the card in review", async () => {
  const pool = {
    attributes: {
      address: "ADDR", name: "NIS / SOL", pool_created_at: "2026-01-01T00:00:00Z", base_token_price_usd: "1",
      reserve_in_usd: "61864.19", volume_usd: { h24: "7740473.18" }, price_change_percentage: { h24: "2" },
      transactions: { h24: { buys: 1000, sells: 1000 } },
    },
    relationships: { dex: { data: { id: "pumpswap" } } },
  };
  const routes: Record<string, unknown> = {
    "/coins/markets": [{ current_price: 56.33, price_change_percentage_24h_in_currency: -10.7826, price_change_percentage_7d_in_currency: -19.51, total_volume: 4e9 }],
    "/trending_pools": { data: [pool] },
    "/ohlcv/day": { data: { attributes: { ohlcv_list: [] } } },
  };
  const fetchImpl = (async (url: string) => {
    const key = Object.keys(routes).find((part) => url.includes(part))!;
    return { ok: true, status: 200, json: async () => routes[key] };
  }) as unknown as typeof fetch;

  const run = await runOnce(brief, new Coingecko({ fetchImpl }), async () => good);
  assert.equal(run.card.status, "in_review");
  assert.equal(run.card.move, "TEACH");
  assert.equal(run.calls.length, 4); // market, trending pools, daily candles, hourly candles
  assert.match(run.steps.at(-1)!, /Nothing was posted/);
  assert.ok(run.steps.some((step) => /every figure matched the data/.test(step)));
});
