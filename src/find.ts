// Step 2 of the agent: look for contrasts a price chart alone does not show.
// These are plain rules, not a model. A finding carries only figures that are
// in the snapshot (or computed from them), each with the request it came from.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Figure, PoolSnapshot, Snapshot } from "./collect.ts";
import { expectOf, grainOf, horizonLabelOf, type Forecast } from "./patterns.ts";
import type { Score } from "./ledger.ts";

export interface Fact {
  label: string;
  value: number;
  unit: "usd" | "percent" | "share" | "count" | "times" | "days"; // "percent" is a change, "share" is a part of a whole
  window: string; // the time window the figure covers
  calls: string[]; // request ids the figure comes from
  computed: boolean; // true when derived from other figures by arithmetic
  extra?: boolean; // true when the agent went and fetched it after a closer look
}

export interface Finding {
  rule: string;
  pool: { name: string; address: string; dex: string; link: string };
  what: string; // what happened, in plain words, with no figures and no cause
  facts: Fact[];
  strength: number; // higher is a bigger contrast; used only to rank
  weak: boolean; // true when the pool has too little trading to trust
  forecast?: Forecast; // what the agent expects next for this pool, when a learned pattern applies
  report?: Forecast; // an earlier forecast of the agent's own that has just been settled
}

export const LIMITS = {
  minTrades24h: 200, // below this a pool is too thin to build a story on
  turnoverTimes: 20, // 24h volume at least this many times the liquidity
  divergencePoolPct: 15, // pool moved at least this much...
  divergenceSolPct: 5, // ...while SOL moved at least this much the other way
  pressurePricePct: 10, // price moved at least this much against the order flow
  pressureRatio: 1.05, // the losing side still had 5% more trades
  youngDays: 7,
  youngVolumeUsd: 1_000_000,
  spikeTimes: 3, // today's volume vs the average of earlier days
  spikeMinEarlierDays: 3,
};

const fact = (
  label: string,
  figure: Figure,
  unit: Fact["unit"],
  window: string,
): Fact => ({ label, value: figure.value, unit, window, calls: [figure.call], computed: false });

const computed = (
  label: string,
  value: number,
  unit: Fact["unit"],
  window: string,
  calls: string[],
): Fact => ({ label, value, unit, window, calls: [...new Set(calls)], computed: true });

const round = (value: number, digits = 1) => Number(value.toFixed(digits));

function describe(pool: PoolSnapshot): Finding["pool"] {
  return {
    name: pool.name,
    address: pool.address,
    dex: pool.dex,
    link: `https://www.geckoterminal.com/solana/pools/${pool.address}`,
  };
}

type Rule = (pool: PoolSnapshot, snapshot: Snapshot) => Omit<Finding, "pool" | "weak"> | null;

const turnover: Rule = (pool) => {
  if (pool.liquidityUsd.value <= 0) return null;
  const times = pool.volume24hUsd.value / pool.liquidityUsd.value;
  if (times < LIMITS.turnoverTimes) return null;
  return {
    rule: "turnover",
    what: "The pool traded many times its own liquidity in a day.",
    facts: [
      fact("24h volume", pool.volume24hUsd, "usd", "last 24 hours"),
      fact("Liquidity in the pool", pool.liquidityUsd, "usd", "now"),
      computed("Volume as a multiple of liquidity", round(times), "times", "last 24 hours", [
        pool.volume24hUsd.call,
        pool.liquidityUsd.call,
      ]),
    ],
    strength: times / LIMITS.turnoverTimes,
  };
};

const divergence: Rule = (pool, snapshot) => {
  const p = pool.priceChange24hPct.value;
  const s = snapshot.sol.change24hPct.value;
  const opposite = (p >= LIMITS.divergencePoolPct && s <= -LIMITS.divergenceSolPct) ||
    (p <= -LIMITS.divergencePoolPct && s >= LIMITS.divergenceSolPct);
  if (!opposite) return null;
  return {
    rule: "divergence",
    what: "The token moved one way while SOL moved the other.",
    facts: [
      fact("Token price change", pool.priceChange24hPct, "percent", "last 24 hours"),
      fact("SOL price change", snapshot.sol.change24hPct, "percent", "last 24 hours"),
    ],
    strength: Math.abs(p) / LIMITS.divergencePoolPct,
  };
};

const pressure: Rule = (pool) => {
  const p = pool.priceChange24hPct.value;
  const buys = pool.buys24h.value;
  const sells = pool.sells24h.value;
  const upOnSells = p >= LIMITS.pressurePricePct && sells >= buys * LIMITS.pressureRatio;
  const downOnBuys = p <= -LIMITS.pressurePricePct && buys >= sells * LIMITS.pressureRatio;
  if (!upOnSells && !downOnBuys) return null;
  return {
    rule: "pressure",
    what: upOnSells
      ? "The price rose although there were more sell trades than buy trades."
      : "The price fell although there were more buy trades than sell trades.",
    facts: [
      fact("Token price change", pool.priceChange24hPct, "percent", "last 24 hours"),
      fact("Buy trades", pool.buys24h, "count", "last 24 hours"),
      fact("Sell trades", pool.sells24h, "count", "last 24 hours"),
    ],
    strength: Math.abs(p) / LIMITS.pressurePricePct,
  };
};

