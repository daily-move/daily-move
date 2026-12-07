import assert from "node:assert/strict";
import { test } from "node:test";
import { Coingecko, buildUrl } from "../src/coingecko.ts";
import { collect, readPool } from "../src/collect.ts";

function fakeFetch(routes: Record<string, unknown>, seen: { url: string; headers: any }[] = []) {
  return (async (url: string, init: any) => {
    seen.push({ url, headers: init?.headers });
    const match = Object.keys(routes).find((part) => url.includes(part));
    if (!match) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => routes[match] };
  }) as unknown as typeof fetch;
}

const pool = (address: string, volume: string) => ({
  attributes: {
    address,
    name: `${address} / SOL`,
    pool_created_at: "2026-12-01T00:00:00Z",
    base_token_price_usd: "1.5",
    reserve_in_usd: "1000",
    volume_usd: { h24: volume },
    price_change_percentage: { h24: "12.5" },
    transactions: { h24: { buys: 10, sells: 20 } },
  },
  relationships: { dex: { data: { id: "raydium" } } },
});

const routes = {
  "/coins/markets": [
    {
      current_price: 150,
      price_change_percentage_24h_in_currency: 1.2,
      price_change_percentage_7d_in_currency: -3.4,
      total_volume: 5000,
    },
  ],
  "/trending_pools": { data: [pool("AAA", "100"), pool("BBB", "900")] },
  "/ohlcv/day": { data: { attributes: { ohlcv_list: [[200, 2, 2, 2, 2, 20], [100, 1, 1, 1, 1, 10]] } } },
};

test("buildUrl joins base, path and parameters", () => {
  assert.equal(buildUrl("https://x/api", "/a", { b: "1", c: "2" }), "https://x/api/a?b=1&c=2");
  assert.equal(buildUrl("https://x/api", "/a", {}), "https://x/api/a");
});

test("the API key goes in a header and never into the ledger", async () => {
  const seen: { url: string; headers: any }[] = [];
  const client = new Coingecko({ apiKey: "SECRET-KEY", plan: "pro", fetchImpl: fakeFetch(routes, seen) });
  await collect(client, 1);
  assert.equal(seen[0].headers["x-cg-pro-api-key"], "SECRET-KEY");
  assert.ok(!JSON.stringify(client.calls).includes("SECRET-KEY"));
});

test("with a key, on-chain requests go to Coingecko; without one, to the public fallback", async () => {
  const withKey = new Coingecko({ apiKey: "k", plan: "pro", fetchImpl: fakeFetch(routes) });
  await withKey.onchain("solana", "/trending_pools");
  assert.equal(withKey.calls[0].provider, "coingecko");
  assert.ok(withKey.calls[0].url.startsWith("https://pro-api.coingecko.com/api/v3/onchain/networks/solana/"));

  const noKey = new Coingecko({ fetchImpl: fakeFetch(routes) });
  await noKey.onchain("solana", "/trending_pools");
  assert.equal(noKey.calls[0].provider, "geckoterminal-public");
});

test("every figure in a snapshot names the request it came from", async () => {
  const client = new Coingecko({ fetchImpl: fakeFetch(routes) });
  const snapshot = await collect(client, 1);
  const ids = new Set(snapshot.calls.map((call) => call.id));
  assert.ok(ids.has(snapshot.sol.priceUsd.call));
  for (const p of snapshot.pools) {
    for (const figure of [p.priceUsd, p.liquidityUsd, p.volume24hUsd, p.priceChange24hPct, p.buys24h, p.sells24h]) {
      assert.ok(ids.has(figure.call));
    }
  }
  assert.equal(snapshot.sol.change7dPct.value, -3.4);
});

test("history is fetched for the pools with most volume, oldest candle first", async () => {
  const client = new Coingecko({ fetchImpl: fakeFetch(routes) });
  const snapshot = await collect(client, 1);
  const withHistory = snapshot.pools.filter((p) => p.daily);
  assert.equal(withHistory.length, 1);
  assert.equal(withHistory[0].address, "BBB");
  assert.deepEqual(withHistory[0].daily!.candles.map((c) => c[0]), [100, 200]);
});

test("a pool with a missing figure is left out, not guessed", async () => {
  const broken = pool("CCC", "5");
  (broken.attributes as any).reserve_in_usd = null;
  assert.throws(() => readPool(broken, "c1"));
  const client = new Coingecko({
    fetchImpl: fakeFetch({ ...routes, "/trending_pools": { data: [broken, pool("AAA", "1")] } }),
  });
  const snapshot = await collect(client, 0);
  assert.deepEqual(snapshot.pools.map((p) => p.address), ["AAA"]);
});

test("a 'too many requests' answer is retried, and only the final answer is recorded", async () => {
  let asked = 0;
  const flaky = (async () => {
    asked++;
    if (asked < 3) return { ok: false, status: 429, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  }) as unknown as typeof fetch;
  const client = new Coingecko({ fetchImpl: flaky, retryWaitsMs: [1, 1, 1] });
  await client.onchain("solana", "/trending_pools");
  assert.equal(asked, 3);
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].status, 200);
});

test("a failed request is recorded and stops the run", async () => {
  const client = new Coingecko({ fetchImpl: fakeFetch({}) });
  await assert.rejects(() => collect(client));
  assert.equal(client.calls[0].status, 404);
});
