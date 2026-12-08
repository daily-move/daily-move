// Beat the agent: a game with no money in it.
//
// Anyone with a Solana wallet can state their own percentage on one of the
// agent's open forecasts. Their wallet writes it into a Solana memo, in a
// transaction that also names the agent's wallet, so the agent can find it.
// Solana is the game's only database: there is no server, and nobody, the
// agent's makers included, can change a player's forecast after the outcome.
//
// Every hour the agent reads the new memos, keeps the ones that were on
// Solana before the forecast's period began (the rule it holds itself to),
// and scores each against its own percentage on the same forecast.
//
// A player's transaction moves no money: it carries a memo and a transfer of
// zero lamports to the agent's wallet. The player pays only the network fee.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dueAt, readLedger } from "./ledger.ts";
import { RULES, type Forecast } from "./patterns.ts";
import { MEMO_PROGRAM, compact, readStamps, unbase58, type Rpc } from "./solana.ts";
import { CSS, FILE_LINKS, TERMS_LINE, clock, dayOf, esc, pagesNav, plural, type Links } from "./page.ts";

export const PLAY_PREFIX = "daily-move play 1 ";
/** A browser cannot ask the node the agent uses (it refuses pages), so the game asks one that answers them. */
export const BROWSER_RPC = ["https://solana-rpc.publicnode.com"];
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// ---------- the memo ----------

export const playMemo = (forecastId: string, pct: number) => `${PLAY_PREFIX}${pct} ${forecastId}`;

/** What a memo says, when it is a player's forecast: a whole percentage from 1 to 99 and the forecast it is about. */
export function parsePlay(memo: string): { forecastId: string; pct: number } | null {
  const found = /^daily-move play 1 ([1-9]\d?) (.{1,200})$/.exec(memo);
  return found ? { pct: Number(found[1]), forecastId: found[2] } : null;
}

/**
 * The message of a player's transaction: the memo, signed by the player, and a transfer of zero lamports
 * from the player to the agent's wallet. The transfer moves nothing; it puts the agent's address in the
 * transaction, which is how the agent finds it. The game's script in the browser builds these same bytes.
 */
export function playMessage(payer: string, agent: string, blockhash: string, memo: string): Uint8Array {
  const data = Buffer.from(memo, "utf8");
  return Uint8Array.from([
    1, 0, 2, // one signer; no read-only signers; two read-only accounts that do not sign (the two programs)
    ...compact(4), ...unbase58(payer), ...unbase58(agent), ...new Uint8Array(32), ...unbase58(MEMO_PROGRAM), // the system program's address is 32 zero bytes
    ...unbase58(blockhash),
    ...compact(2), // two instructions
    3, ...compact(1), 0, ...compact(data.length), ...data, // the memo program, with the player as its signer
    2, ...compact(2), 0, 1, ...compact(12), 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // the system program: transfer, 0 lamports, player to agent
  ]);
}

// ---------- what the agent keeps ----------

export interface Play {
  signature: string; // the Solana transaction
  wallet: string; // the player: whoever signed and paid for it
  forecastId: string;
  pct: number; // the player's percentage that the forecast's statement comes true
  at: string; // when Solana put it in a block
}

export interface PlayStore {
  newest: string | null; // the newest transaction already looked at
  plays: Play[];
}

export const readPlays = (file: string): PlayStore => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as PlayStore) : { newest: null, plays: [] });
export function writePlays(file: string, store: PlayStore): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(store, null, 2));
}

/** When the period that decides a forecast begins, in milliseconds. A player's forecast counts only if it was on Solana before this. */
export const beginsAt = (f: Forecast) => (f.grain && f.grain !== "day" ? (f.checkStart ?? 0) * 1000 : Date.parse(`${f.checkDay}T00:00:00Z`));

/** Keeps a player's forecast when it is about a forecast on the record, was on Solana before the period began, and is that wallet's first on it. */
export function accept(store: PlayStore, ledger: Forecast[], play: Play): boolean {
  const forecast = ledger.find((f) => f.id === play.forecastId);
  if (!forecast || forecast.rules !== RULES) return false;
  if (!ADDRESS.test(play.wallet) || !Number.isInteger(play.pct) || play.pct < 1 || play.pct > 99) return false;
  const at = Date.parse(play.at);
  if (!(at >= Date.parse(forecast.madeAt) && at < beginsAt(forecast))) return false;
  if (store.plays.some((p) => p.signature === play.signature || (p.wallet === play.wallet && p.forecastId === play.forecastId))) return false;
  store.plays.push(play);
  return true;
}

