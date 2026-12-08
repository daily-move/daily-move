// What the agent has learned. It asks a small set of questions about what
// happens to a pool's trading volume next, and for each question it measures,
// on real history, which patterns change the answer.
//
// It thinks at two speeds: in whole days, and in 6-hour blocks. The fast speed
// exists so that forecasts come due quickly and the agent's record fills up
// with results it can be judged on.
//
// Three rules keep the learning honest:
//  1. A pattern is found on one half of the pools and must hold again on the
//     other half, which was not used to find it.
//  2. A pattern only counts when it beats the plain rate for that question by a
//     clear margin, on both halves.
//  3. A pattern must show up in several different pools, because many periods
//     of one pool are not independent evidence.
//
// Everything here is arithmetic on candles. No model is involved.

export type Candle = number[]; // [unix seconds at the start of the period (UTC), open, high, low, close, volume in USD]

export interface PoolHistory {
  address: string;
  name: string;
  createdAt: string | null;
  candles: Candle[]; // one per day, oldest first
  blocks?: Candle[]; // one per 6-hour block (00, 06, 12, 18 UTC), oldest first, when known
  hours?: Candle[]; // one per hour, oldest first, when known
  holders?: [string, number][]; // [YYYY-MM-DD, holders of the pool's token], oldest first, when known
}

export const SETTINGS = {
  fallTo: 0.5, // the line every question is about: half of the pattern period's volume
  minVolumeUsd: 10_000, // per day; quieter periods are ignored: too noisy to learn from (each speed has its own floor)
  minCases: 30, // cases needed on the half where a pattern is found
  minHoldout: 20, // cases needed on the half where it is confirmed
  minPools: 6, // different pools needed on the half where it is confirmed
  youngDays: 2,
  oldDays: 30,
  heavyVolumeUsd: 1_000_000, // per day
  establishedVolumeUsd: 100_000, // per day
  spikeTimes: 3,
  bigSpikeTimes: 10,
  spikeMinEarlier: 3,
  spikeMaxEarlier: 7,
  holdersGrowthPct: 5,
  // Added on 6 Dec 2026 after an independent review found the live forecasts worse than a plain guess.
  recentDays: 7, // a pattern must also beat the plain rate in the latest week
  minRecent: 20, // ... when the latest week has at least this many cases of it
  minAdoptEdge: 0.05, // and beat the plain rate by at least this much on the pools kept aside
  shrink: 0.5, // a learned rate starts halfway back to the plain rate: it was picked for being high
  priorStrength: 20, // how many live results it takes to outweigh what was learned
  minEdgePct: 10, // no forecast unless it differs from the plain rate by this many points
  dailyWindowHours: 6, // daily forecasts are made only this early in the day they look ahead from,
};

const DAY = 86_400;

/** The length of the periods the agent is thinking in. */
export interface Grain {
  id: "day" | "6h" | "1h";
  seconds: number;
  one: string;
  many: string;
  floorUsd: number; // quieter periods are ignored
  heavyUsd: number;
  establishedUsd: number;
  volumeName: string; // "daily volume"
  that: string; // "that day's volume"
  span: string; // how a period is named from its start: "the 6 hours from"
}

export const DAILY: Grain = { id: "day", seconds: DAY, one: "day", many: "days", floorUsd: SETTINGS.minVolumeUsd, heavyUsd: SETTINGS.heavyVolumeUsd, establishedUsd: SETTINGS.establishedVolumeUsd, volumeName: "daily volume", that: "that day's volume", span: "" };
export const SIX_HOURS: Grain = { id: "6h", seconds: DAY / 4, one: "6-hour block", many: "6-hour blocks", floorUsd: 2_500, heavyUsd: 250_000, establishedUsd: 25_000, volumeName: "6-hour volume", that: "that block's volume", span: "the 6 hours from" };
export const HOURLY: Grain = { id: "1h", seconds: 3600, one: "hour", many: "hours", floorUsd: 500, heavyUsd: 40_000, establishedUsd: 4_000, volumeName: "hourly volume", that: "that hour's volume", span: "the hour from" };
export const GRAINS: Grain[] = [DAILY, SIX_HOURS, HOURLY];
export const grainOf = (id: string | undefined): Grain => GRAINS.find((g) => g.id === id) ?? DAILY;

