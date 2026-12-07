// Gives the agent a past to learn from: the full daily history of many Solana
// pools, read once and saved. `npm run history` refreshes it and prints what
// the agent learned from it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Coingecko, clientFromEnv, holdersFrom, type Call } from "./coingecko.ts";
import { learn, toBlocks, type Learned, type PoolHistory } from "./patterns.ts";

export interface History {
  collectedAt: string;
  pools: PoolHistory[];
  calls: Call[];
}

export interface HistoryOptions {
  pages?: number; // pages of the most-traded pools list, 20 pools each
  maxPools?: number;
  pauseMs?: number; // wait between requests, to stay inside the rate limit
  /**
   * With a key: also read pools by the day they were created, whatever became of
   * them. This is what brings in the pools that died, which today's lists never show.
   */
  cohortDays?: number[]; // ages in days, e.g. [3, 4, ... 40]
  cohortPages?: number; // pages of 20 per age, newest created first
  onProgress?: (done: number, total: number) => void;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function collectHistory(client: Coingecko, options: HistoryOptions = {}): Promise<History> {
  const { pages = 3, maxPools = 60, pauseMs = 0, onProgress, cohortDays = [], cohortPages = 1 } = options;
  const listed = new Map<string, { name: string; createdAt: string | null; token?: string }>();
  const keep = (item: any) => {
    const a = item.attributes;
    if (!a?.address || listed.has(a.address)) return;
    const token = String(item.relationships?.base_token?.data?.id ?? "").replace(/^[a-z-]+_/, "") || undefined;
    listed.set(String(a.address), { name: String(a.name), createdAt: a.pool_created_at ?? null, token });
  };
  const lists: [string, Record<string, string>][] = [["/trending_pools", { page: "1" }]];
  for (let page = 1; page <= pages; page++) lists.push(["/pools", { page: String(page), sort: "h24_volume_usd_desc" }]);

  for (const [path, params] of lists) {
    try {
      const answer = await client.onchain("solana", path, params);
      for (const item of answer.body.data ?? []) keep(item);
    } catch {
      // One list failing does not stop the others.
    }
    await wait(pauseMs);
  }

  if (client.plan !== "none") {
    for (const age of cohortDays) {
      for (let page = 1; page <= cohortPages; page++) {
        try {
          const answer = await client.onchainAll("/pools/megafilter", {
            networks: "solana",
            pool_created_hour_min: String(age * 24),
            pool_created_hour_max: String((age + 1) * 24),
            sort: "pool_created_at_desc",
            page: String(page),
          });
          for (const item of answer.body.data ?? []) keep(item);
        } catch {
          // One age failing does not stop the others.
        }
      }
    }
  }

  const pools: PoolHistory[] = [];
  const chosen = [...listed.entries()].slice(0, maxPools);
  for (const [address, info] of chosen) {
    try {
      const answer = await client.onchain("solana", `/pools/${address}/ohlcv/day`, { limit: "1000" });
      const list: number[][] = answer.body.data?.attributes?.ohlcv_list ?? [];
      if (list.length > 0) {
        const pool: PoolHistory = { address, name: info.name, createdAt: info.createdAt, candles: [...list].reverse() };
        // Holder counts are worth a request only for pools that ever traded enough to be a case.
        if (client.plan !== "none" && info.token && list.some((c) => c[5] >= 10_000)) {
          try {
            const chart = await client.onchain("solana", `/tokens/${info.token}/holders_chart`, { days: "30" });
            const holders = holdersFrom(chart.body);
            if (holders.length > 0) pool.holders = holders;
          } catch {
            // Not every token has holder data.
          }
        }
        pools.push(pool);
      }
    } catch {
      // A pool whose history cannot be read is left out, not guessed.
    }
    onProgress?.(pools.length, chosen.length);
    await wait(pauseMs);
  }
  return { collectedAt: new Date().toISOString(), pools, calls: client.calls };
}

/**
 * History only grows. A pool read before stays in memory even when it has left
 * today's lists, which is exactly the kind of pool a fresh reading would miss.
 */
export function mergeHistory(old: History | null, fresh: History): History {
  if (!old) return fresh;
  const pools = new Map<string, PoolHistory>(old.pools.map((pool) => [pool.address, pool]));
  for (const pool of fresh.pools) {
    const before = pools.get(pool.address);
    if (!before) {
      pools.set(pool.address, pool);
      continue;
    }
    const candles = new Map<number, number[]>(before.candles.map((c) => [c[0], c]));
    for (const candle of pool.candles) candles.set(candle[0], candle); // the newer reading of a day wins: it is the more complete one
    const holders = new Map<string, number>([...(before.holders ?? []), ...(pool.holders ?? [])]);
    const blocks = new Map<number, number[]>([...(before.blocks ?? []), ...(pool.blocks ?? [])].map((c) => [c[0], c]));
    const hours = new Map<number, number[]>([...(before.hours ?? []), ...(pool.hours ?? [])].map((c) => [c[0], c]));
    pools.set(pool.address, {
      ...pool,
      createdAt: pool.createdAt ?? before.createdAt,
      candles: [...candles.values()].sort((a, b) => a[0] - b[0]),
      ...(hours.size > 0 ? { hours: [...hours.values()].sort((a, b) => a[0] - b[0]).slice(-HOURS_KEPT) } : {}),
      ...(blocks.size > 0 ? { blocks: [...blocks.values()].sort((a, b) => a[0] - b[0]) } : {}),
      ...(holders.size > 0 ? { holders: [...holders.entries()].sort((a, b) => a[0].localeCompare(b[0])) } : {}),
    });
  }
  return { collectedAt: fresh.collectedAt, pools: [...pools.values()], calls: fresh.calls };
}

/**
 * Reads hourly candles for pools that have none yet and ever traded enough to
 * be a case, and stores them as 6-hour blocks. Returns how many pools it filled.
 */
const HOURS_KEPT = 14 * 24; // two weeks of hourly candles per pool is plenty to learn from, and keeps the file small

export async function fillBlocks(client: Coingecko, history: History, limit = 2000, onProgress?: (done: number, total: number) => void): Promise<number> {
  const waiting = history.pools.filter((pool) => !pool.hours && pool.candles.some((c) => c[5] >= 10_000)).slice(0, limit);
  let filled = 0;
  for (const pool of waiting) {
    try {
      const answer = await client.onchain("solana", `/pools/${pool.address}/ohlcv/hour`, { limit: "1000" });
      const hourly = [...((answer.body.data?.attributes?.ohlcv_list ?? []) as number[][])].sort((a, b) => a[0] - b[0]);
      pool.blocks = toBlocks(hourly);
      pool.hours = hourly.slice(-HOURS_KEPT);
      filled++;
    } catch {
      // Left without blocks; the next refresh tries again.
    }
    onProgress?.(filled, waiting.length);
  }
  return filled;
}

export function readHistory(file: string): History | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as History) : null;
}