const young: Rule = (pool, snapshot) => {
  if (!pool.createdAt) return null;
  const ageDays = (Date.parse(snapshot.collectedAt) - Date.parse(pool.createdAt)) / 86_400_000;
  if (!(ageDays >= 0) || ageDays > LIMITS.youngDays) return null;
  if (pool.volume24hUsd.value < LIMITS.youngVolumeUsd) return null;
  return {
    rule: "young",
    what: "A pool only days old is already trading heavily.",
    facts: [
      computed("Pool age", round(ageDays), "days", "since the pool was created", [pool.volume24hUsd.call]),
      fact("24h volume", pool.volume24hUsd, "usd", "last 24 hours"),
      fact("Liquidity in the pool", pool.liquidityUsd, "usd", "now"),
    ],
    strength: pool.volume24hUsd.value / LIMITS.youngVolumeUsd,
  };
};

const spike: Rule = (pool) => {
  if (!pool.daily) return null;
  const volumes = pool.daily.candles.map((candle) => candle[5]);
  const today = volumes.at(-1);
  const earlier = volumes.slice(0, -1);
  if (today === undefined || earlier.length < LIMITS.spikeMinEarlierDays) return null;
  const average = earlier.reduce((sum, v) => sum + v, 0) / earlier.length;
  if (average <= 0) return null;
  const times = today / average;
  if (times < LIMITS.spikeTimes) return null;
  const call = pool.daily.call;
  return {
    rule: "spike",
    what: "Today's trading volume is far above the pool's own recent days.",
    facts: [
      computed("Volume today so far", round(today, 0), "usd", "today (UTC), so far", [call]),
      computed(`Average daily volume, previous ${earlier.length} days`, round(average, 0), "usd", `previous ${earlier.length} days`, [call]),
      computed("Today as a multiple of that average", round(times), "times", "today vs previous days", [call]),
    ],
    strength: times / LIMITS.spikeTimes,
  };
};

/**
 * The agent holding itself to account: an earlier forecast whose day has come.
 * A miss is reported exactly like a hit.
 */
export function reportFinding(forecast: Forecast, record: Score): Finding | null {
  if ((forecast.status !== "hit" && forecast.status !== "miss") || forecast.dayVolumeUsd === undefined || forecast.checkVolumeUsd === undefined) return null;
  const calls = forecast.call ? [forecast.call] : [];
  const side = expectOf(forecast) === "below" ? "be below half" : "still be at least half";
  const grain = grainOf(forecast.grain);
  const fast = grain.id !== "day";
  const when = (period: string) => (fast ? `in ${grain.span} ${period}` : `on ${period}`);
  const span = (period: string) => (fast ? `${grain.span} ${period}` : `the whole day ${period} (UTC)`);
  return {
    rule: "report",
    pool: { name: forecast.pool.name, address: forecast.pool.address, dex: "", link: forecast.pool.link },
    what: `For ${forecast.day} the agent forecast that this pool's volume would ${side} of that day's ${horizonLabelOf(forecast)} later. The forecast ${forecast.status === "hit" ? "came true" : "did not come true"}.`,
    facts: [
      computed(`Volume ${when(forecast.day)}, the period of the forecast`, round(forecast.dayVolumeUsd, 0), "usd", span(forecast.day), calls),
      computed(`Volume ${when(forecast.checkDay)}, the period checked`, round(forecast.checkVolumeUsd, 0), "usd", span(forecast.checkDay), calls),
      computed("Volume in the period checked, as a share of the period of the forecast", round((forecast.checkVolumeUsd / forecast.dayVolumeUsd) * 100), "share", "checked period against forecast period", calls),
      computed("Probability the agent had stated", forecast.probabilityPct, "share", `stated on ${forecast.day}`, []),
      computed("Forecasts the agent has checked so far under its current rules", record.settled, "count", "all time", []),
      // Counting hits would be unfair to a forecast of 30%, so the record is given as the page gives it.
      ...(record.skill !== null && record.settled >= 10
        ? [computed(`Over those, how much ${record.skill >= 0 ? "closer to" : "further from"} what happened its percentages were than a plain guess`, Math.round(Math.abs(record.skill) * 100), "share", "all time", [])]
        : []),
    ],
    strength: 1000 + forecast.probabilityPct, // the agent's own accountability comes first
    weak: false,
    report: forecast,
  };
}

export const RULES: Rule[] = [turnover, divergence, pressure, young, spike];

export function find(snapshot: Snapshot): Finding[] {
  const findings: Finding[] = [];
  for (const pool of snapshot.pools) {
    const trades = pool.buys24h.value + pool.sells24h.value;
    for (const rule of RULES) {
      const result = rule(pool, snapshot);
      if (result) findings.push({ ...result, pool: describe(pool), weak: trades < LIMITS.minTrades24h });
    }
  }
  // Strong evidence first; within that, the bigger contrast first.
  return findings.sort((a, b) => Number(a.weak) - Number(b.weak) || b.strength - a.strength);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const samples = join(dirname(fileURLToPath(import.meta.url)), "..", "samples");
  const latest = readdirSync(samples).filter((name) => name.startsWith("snapshot-")).sort().at(-1);
  if (!latest) throw new Error("No snapshot found. Run: npm run collect");
  const snapshot: Snapshot = JSON.parse(readFileSync(join(samples, latest), "utf8"));
  const findings = find(snapshot);
  console.log(`${latest}: ${snapshot.pools.length} pools, ${findings.length} findings (${findings.filter((f) => f.weak).length} weak)`);
  for (const finding of findings) {
    console.log(`\n[${finding.rule}${finding.weak ? ", weak" : ""}] ${finding.pool.name} — ${finding.what}`);
    for (const f of finding.facts) {
      console.log(`   ${f.label}: ${f.value} ${f.unit} (${f.window}) <- ${f.calls.join(", ")}${f.computed ? ", computed" : ""}`);
    }
  }
}