const startOf = (unixSeconds: number, grain: Grain) => unixSeconds - (unixSeconds % grain.seconds);
export const isoDay = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString().slice(0, 10);
/** "2026-12-06 18:00 UTC" */
export const isoHour = (unixSeconds: number) => `${new Date(unixSeconds * 1000).toISOString().slice(0, 13).replace("T", " ")}:00 UTC`;
const average = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;
const money = (usd: number) => (usd >= 1_000_000 ? `$${usd / 1_000_000}M` : `$${usd.toLocaleString("en-US")}`);

export const periodsOf = (pool: PoolHistory, grain: Grain): Candle[] => (grain.id === "day" ? pool.candles : grain.id === "6h" ? pool.blocks ?? [] : pool.hours ?? []);

/** Adds hourly candles up into blocks of the grain's length, aligned to UTC. Oldest first. */
export function toBlocks(hourly: Candle[], grain: Grain = SIX_HOURS): Candle[] {
  const blocks = new Map<number, Candle>();
  for (const hour of [...hourly].sort((a, b) => a[0] - b[0])) {
    const start = startOf(hour[0], grain);
    const block = blocks.get(start);
    if (!block) blocks.set(start, [start, hour[1], hour[2], hour[3], hour[4], hour[5]]);
    else {
      block[2] = Math.max(block[2], hour[2]);
      block[3] = Math.min(block[3], hour[3]);
      block[4] = hour[4];
      block[5] += hour[5];
    }
  }
  return [...blocks.values()];
}

/** One pool in one period, as the patterns see it. */
export interface DayView {
  t: number;
  open: number;
  close: number;
  volume: number;
  ageDays: number; // 0 on the pool's first day
  earlierVolumes: number[]; // the periods just before, oldest first
  previous: { open: number; close: number } | null; // the period directly before
  holdersGrowthPct: number | null; // change in the token's holder count over the day before; null when unknown
}

interface Atom {
  id: string;
  label: string;
  /** True when the condition, once met during a period, stays met until the period ends. */
  stableIntraday: boolean;
  test: (day: DayView) => boolean;
}

const timesEarlier = (d: DayView): number | null => {
  if (d.earlierVolumes.length < SETTINGS.spikeMinEarlier) return null;
  const usual = average(d.earlierVolumes);
  return usual > 0 ? d.volume / usual : null;
};

function atomsFor(grain: Grain): Atom[] {
  const heavy = grain.heavyUsd;
  const established = grain.establishedUsd;
  return [
    { id: "young", label: `pool at most ${SETTINGS.youngDays} days old`, stableIntraday: true, test: (d) => d.ageDays <= SETTINGS.youngDays },
    { id: "old", label: `pool at least ${SETTINGS.oldDays} days old`, stableIntraday: true, test: (d) => d.ageDays >= SETTINGS.oldDays },
    { id: "heavy", label: `at least ${money(heavy)} traded in the ${grain.one}`, stableIntraday: true, test: (d) => d.volume >= heavy },
    {
      id: "spike",
      label: `volume at least ${SETTINGS.spikeTimes} times the average of its previous ${grain.many}`,
      stableIntraday: true,
      test: (d) => (timesEarlier(d) ?? 0) >= SETTINGS.spikeTimes,
    },
    {
      id: "bigspike",
      label: `volume at least ${SETTINGS.bigSpikeTimes} times the average of its previous ${grain.many}`,
      stableIntraday: true,
      test: (d) => (timesEarlier(d) ?? 0) >= SETTINGS.bigSpikeTimes,
    },
    {
      id: "established",
      label: `the pool was already trading at least ${money(established)} a ${grain.one} on average before`,
      stableIntraday: true,
      test: (d) => d.earlierVolumes.length >= SETTINGS.spikeMinEarlier && average(d.earlierVolumes) >= established,
    },
    {
      id: "second",
      label: `the ${grain.one} before was already at least ${SETTINGS.spikeTimes} times the average of the ${grain.many} before it`,
      stableIntraday: true,
      test: (d) => {
        const before = d.earlierVolumes.slice(0, -1);
        const last = d.earlierVolumes.at(-1);
        if (last === undefined || before.length < SETTINGS.spikeMinEarlier) return false;
        const usual = average(before);
        return usual > 0 && last >= SETTINGS.spikeTimes * usual;
      },
    },
    {
      id: "prevup",
      label: `the price rose the ${grain.one} before`,
      stableIntraday: true,
      test: (d) => d.previous !== null && d.previous.open > 0 && d.previous.close > d.previous.open,
    },
    {
      id: "holdersup",
      label: `the token's holder count grew at least ${SETTINGS.holdersGrowthPct}% over the day before`,
      stableIntraday: true,
      test: (d) => d.holdersGrowthPct !== null && d.holdersGrowthPct >= SETTINGS.holdersGrowthPct,
    },
    {
      id: "holdersdown",
      label: "the token's holder count fell over the day before",
      stableIntraday: true,
      test: (d) => d.holdersGrowthPct !== null && d.holdersGrowthPct < 0,
    },
    { id: "doubled", label: `price at least doubled in the ${grain.one}`, stableIntraday: false, test: (d) => d.open > 0 && d.close >= 2 * d.open },
    { id: "halved", label: `price at least halved in the ${grain.one}`, stableIntraday: false, test: (d) => d.open > 0 && d.close <= 0.5 * d.open },
  ];
}

