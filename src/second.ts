// The model's second opinion. The forecasts start as statistics; on the newest
// ones the model reads what the statistics do not use (the pool's volume hour
// by hour, how earlier forecasts on that pool turned out, and whatever the
// closer look found) and states its own percentage, before the outcome is
// known. That number is written into the record next to the statistics, sealed
// with it, and scored against what happens.
//
// The model has to earn its place. Until its numbers have been closer to what
// happened than the statistics' on enough checked forecasts, the statistics
// decide. Once they have, the model's percentage becomes the stated one on the
// forecasts it studies, and it loses that say again if it falls behind.

import type { Finding } from "./find.ts";
import type { Snapshot } from "./collect.ts";
import type { DiaryEntry } from "./ledger.ts";
import { expectOf, grainIdOf, type Forecast } from "./patterns.ts";
import { describeFindings } from "./write.ts";

export interface Second {
  pct: number; // the model's own probability, 1 to 99
  reason: string; // one sentence, in the model's words
  at: string;
}

export type Opine = (system: string, user: string) => Promise<{ probabilityPct: number; reason: string }>;

export const OPINION_SCHEMA = {
  type: "object",
  properties: {
    probabilityPct: { type: "integer", minimum: 1, maximum: 99 },
    reason: { type: "string" },
  },
  required: ["probabilityPct", "reason"],
  additionalProperties: false,
};

export const OPINION_SYSTEM = `You are a careful forecaster checking a statistical forecast about trading volume in a Solana pool.

You are given one pool, the facts read about it, and a forecast with the percentage the statistics state. State your own probability, from 1 to 99, that the forecast statement comes true.

WHAT THE STATISTICS ALREADY USE
- How often the outcome followed this pattern in past cases across many pools, pulled part of the way back to the usual rate, and then moved by how the pattern's own live forecasts turned out. The track record's raw rate is higher than the stated percentage on purpose: that gap is not a reason to move.

WHAT THE STATISTICS DO NOT USE
- The shape of this pool's recent hours: whether the pattern hour stands alone or is one of several like it, how it compares with the hours before it, and how the hour now running has begun.
- How earlier forecasts of this kind on this same pool turned out.
- The other facts listed for the pool.

RULES
- Use only the facts given. Do not use anything you believe about the token, the market or the news.
- If nothing in what the statistics do not use gives a reason to differ, return the same percentage.
- Move away from the statistics only as far as the facts justify. A confident wrong number costs more than a cautious one.
- reason: one short sentence naming the fact that moved you, or saying that nothing did. No figures that are not in the facts. Nothing about prices, and nothing that reads as advice to buy or sell.
- Your number is published, written into a record that cannot be changed, and scored against what happens.`;

export const MAX_OPINIONS = 8; // per run: each one is a call to the model
const HOURS_SHOWN = 12;

const checked = (f: Forecast) => f.status === "hit" || f.status === "miss";
/** The statistics' own number: kept apart on a forecast the model decided. */
export const statsPctOf = (f: Forecast) => f.statsPct ?? f.probabilityPct;

/** What the model is shown that the statistics do not use, each line a fact read from the data or the record. */
export function closerFacts(forecast: Forecast, snapshot: Snapshot, ledger: Forecast[], at: string): string[] {
  const lines: string[] = [];
  const running = Math.floor(Date.parse(at) / 3_600_000) * 3600; // start of the hour now running, in unix seconds
  const candles = (snapshot.pools ?? []).find((pool) => pool.address === forecast.pool.address)?.hourly?.candles ?? [];
  const finished = candles.filter((candle) => candle[0] < running).slice(-HOURS_SHOWN);
  if (finished.length > 0) {
    const hour = (candle: number[]) => `${new Date(candle[0] * 1000).toISOString().slice(11, 16)} ${Math.round(candle[5])}`;
    const partial = candles.find((candle) => candle[0] === running);
    const minutes = Math.floor((Date.parse(at) / 1000 - running) / 60);
    lines.push(`    volume by hour in USD (UTC, oldest first, finished hours; an hour with no trades is left out): ${finished.map(hour).join(", ")}${partial ? `; the hour now running, ${minutes} minutes in: ${Math.round(partial[5])}` : ""}`);
  }
  const same = ledger.filter((old) => old !== forecast && checked(old) && old.rules === forecast.rules && old.pool.address === forecast.pool.address && grainIdOf(old) === grainIdOf(forecast) && expectOf(old) === expectOf(forecast));
  if (same.length === 0) lines.push("    earlier forecasts of this kind on this same pool: none checked yet");
  else {
    const stated = Math.round(same.reduce((sum, old) => sum + statsPctOf(old), 0) / same.length);
    lines.push(`    earlier forecasts of this kind on this same pool: ${same.length} checked, ${same.filter((old) => old.status === "hit").length} came true (the statistics had stated about ${stated}% on them)`);
  }
  return lines;
}

