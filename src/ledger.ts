// The agent's record of its own forecasts: what it said, when, and whether it
// turned out true. Forecasts are written the day they are made and never edited
// afterwards except to add the outcome.
//
// The record is also how the agent corrects itself: a pattern whose live
// forecasts keep missing is retired, in public, and makes no more forecasts.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Coingecko } from "./coingecko.ts";
import { RULES, SETTINGS, expectOf, grainIdOf, grainOf, holding, keyOf, questionOf, type Forecast, type Learned, type LiveRecord } from "./patterns.ts";

/** The forecasts made under the current rules, and the ones made before them. */
export const underCurrentRules = (ledger: Forecast[]) => ledger.filter((f) => f.rules === RULES);
export const underFirstRules = (ledger: Forecast[]) => ledger.filter((f) => f.rules !== RULES);

/** What the agent's own results say about each pattern, under the current rules only. */
export function liveRecord(ledger: Forecast[]): LiveRecord {
  const record = new Map<string, { settled: number; hits: number }>();
  for (const f of underCurrentRules(ledger)) {
    if (f.status !== "hit" && f.status !== "miss") continue;
    const seen = record.get(keyOf(f)) ?? { settled: 0, hits: 0 };
    record.set(keyOf(f), { settled: seen.settled + 1, hits: seen.hits + (f.status === "hit" ? 1 : 0) });
  }
  return record;
}

/**
 * The same request on GeckoTerminal's public API, pinned in time, so that anyone can repeat it
 * without a key and see the same volumes long after the forecast was checked.
 */