export const ATOMS: Atom[] = atomsFor(DAILY);

export interface Pattern {
  id: string;
  label: string;
  stableIntraday: boolean;
  test: (day: DayView) => boolean;
}

/** Every single condition, and every pair of conditions. */
export function allPatterns(grain: Grain = DAILY): Pattern[] {
  const atoms = atomsFor(grain);
  const patterns: Pattern[] = atoms.map((a) => ({ ...a }));
  for (let i = 0; i < atoms.length; i++) {
    for (let j = i + 1; j < atoms.length; j++) {
      const a = atoms[i];
      const b = atoms[j];
      patterns.push({
        id: `${a.id}+${b.id}`,
        label: `${a.label}, and ${b.label}`,
        stableIntraday: a.stableIntraday && b.stableIntraday,
        test: (d) => a.test(d) && b.test(d),
      });
    }
  }
  return patterns;
}

/** One thing the agent tries to foresee. */
export interface Question {
  id: string;
  grain: Grain;
  horizon: number; // the outcome is read this many periods after the pattern period
  expect: "below" | "atLeast"; // which side of half the volume a "hit" is
  scope: (day: DayView) => boolean; // the periods the question is asked about
  scopeLabel: string; // those periods, in words
}

const anyPeriod = () => true;
const spikePeriod = (d: DayView) => (timesEarlier(d) ?? 0) >= SETTINGS.spikeTimes;

export const QUESTIONS: Question[] = [
  { id: "fade3", grain: DAILY, horizon: 3, expect: "below", scope: anyPeriod, scopeLabel: "any pool on any day" },
  { id: "fade1", grain: DAILY, horizon: 1, expect: "below", scope: anyPeriod, scopeLabel: "any pool on any day" },
  // The exception: most spikes fade. Which ones do not?
  { id: "hold3", grain: DAILY, horizon: 3, expect: "atLeast", scope: spikePeriod, scopeLabel: "any pool on a day of volume spike" },
  { id: "hold1", grain: DAILY, horizon: 1, expect: "atLeast", scope: spikePeriod, scopeLabel: "any pool on a day of volume spike" },
  // The same questions at the fast speed: the answer is known within hours.
  { id: "6h-fade1", grain: SIX_HOURS, horizon: 1, expect: "below", scope: anyPeriod, scopeLabel: "any pool in any 6-hour block" },
  { id: "6h-fade2", grain: SIX_HOURS, horizon: 2, expect: "below", scope: anyPeriod, scopeLabel: "any pool in any 6-hour block" },
  { id: "6h-hold1", grain: SIX_HOURS, horizon: 1, expect: "atLeast", scope: spikePeriod, scopeLabel: "any pool in a 6-hour block of volume spike" },
  { id: "6h-hold2", grain: SIX_HOURS, horizon: 2, expect: "atLeast", scope: spikePeriod, scopeLabel: "any pool in a 6-hour block of volume spike" },
  // And hour by hour: the answer is known the same afternoon.
  { id: "1h-fade1", grain: HOURLY, horizon: 1, expect: "below", scope: anyPeriod, scopeLabel: "any pool in any hour" },
  { id: "1h-fade3", grain: HOURLY, horizon: 3, expect: "below", scope: anyPeriod, scopeLabel: "any pool in any hour" },
  { id: "1h-hold1", grain: HOURLY, horizon: 1, expect: "atLeast", scope: spikePeriod, scopeLabel: "any pool in an hour of volume spike" },
  { id: "1h-hold3", grain: HOURLY, horizon: 3, expect: "atLeast", scope: spikePeriod, scopeLabel: "any pool in an hour of volume spike" },
];