export interface OpinionOptions {
  max?: number;
  fresh?: ReadonlySet<string>; // ids of the forecasts made in this run: not yet sealed, so their stated number can still be the model's
  decides?: boolean; // the model has earned the say (modelHasSay)
}

/** Asks the model for its own percentage on the newest forecasts. Returns the trail, in plain words. */
export async function secondOpinions(findings: Finding[], ledger: Forecast[], snapshot: Snapshot, opine: Opine, at: string, options: OpinionOptions = {}): Promise<string[]> {
  const { max = MAX_OPINIONS, fresh = new Set<string>(), decides = false } = options;
  const steps: string[] = [];
  const now = Date.parse(at);
  // The period that decides the forecast must not have begun: the model must not see any of the answer.
  const begins = (f: Forecast) => (f.checkStart ? f.checkStart * 1000 : Date.parse(`${f.checkDay.slice(0, 10)}T00:00:00Z`));
  const findingOf = new Map<string, Finding>();
  for (const finding of findings) if (!finding.weak && !finding.report && finding.forecast && !findingOf.has(finding.forecast.id)) findingOf.set(finding.forecast.id, finding);
  const candidates = ledger
    // On the record, still open, not yet given a second opinion, and its outcome still entirely ahead.
    .filter((f) => f.status === "open" && !f.second && begins(f) > now && (fresh.has(f.id) || findingOf.has(f.id)))
    .map((forecast) => ({ forecast, finding: findingOf.get(forecast.id) }))
    // This run's forecasts first, then the pools it looked closer at, which carry the most facts.
    .sort((a, b) => Number(fresh.has(b.forecast.id)) - Number(fresh.has(a.forecast.id)) || (b.finding?.facts.length ?? 0) - (a.finding?.facts.length ?? 0))
    .slice(0, max);
  for (const { forecast, finding } of candidates) {
    try {
      const shown: Finding = finding ?? ({ rule: "pattern", pool: { name: forecast.pool.name, address: forecast.pool.address, dex: "", link: forecast.pool.link }, what: "No contrast stood out; the pool matches a pattern the agent has measured.", facts: [], strength: 0, weak: false, forecast } as unknown as Finding);
      const user = [describeFindings([shown], snapshot), ...closerFacts(forecast, snapshot, ledger, at), "", `The statistics state: ${forecast.probabilityPct}%.`].join("\n");
      const answer = await opine(OPINION_SYSTEM, user);
      const pct = Math.round(Number(answer?.probabilityPct));
      if (!Number.isFinite(pct) || pct < 1 || pct > 99) throw new Error("the model gave no usable percentage");
      const stats = forecast.probabilityPct;
      forecast.second = { pct, reason: String(answer.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 240), at };
      if (decides && fresh.has(forecast.id)) {
        // The model has the say and this forecast is not sealed yet: its number is the stated one, the statistics' is kept beside it.
        forecast.statsPct = stats;
        forecast.probabilityPct = pct;
        forecast.statement = forecast.statement.replace(/^\d+%/, `${pct}%`);
        steps.push(pct === stats ? `The model decided ${forecast.pool.name}: it kept the statistics' ${pct}%.` : `The model decided ${forecast.pool.name}: the statistics said ${stats}%, the agent states the model's ${pct}%. Both are on the record and will be scored.`);
      } else {
        steps.push(
          pct === stats
            ? `Second opinion on ${forecast.pool.name}: the model kept the statistics' ${pct}%.`
            : `Second opinion on ${forecast.pool.name}: the statistics said ${stats}%, the model said ${pct}%. Both are on the record and will be scored.`,
        );
      }
    } catch (error) {
      steps.push(`Second opinion on ${forecast.pool.name} could not be had (${(error as Error).message.split("\n")[0].slice(0, 120)}); the statistics stand alone.`);
    }
  }
  return steps;
}

export interface SecondScore {
  given: number; // forecasts that carry a second opinion
  checked: number; // of those, checked
  moved: number; // of the checked, where the model changed the number
  decided: number; // of the given, where the model's number is the stated one
  statsError: number | null; // Brier x 100 of the statistics on the checked ones
  modelError: number | null; // the same for the model's numbers
}

export function secondScore(ledger: Forecast[]): SecondScore {
  const given = ledger.filter((f) => f.second);
  const done = given.filter(checked);
  const error = (pct: (f: Forecast) => number) => (done.length ? (done.reduce((sum, f) => sum + (pct(f) / 100 - (f.status === "hit" ? 1 : 0)) ** 2, 0) / done.length) * 100 : null);
  return {
    given: given.length,
    checked: done.length,
    moved: done.filter((f) => (f.second as Second).pct !== statsPctOf(f)).length,
    decided: given.filter((f) => f.statsPct !== undefined).length,
    statsError: error(statsPctOf),
    modelError: error((f) => (f.second as Second).pct),
  };
}

