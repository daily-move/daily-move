// The public API: two small JSON files, rewritten after every run and served
// with the pages. There is no server behind them and nothing to sign up for:
// a program reads a file, the same way a person reads the page.
//
//   api/v1/open.json   the forecasts still waiting to be checked
//   api/v1/score.json  how the agent has done, against three plain guesses
//   api/v1/feed.xml    the forecasts it has just checked, to follow in a feed reader (src/feed.ts)
//
// Everything in them is already on the pages. They carry no key and no
// personal data, and they say plainly that they are not advice.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dueAt, provenBeforeOutcome, score, underCurrentRules } from "./ledger.ts";
import type { Seal } from "./chain.ts";
import type { Stamp } from "./solana.ts";
import { expectOf, type Forecast } from "./patterns.ts";
import { feedXml } from "./feed.ts";

export const API_VERSION = "v1";
const SITE = "https://daily-move.github.io/daily-move/";
const NOTICE = "Forecasts about trading volume in Solana pools, never about prices. Not advice to buy or sell. Offered as they are, with no promise that they are right or available.";
const DATA = "Market data: CoinGecko API (https://www.coingecko.com/en/api) and GeckoTerminal.";

export interface OpenApi {
  about: string;
  notice: string;
  data: string;
  terms: string;
  record: string;
  asOf: string;
  count: number;
  forecasts: {
    id: string;
    pool: { name: string; address: string; link: string };
    statement: string;
    expects: "below half" | "at least half";
    probabilityPct: number;
    historyAlonePct: number | null;
    modelPct: number | null; // the model's own percentage after a closer look, when it gave one
    statisticsPct: number; // the statistics' own number; differs from probabilityPct only where the model had earned the say and decided
    anyPoolPct: number;
    pattern: string;
    madeAt: string;
    checkedAfter: string;
  }[];
}

/** The forecasts not yet checked, surest first. Only the current rules: those are the ones being scored on top. */
export function openApi(ledger: Forecast[], now: Date): OpenApi {
  const open = underCurrentRules(ledger)
    .filter((f) => f.status === "open")
    .sort((a, b) => b.probabilityPct - a.probabilityPct || dueAt(a) - dueAt(b));
  return {
    about: "Daily Move: the forecasts the agent has written down and not yet checked.",
    notice: NOTICE,
    data: DATA,
    terms: "https://github.com/daily-move/daily-move/blob/main/TERMS.md",
    record: `${SITE}record.html`,
    asOf: now.toISOString(),
    count: open.length,
    forecasts: open.map((f) => ({
      id: f.id,
      pool: { name: f.pool.name, address: f.pool.address, link: f.pool.link },
      statement: f.statement,
      expects: expectOf(f) === "below" ? "below half" : "at least half",
      probabilityPct: f.probabilityPct,
      historyAlonePct: f.learnedPct ?? null,
      modelPct: f.second?.pct ?? null,
      statisticsPct: f.statsPct ?? f.probabilityPct,
      anyPoolPct: f.basePct,
      pattern: f.pattern.label,
      madeAt: f.madeAt,
      checkedAfter: new Date(dueAt(f)).toISOString(),
    })),
  };
}

export interface ScoreApi {
  about: string;
  notice: string;
  asOf: string;
  made: number;
  open: number;
  checked: number;
  happened: number;
  /** 0 is always right, 100 is always wrong (a Brier score times 100). */
  agentError: number | null;
  plainGuesses: { id: string; name: string; error: number }[];
  /** Above 0: closer to what happened than the best plain guess. Below 0: further. */
  closerThanBestPlainGuessPct: number | null;
  /** The same, counting only forecasts written down before their period began and stamped on Solana before their outcome. The pages' headline. */
  onSolanaBeforeOutcome: { checked: number; agentError: number | null; closerThanBestPlainGuessPct: number | null } | null;
  everyForecast: string;
}

const one = (value: number) => Math.round(value * 1000) / 10;

export function scoreApi(ledger: Forecast[], now: Date, chain: Seal[] = [], stamps: Stamp[] = []): ScoreApi {
  const total = score(underCurrentRules(ledger));
  const proven = stamps.length ? score(provenBeforeOutcome(ledger, chain, stamps)) : null;
  return {
    about: "Daily Move: how the agent's percentages compare with four ways of guessing without looking at the pool, on the same checked forecasts (current rules).",
    notice: NOTICE,
    asOf: now.toISOString(),
    made: total.made,
    open: total.open,
    checked: total.settled,
    happened: total.hits,
    agentError: total.brier === null ? null : one(total.brier),
    plainGuesses: total.rivals.map((r) => ({ id: r.id, name: r.name, error: one(r.brier) })),
    closerThanBestPlainGuessPct: total.skill === null ? null : one(total.skill),
    onSolanaBeforeOutcome: proven ? { checked: proven.settled, agentError: proven.brier === null ? null : one(proven.brier), closerThanBestPlainGuessPct: proven.skill === null ? null : one(proven.skill) } : null,
    everyForecast: `${SITE}forecasts.json`,
  };
}

/** Writes both files under the site folder, where the publishing step picks them up. */
export function writeApi(siteFolder: string, ledger: Forecast[], now: Date, chain: Seal[] = [], stamps: Stamp[] = []): void {
  const folder = join(siteFolder, "api", API_VERSION);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "open.json"), JSON.stringify(openApi(ledger, now), null, 2));
  writeFileSync(join(folder, "score.json"), JSON.stringify(scoreApi(ledger, now, chain, stamps), null, 2));
  writeFileSync(join(folder, "feed.xml"), feedXml(ledger, now));
}