/** "3 days", "1 day", "6 hours", "12 hours" */
export function horizonWords(horizon: number, grain: Grain = DAILY): string {
  if (grain.id === "day") return horizon === 1 ? "1 day" : `${horizon} days`;
  const hours = (horizon * grain.seconds) / 3600;
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

/** What a hit means, in words, for past cases. */
export function outcomeWords(expect: Question["expect"], horizon: number, grain: Grain = DAILY): string {
  const what = `the pool's ${grain.volumeName}`;
  const that = grain.that;
  return expect === "below"
    ? `${what} ${horizonWords(horizon, grain)} later was below half of ${that}`
    : `${what} ${horizonWords(horizon, grain)} later was still at least half of ${that}`;
}

function firstDay(pool: PoolHistory): number | null {
  const created = pool.createdAt ? Date.parse(pool.createdAt) : Number.NaN;
  if (Number.isFinite(created)) return startOf(Math.floor(created / 1000), DAILY);
  return pool.candles.length > 0 ? startOf(pool.candles[0][0], DAILY) : null;
}

export function viewOf(pool: PoolHistory, index: number, grain: Grain = DAILY): DayView | null {
  const periods = periodsOf(pool, grain);
  const candle = periods[index];
  const first = firstDay(pool) ?? (candle ? startOf(candle[0], DAILY) : null);
  if (!candle || first === null) return null;
  const t = startOf(candle[0], grain);
  const earlier: number[] = [];
  // Only periods directly before count; a gap means the pool did not trade.
  for (let back = 1; back <= SETTINGS.spikeMaxEarlier; back++) {
    const previous = periods[index - back];
    if (!previous || startOf(previous[0], grain) !== t - back * grain.seconds) break;
    earlier.unshift(previous[5]);
  }
  const before = periods[index - 1];
  const previous = before && startOf(before[0], grain) === t - grain.seconds ? { open: before[1], close: before[4] } : null;
  // Holder counts of the two days before: both are final by the time today is running.
  const day = startOf(t, DAILY);
  const holdersOn = (unix: number) => pool.holders?.find((row) => row[0] === isoDay(unix))?.[1];
  const h1 = holdersOn(day - DAY);
  const h2 = holdersOn(day - 2 * DAY);
  const holdersGrowthPct = h1 !== undefined && h2 !== undefined && h2 > 0 ? ((h1 - h2) / h2) * 100 : null;
  return { t, open: candle[1], close: candle[4], volume: candle[5], ageDays: Math.max(0, Math.round((day - first) / DAY)), earlierVolumes: earlier, previous, holdersGrowthPct };
}

export interface Case {
  address: string;
  day: DayView;
  laterVolume: number; // volume in the outcome period; 0 when the pool did not trade
  hit: boolean;
}

/** Every period of a pool the question is about, old enough for its outcome to be known. */
export function casesOf(pool: PoolHistory, collectedAt: string, question: Question = QUESTIONS[0]): Case[] {
  const grain = question.grain;
  const periods = periodsOf(pool, grain);
  const current = startOf(Math.floor(Date.parse(collectedAt) / 1000), grain);
  const floor = grain.floorUsd;
  const volumeAt = new Map(periods.map((c) => [startOf(c[0], grain), c[5]]));
  // Blocks only reach as far back as the hourly data does: an outcome before that is unknown, not zero.
  const cases: Case[] = [];
  periods.forEach((_, index) => {
    const day = viewOf(pool, index, grain);
    if (!day || day.volume < floor || !question.scope(day)) return;
    const outcome = day.t + question.horizon * grain.seconds;
    if (outcome >= current) return; // the outcome period is not complete yet
    const laterVolume = volumeAt.get(outcome) ?? 0;
    const below = laterVolume < SETTINGS.fallTo * day.volume;
    cases.push({ address: pool.address, day, laterVolume, hit: question.expect === "below" ? below : !below });
  });
  return cases;
}

export interface Tally {
  cases: number;
  hits: number;
  rate: number; // hits / cases, 0 when there are no cases
  pools: number; // different pools the cases come from
  error?: number; // standard error of the rate, treating each pool (not each period) as one independent draw
}

const tally = (cases: Case[]): Tally => {
  const hits = cases.filter((c) => c.hit).length;
  const rate = cases.length ? hits / cases.length : 0;
  // Periods of one pool move together, so the error is measured across pools.
  const byPool = new Map<string, { n: number; h: number }>();
  for (const c of cases) {
    const pool = byPool.get(c.address) ?? { n: 0, h: 0 };
    pool.n += 1;
    pool.h += c.hit ? 1 : 0;
    byPool.set(c.address, pool);
  }
  let spread = 0;
  for (const pool of byPool.values()) spread += (pool.h - rate * pool.n) ** 2;
  const groups = byPool.size;
  const error = groups > 1 ? Math.sqrt((groups / (groups - 1)) * spread) / cases.length : undefined;
  return { cases: cases.length, hits, rate, pools: groups, error };
};

/** Which half a pool belongs to. Fixed by its address, so it never changes between runs. */
export function halfOf(address: string): "found" | "confirmed" {
  let sum = 0;
  for (const char of address) sum += char.charCodeAt(0);
  return sum % 2 === 0 ? "found" : "confirmed";
}

/** Clearly above the base rate: more than two standard errors. */
export function beats(pattern: Pick<Tally, "cases" | "rate" | "error">, base: Pick<Tally, "cases" | "rate">): boolean {
  if (pattern.cases === 0 || base.cases === 0) return false;
  // The wider of the two errors: the textbook one, and the one measured across pools.
  const error = Math.max(Math.sqrt((base.rate * (1 - base.rate)) / pattern.cases), pattern.error ?? 0);
  return pattern.rate - base.rate > 2 * error;
}

export interface PatternStat {
  id: string;
  label: string;
  stableIntraday: boolean;
  found: Tally; // on the half used to look for patterns
  confirmed: Tally; // on the half kept aside
  holds: boolean; // true when it beat the base rate on both halves, with enough cases and enough pools
  recent?: Tally; // its cases in the latest week, on all pools
}

export interface QuestionLearned {
  id: string;
  grain: Grain["id"];
  horizon: number;
  horizonLabel: string;
  expect: Question["expect"];
  scopeLabel: string;
  outcome: string; // what "hit" means, in words
  cases: number;
  base: { found: Tally; confirmed: Tally };
  patterns: PatternStat[]; // the ones that hold first, strongest first
}

export interface Learned {
  measuredAt: string;
  pools: number;
  cases: number; // pool-days read
  blockCases: number; // pool-blocks of 6 hours read
  hourCases: number; // pool-hours read
  tested: number; // pattern-and-question pairs tried
  questions: QuestionLearned[];
  note: string;
}

function learnQuestion(question: Question, histories: PoolHistory[], collectedAt: string): QuestionLearned {
  const all = histories.flatMap((pool) => casesOf(pool, collectedAt, question));
  const found = all.filter((c) => halfOf(c.address) === "found");
  const confirmed = all.filter((c) => halfOf(c.address) === "confirmed");
  const base = { found: tally(found), confirmed: tally(confirmed) };

  // The latest week, on all pools: a pattern that stopped working lately is not trusted.
  const since = Math.floor(Date.parse(collectedAt) / 1000) - SETTINGS.recentDays * DAY;
  const lately = all.filter((c) => c.day.t >= since);
  const latelyBase = tally(lately);

  const measured = new Map<string, { f: Tally; c: Tally }>();
  const patterns: PatternStat[] = allPatterns(question.grain).map((pattern) => {
    const f = tally(found.filter((c) => pattern.test(c.day)));
    const c = tally(confirmed.filter((x) => pattern.test(x.day)));
    measured.set(pattern.id, { f, c });
    const recent = tally(lately.filter((x) => pattern.test(x.day)));
    // Two conditions together only count when they say more than either one alone.
    const parts = pattern.id.includes("+") ? pattern.id.split("+").map((id) => measured.get(id)!) : [];
    const holds =
      f.cases >= SETTINGS.minCases &&
      c.cases >= SETTINGS.minHoldout &&
      c.pools >= SETTINGS.minPools &&
      beats(f, base.found) &&
      beats(c, base.confirmed) &&
      c.rate - base.confirmed.rate >= SETTINGS.minAdoptEdge &&
      (recent.cases < SETTINGS.minRecent || recent.rate > latelyBase.rate) &&
      parts.every((part) => beats(f, part.f) && beats(c, part.c));
    return { id: pattern.id, label: pattern.label, stableIntraday: pattern.stableIntraday, found: f, confirmed: c, holds, recent };
  });
  patterns.sort((a, b) => Number(b.holds) - Number(a.holds) || b.confirmed.rate - a.confirmed.rate);

  return {
    id: question.id,
    grain: question.grain.id,
    horizon: question.horizon,
    horizonLabel: horizonWords(question.horizon, question.grain),
    expect: question.expect,
    scopeLabel: question.scopeLabel,
    outcome: outcomeWords(question.expect, question.horizon, question.grain),
    cases: all.length,
    base,
    patterns,
  };
}

export function learn(histories: PoolHistory[], collectedAt: string): Learned {
  const known = new Set(GRAINS.filter((grain) => grain.id === "day" || histories.some((pool) => periodsOf(pool, grain).length > 0)).map((grain) => grain.id));
  const asked = QUESTIONS.filter((question) => known.has(question.grain.id));
  const questions = asked.map((question) => learnQuestion(question, histories, collectedAt));
  const most = (grain: Grain["id"]) => Math.max(0, ...questions.filter((q) => q.grain === grain).map((q) => q.cases));
  return {
    measuredAt: collectedAt,
    pools: histories.length,
    cases: most("day"),
    blockCases: most("6h"),
    hourCases: most("1h"),
    tested: asked.reduce((sum, question) => sum + allPatterns(question.grain).length, 0),
    questions,
    note: "Pools are read by the day they were created where a key allows it, so pools that died are included; without a key only pools listed today are read, which makes the fall rates lean low. Periods of the same pool are not independent, so a pattern must also appear in several different pools.",
  };
}

/** The key a pattern is known by across runs: the question it answers plus its conditions. */
export const patternKey = (questionId: string, patternId: string) => `${questionId}/${patternId}`;

/** Every pattern the agent currently trusts. */
export function holding(learned: Learned): { question: QuestionLearned; stat: PatternStat; key: string }[] {
  return learned.questions.flatMap((question) =>
    question.patterns.filter((stat) => stat.holds).map((stat) => ({ question, stat, key: patternKey(question.id, stat.id) })),
  );
}

/** A forecast the agent commits to now and checks later. */
export interface Forecast {
  id: string; // period + pool address (+ horizon)
  pool: { name: string; address: string; link: string };
  madeAt: string;
  day: string; // the pattern period: YYYY-MM-DD for a day, "YYYY-MM-DD HH:00 UTC" for the start of a 6-hour block
  checkDay: string; // the period whose volume decides the forecast, written the same way
  pattern: { id: string; label: string };
  probabilityPct: number;
  cases: number; // similar past cases on the confirmation half
  hits: number;
  basePct: number; // how often the same thing happens without the pattern
  statement: string;
  status: "open" | "hit" | "miss" | "void";
  // The four below are absent on forecasts recorded before 6 Dec 2026, which were all "fade3".
  question?: string;
  horizonDays?: number; // daily forecasts only
  expect?: Question["expect"];
  baseLabel?: string;
  // The four below are present on 6-hour and 1-hour forecasts only.
  grain?: Grain["id"];
  horizonLabel?: string; // "6 hours"
  start?: number; // unix seconds, start of the pattern block
  checkStart?: number; // unix seconds, start of the block that decides it
  resolvedAt?: string;
  dayVolumeUsd?: number;
  checkVolumeUsd?: number;
  call?: string; // the request that resolved it
  proof?: Proof; // what that request was and what it returned, kept so anyone can check the outcome
  rules?: number; // 2 for forecasts made under the rules of 6 Dec 2026, 19:00 UTC; absent on the earlier ones
  learnedPct?: number; // rules 2: the rate learned from history, before it was pulled toward the plain rate and the live results
  second?: { pct: number; reason: string; at: string }; // the model's own percentage after a closer look (src/second.ts), scored against the statistics'
  statsPct?: number; // present when the model had earned the say and decided this forecast: the statistics' number, while probabilityPct is the model's
}

/** How each pattern's forecasts under the current rules have turned out so far, by pattern key. */
export type LiveRecord = ReadonlyMap<string, { settled: number; hits: number }>;
export const RULES = 2;

/** The data request that decided a forecast. Kept with the forecast, because request ids repeat from run to run. */
export interface Proof {
  url: string; // the request as the agent sent it; never contains the API key
  fetchedAt: string;
  rows: [number, number][]; // [period start in unix seconds, volume in USD] for the periods compared; empty when they were not kept
}

export const questionOf = (f: Forecast) => f.question ?? "fade3";
export const horizonOf = (f: Forecast) => f.horizonDays ?? 3;
export const horizonLabelOf = (f: Forecast) => f.horizonLabel ?? horizonWords(horizonOf(f));
export const grainIdOf = (f: Forecast): Grain["id"] => f.grain ?? "day";
export const expectOf = (f: Forecast): Question["expect"] => f.expect ?? "below";
export const baseLabelOf = (f: Forecast) => f.baseLabel ?? "any pool on any day";
export const keyOf = (f: Forecast) => patternKey(questionOf(f), f.pattern.id);
/** What a hit meant in the past cases behind this forecast, in words. */
export const outcomeOf = (f: Forecast) => {
  const grain = grainOf(f.grain);
  return outcomeWords(expectOf(f), grain.id === "day" ? horizonOf(f) : (Number.parseInt(horizonLabelOf(f), 10) * 3600) / grain.seconds, grain);
};

/**
 * The forecasts for a pool now: at most one per speed and horizon, the most
 * confident statement a confirmed pattern supports. `retired` lists patterns
 * the agent stopped trusting because its own live forecasts with them kept missing.
 */
export function forecastsFor(pool: PoolHistory, learned: Learned, now: string, retired: ReadonlySet<string> = new Set(), live?: LiveRecord): Forecast[] {
  // With a live record the current rules apply. Without one the forecast is made as before 6 Dec 2026, 19:00 UTC:
  // on the period still running, at the plain learned rate. That path is kept so the first forecasts can be reproduced.
  const strict = live !== undefined;
  const scopes = new Map(QUESTIONS.map((q) => [q.id, q]));
  const best = new Map<string, Forecast>();
  for (const grain of GRAINS) {
    if (strict && retired.has(`speed:${grain.id}`)) continue; // the agent stopped forecasting at this speed
    const periods = periodsOf(pool, grain);
    const nowSeconds = Math.floor(Date.parse(now) / 1000);
    const running = startOf(nowSeconds, grain);
    // Patterns were learned on finished periods, so they are applied to the last finished one.
    const current = strict ? running - grain.seconds : running;
    if (strict && grain.id === "day" && nowSeconds - running >= SETTINGS.dailyWindowHours * 3600) continue;
    const index = strict ? periods.findIndex((p) => startOf(p[0], grain) === current) : periods.length - 1;
    const day = viewOf(pool, index, grain);
    if (!day || day.t !== current || day.volume < grain.floorUsd) continue;
    const tests = new Map(allPatterns(grain).map((p) => [p.id, p.test]));

    for (const question of learned.questions) {
      const asked = scopes.get(question.id);
      if (!asked || asked.grain.id !== grain.id || !asked.scope(day)) continue;
      const matching = question.patterns.filter(
        (stat) => stat.holds && stat.stableIntraday && !retired.has(patternKey(question.id, stat.id)) && tests.get(stat.id)?.(day),
      );
      if (matching.length === 0) continue;
      const baseRate = question.base.confirmed.rate;
      // One imaginary hit and one imaginary miss keep a small sample from claiming certainty.
      const learnedRate = (stat: PatternStat) => (stat.confirmed.hits + 1) / (stat.confirmed.cases + 2);
      // Under the current rules the learned rate is only a starting point: it begins part of the way back to
      // the plain rate, and every live result of the pattern moves it further.
      const stated = (stat: PatternStat) => {
        if (!strict) return learnedRate(stat);
        const prior = baseRate + SETTINGS.shrink * (learnedRate(stat) - baseRate);
        const seen = live.get(patternKey(question.id, stat.id)) ?? { settled: 0, hits: 0 };
        return (SETTINGS.priorStrength * prior + seen.hits) / (SETTINGS.priorStrength + seen.settled);
      };
      const top = strict
        ? matching.sort((a, b) => Math.abs(stated(b) - baseRate) - Math.abs(stated(a) - baseRate))[0]
        : matching.sort((a, b) => b.confirmed.rate - a.confirmed.rate || b.confirmed.cases - a.confirmed.cases)[0];
      const probabilityPct = Math.round(stated(top) * 100);
      // Nothing to say: the forecast would be the plain rate, or close to it.
      if (strict && Math.abs(probabilityPct - Math.round(baseRate * 100)) < SETTINGS.minEdgePct) continue;
      const check = current + question.horizon * grain.seconds;
      // Since 8 Dec 2026, 02:00 UTC: a forecast about a period already running cannot be shown to have come first.
      if (strict && check <= running) continue;
      const side = question.expect === "below" ? "is below half" : "is still at least half";
      const daily = grain.id === "day";
      const forecast: Forecast = {
        id: `${daily ? `${isoDay(current)}:${pool.address}:${question.horizon}d` : `${isoHour(current)}:${pool.address}:${(question.horizon * grain.seconds) / 3600}h`}${strict ? ":r2" : ""}`,
        pool: { name: pool.name, address: pool.address, link: `https://www.geckoterminal.com/solana/pools/${pool.address}` },
        madeAt: now,
        day: daily ? isoDay(current) : isoHour(current),
        checkDay: daily ? isoDay(check) : isoHour(check),
        pattern: { id: top.id, label: top.label },
        probabilityPct,
        cases: top.confirmed.cases,
        hits: top.confirmed.hits,
        basePct: Math.round(question.base.confirmed.rate * 100),
        statement: daily
          ? `${probabilityPct}% likely that this pool's volume on ${isoDay(check)} ${side} of its volume on ${isoDay(current)}.`
          : `${probabilityPct}% likely that this pool's volume in ${grain.span} ${isoHour(check)} ${side} of its volume in ${grain.span} ${isoHour(current)}.`,
        status: "open",
        question: question.id,
        expect: question.expect,
        baseLabel: question.scopeLabel,
        ...(daily ? { horizonDays: question.horizon } : { grain: grain.id, horizonLabel: question.horizonLabel, start: current, checkStart: check }),
        ...(strict ? { rules: RULES, learnedPct: Math.round(learnedRate(top) * 100) } : {}),
      };
      // Current rules: one forecast per pool and speed, the one that says most. Before: one per horizon.
      const slot = strict ? grain.id : `${grain.id}:${question.horizon}`;
      const rival = best.get(slot);
      const says = (f: Forecast) => (strict ? Math.abs(f.probabilityPct - f.basePct) : f.probabilityPct);
      if (!rival || says(forecast) > says(rival)) best.set(slot, forecast);
    }
  }
  const order = (f: Forecast) => (grainIdOf(f) === "day" ? horizonOf(f) * DAY : (f.checkStart ?? 0) - (f.start ?? 0));
  return [...best.values()].sort((a, b) => order(a) - order(b));
}
