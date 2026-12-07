// Step 1 of the agent: read the Solana market and write one snapshot.
// A snapshot holds the figures and the ledger of requests they came from.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Coingecko, clientFromEnv, holdersFrom, type Call } from "./coingecko.ts";

export interface Figure {
  value: number;
  call: string; // id of the request this figure came from
}

export interface PoolSnapshot {
  address: string;
  name: string;
  dex: string;
  createdAt: string | null;
  baseToken?: string; // address of the token the pool is about
  priceUsd: Figure;
  liquidityUsd: Figure;
  volume24hUsd: Figure;
  priceChange24hPct: Figure;
  buys24h: Figure;
  sells24h: Figure;
  /** Daily candles, oldest first: [unix seconds, open, high, low, close, volume in USD]. */
  daily: { call: string; candles: number[][] } | null;
  /** Hourly candles for the last two and a half days, oldest first; the fast forecasts are made from these. */
  hourly?: { call: string; candles: number[][] };
  holders?: { call: string; days: [string, number][] }; // the token's holder count day by day; needs a key
}

export interface Snapshot {
  collectedAt: string;
  network: "solana";
  sol: {
    priceUsd: Figure;
    change24hPct: Figure;
    change7dPct: Figure;
    volume24hUsd: Figure;
  };
  pools: PoolSnapshot[];
  calls: Call[];
}

function number(value: unknown, what: string): number {
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value));
  if (!Number.isFinite(parsed)) throw new Error(`Not a number: ${what} = ${String(value)}`);
  return parsed;
}

export function readPool(item: any, call: string): Omit<PoolSnapshot, "daily"> {
  const a = item.attributes;
  const figure = (value: unknown, what: string): Figure => ({ value: number(value, what), call });
  return {
    address: String(a.address),
    name: String(a.name),
    dex: String(item.relationships?.dex?.data?.id ?? "unknown"),
    createdAt: a.pool_created_at ?? null,
    baseToken: String(item.relationships?.base_token?.data?.id ?? "").replace(/^[a-z-]+_/, "") || undefined,
    priceUsd: figure(a.base_token_price_usd, "base_token_price_usd"),
    liquidityUsd: figure(a.reserve_in_usd, "reserve_in_usd"),
    volume24hUsd: figure(a.volume_usd?.h24, "volume_usd.h24"),
    priceChange24hPct: figure(a.price_change_percentage?.h24, "price_change_percentage.h24"),
    buys24h: figure(a.transactions?.h24?.buys, "transactions.h24.buys"),
    sells24h: figure(a.transactions?.h24?.sells, "transactions.h24.sells"),
  };
}

export async function collect(client: Coingecko, poolsWithHistory = 5, pages = 1): Promise<Snapshot> {
  const market = await client.market("/coins/markets", {
    vs_currency: "usd",
    ids: "solana",
    price_change_percentage: "24h,7d",
  });
  const sol = market.body[0];
  if (!sol) throw new Error("Coingecko returned no market row for solana");

  const pools: PoolSnapshot[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= pages; page++) {
    let trending;
    try {
      trending = await client.onchain("solana", "/trending_pools", { page: String(page) });
    } catch (error) {
      if (page === 1) throw error; // without the first page there is no market to read
      break;
    }
    const items: any[] = trending.body.data ?? [];
    if (items.length === 0) break;
    for (const item of items) {
      try {
        const pool = readPool(item, trending.call.id);
        if (seen.has(pool.address)) continue;
        seen.add(pool.address);
        pools.push({ ...pool, daily: null });
      } catch {
        // A pool with a missing figure is left out rather than guessed.
      }
    }
  }

  const byVolume = [...pools].sort((x, y) => y.volume24hUsd.value - x.volume24hUsd.value);
  for (const pool of byVolume.slice(0, poolsWithHistory)) {
    try {
      const history = await client.onchain("solana", `/pools/${pool.address}/ohlcv/day`, { limit: "8" });
      const list: number[][] = history.body.data?.attributes?.ohlcv_list ?? [];
      pool.daily = { call: history.call.id, candles: [...list].reverse() };
      try {
        const hours = await client.onchain("solana", `/pools/${pool.address}/ohlcv/hour`, { limit: "60" });
        pool.hourly = { call: hours.call.id, candles: [...((hours.body.data?.attributes?.ohlcv_list ?? []) as number[][])].reverse() };
      } catch {
        // Without hourly candles the pool only gets daily forecasts.
      }
      if (client.plan !== "none" && pool.baseToken) {
        try {
          const chart = await client.onchain("solana", `/tokens/${pool.baseToken}/holders_chart`, { days: "30" });
          pool.holders = { call: chart.call.id, days: holdersFrom(chart.body) };
        } catch {
          // Not every token has holder data; the pool simply has none.
        }
      }
    } catch {
      // Daily history is extra detail: without it the pool keeps its other figures and gets no forecast.
    }
  }

  return {
    collectedAt: new Date().toISOString(),
    network: "solana",
    sol: {
      priceUsd: { value: number(sol.current_price, "current_price"), call: market.call.id },
      change24hPct: {
        value: number(sol.price_change_percentage_24h_in_currency, "24h change"),
        call: market.call.id,
      },
      change7dPct: {
        value: number(sol.price_change_percentage_7d_in_currency, "7d change"),
        call: market.call.id,
      },
      volume24hUsd: { value: number(sol.total_volume, "total_volume"), call: market.call.id },
    },
    pools,
    calls: client.calls,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const client = clientFromEnv();
  const snapshot = await collect(client);
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const file = join(root, "samples", `snapshot-${snapshot.collectedAt.slice(0, 10)}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(snapshot, null, 2));

  const source = client.plan === "none" ? "no key: on-chain data from the public GeckoTerminal fallback" : `Coingecko ${client.plan} key`;
  console.log(`Collected at ${snapshot.collectedAt} (${source})`);
  console.log(`SOL $${snapshot.sol.priceUsd.value}  24h ${snapshot.sol.change24hPct.value.toFixed(2)}%  7d ${snapshot.sol.change7dPct.value.toFixed(2)}%`);
  console.log(`${snapshot.pools.length} trending Solana pools, ${snapshot.pools.filter((p) => p.daily).length} with daily history`);
  for (const pool of snapshot.pools.filter((p) => p.daily)) {
    console.log(`  ${pool.name}  liquidity $${Math.round(pool.liquidityUsd.value)}  24h volume $${Math.round(pool.volume24hUsd.value)}  24h ${pool.priceChange24hPct.value}%  buys ${pool.buys24h.value} / sells ${pool.sells24h.value}  [${pool.daily!.call}]`);
  }
  console.log(`${snapshot.calls.length} requests recorded -> ${file}`);
}