export function publicRequest(f: Forecast): string {
  const base = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${f.pool.address}/ohlcv`;
  if (grainIdOf(f) === "day") {
    const from = Date.parse(`${f.day}T00:00:00Z`) / 1000;
    const to = Date.parse(`${f.checkDay}T00:00:00Z`) / 1000;
    return `${base}/day?before_timestamp=${to}&limit=${Math.round((to - from) / 86_400) + 1}`;
  }
  const from = f.start ?? 0;
  const last = (f.checkStart ?? 0) + grainOf(f.grain).seconds - 3600; // the last hour of the period that decides it
  return `${base}/hour?before_timestamp=${last}&limit=${Math.round((last - from) / 3600) + 1}`;
}

const DAY_MS = 86_400_000;
const lengthOf = (f: Forecast) => grainOf(f.grain).seconds; // of the periods a fast forecast compares

/** When the period that decides a forecast is over, in milliseconds. */
export const dueAt = (f: Forecast) => (grainIdOf(f) !== "day" ? ((f.checkStart ?? 0) + lengthOf(f)) * 1000 : Date.parse(`${f.checkDay}T00:00:00Z`) + DAY_MS);
/** When the pattern period began, in milliseconds. */
const beganAt = (f: Forecast) => (grainIdOf(f) !== "day" ? (f.start ?? 0) * 1000 : Date.parse(`${f.day}T00:00:00Z`));

function readJson<T>(file: string, empty: T): T {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : empty;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

export const readLedger = (file: string) => readJson<Forecast[]>(file, []);
export const writeLedger = (file: string, ledger: Forecast[]) => writeJson(file, ledger);

/** Adds today's forecasts. A forecast already on record is never replaced. */
export function record(ledger: Forecast[], forecasts: Forecast[]): number {
  let added = 0;
  for (const forecast of forecasts) {
    if (ledger.some((old) => old.id === forecast.id)) continue;
    ledger.push(forecast);
    added++;
  }
  return added;
}

/** Checks every open forecast whose outcome day is over. Returns the ones it settled. */
export async function resolve(ledger: Forecast[], client: Coingecko, now: Date): Promise<Forecast[]> {
  const settled: Forecast[] = [];
  // Forecasts for the same pool share one request.
  const answers = new Map<string, Awaited<ReturnType<Coingecko["onchain"]>> | null>();
  for (const forecast of ledger) {
    if (forecast.status !== "open") continue;
    if (now.getTime() < dueAt(forecast)) continue;

    const address = forecast.pool.address;
    const fast = grainIdOf(forecast) !== "day";
    const key = `${address}:${fast ? "hour" : "day"}`;
    if (!answers.has(key)) {
      const oldest = Math.min(...ledger.filter((f) => f.status === "open" && f.pool.address === address && (grainIdOf(f) !== "day") === fast).map(beganAt));
      const span = now.getTime() - oldest;
      try {
        answers.set(
          key,
          fast
            ? await client.onchain("solana", `/pools/${address}/ohlcv/hour`, { limit: String(Math.min(1000, Math.ceil(span / 3_600_000) + 8)) })
            : await client.onchain("solana", `/pools/${address}/ohlcv/day`, { limit: String(Math.ceil(span / DAY_MS) + 2) }),
        );
      } catch {
        answers.set(key, null); // the data could not be read now; the forecasts stay open
      }
    }
    const answer = answers.get(key);
    if (!answer) continue;

    const candles: number[][] = answer.body.data?.attributes?.ohlcv_list ?? [];
    const onDay = (day: string) => candles.find((c) => new Date(c[0] * 1000).toISOString().slice(0, 10) === day)?.[5];
    // A block's volume is the sum of its hours; with no hourly candle at all in it, it is unknown.
    const inBlock = (start: number) => {
      const hours = candles.filter((c) => c[0] >= start && c[0] < start + lengthOf(forecast));
      return hours.length ? hours.reduce((sum, c) => sum + c[5], 0) : undefined;
    };
    const dayVolume = fast ? inBlock(forecast.start ?? 0) : onDay(forecast.day);
    const laterVolume = fast ? inBlock(forecast.checkStart ?? 0) : onDay(forecast.checkDay);

    forecast.resolvedAt = now.toISOString();
    forecast.call = answer.call.id;
    // Keep the request and the rows it returned for the periods compared.
    const used = fast
      ? candles.filter((c) => [forecast.start ?? 0, forecast.checkStart ?? 0].some((start) => c[0] >= start && c[0] < start + lengthOf(forecast)))
      : candles.filter((c) => [forecast.day, forecast.checkDay].includes(new Date(c[0] * 1000).toISOString().slice(0, 10)));
    forecast.proof = { url: answer.call.url, fetchedAt: answer.call.fetchedAt, rows: used.map((c): [number, number] => [c[0], c[5]]).sort((a, b) => a[0] - b[0]) };
    if (dayVolume === undefined || dayVolume <= 0) {
      forecast.status = "void"; // the reference day is missing, so there is nothing to compare against
    } else {
      const checkVolume = laterVolume ?? 0; // no candle means no trades in that period
      forecast.dayVolumeUsd = dayVolume;
      forecast.checkVolumeUsd = checkVolume;
      const below = checkVolume < SETTINGS.fallTo * dayVolume;
      forecast.status = (expectOf(forecast) === "below" ? below : !below) ? "hit" : "miss";
    }
    settled.push(forecast);
  }
  return settled;
}

export interface Score {
  made: number;
  open: number;
  settled: number;
  hits: number;
  /** Mean squared gap between the stated probability and what happened. Lower is better. */
  brier: number | null;
  /** The same measure for three ways of guessing without looking at the pool. */
  rivals: Rival[];
  /** The best of those three: the plain guess the agent is compared with. */
  baseBrier: number | null;
  /** How much closer than that plain guess: 1 - brier / baseBrier. Above 0 is better than a plain guess, below 0 is worse. */
  skill: number | null;
}

export interface Rival {
  id: "coin" | "usual" | "own" | "speed";
  name: string;
  brier: number;
}

const decided = (f: Forecast) => f.status === "hit" || f.status === "miss";

export function score(ledger: Forecast[]): Score {
  const settled = ledger.filter(decided);
  const mean = (values: number[]) => (values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null);
  const outcome = (f: Forecast) => (f.status === "hit" ? 1 : 0);
  const brier = mean(settled.map((f) => (f.probabilityPct / 100 - outcome(f)) ** 2));
  // Comparing only with the usual rate for any pool would flatter the agent: it speaks only about pools
  // that are already unusual. So it is also compared with a coin, and with someone who knew beforehand
  // how often its forecasts would come true and always said that. The best of the three is the bar.
  const rate = settled.length ? settled.filter((f) => f.status === "hit").length / settled.length : 0;
  // A fourth guess knows one thing more: how fast the forecast is (hourly, six-hourly, daily), and says how often
  // forecasts of that speed came true. An independent review (8 Dec 2026) showed it beat the agent where the first three did not.
  const speeds = new Map<string, { n: number; hits: number }>();
  for (const f of settled) {
    const speed = speeds.get(f.grain ?? "day") ?? { n: 0, hits: 0 };
    speed.n++;
    speed.hits += outcome(f);
    speeds.set(f.grain ?? "day", speed);
  }
  const speedRate = (f: Forecast) => {
    const speed = speeds.get(f.grain ?? "day") as { n: number; hits: number };
    return speed.hits / speed.n;
  };
  const rivals: Rival[] = settled.length
    ? [
        { id: "coin", name: "Always saying 50%", brier: 0.25 },
        { id: "usual", name: "Always saying the usual rate for any pool", brier: mean(settled.map((f) => (f.basePct / 100 - outcome(f)) ** 2)) as number },
        { id: "own", name: "Always saying how often these forecasts came true", brier: rate * (1 - rate) },
        { id: "speed", name: "Always saying how often forecasts of that speed came true", brier: mean(settled.map((f) => (speedRate(f) - outcome(f)) ** 2)) as number },
      ]
    : [];
  const baseBrier = rivals.length ? Math.min(...rivals.map((r) => r.brier)) : null;
  return {
    made: ledger.length,
    open: ledger.filter((f) => f.status === "open").length,
    settled: settled.length,
    hits: settled.filter((f) => f.status === "hit").length,
    brier,
    rivals,
    baseBrier,
    // When every forecast went the same way a fixed guess is perfect, and nothing can be closer than that.
    skill: brier === null || baseBrier === null ? null : baseBrier > 0 ? 1 - brier / baseBrier : brier === 0 ? 0 : -1,
  };
}

/** Is the agent honest about its confidence? "When it said about 60%, how often did it happen?" */
export interface Bucket {
  from: number; // stated probability, inclusive
  to: number; // exclusive, except the last bucket
  forecasts: number;
  hits: number;
  statedPct: number | null; // average probability stated in this bucket
  happenedPct: number | null;
}

export function calibration(ledger: Forecast[], width = 10): Bucket[] {
  const buckets: Bucket[] = [];
  for (let from = 0; from < 100; from += width) {
    const to = from + width;
    const inside = ledger.filter((f) => decided(f) && f.probabilityPct >= from && (f.probabilityPct < to || to === 100));
    const hits = inside.filter((f) => f.status === "hit").length;
    buckets.push({
      from,
      to,
      forecasts: inside.length,
      hits,
      statedPct: inside.length ? Math.round(inside.reduce((sum, f) => sum + f.probabilityPct, 0) / inside.length) : null,
      happenedPct: inside.length ? Math.round((hits / inside.length) * 100) : null,
    });
  }
  return buckets;
}

// ---------- how each pattern is doing live ----------

export const RETIRE = {
  minSettled: 10, // live forecasts needed before a pattern can be judged
  errors: 2, // retired when the live rate is this many standard errors below what was stated
};

export interface Standing {
  key: string; // question/pattern
  question: string;
  pattern: { id: string; label: string };
  made: number;
  settled: number;
  hits: number;
  statedPct: number | null; // average probability the agent stated with this pattern
  retired: boolean;
  retiredOn: string | null; // the day the record turned against it
}

/** Live results per pattern. Retirement is decided in the order the outcomes came in, and it sticks. */
export function standings(ledger: Forecast[]): Standing[] {
  const byKey = new Map<string, Forecast[]>();
  for (const forecast of ledger) {
    const key = keyOf(forecast);
    byKey.set(key, [...(byKey.get(key) ?? []), forecast]);
  }
  const result: Standing[] = [];
  for (const [key, forecasts] of byKey) {
    const settled = forecasts.filter(decided).sort((a, b) => (a.resolvedAt ?? "").localeCompare(b.resolvedAt ?? "") || a.id.localeCompare(b.id));
    let hits = 0;
    let stated = 0;
    let retiredOn: string | null = null;
    const pools = new Set<string>();
    settled.forEach((forecast, index) => {
      pools.add(forecast.pool.address);
      hits += forecast.status === "hit" ? 1 : 0;
      stated += forecast.probabilityPct / 100;
      const n = index + 1;
      const expected = stated / n;
      // Forecasts on the same pool move together: the error is measured over pools, not over forecasts.
      const error = Math.sqrt((expected * (1 - expected)) / pools.size);
      if (retiredOn === null && n >= RETIRE.minSettled && hits / n < expected - RETIRE.errors * error) {
        retiredOn = (forecast.resolvedAt ?? forecast.checkDay).slice(0, 10);
      }
    });
    result.push({
      key,
      question: questionOf(forecasts[0]),
      pattern: forecasts[0].pattern,
      made: forecasts.length,
      settled: settled.length,
      hits,
      statedPct: settled.length ? Math.round((stated / settled.length) * 100) : null,
      retired: retiredOn !== null,
      retiredOn,
    });
  }
  return result.sort((a, b) => b.settled - a.settled || a.key.localeCompare(b.key));
}

export const retiredKeys = (ledger: Forecast[]) => new Set(standings(ledger).filter((s) => s.retired).map((s) => s.key));

// ---------- the diary: what the agent changed its mind about, and when ----------

export interface DiaryEntry {
  date: string; // YYYY-MM-DD (UTC)
  kind: "adopted" | "dropped" | "retired" | "changed"; // "changed": the agent's own rules were changed, by people
  key: string;
  text: string;
}

export const readDiary = (file: string) => readJson<DiaryEntry[]>(file, []);
export const writeDiary = (file: string, diary: DiaryEntry[]) => writeJson(file, diary);

const pct = (rate: number) => `${Math.round(rate * 100)}%`;

/** Adds what changed since the last run. Returns the new entries. */
export function keepDiary(diary: DiaryEntry[], learned: Learned | null, ledger: Forecast[], today: string): DiaryEntry[] {
  const added: DiaryEntry[] = [];
  const last = new Map<string, DiaryEntry["kind"]>();
  for (const entry of diary) last.set(entry.key, entry.kind);
  // A change of rules gives every pattern a fresh live record, so a retirement before it does not hide one after it.
  const sinceRules = new Set(diary.slice(diary.findLastIndex((entry) => entry.kind === "changed") + 1).filter((entry) => entry.kind === "retired").map((entry) => entry.key));

  if (learned) {
    const now = new Map(holding(learned).map((h) => [h.key, h]));
    for (const [key, h] of now) {
      const before = last.get(key);
      if (before === "adopted" || before === "retired") continue;
      added.push({
        date: today,
        kind: "adopted",
        key,
        text: `Started trusting a pattern: when ${h.stat.label}, ${h.question.outcome} in ${h.stat.confirmed.hits} of ${h.stat.confirmed.cases} past cases (${pct(h.stat.confirmed.rate)}), against ${pct(h.question.base.confirmed.rate)} for ${h.question.scopeLabel}.`,
      });
    }
    for (const [key, kind] of last) {
      if (kind !== "adopted" || now.has(key) || key.startsWith("model:")) continue;
      added.push({ date: today, kind: "dropped", key, text: `Stopped trusting a pattern after reading more history: it no longer beats the plain rate on both halves of the pools (${key}).` });
    }
  }
  for (const standing of standings(ledger)) {
    if (!standing.retired || sinceRules.has(standing.key)) continue;
    added.push({
      date: standing.retiredOn ?? today,
      kind: "retired",
      key: standing.key,
      text: `Retired a pattern because its live forecasts kept missing: ${standing.hits} of ${standing.settled} came true, where the agent had stated about ${standing.statedPct}%. Pattern: ${standing.pattern.label}.`,
    });
  }
  for (const key of pausedSpeeds(ledger, diary)) {
    if (sinceRules.has(key)) continue;
    const speed = speedStandings(ledger).find((s) => speedKey(s.id) === key);
    if (!speed || speed.score.skill === null) continue;
    added.push({
      date: today,
      kind: "retired",
      key,
      text: `Stopped forecasting ${SPEED_NAMES[speed.id]}: over ${speed.score.settled} checked forecasts its percentages were ${Math.round(Math.abs(speed.score.skill) * 100)}% further from what happened than a plain guess. Those forecasts stay on the record and in the score.`,
    });
  }
  diary.push(...added);
  return added;
}

// ---------- speeds: the agent stops forecasting at a speed where it is behind a plain guess ----------

export const PAUSE = {
  minSettled: 20, // checked forecasts at a speed before it can be judged
  behind: 0.05, // stopped when its score is this far below a plain guess
};

export const SPEED_NAMES: Record<string, string> = { "1h": "hour by hour", "6h": "in six-hour blocks", day: "day by day" };
export const speedKey = (id: string) => `speed:${id}`;

export interface SpeedStanding {
  id: string;
  score: Score;
  behind: boolean;
}

export function speedStandings(ledger: Forecast[]): SpeedStanding[] {
  return Object.keys(SPEED_NAMES).map((id) => {
    const total = score(ledger.filter((f) => grainIdOf(f) === id));
    return { id, score: total, behind: total.skill !== null && total.settled >= PAUSE.minSettled && total.skill < -PAUSE.behind };
  });
}

/**
 * The speeds the agent no longer forecasts at, as keys ("speed:6h"). A stop sticks: it is read back from the diary.
 * The worst speed goes first, and the last speed standing is never stopped: an agent that says nothing cannot be checked.
 */
export function pausedSpeeds(ledger: Forecast[], diary: DiaryEntry[]): Set<string> {
  const since = diary.slice(diary.findLastIndex((entry) => entry.kind === "changed") + 1);
  const paused = new Set(since.filter((entry) => entry.kind === "retired" && entry.key.startsWith("speed:")).map((entry) => entry.key));
  const standing = speedStandings(ledger);
  const behind = standing.filter((s) => s.behind && !paused.has(speedKey(s.id))).sort((a, b) => (a.score.skill as number) - (b.score.skill as number));
  for (const speed of behind) {
    if (paused.size >= standing.length - 1) break;
    paused.add(speedKey(speed.id));
  }
  return paused;
}

// ---------- the strictest set: what nobody has to take the agent's word for ----------

/**
 * The checked forecasts under the current rules that were written down before their period began, and that were
 * inside a fingerprint on Solana before the period that decided them was over. The pages put the score of these on top.
 */
export function provenBeforeOutcome(ledger: Forecast[], chain: { hash: string }[], stamps: { hash: string; upTo: number; at: string }[]): Forecast[] {
  const sealed = new Set(chain.map((seal) => seal.hash));
  const good = stamps.filter((stamp) => sealed.has(stamp.hash));
  const begins = (f: Forecast) => (f.grain && f.grain !== "day" ? (f.checkStart ?? 0) * 1000 : Date.parse(`${f.checkDay}T00:00:00Z`));
  return ledger.filter((f, index) => f.rules === RULES && decided(f) && Date.parse(f.madeAt) < begins(f) && good.some((stamp) => index < stamp.upTo && Date.parse(stamp.at) < dueAt(f)));
}
