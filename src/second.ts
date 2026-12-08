// The model's second opinion. The forecasts are statistics; on the pools the
// agent looked closer at, the model reads the extra facts and states its own
// percentage, before the outcome is known. That number is written into the
// record next to the statistics, sealed with it, and scored against what
// happens. The headline score stays the statistics' own: the model has to
// earn its place, and the page shows whether it is helping or hurting.

import type { Finding } from "./find.ts";
import type { Snapshot } from "./collect.ts";
import type { Forecast } from "./patterns.ts";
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

RULES
- Use only the facts given. Do not use anything you believe about the token, the market or the news.
- If nothing in the facts gives a reason to differ from the statistics, return the same percentage.
- Move away from the statistics only as far as the facts justify. A confident wrong number costs more than a cautious one.
- reason: one short sentence naming the fact that moved you, or saying that nothing did. No figures that are not in the facts. Nothing about prices, and nothing that reads as advice to buy or sell.
- Your number is published, written into a record that cannot be changed, and scored against what happens.`;

export const MAX_OPINIONS = 2; // per run: each one is a call to the model

/** Asks the model for its own percentage on the newest forecasts of the pools it knows most about. Returns the trail, in plain words. */
export async function secondOpinions(findings: Finding[], ledger: Forecast[], snapshot: Snapshot, opine: Opine, at: string, max = MAX_OPINIONS): Promise<string[]> {
  const steps: string[] = [];
  const now = Date.parse(at);
  // The period that decides the forecast must not have begun: the model must not see any of the answer.
  const begins = (f: Forecast) => (f.checkStart ? f.checkStart * 1000 : Date.parse(`${f.checkDay.slice(0, 10)}T00:00:00Z`));
  const onRecord = (finding: Finding) => (finding.forecast ? ledger.find((f) => f.id === (finding.forecast as Forecast).id) : undefined);
  const candidates = findings
    .filter((finding) => !finding.weak && !finding.report)
    .map((finding) => ({ finding, forecast: onRecord(finding) }))
    // On the record, still open, not yet given a second opinion, and its outcome still entirely ahead.
    .filter((c): c is { finding: Finding; forecast: Forecast } => !!c.forecast && c.forecast.status === "open" && !c.forecast.second && begins(c.forecast) > now)
    .sort((a, b) => b.finding.facts.length - a.finding.facts.length) // the pools it looked closer at carry the most facts
    .slice(0, max);
  for (const { finding, forecast } of candidates) {
    try {
      const answer = await opine(OPINION_SYSTEM, `${describeFindings([finding], snapshot)}\n\nThe statistics state: ${forecast.probabilityPct}%.`);
      const pct = Math.round(Number(answer?.probabilityPct));
      if (!Number.isFinite(pct) || pct < 1 || pct > 99) throw new Error("the model gave no usable percentage");
      forecast.second = { pct, reason: String(answer.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 240), at };
      steps.push(
        pct === forecast.probabilityPct
          ? `Second opinion on ${forecast.pool.name}: the model kept the statistics' ${pct}%.`
          : `Second opinion on ${forecast.pool.name}: the statistics said ${forecast.probabilityPct}%, the model said ${pct}%. Both are on the record and will be scored.`,
      );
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
  statsError: number | null; // Brier x 100 of the statistics on the checked ones
  modelError: number | null; // the same for the model's numbers
}

export function secondScore(ledger: Forecast[]): SecondScore {
  const given = ledger.filter((f) => f.second);
  const checked = given.filter((f) => f.status === "hit" || f.status === "miss");
  const error = (pct: (f: Forecast) => number) => (checked.length ? (checked.reduce((sum, f) => sum + (pct(f) / 100 - (f.status === "hit" ? 1 : 0)) ** 2, 0) / checked.length) * 100 : null);
  return {
    given: given.length,
    checked: checked.length,
    moved: checked.filter((f) => (f.second as Second).pct !== f.probabilityPct).length,
    statsError: error((f) => f.probabilityPct),
    modelError: error((f) => (f.second as Second).pct),
  };
}

export const MIN_TO_JUDGE = 10;

/** The block on the record page: the model against the statistics it started from. */
export function secondBlock(ledger: Forecast[]): string {
  const total = secondScore(ledger);
  if (total.given === 0) return "";
  const intro = `<h2 class="h">The model's second opinion</h2>
      <p class="small">The forecasts are statistics. On the pools it looked closer at, the AI model states its own percentage before the outcome is known. Both numbers are in the record. The headline score is the statistics' own; this is whether the model would have done better.</p>`;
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
