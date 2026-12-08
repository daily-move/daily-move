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
}

/** The parts of a forecast that must never change. The outcome and its proof are added later and are not sealed. */
export const sealed = (f: Forecast) => [f.id, f.pool.address, f.madeAt, f.day, f.checkDay, f.pattern.id, f.probabilityPct, f.basePct, f.statement].join("|") + (f.second ? `|second:${f.second.pct}` : "");

const hashOf = (previous: string, forecasts: Forecast[]) => createHash("sha256").update([previous, ...forecasts.map(sealed)].join("\n")).digest("hex");

export const readChain = (file: string): Seal[] => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Seal[]) : []);
export function writeChain(file: string, chain: Seal[]): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(chain, null, 2));
}

/** Seals the forecasts added since the last seal. The record only grows at its end. Returns the new seal, if any. */
export function extendChain(chain: Seal[], ledger: Forecast[], at: string): Seal | null {
  const last = chain.at(-1);
  const from = last?.upTo ?? 0;
  if (ledger.length <= from) return null;
  const seal: Seal = { at, upTo: ledger.length, hash: hashOf(last?.hash ?? "", ledger.slice(from)) };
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
}

export function checkChain(chain: Seal[], ledger: Forecast[]): ChainCheck {
  let previous = "";
  let from = 0;
  let brokenAt: string | null = null;
  for (const seal of chain) {
    if (brokenAt === null && (seal.upTo > ledger.length || hashOf(previous, ledger.slice(from, seal.upTo)) !== seal.hash)) brokenAt = seal.at;
    previous = seal.hash;
    from = seal.upTo;
  }
  return { seals: chain.length, covered: Math.min(from, ledger.length), unsealed: Math.max(0, ledger.length - from), intact: brokenAt === null, brokenAt, head: chain.at(-1)?.hash ?? null, since: chain[0]?.at ?? null };
}