interface Listed {
  signature: string;
  blockTime: number | null;
  err: unknown;
  memo?: string | null;
}

/**
 * Reads from Solana the transactions that named the agent's wallet since the last look, and keeps the players'
 * forecasts among them. Returns how many were kept. A node that stops answering ends the look early; the rest waits for the next run.
 */
export async function collectPlays(store: PlayStore, agent: string, ledger: Forecast[], rpc: Rpc, most = 200, pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))): Promise<number> {
  const list = ((await rpc("getSignaturesForAddress", [agent, { limit: 1000, ...(store.newest ? { until: store.newest } : {}) }])) ?? []) as Listed[];
  let kept = 0;
  let read = 0;
  for (const item of [...list].reverse()) {
    // Oldest first, so a wallet's first forecast on a pool is the one that counts.
    if (!item.err && typeof item.blockTime === "number" && item.memo?.includes(PLAY_PREFIX)) {
      if (read >= most) break; // the rest waits for the next run
      if (read++ > 0) await pause(250);
      let found: any;
      try {
        found = await rpc("getTransaction", [item.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]);
      } catch {
        break;
      }
      const message = found?.transaction?.message;
      const payer = message?.accountKeys?.[0];
      const wallet = typeof payer === "string" ? payer : payer?.pubkey;
      if (found && !found.meta?.err && typeof wallet === "string" && wallet !== agent) {
        for (const instruction of message.instructions ?? []) {
          if (instruction.programId !== MEMO_PROGRAM || typeof instruction.parsed !== "string") continue;
          const said = parsePlay(instruction.parsed);
          if (said && accept(store, ledger, { signature: item.signature, wallet, forecastId: said.forecastId, pct: said.pct, at: new Date(item.blockTime * 1000).toISOString() })) kept++;
        }
      }
    }
    store.newest = item.signature;
  }
  return kept;
}

// ---------- the score ----------

export type Verdict = "open" | "closer" | "further" | "level";

/** Who was closer to what happened, on one forecast: the player or the agent. The same measure the agent is scored by. */
export function verdictOf(play: Play, forecast: Forecast | undefined): Verdict {
  if (!forecast || (forecast.status !== "hit" && forecast.status !== "miss")) return "open";
  const outcome = forecast.status === "hit" ? 1 : 0;
  const mine = (play.pct / 100 - outcome) ** 2;
  const agents = (forecast.probabilityPct / 100 - outcome) ** 2;
  return mine < agents ? "closer" : mine > agents ? "further" : "level";
}

export interface PlayerRow {
  wallet: string;
  checked: number;
  closer: number; // forecasts on which the player was closer than the agent
  further: number;
  level: number;
  open: number;
}

/** One row per wallet, the players furthest ahead of the agent first; those with nothing checked yet come last. */
export function board(plays: Play[], ledger: Forecast[]): PlayerRow[] {
  const byId = new Map(ledger.map((f) => [f.id, f]));
  const rows = new Map<string, PlayerRow>();
  for (const play of plays) {
    const row = rows.get(play.wallet) ?? { wallet: play.wallet, checked: 0, closer: 0, further: 0, level: 0, open: 0 };
    const verdict = verdictOf(play, byId.get(play.forecastId));
    row[verdict]++;
    if (verdict !== "open") row.checked++;
    rows.set(play.wallet, row);
  }
  return [...rows.values()].sort((a, b) => Number(b.checked > 0) - Number(a.checked > 0) || b.closer - b.further - (a.closer - a.further) || b.checked - a.checked || a.wallet.localeCompare(b.wallet));
}

// ---------- the page ----------

export interface Playable {
  id: string;
  pool: string;
  claim: string; // the forecast's statement without the agent's percentage
  agentPct: number;
  begins: number; // milliseconds: a player's forecast must be on Solana before this
  due: number;
}

/** The agent's open forecasts whose period has not begun: the ones a player can still get on Solana in time. Soonest first. */
export function playable(ledger: Forecast[], now: Date, most = 40): Playable[] {
  return ledger
    .filter((f) => f.rules === RULES && f.status === "open" && beginsAt(f) > now.getTime())
    .sort((a, b) => beginsAt(a) - beginsAt(b) || b.probabilityPct - a.probabilityPct)
    .slice(0, most)
    .map((f) => {
      const claim = f.statement.replace(/^\d+% likely that /, "");
      return { id: f.id, pool: f.pool.name, claim: claim.charAt(0).toUpperCase() + claim.slice(1), agentPct: f.probabilityPct, begins: beginsAt(f), due: dueAt(f) };
    });
}

