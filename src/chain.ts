// A seal on the record. Each run seals the forecasts it added with a
// fingerprint that also depends on every seal before it, so changing an old
// forecast's words or percentage breaks every fingerprint after it.
//
// What this does and does not prove: it shows the record is consistent with its
// own seals. It does not stop someone who rewrites the record and all the seals
// together. For that the latest fingerprint has to be published somewhere the
// agent cannot change: a Solana memo, written after each run (src/solana.ts).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Forecast } from "./patterns.ts";

export interface Seal {
  at: string; // when the seal was made
  upTo: number; // how many forecasts the record held; this seal covers the ones after the previous seal
  hash: string; // sha256 of the previous hash and the sealed forecasts
  /** Forecasts sealed by an earlier seal whose second opinion, given later, this seal covers (their ids). */
  seconds?: string[];
}

/**
 * The parts of a forecast that must never change. The outcome and its proof are added later and are not sealed.
 * The model's second opinion is part of the line only when it existed when the seal was made: one given to a
 * forecast that was already sealed must not change that old seal, so it is sealed by the run that gives it.
 */
export const sealed = (f: Forecast, sealedAt?: string) =>
  [f.id, f.pool.address, f.madeAt, f.day, f.checkDay, f.pattern.id, f.probabilityPct, f.basePct, f.statement].join("|") +
  (f.statsPct !== undefined ? `|stats:${f.statsPct}` : "") +
  (f.second && (sealedAt === undefined || f.second.at <= sealedAt) ? `|second:${f.second.pct}` : "");

/** A second opinion given after its forecast was sealed, as the later seal carries it. */
const lateLine = (f: Forecast) => `second|${f.id}|${f.second?.pct}|${f.second?.at}`;

const hashOf = (previous: string, forecasts: Forecast[], at: string, late: Forecast[] = []) =>
  createHash("sha256")
    .update([previous, ...forecasts.map((f) => sealed(f, at)), ...late.map(lateLine)].join("\n"))
    .digest("hex");

export const readChain = (file: string): Seal[] => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Seal[]) : []);
export function writeChain(file: string, chain: Seal[]): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(chain, null, 2));
}

/** The second opinions that no seal covers yet: given after their forecast was sealed, and not named by a later seal. */
export function lateSeconds(chain: Seal[], ledger: Forecast[]): Forecast[] {
  const named = new Set(chain.flatMap((seal) => seal.seconds ?? []));
  const late: Forecast[] = [];
  let from = 0;
  for (const seal of chain) {
    for (const f of ledger.slice(from, seal.upTo)) if (f.second && f.second.at > seal.at && !named.has(f.id)) late.push(f);
    from = seal.upTo;
  }
  return late;
}

/**
 * Seals the forecasts added since the last seal, and the second opinions given since to forecasts already sealed.
 * The record only grows at its end. Returns the new seal, if any.
 */
export function extendChain(chain: Seal[], ledger: Forecast[], at: string): Seal | null {
  const last = chain.at(-1);
  const from = last?.upTo ?? 0;
  const late = lateSeconds(chain, ledger);
  if (ledger.length <= from && late.length === 0) return null;
  const seal: Seal = { at, upTo: Math.max(ledger.length, from), hash: hashOf(last?.hash ?? "", ledger.slice(from), at, late), ...(late.length ? { seconds: late.map((f) => f.id) } : {}) };
  chain.push(seal);
  return seal;
}

export interface ChainCheck {
  seals: number;
  covered: number; // forecasts under a seal
  unsealed: number; // forecasts added since the last seal
  intact: boolean; // every seal recomputed from the record matches
  brokenAt: string | null; // the time of the first seal that does not match
  head: string | null; // the latest fingerprint
  since: string | null; // when the first seal was made
  waiting: number; // second opinions given to sealed forecasts and not yet under a seal
}

export function checkChain(chain: Seal[], ledger: Forecast[]): ChainCheck {
  const byId = new Map(ledger.map((f) => [f.id, f]));
  let previous = "";
  let from = 0;
  let brokenAt: string | null = null;
  for (const seal of chain) {
    const late = (seal.seconds ?? []).map((id) => byId.get(id));
    const whole = late.every((f): f is Forecast => f !== undefined && f.second !== undefined);
    if (brokenAt === null && (seal.upTo > ledger.length || !whole || hashOf(previous, ledger.slice(from, seal.upTo), seal.at, late as Forecast[]) !== seal.hash)) brokenAt = seal.at;
    previous = seal.hash;
    from = seal.upTo;
  }
  return {
    seals: chain.length,
    covered: Math.min(from, ledger.length),
    unsealed: Math.max(0, ledger.length - from),
    intact: brokenAt === null,
    brokenAt,
    head: chain.at(-1)?.hash ?? null,
    since: chain[0]?.at ?? null,
    waiting: lateSeconds(chain, ledger).length,
  };
}