export function describeLearned(learned: Learned): string[] {
  const pct = (rate: number) => `${Math.round(rate * 100)}%`;
  const lines = [`Learned from ${learned.pools} pools and ${learned.cases} pool-days. ${learned.tested} pattern-and-question pairs tried.`];
  for (const q of learned.questions) {
    lines.push("", `QUESTION ${q.id}: how often ${q.outcome}?`);
    lines.push(`  ${q.scopeLabel}: ${pct(q.base.confirmed.rate)} (${q.base.confirmed.hits} of ${q.base.confirmed.cases}).`);
    for (const p of q.patterns.filter((x) => x.holds || x.confirmed.cases >= 20).slice(0, 12)) {
      lines.push(
        `  ${p.holds ? "HOLDS " : "      "} ${pct(p.confirmed.rate)} (${p.confirmed.hits} of ${p.confirmed.cases}, ${p.confirmed.pools} pools) kept aside | ${pct(p.found.rate)} (${p.found.hits} of ${p.found.cases}) found | ${p.label}`,
      );
    }
  }
  lines.push("");
  lines.push(learned.note);
  return lines;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const file = join(root, "data", "history.json");
  const client: Coingecko = clientFromEnv();
  const fresh = await collectHistory(client, {
    pages: Number(process.env.HISTORY_PAGES ?? 3),
    maxPools: Number(process.env.HISTORY_POOLS ?? 60),
    cohortDays: process.env.HISTORY_COHORT_DAYS ? Array.from({ length: Number(process.env.HISTORY_COHORT_DAYS) }, (_, i) => i + 3) : [],
    cohortPages: Number(process.env.HISTORY_COHORT_PAGES ?? 1),
    onProgress: (done, total) => process.stdout.write(`\r${done} of ${total} pools read`),
  });
  const history = mergeHistory(readHistory(file), fresh);
  if (process.env.HISTORY_BLOCKS !== "0") {
    const filled = await fillBlocks(client, history, client.plan === "none" ? 20 : 3000);
    console.log(`\nRead hourly candles for ${filled} pools.`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(history));
  console.log(`\nRead ${fresh.pools.length} pools now (${fresh.calls.length} requests); ${history.pools.length} pool histories in memory -> ${file}`);
  for (const line of describeLearned(learn(history.pools, history.collectedAt))) console.log(line);
}