// ---------- who decides: the model earns the say, and can lose it ----------

export const SAY = { minChecked: 30 }; // checked second opinions before the model can be given the say
export const SAY_KEY = "model:say";

/** Whether the model's number is the stated one on the forecasts it studies. Read back from the diary, so it sticks between runs. */
export const modelHasSay = (diary: DiaryEntry[]) => diary.findLast((entry) => entry.key === SAY_KEY)?.kind === "adopted";

/**
 * Gives the model the say when its numbers have been closer than the statistics' on enough checked forecasts,
 * and takes it back when they are further. Writes the change into the diary and returns it, if there is one.
 */
export function keepSay(diary: DiaryEntry[], ledger: Forecast[], today: string): DiaryEntry | null {
  const total = secondScore(ledger);
  if (total.statsError === null || total.modelError === null) return null;
  const errors = `error ${total.modelError.toFixed(1)} against ${total.statsError.toFixed(1)}, lower is better`;
  let entry: DiaryEntry | null = null;
  if (!modelHasSay(diary)) {
    if (total.checked >= SAY.minChecked && total.modelError < total.statsError)
      entry = { date: today, kind: "adopted", key: SAY_KEY, text: `Let the AI model decide the percentage on the new forecasts it studies: over ${total.checked} checked second opinions its numbers were closer to what happened than the statistics' (${errors}). The statistics' number stays on the record beside the model's, and the model loses the say if it falls behind.` };
  } else if (total.modelError > total.statsError)
    entry = { date: today, kind: "dropped", key: SAY_KEY, text: `Took the say back from the AI model: over ${total.checked} checked second opinions its numbers are now further from what happened than the statistics' (${errors}). The statistics decide again; the model's number is still recorded beside them.` };
  if (entry) diary.push(entry);
  return entry;
}

export const MIN_TO_JUDGE = 10;

/** The block on the record page: the model against the statistics it started from, and who decides. */
export function secondBlock(ledger: Forecast[], diary: DiaryEntry[] = []): string {
  const total = secondScore(ledger);
  if (total.given === 0) return "";
  const last = diary.findLast((entry) => entry.key === SAY_KEY);
  const rule = modelHasSay(diary)
    ? `<p class="small"><b>The model decides.</b> Since ${last?.date} its percentage is the stated one on the new forecasts it studies (${total.decided} so far); the statistics' number stays in the record beside it. It keeps the say only while its numbers stay closer.</p>`
    : `<p class="small"><b>The statistics decide.</b> The rule: when ${SAY.minChecked} second opinions are checked and the model's numbers are closer to what happened than the statistics', the model's percentage becomes the stated one on the new forecasts it studies.${last ? ` It had the say and lost it on ${last.date}.` : ""} Checked so far: ${total.checked} of ${SAY.minChecked}.</p>`;
  const intro = `<h2 class="h">The model's second opinion</h2>
      <p class="small">The forecasts start as statistics. On up to ${MAX_OPINIONS} new forecasts each hour the AI model reads what the statistics do not use (the pool's volume hour by hour, and how earlier forecasts on that pool turned out) and states its own percentage before the outcome is known. Both numbers are in the record, and both are scored here on the same forecasts.</p>${rule}`;
  if (total.checked === 0 || total.statsError === null || total.modelError === null) return `${intro}<p class="small">It has given ${total.given} so far. None has been checked yet.</p>`;
  const top = Math.max(total.statsError, total.modelError, 1);
  const bar = (name: string, value: number, cls: string) =>
    `<div><div class="t"><span>${name}</span><span class="small">error <b class="num">${value.toFixed(1)}</b></span></div><div class="b${cls}" style="width:${((value / top) * 100).toFixed(0)}%"></div></div>`;
  const verdict =
    total.checked < MIN_TO_JUDGE
      ? `Only ${total.checked} checked so far: too few to say who is closer.`
      : total.modelError < total.statsError
        ? "So far the model's numbers are closer to what happened than the statistics."
        : total.modelError > total.statsError
          ? "So far the model's numbers are further from what happened than the statistics. It says so here."
          : "So far the two are level.";
  return `${intro}
      <div class="cal">${bar("The statistics", total.statsError, "")}${bar("The model", total.modelError, " h")}</div>
      <p class="small">${total.checked} checked of ${total.given} given; the model changed the number on ${total.moved} of them. ${verdict}</p>`;
}