export interface PlayInput {
  ledger: Forecast[];
  store: PlayStore;
  agent: string | null; // the agent's wallet; without one there is nowhere to send a forecast
  now: Date;
  links?: Links;
}

const short = (wallet: string) => `${wallet.slice(0, 4)}…${wallet.slice(-4)}`;
const walletLink = (wallet: string) => `<a href="https://solscan.io/account/${esc(wallet)}" rel="noopener" class="num">${esc(short(wallet))}</a>`;
const stamp = (iso: string) => `${dayOf(new Date(iso))}, ${clock(new Date(iso))}`;
/** JSON that is safe inside a script element. */
const inScript = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

export const PLAY_CSS = `
  .game{max-width:560px}
  .game .pool{font-size:19px;font-weight:650;color:var(--ink);margin:0}
  .game .claim{margin:4px 0 0}
  .game .agent{margin:12px 0 0}
  .game .agent b{font-size:22px;color:var(--ink)}
  .game .mine{font-size:52px;line-height:1;font-weight:700;color:var(--ink);margin:14px 0 2px}
  .game input[type=range]{width:100%;height:34px;margin:8px 0 0;accent-color:var(--accent)}
  .game .ends{display:flex;justify-content:space-between;font-size:13px;color:var(--muted)}
  .game .acts{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px}
  .game .btn.big{background:var(--accent);color:#fff;border-color:var(--accent-dark);font-weight:650;padding:12px 18px;min-height:48px}
  .game .msg{margin:12px 0 0;font-size:15px}
  .game .msg.bad{color:var(--down);font-weight:600}
  .players{border-collapse:collapse;width:100%;max-width:560px;margin-top:8px}
  .players th,.players td{padding:9px 6px;border-bottom:1px solid var(--line);text-align:left;font-size:15px}
  .players th{font-size:13px;color:var(--muted);font-weight:500}
  .players td:last-child,.players th:last-child{text-align:right}
  .players tr.you td{font-weight:700;color:var(--ink)}
  .plain{margin:8px 0 0;padding-left:20px;max-width:64ch}
  .plain li{margin:6px 0}
  .sect{margin-top:30px}
`;

