// The reasons to doubt the score, stated by the agent itself: how wide the score could be by luck,
// how it does at each speed, how many checked forecasts were on Solana before their outcome,
// and which ones were written down after their period had begun.

import type { Seal } from "./chain.ts";
import { dueAt, score, underCurrentRules, type Score } from "./ledger.ts";
import { MIN_TO_SCORE, count, plural } from "./page.ts";
import { grainIdOf, type Forecast } from "./patterns.ts";
import type { Stamp } from "./solana.ts";

const decided = (f: Forecast) => f.status === "hit" || f.status === "miss";

/** A small generator of repeatable random numbers, so the same record always gives the same range. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Range {
  low: number; // the score that 19 draws in 20 stay above
  high: number; // and below
  pools: number;
  rounds: number;
}

export const MIN_POOLS = 5;

/**
 * How far the score could move by luck. Forecasts about the same pool rise and fall together,
 * so whole pools are drawn again at random, not single forecasts.
 */
export function rangeOf(judged: Forecast[], rounds = 1000): Range | null {
  const byPool = new Map<string, Forecast[]>();
  for (const f of judged.filter(decided)) byPool.set(f.pool.address, [...(byPool.get(f.pool.address) ?? []), f]);
  const pools = [...byPool.values()];
  const settled = pools.reduce((sum, list) => sum + list.length, 0);
  if (settled < MIN_TO_SCORE || pools.length < MIN_POOLS) return null;
  const random = seeded(pools.length * 7919 + settled);
  const skills: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const drawn: Forecast[] = [];
    for (let i = 0; i < pools.length; i++) drawn.push(...pools[Math.floor(random() * pools.length)]);
    const skill = score(drawn).skill;
    if (skill !== null) skills.push(skill);
  }
  if (skills.length === 0) return null;
  skills.sort((a, b) => a - b);
  const at = (share: number) => skills[Math.min(skills.length - 1, Math.floor(share * skills.length))];
  return { low: at(0.025), high: at(0.975), pools: pools.length, rounds };
}

export interface Speed {
  id: string;
  name: string;
  score: Score;
}

const SPEEDS: Array<[string, string]> = [
  ["1h", "Hour by hour"],
  ["6h", "In six-hour blocks"],
  ["day", "Day by day"],
];

/** The score at each speed the agent forecasts at. */
export function bySpeed(judged: Forecast[]): Speed[] {
  return SPEEDS.map(([id, name]) => ({ id, name, score: score(judged.filter((f) => grainIdOf(f) === id)) })).filter((speed) => speed.score.settled > 0);
}

const signed = (skill: number) => {
  const pct = Math.round(skill * 100);
  return pct === 0 ? "0%" : `${pct > 0 ? "+" : "−"}${Math.abs(pct)}%`;
};

export function doubtBlock(judged: Forecast[], stopped: ReadonlySet<string> = new Set()): string {
  const range = rangeOf(judged);
  const speeds = bySpeed(judged);
  if (!range && speeds.length === 0) return "";
  const line = (speed: Speed) =>
    speed.score.skill === null || speed.score.settled < MIN_TO_SCORE
      ? `<li>${speed.name}: only ${plural(speed.score.settled, "forecast")} checked, too few to score.</li>`
      : `<li>${speed.name}: <b class="num">${signed(speed.score.skill)}</b> against a plain guess, over ${plural(speed.score.settled, "forecast")}.${stopped.has(`speed:${speed.id}`) ? " The agent has stopped forecasting at this speed." : ""}</li>`;
  return `<h2 class="h">How sure is this score?</h2>
      ${
        range
          ? `<p class="small">The checked forecasts are about ${plural(range.pools, "pool")}, and forecasts about the same pool tend to go the same way. Drawing the pools again at random ${count(range.rounds)} times, the score lands between <b class="num">${signed(range.low)}</b> and <b class="num">${signed(range.high)}</b> in 19 draws out of 20. ${
              Math.round(range.low * 100) <= 0 ? (Math.round(range.high * 100) <= 0 ? "That range is not above zero: the agent is not ahead of a plain guess." : "That range includes zero: the lead may still be luck. The agent says so here.") : "That range stays above zero."
            }</p>`
          : ""
      }
      ${speeds.length ? `<p class="small">The same score, by how fast the forecast is:</p><ul class="small plain">${speeds.map(line).join("")}</ul>` : ""}`;
}

/** The checked forecasts that were inside a fingerprint on Solana before the period that decided them was over. */
export function stampedBefore(ledger: Forecast[], chain: Seal[], stamps: Stamp[]): Forecast[] {
  const sealed = new Set(chain.map((seal) => seal.hash));
  const good = stamps.filter((stamp) => sealed.has(stamp.hash));
  return ledger.filter((f, index) => decided(f) && good.some((stamp) => index < stamp.upTo && Date.parse(stamp.at) < dueAt(f)));
}

export function stampedBlock(ledger: Forecast[], chain: Seal[], stamps: Stamp[]): string {
  if (stamps.length === 0) return "";
  const proven = stampedBefore(ledger, chain, stamps);
  const total = score(proven);
  const verdict =
    total.skill === null || total.settled < MIN_TO_SCORE
      ? "That is too few to score. The number grows every hour."
      : `On those alone its percentages were <b class="num">${signed(total.skill)}</b> against a plain guess.`;
  return `<p><b>Forecasts that were on Solana before their outcome: <span class="num">${count(proven.length)}</span>.</b> For these, nobody has to take the agent's word that the forecast came first: its fingerprint was in a Solana transaction before the period that decided it was over. ${verdict}</p>`;
}

/** When a period begins, in milliseconds. */
const periodStart = (f: Forecast) => (grainIdOf(f) !== "day" ? (f.checkStart ?? 0) * 1000 : Date.parse(`${f.checkDay}T00:00:00Z`));

/** Forecasts under the current rules that were written down after the period that decides them had begun. */
export const madeLate = (ledger: Forecast[]) => underCurrentRules(ledger).filter((f) => Date.parse(f.madeAt) >= periodStart(f));

export const ONLY_AHEAD_SINCE = "8 Dec, 02:00 UTC";

export function lateLine(ledger: Forecast[]): string {
  const late = madeLate(ledger);
  if (late.length === 0) return "";
  return `<p class="small">Since ${ONLY_AHEAD_SINCE} the agent only forecasts periods that have not begun. Before that, ${plural(late.length, "forecast")} under the current rules ${late.length === 1 ? "was" : "were"} written down after ${late.length === 1 ? "its" : "their"} period had started, using only data from before it. ${late.length === 1 ? "It stays" : "They stay"} on the record and in the score.</p>`;
}