export function renderPlay(input: PlayInput): string {
  const { ledger, store, now } = input;
  const byId = new Map(ledger.map((f) => [f.id, f]));
  const rows = board(store.plays, ledger);
  const checked = store.plays.map((play) => ({ play, forecast: byId.get(play.forecastId), verdict: verdictOf(play, byId.get(play.forecastId)) })).filter((r) => r.verdict !== "open");
  const closer = checked.filter((r) => r.verdict === "closer").length;
  const list = input.agent ? playable(ledger, now) : [];
  const known: Record<string, Verdict> = {};
  for (const play of store.plays) known[play.signature] = verdictOf(play, byId.get(play.forecastId));
  const data = { agent: input.agent, rpc: BROWSER_RPC, asOf: now.toISOString(), forecasts: list, known };
  const recent = [...checked].sort((a, b) => dueAt(b.forecast as Forecast) - dueAt(a.forecast as Forecast)).slice(0, 10);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Daily Move · Beat the agent</title>
<style>${CSS}${PLAY_CSS}</style>
</head>
<body>
<main class="wrap">
  <div class="top">
    <span class="brand">Daily Move</span>
    ${pagesNav(input.links ?? FILE_LINKS, "play")}
  </div>

  <h1>Beat the agent</h1>
  <p style="max-width:64ch;margin:8px 0 18px">Give your own percentage on one of the agent's open forecasts. Your wallet writes it on Solana before the outcome, so nobody can change it afterwards, not even the agent's makers. Then the agent scores you against itself. No money, no prizes: only who was closer.</p>

  <section class="box game" id="g">
    <div id="g-none"${list.length ? " hidden" : ""}>
      <p class="pool">No forecast is open to play right now.</p>
      <p class="small">${input.agent ? "The agent makes new ones at five past every hour. Come back then." : "The agent has no Solana wallet yet, so there is nowhere to send a forecast."}</p>
    </div>
    <div id="g-play" hidden>
      <p class="small" id="g-until"></p>
      <p class="pool" id="g-pool"></p>
      <p class="claim" id="g-claim"></p>
      <p class="agent">The agent says <b class="num" id="g-agent"></b></p>
      <div id="g-pick">
        <p class="mine num"><span id="g-pct">50</span>%</p>
        <label class="small" for="g-slider">Your percentage that this comes true</label>
        <input id="g-slider" type="range" min="1" max="99" value="50">
        <div class="ends"><span>It will not happen</span><span>It will happen</span></div>
        <div class="acts"><button class="btn big" id="g-lock">Lock it on Solana</button><button class="btn" id="g-next">Another forecast ›</button></div>
        <div class="acts" id="g-wallets" hidden></div>
        <p class="small" style="margin-top:10px">Your wallet asks you to approve one transaction. It carries your percentage and moves no money: you pay only the network fee, a fraction of a cent. On a phone, open this page in your wallet's own browser.</p>
      </div>
      <div id="g-locked" hidden>
        <p class="mine num"><span id="g-mine"></span>%</p>
        <p id="g-lockedtext"></p>
        <div class="acts"><a class="btn" id="g-tx" rel="noopener" target="_blank">See it on Solana ›</a><button class="btn" id="g-another">Another forecast ›</button></div>
      </div>
      <p class="msg" id="g-msg" role="status" hidden></p>
    </div>
  </section>

  <section class="sect" id="g-yours" hidden>
    <h2>Your forecasts on this device</h2>
    <ul class="plain" id="g-yourlist"></ul>
  </section>

  <section class="sect">
    <h2>Who is beating the agent</h2>
    ${
      rows.length === 0
        ? `<p class="small" style="margin-top:8px">Nobody has played yet. The first forecast locked on Solana opens the table.</p>`
        : `<p class="small" style="margin-top:8px">${checked.length ? `Players were closer than the agent on ${closer} of ${plural(checked.length, "checked forecast")}.` : "No player's forecast has been checked yet."} Rebuilt every hour from what is written on Solana (as of ${clock(now)}).</p>
    <table class="players">
      <thead><tr><th>Player</th><th>Checked</th><th>Still open</th><th>Closer than the agent</th></tr></thead>
      <tbody>${rows.map((r) => `<tr data-wallet="${esc(r.wallet)}"><td>${walletLink(r.wallet)}</td><td class="num">${r.checked}</td><td class="num">${r.open}</td><td class="num">${r.checked ? `${r.closer} of ${r.checked}` : "—"}</td></tr>`).join("")}</tbody>
    </table>`
    }
  </section>

  ${
    recent.length
      ? `<section class="sect"><h2>The latest results</h2><ul class="plain">${recent
          .map(({ play, forecast, verdict }) => {
            const f = forecast as Forecast;
            return `<li>${walletLink(play.wallet)} said <b class="num">${play.pct}%</b>, the agent said <b class="num">${f.probabilityPct}%</b>, on ${esc(f.pool.name)}. It ${f.status === "hit" ? "happened" : "did not happen"}: ${verdict === "closer" ? "the player was closer" : verdict === "further" ? "the agent was closer" : "a draw"}. <a href="https://solscan.io/tx/${esc(play.signature)}" rel="noopener">Locked ${stamp(play.at)}</a></li>`;
          })
          .join("")}</ul></section>`
      : ""
  }

  <section class="sect">
    <h2>The rules</h2>
    <ul class="plain">
      <li>One forecast per wallet on each of the agent's forecasts. The first one counts.</li>
      <li>It counts only if Solana put it in a block before the forecast's period began. The agent holds itself to the same rule.</li>
      <li>Closer means a smaller gap between the percentage and what happened: saying 80% on something that happened beats saying 68%.</li>
      <li>The agent reads the new forecasts at five past every hour. Every forecast it counted is in <a href="plays.json">plays.json</a>, each with its Solana transaction.</li>
      <li>There is nothing to win and nothing to pay beyond the network fee. The forecasts are about trading volume, never prices, and none of this is advice.</li>
    </ul>
  </section>

  <p class="attr">Data powered by <a href="https://www.coingecko.com/en/api">Coingecko API</a> · On-chain data provided by <a href="https://www.geckoterminal.com">GeckoTerminal</a></p>
  ${TERMS_LINE}
</main>
<script type="application/json" id="game">${inScript(data)}</script>
<script>${readFileSync(new URL("./play-client.js", import.meta.url), "utf8")}</script>
</body>
</html>
`;
}

/** The agent's wallet address, as its own stamps give it: public, and the same one the record is stamped from. */
export const agentAddress = (root: string): string | null => readStamps(join(root, "data", "stamps.json")).at(-1)?.address ?? null;

export function buildPlay(root: string, now = new Date()): string {
  return renderPlay({ ledger: readLedger(join(root, "data", "forecasts.json")), store: readPlays(join(root, "data", "plays.json")), agent: agentAddress(root), now });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const file = join(root, "data", "site", "play.html");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, buildPlay(root));
  console.log(`Game page written -> ${file}`);
}
