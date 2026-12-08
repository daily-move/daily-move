// The page: one run of the agent, told as five steps. The answer comes first,
// every step states its result without being opened, and nothing on the page
// is written by hand: it all comes from the run file and the forecast record.
//
// Pool names and post text come from outside, so everything is escaped.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { figuresIn, POST_LIMIT } from "./card.ts";
import { calibration, dueAt, provenBeforeOutcome, publicRequest, readLedger, score, standings, underCurrentRules, underFirstRules, type Bucket, type Score, type Standing } from "./ledger.ts";
import { grainOf, horizonLabelOf, baseLabelOf, isoDay, isoHour, type Forecast } from "./patterns.ts";
import type { Call } from "./coingecko.ts";
import { searchBlock } from "./search.ts";
import { readChain, type Seal } from "./chain.ts";
import { readStamps, type Stamp } from "./solana.ts";
import type { Run, RunStats } from "./run.ts";

export interface Decision {
  choice: "approved" | "skipped";
  at: string;
}

/** The creator's own wording of the drafted post. The agent's draft is kept as it was. */
export interface PostEdit {
  text: string;
  at: string;
}

/** Where the two pages live: "/" and "/record" on the server, file names when saved to disk. */
export interface Links {
  run: string;
  record: string;
  play?: string; // the game; only where the pages are files anyone can open
}
export const FILE_LINKS: Links = { run: "index.html", record: "record.html", play: "play.html" };

export const pagesNav = (links: Links, here: keyof Links) =>
  `<nav class="where" aria-label="Pages"><a href="${esc(links.run)}"${here === "run" ? ' aria-current="page"' : ""}>Last run</a><a href="${esc(links.record)}"${here === "record" ? ' aria-current="page"' : ""}>Full record</a>${links.play ? `<a href="${esc(links.play)}"${here === "play" ? ' aria-current="page"' : ""}>Beat the agent</a>` : ""}</nav>`;

export interface PageInput {
  run: Run;
  ledger: Forecast[];
  now: Date;
  nextRunAt?: Date | null; // when the agent is scheduled to run again, if known
  canDecide?: boolean; // true only when a server is there to take the decision
  decision?: Decision | null;
  edit?: PostEdit | null;
  links?: Links;
  chain?: Seal[]; // with the stamps: the score on top counts only forecasts that were on Solana before their outcome
  stamps?: Stamp[];
}

const STALE_MS = 2 * 3_600_000; // a run older than this means the agent is not running hourly

export const esc = (text: unknown) =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
/** A pool's name, linked to its source only when the link is a plain https address. */
export const poolLink = (pool: Forecast["pool"]) => (/^https:\/\/[^\s"'<>]+$/.test(pool.link) ? `<a href="${esc(pool.link)}" rel="noopener">${esc(pool.name)}</a>` : esc(pool.name));
export const money = (usd: number) => `$${Math.round(usd).toLocaleString("en-US")}`;
export const count = (n: number) => n.toLocaleString("en-US");
export const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;
export const clock = (date: Date) => `${date.toISOString().slice(11, 16)} UTC`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const dayOf = (date: Date) => `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
const when = (date: Date, now: Date) => (date.toISOString().slice(0, 10) === now.toISOString().slice(0, 10) ? clock(date) : dayOf(date));

/** Runs saved before the counts were kept apart are read from their own step lines. */
export function statsOf(run: Run): RunStats {
  if (run.stats) return run.stats;
  const text = run.steps.join("\n");
  const grab = (pattern: RegExp) => (text.match(pattern) ?? []).slice(1).map(Number);
  const [pools = 0, requests = run.calls.length] = grab(/SOL and (\d+) trending pools \((\d+) requests\)/);
  const [contrasts = 0, thin = 0] = grab(/Looked for contrasts: (\d+) found, (\d+) set aside/);
  const [trusted = 0, retired = 0, cases = 0, , added = 0] = grab(/\((\d+) pattern\(s\) it trusts, (\d+) retired, from (\d+) past pool-days\): (\d+) forecast\(s\) today, (\d+) new/);
  return { pools, requests, contrasts, thin, trusted, retired, cases, added };
}

/** The one sentence on top. It is chosen by rule, never written freely. */
export function headline(run: Run): string {
  const retired = run.diary.filter((entry) => entry.kind === "retired" && !entry.key.startsWith("speed:")).length;
  const hits = run.settled.filter((f) => f.status === "hit").length;
  const checked = run.settled.filter((f) => f.status === "hit" || f.status === "miss").length;
  if (retired > 0 && checked > 0) return `The agent checked ${plural(checked, "forecast")}, saw ${retired === 1 ? "one pattern was" : `${retired} patterns were`} wrong, and dropped ${retired === 1 ? "it" : "them"} by itself.`;
  if (checked > 0) return `The agent checked ${plural(checked, "forecast")} this hour: ${count(hits)} happened, ${count(checked - hits)} did not.`;
  if (run.forecasts.length > 0) return `The agent made ${plural(run.forecasts.length, "forecast")} this hour. None was due for checking yet.`;
  return "The agent read the market this hour and found nothing it could forecast.";
}

export interface Upcoming {
  at: Date | null; // null: already due, checked on the next run
  text: string;
}

/** What comes due next, one line per distance the agent forecasts at. */
export function upcoming(ledger: Forecast[], now: Date): Upcoming[] {
  const groups = new Map<string, { open: number; first: number }>();
  for (const forecast of ledger) {
    if (forecast.status !== "open") continue;
    const label = horizonLabelOf(forecast);
    const due = dueAt(forecast);
    const group = groups.get(label) ?? { open: 0, first: due };
    groups.set(label, { open: group.open + 1, first: Math.min(group.first, due) });
  }
  return [...groups.entries()]
    .sort((a, b) => a[1].first - b[1].first)
    .slice(0, 4)
    .map(([label, group]) => ({
      at: group.first <= now.getTime() ? null : new Date(group.first),
      text: `${plural(group.open, "open forecast")} looking ${label} ahead. ${group.first <= now.getTime() ? "Some are due and get checked on the next run." : "The first comes due."}`,
    }));
}

/** One line about the forecasts made before the current rules. They are never dropped from the record. */
export function earlierLine(first: Score): string {
  if (first.made === 0) return "";
  if (first.skill === null || first.settled < MIN_TO_SCORE) return `Its first ${plural(first.made, "forecast")} were made under earlier rules and stay on the record.`;
  const pct = Math.round(Math.abs(first.skill) * 100);
  return `Under its first rules it was ${pct}% ${first.skill >= 0 ? "better" : "worse"} than a plain guess over ${plural(first.settled, "forecast")}; those stay on the record.`;
}

// ---------- pieces ----------

const ICONS = {
  check: '<path d="M4 10.5l4 4 8-9"/>',
  pulse: '<path d="M2 12h3l2.5-7 4 11 2.5-6H18"/>',
  turn: '<path d="M16 6a7 7 0 10.9 6"/><path d="M16.5 2v4.5H12"/>',
  target: '<circle cx="10" cy="10" r="7.5"/><circle cx="10" cy="10" r="3"/>',
  pen: '<path d="M3 17l1-4L14 3l3 3L7 16z"/>',
};
const icon = (name: keyof typeof ICONS) => `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
export const help = (key: string, label: string) => `<button class="q" aria-label="${esc(label)}" data-help="${key}">?</button>`;
export const tip = (text: string) => `<p class="tip"><span>${text}</span></p>`;

interface Step {
  kind: "done" | "changed" | "waiting" | "quiet";
  icon: keyof typeof ICONS;
  name: string; // on the button
  short: string; // on the button, on a phone
  outcome: string; // on the button
  state: string; // on the button, in words and a sign, never colour alone
  title: string; // in the open panel
  body: string; // html
}

/** Which forecasts the score on top is about: the ones under the current rules once there are any. */
export function judgedOf(ledger: Forecast[]): { judged: Forecast[]; earlier: Forecast[] } {
  const current = underCurrentRules(ledger);
  return current.length > 0 ? { judged: current, earlier: underFirstRules(ledger) } : { judged: ledger, earlier: [] };
}

export const MIN_TO_SCORE = 10; // checked forecasts before a score is shown

/** The score in words. Counting hits would be unfair: a 30% forecast is meant to fail most of the time. */
export function verdictOf(total: Score): string {
  if (total.settled === 0) return "No forecast has come due yet, so there is no score. The agent does not claim one.";
  if (total.skill === null || total.settled < MIN_TO_SCORE) return `Only ${plural(total.settled, "forecast")} checked so far: too few to score.`;
  const pct = Math.round(Math.abs(total.skill) * 100);
  return total.skill >= 0
    ? `Over ${plural(total.settled, "checked forecast")} its percentages were ${pct}% closer to what happened than a plain guess.`
    : `Over ${plural(total.settled, "checked forecast")} its percentages were ${pct}% further from what happened than a plain guess. The misses stay on the record.`;
}

/** The score as one figure: how its percentages compare with always saying the plain rate. */
export const PROVEN_BASIS = "that were on Solana before their outcome";
/** Said beside a headline that counts only the proven forecasts: what they are, and the wider count. */
export function widerLine(all: Score): string {
  const what = "The score on top counts only forecasts written down before their period began and whose fingerprint was on Solana before their outcome: for those, nobody has to take the agent's word that the forecast came first.";
  if (all.skill === null || all.settled < MIN_TO_SCORE) return what;
  return `${what} Counting all ${plural(all.settled, "checked forecast")} under its current rules, including those from before the hourly Solana stamps began, it was ${Math.round(Math.abs(all.skill) * 100)}% ${all.skill >= 0 ? "better" : "worse"} than a plain guess.`;
}

export function meter(total: Score, basis = "under its current rules"): string {
  const scored = total.skill !== null && total.settled >= MIN_TO_SCORE;
  const pct = scored ? Math.round(Math.abs(total.skill as number) * 100) : 0;
  const better = scored && (total.skill as number) >= 0;
  const figure = scored ? `${better ? "▲" : "▼"} ${pct}%` : "–";
  const words = scored ? `${better ? "better" : "worse"} than a plain guess` : total.settled ? "too early to score" : "nothing checked yet";
  return `<div class="meter ${scored ? (better ? "up" : "down") : "none"}">
      <b class="num"${scored ? ` aria-label="${pct}%"` : ""}>${figure}</b><span>${words}${help("skill", "How the score works")}</span><small class="num">${plural(total.settled, "forecast")} checked ${basis}</small>
    </div>`;
}

export const RECORD_LINK = "https://daily-move.github.io/daily-move/record.html";

/** The open forecasts the agent is most sure of: one per pool, the soonest to be checked first among equals. */
export function watchList(ledger: Forecast[], now: Date, size = 3): Forecast[] {
  const seen = new Set<string>();
  return underCurrentRules(ledger)
    .filter((f) => f.status === "open" && dueAt(f) > now.getTime())
    .sort((a, b) => b.probabilityPct - a.probabilityPct || dueAt(a) - dueAt(b))
    .filter((f) => (seen.has(f.pool.address) ? false : (seen.add(f.pool.address), true)))
    .slice(0, size);
}

/** The same list as plain text, ready to paste: the forecasts in the agent's own words, what they are not, and where the record is. */
export function watchText(list: Forecast[], now: Date): string {
  return [
    `Daily Move, volume watch (${dayOf(now)}, ${clock(now)}):`,
    ...list.map((f, i) => `${i + 1}. ${f.pool.name}: ${f.statement} Checked after ${dayOf(new Date(dueAt(f)))}, ${clock(new Date(dueAt(f)))}.`),
    "Forecasts about trading volume, not prices, and not advice. Each one is checked afterwards; misses stay on the record:",
    RECORD_LINK,
  ].join("\n");
}

/** "What it is waiting to see": something to use now, not only an account of the past. */
export function watchBlock(ledger: Forecast[], now: Date): string {
  const list = watchList(ledger, now);
  if (list.length === 0) return "";
  return `<section class="box" style="margin-top:18px">
    <h2>What it is waiting to see</h2>
    <p class="small" style="margin:6px 0 12px">The ${list.length === 1 ? "open forecast" : `${list.length} open forecasts`} it is most sure of, for periods that are not over yet. Each will be checked and scored like every other, hit or miss. Why volume: the people who put money in a pool are paid from its trading fees, and fees follow volume.</p>
    <ul class="res">${list
      .map(
        (f) =>
          `<li><div class="hd"><b><a href="${esc(f.pool.link)}" rel="noopener">${esc(f.pool.name)}</a></b><span class="tag open num">${f.probabilityPct}%</span></div><div class="s">${esc(f.statement)} History alone said ${f.learnedPct ?? f.probabilityPct}%; any pool: ${f.basePct}%.${f.statsPct !== undefined ? ` The model decided this percentage after a closer look; the statistics said ${f.statsPct}%.` : f.second && f.second.pct !== f.probabilityPct ? ` The model, after a closer look, said ${f.second.pct}%.` : ""} Checked after ${dayOf(new Date(dueAt(f)))}, ${clock(new Date(dueAt(f)))}.</div></li>`,
      )
      .join("")}</ul>
    <div class="acts"><button class="btn" data-copy="${esc(watchText(list, now))}">Copy as text</button></div>
    ${searchBlock(ledger, now)}
    ${tip("These are about trading volume, never about price. They are not advice to buy or sell.")}
  </section>`;
}

/** Three ways of guessing without looking at the pool, scored on the same forecasts as the agent. */
const NUMBER_WORDS = ["none", "one", "two", "three", "four", "five"];

export function rivalBlock(total: Score): string {
  if (total.brier === null || total.baseBrier === null || total.settled < MIN_TO_SCORE) return "";
  const agent = total.brier * 100;
  const top = Math.max(agent, ...total.rivals.map((r) => r.brier * 100), 1);
  const bar = (name: string, value: number, cls: string) =>
    `<div><div class="t"><span>${name}</span><span class="small">error <b class="num">${value.toFixed(1)}</b></span></div><div class="b${cls}" style="width:${((value / top) * 100).toFixed(0)}%"></div></div>`;
  const beaten = total.rivals.filter((r) => agent < r.brier * 100).length;
  return `<h2 class="h">The agent against a plain guess</h2>
      <p class="small">A plain guess does not look at the pool. Here are ${NUMBER_WORDS[total.rivals.length] ?? total.rivals.length}, scored on the same ${plural(total.settled, "checked forecast")} as the agent. Error runs from 0 (always right) to 100 (always wrong): shorter is better. The agent's score is measured against the best of them, and the last two are only known afterwards.</p>
      <div class="cal">${bar("The agent", agent, " h")}${total.rivals.map((r) => bar(esc(r.name), r.brier * 100, "")).join("")}</div>
      <p class="small">${beaten === total.rivals.length ? `The agent is ahead of all ${NUMBER_WORDS[total.rivals.length] ?? total.rivals.length}.` : beaten === 0 ? "The plain guess is ahead. The agent says so here." : `The agent is ahead of ${beaten} of the ${total.rivals.length}. The plain guess is ahead. The agent says so here.`}</p>`;
}

/** What the pages promise and do not promise, in one line. */
export const TERMS_LINE = `<p class="attr">Daily Move is an experiment. Its forecasts are about trading volume, never prices, and nothing here is advice to buy or sell. It asks for no account and collects no personal data; in the optional game, your own wallet writes your percentage on public Solana. <a href="https://github.com/daily-move/daily-move/blob/main/TERMS.md" rel="noopener">Terms</a> · <a href="https://github.com/daily-move/daily-move" rel="noopener">Code (MIT)</a></p>`;

export function calibrationBars(buckets: Bucket[]): string {
  const filled = buckets.filter((bucket) => bucket.forecasts > 0);
  if (filled.length === 0) return "";
  return `<h3>Was it honest about its confidence?${help("cal", "How to read this")}</h3>
      <div class="cal">${filled
        .map(
          (b) =>
            `<div><div class="t"><span>Said about <b class="num">${b.statedPct}%</b></span><span class="small">happened <b class="num">${b.happenedPct}%</b> · ${plural(b.forecasts, "forecast")}</span></div><div class="b" style="width:${b.statedPct}%"></div><div class="b h" style="width:${b.happenedPct}%"></div></div>`,
        )
        .join("")}</div>
      <div class="legend"><span><i></i>what it said</span><span><i class="h"></i>what happened</span></div>`;
}

/**
 * The proof behind a checked forecast: the request the agent sent, the rows it got back,
 * and the same request on the public API for anyone who wants to repeat it.
 */
export function proofBlock(f: Forecast): string {
  if (f.status !== "hit" && f.status !== "miss") return "";
  const fast = grainOf(f.grain).id !== "day";
  const proof = f.proof;
  const rows = proof?.rows ?? [];
  const table = rows.length
    ? `<table><thead><tr><th>${fast ? "Hour starting" : "Day"}</th><th>Volume</th><th></th></tr></thead><tbody>${rows
        .map(([t, volume]) => {
          const after = fast ? t >= (f.checkStart ?? 0) : isoDay(t) === f.checkDay;
          return `<tr><td class="num">${fast ? isoHour(t) : isoDay(t)}</td><td class="num">${money(volume)}</td><td>${after ? "after" : "before"}</td></tr>`;
        })
        .join("")}</tbody></table>`
    : `<p>The rows it returned were not kept for this one. The two volumes above are what the agent read from it.</p>`;
  const sent = proof
    ? `<p><b>The request the agent sent</b> on ${dayOf(new Date(proof.fetchedAt))} at ${new Date(proof.fetchedAt).toISOString().slice(11, 19)} UTC</p><code>GET ${esc(proof.url)}</code>${table}`
    : `<p>The agent's own request was not kept for this one.</p>`;
  return `<button class="btn sm" data-proof aria-expanded="false">See the proof ▾</button>
        <div class="proof" hidden>${sent}
        <p><a href="${esc(publicRequest(f))}" rel="noopener">Repeat the request yourself</a>: the same data from GeckoTerminal's public API, no key needed. It opens as raw data; volume is the last number in each row.</p>
        <p><a href="https://solscan.io/account/${esc(f.pool.address)}" rel="noopener">See this pool on Solana itself</a>: its account and every transaction, on Solscan.</p></div>`;
}

/** Every request of the run, so that "each one logged" can be seen and not only read. */
function callList(calls: Call[]): string {
  if (calls.length === 0) return "";
  return `<button class="btn sm" data-proof aria-expanded="false">See all ${plural(calls.length, "request")} ▾</button>
      <div class="proof" hidden><ol class="calls">${calls
        .map((call) => `<li><span class="num">${esc(call.fetchedAt.slice(11, 19))}</span> <code>${esc(call.path)}${Object.keys(call.params).length ? `?${esc(new URLSearchParams(call.params).toString())}` : ""}</code>${call.status === 200 ? "" : ` <span class="tag miss">${esc(call.status)}</span>`}</li>`)
        .join("")}</ol></div>`;
}

function resultRow(f: Forecast): string {
  const hit = f.status === "hit";
  const before = f.dayVolumeUsd ?? 0;
  const after = f.checkVolumeUsd ?? 0;
  const top = Math.max(before, after, 1);
  const volume = grainOf(f.grain).volumeName;
  return `<li><div class="hd"><b>${poolLink(f.pool)}</b><span class="tag ${hit ? "hit" : "nope"}">${hit ? "✓ Happened" : "– Did not happen"}</span></div>
        <div class="s">Said: ${esc(f.statement)}</div>
        <div class="vol" aria-label="${esc(volume)} before and after"><span>Before</span><i style="width:${Math.max(2, (before / top) * 100).toFixed(0)}%"></i><span class="num">${money(before)}</span><span>After</span><i class="after" style="width:${Math.max(2, (after / top) * 100).toFixed(0)}%"></i><span class="num">${money(after)}</span></div>${proofBlock(f)}</li>`;
}

function checkedStep(run: Run, ledger: Forecast[], total: Score, wider = ""): Step {
  // The record holds the fullest copy of each forecast, proof included.
  const onRecord = new Map(ledger.map((f) => [f.id, f]));
  const decided = run.settled.map((f) => onRecord.get(f.id) ?? f).filter((f) => f.status === "hit" || f.status === "miss");
  const hits = decided.filter((f) => f.status === "hit");
  const misses = decided.filter((f) => f.status === "miss");
  const byConfidence = (a: Forecast, b: Forecast) => b.probabilityPct - a.probabilityPct;
  const shown = [...[...hits].sort(byConfidence).slice(0, 2), ...[...misses].sort(byConfidence).slice(0, 2)];
  const bars = calibrationBars(calibration(ledger, 20));
  const results = shown.length ? `<h3>Some of this hour's results</h3><ul class="res">${shown.map(resultRow).join("")}</ul>` : "";
  return {
    kind: "done",
    icon: "check",
    name: "Checked itself",
    short: "Checked",
    outcome: decided.length ? `${plural(decided.length, "forecast")} checked against the data` : "No forecast was due yet",
    state: "✓ Done",
    title: decided.length ? `${plural(decided.length, "forecast")} came due. What it forecast happened in ${count(hits.length)} and did not in ${count(misses.length)}.` : "No forecast came due this hour.",
    body: `<p class="lead">${verdictOf(total)}</p>${wider ? `<p class="small">${wider}</p>` : ""}
      ${bars || results ? `<div class="two"><div>${bars}</div><div>${results}</div></div>` : ""}
      ${tip("A forecast of 30% is meant to fail most of the time. What counts is whether things it calls 30% happen about 30% of the time.")}`,
  };
}

function marketStep(stats: RunStats, calls: Call[]): Step {
  return {
    kind: "done",
    icon: "pulse",
    name: "Read the market",
    short: "Market",
    outcome: `${plural(stats.pools, "pool")}, ${plural(stats.requests, "data request")}`,
    state: "✓ Done",
    title: `It read SOL and ${plural(stats.pools, "trending Solana pool")}.`,
    body: `<p class="lead">${plural(stats.requests, "data request")}, each one logged, so every figure on this page can be traced to its source.</p>
      <div class="versus"><div><b class="num">${count(stats.contrasts)}</b><span>contrasts found by fixed rules</span></div><div><b class="num">${count(stats.thin)}</b><span>set aside because trading was too thin</span></div></div>
      ${callList(calls)}`,
  };
}

export function standingRow(s: Standing): string {
  return `<li><div class="hd"><b>${esc(s.pattern.label)}</b>${s.retired ? '<span class="tag miss">✕ Retired</span>' : '<span class="tag hit">In use</span>'}</div>
        <div class="s">Said about <span class="num">${s.statedPct}%</span> · happened in <span class="num">${count(s.hits)} of ${count(s.settled)}</span></div></li>`;
}

function mindStep(run: Run, ledger: Forecast[], stats: RunStats): Step {
  const live = standings(ledger).filter((s) => s.settled > 0);
  const changed = run.diary.length > 0;
  const rows = live.slice(0, 5);
  return {
    kind: changed ? "changed" : "quiet",
    icon: "turn",
    name: changed ? "Changed its mind" : "Kept its patterns",
    short: "Learned",
    outcome: changed ? (run.diary.some((e) => e.key === "model:say") ? "Changed who decides the percentage" : run.diary.some((e) => e.kind === "retired" && e.key.startsWith("speed:")) ? "Stopped a speed where it was behind" : run.diary.some((e) => e.kind === "retired") ? "Dropped a pattern that kept missing" : `${plural(run.diary.length, "change")} to what it trusts`) : "No change this hour",
    state: changed ? "● New" : "✓ Done",
    title: `${changed ? (run.diary.some((e) => e.key === "model:say") ? "It changed who decides the percentage." : run.diary.some((e) => e.key.startsWith("speed:")) ? "It stopped forecasting where it was behind." : "It changed which patterns it trusts.") : "It kept the patterns it trusts."}${help("pattern", "What is a pattern?")}`,
    body: `${run.diary.map((entry) => `<p class="lead">${esc(entry.text)}</p>`).join("")}
      <p style="margin:14px 0 0">It now trusts <b class="num">${count(stats.trusted)}</b> ${stats.trusted === 1 ? "pattern" : "patterns"} and has retired <b class="num">${count(stats.retired)}</b>${help("retired", "What does retired mean?")}. They were learned from <span class="num">${count(stats.cases)}</span> past pool-days.</p>
      ${rows.length ? `<h3>How its patterns are doing live</h3><ul class="res">${rows.map(standingRow).join("")}</ul>` : ""}
      ${tip("Nobody tells it to do this. A pattern is dropped when its live results fall clearly below what the agent stated.")}`,
  };
}

function forecastStep(run: Run, stats: RunStats): Step {
  const seen = new Set<string>();
  const top = [...run.forecasts]
    .sort((a, b) => b.probabilityPct - a.probabilityPct)
    .filter((f) => !seen.has(f.pool.address) && seen.add(f.pool.address))
    .slice(0, 3);
  return {
    kind: "done",
    icon: "target",
    name: "New forecasts",
    short: "Forecast",
    outcome: `${count(run.forecasts.length)} made, ${count(stats.added)} new on the record`,
    state: "✓ Done",
    title: run.forecasts.length ? `It made ${plural(run.forecasts.length, "forecast")} this hour. ${count(stats.added)} ${stats.added === 1 ? "is" : "are"} new on the record.` : "It made no forecast this hour.",
    body: `<p class="lead">Each is written down once. Its words and its percentage are never changed afterwards.</p>
      ${
        top.length
          ? `<h3>Its most confident</h3><ul class="res">${top
              .map(
                (f) =>
                  `<li><div class="hd"><b>${poolLink(f.pool)}</b><b class="num">${f.probabilityPct}%</b></div><div class="s">${esc(f.statement.replace(/^\d+% likely /, ""))} It happened in ${count(f.hits)} of ${count(f.cases)} past cases; for ${esc(baseLabelOf(f))}: ${f.basePct}%.${f.statsPct !== undefined ? ` The statistics said ${f.statsPct}%; the model, after a closer look, states ${f.probabilityPct}%.` : f.learnedPct !== undefined && f.learnedPct !== f.probabilityPct ? ` History alone said ${f.learnedPct}%; the agent states ${f.probabilityPct}% after pulling it toward the plain rate and its own live results.` : ""}</div></li>`,
              )
              .join("")}</ul>`
          : ""
      }
      ${tip("Forecasts are about trading volume. They are not advice to buy or sell.")}`,
  };
}

/** The post with every figure marked, so the reader sees what was checked. */
function marked(post: string): string {
  let rest = post;
  let html = "";
  for (const figure of figuresIn(post)) {
    const at = rest.indexOf(figure.raw);
    if (at < 0) continue;
    html += `${esc(rest.slice(0, at))}<span class="fig num">${esc(figure.raw)}</span>`;
    rest = rest.slice(at + figure.raw.length);
  }
  return (html + esc(rest))
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** What the AI model did in this run, in the order it did it: the closer looks it chose, and each draft the check let through or threw out. */
export function modelTrail(run: Run): string {
  const lines = run.steps.filter((step) => /^(Looked closer|Second opinion|Draft \d|Card written)/.test(step));
  if (run.card.writtenBy !== "model") return `<h3>The AI model this hour</h3><p class="small">The model was not reached this hour, so no post was written. The forecasts do not depend on it and were made as usual.</p>`;
  if (lines.length === 0) return "";
  return `<h3>What the AI model did this hour</h3>
      <p class="small">The forecasts are statistics. The model's part is to choose which pool deserves a closer look, read more about it, and write. Its draft is thrown out if any figure in it is not in the data.</p>
      <ol class="trail">${lines.map((line) => `<li>${esc(line)}</li>`).join("")}</ol>`;
}

function postStep(input: PageInput): Step {
  const { card } = input.run;
  const hasPost = card.posts.length > 0;
  if (!hasPost) {
    return {
      kind: "quiet",
      icon: "pen",
      name: "Post for you",
      short: "Post",
      outcome: "No post this hour",
      state: "– None",
      title: "It did not draft a post this hour.",
      body: `<p class="lead">${esc(card.whyToday)}</p>${card.revisitSignal ? tip(`It would write one for: ${esc(card.revisitSignal)}`) : ""}`,
    };
  }
  const decision = input.decision ?? null;
  const edit = input.edit ?? null;
  const posts = edit ? [edit.text, ...card.posts.slice(1)] : card.posts;
  const editor =
    !decision && input.canDecide
      ? `<form class="editor" id="editor" hidden><label for="edittext">Your wording</label><textarea id="edittext" rows="7" maxlength="${POST_LIMIT}">${esc(posts[0])}</textarea>
        <p class="small" id="editmsg" role="status">Change the words freely. The figures must stay the ones that were checked.</p>
        <div class="acts"><button class="btn go" type="submit">Save</button><button class="btn" type="button" id="editcancel">Cancel</button></div></form>`
      : "";
  const acts = decision
    ? `<p class="lead">You ${decision.choice} this at ${clock(new Date(decision.at))}.${decision.choice === "approved" ? " The agent does not publish: copy the post to publish it yourself." : ""}</p>`
    : input.canDecide
      ? `<div class="acts"><button class="btn go" data-decide="approved">Approve</button><button class="btn" id="editopen">Edit</button><button class="btn" data-decide="skipped">Skip</button></div>`
      : "";
  return {
    kind: decision ? "done" : "waiting",
    icon: "pen",
    name: "Post for you",
    short: "Post",
    outcome: decision ? `You ${decision.choice} the draft` : "A draft waits; nothing is posted",
    state: decision ? "✓ Done" : "◷ Waiting",
    title: input.canDecide ? "A post is drafted. It waits for you; nothing is posted on its own." : "A post is drafted. It waits for its owner to approve it; nothing is posted on its own.",
    body: `<div class="two" style="margin-top:14px"><div>${posts.map((post) => `<div class="post">${marked(post)}</div>`).join("")}${edit ? `<p class="small">You edited this at ${clock(new Date(edit.at))}. Its figures were checked again.</p>` : ""}${editor}</div>
      <div><p class="lead" style="margin-top:0">${esc(card.whyToday)}</p>
      ${modelTrail(input.run)}
      ${tip(input.canDecide ? '<span class="fig">Marked</span> figures were checked against the data before the post reached you.' : '<span class="fig">Marked</span> figures were checked against the data before the draft was accepted.')}
      ${tip(input.canDecide ? "There is no hurry. If you do nothing, nothing is posted." : "The agent never posts by itself. A person reads the draft and decides.")}
      ${acts}<div class="acts"><button class="btn" data-copy="${esc(posts[0])}">Copy the post</button></div></div></div>`,
  };
}

// ---------- the whole page ----------

export function renderPage(input: PageInput): string {
  const { run, ledger, now } = input;
  const { judged, earlier } = judgedOf(ledger);
  const total = score(judged);
  const proven = input.stamps?.length ? score(provenBeforeOutcome(ledger, input.chain ?? [], input.stamps)) : null;
  const head = proven ?? total;
  const first = score(earlier);
  const stats = statsOf(run);
  const steps = [checkedStep(run, judged, head, proven ? widerLine(total) : ""), marketStep(stats, run.calls), mindStep(run, judged, stats), forecastStep(run, stats), postStep(input)];
  const finished = new Date(run.finishedAt);
  const stale = now.getTime() - finished.getTime() > STALE_MS;
  const waiting = steps[4].kind === "waiting";
  const retiredTotal = standings(judged).filter((s) => s.retired).length;
  const made = score(ledger);
  const next: Upcoming[] = [...(input.nextRunAt && !stale ? [{ at: input.nextRunAt, text: "Next run." }] : []), ...upcoming(ledger, now)].sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));

  const buttons = steps
    .map(
      (step, i) => `<button class="node ${step.kind}" role="tab" id="t${i + 1}" aria-controls="p${i + 1}" aria-selected="${i === 0}"${i === 0 ? "" : ' tabindex="-1"'}>
      <span class="card"><span class="ico">${icon(step.icon)}</span>
        <span class="nm"><span class="l">${i + 1}. ${esc(step.name)}</span><span class="s">${esc(step.short)}</span></span>
        <span class="out">${esc(step.outcome)}</span>
        <span class="st"><span class="state">${esc(step.state)}</span><span class="open">Open ›</span></span><i class="bar"></i></span>
    </button>`,
    )
    .join("\n    ");
  const panels = steps
    .map(
      (step, i) => `<section class="box panel" id="p${i + 1}" role="tabpanel" aria-labelledby="t${i + 1}"${i === 0 ? "" : " hidden"}>
    <p class="kicker">Step ${i + 1} of ${steps.length} · ${esc(step.name)}</p>
    <h2>${step.title}</h2>
    ${step.body}
    <div class="nav"><button class="btn" data-go="-1"${i === 0 ? " disabled" : ""}>‹ Back</button>${
      i < steps.length - 1 ? `<button class="btn go" data-go="1">Next<span class="l">: ${esc(steps[i + 1].name)}</span> ›</button>` : `<button class="btn" data-go="-${steps.length - 1}">↺ From the start</button>`
    }</div>
  </section>`,
    )
    .join("\n  ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Daily Move</title>
<style>${CSS}</style>
</head>
<body>
<main class="wrap">
  <div class="top">
    <span class="brand">Daily Move</span>
    ${pagesNav(input.links ?? FILE_LINKS, "run")}
    <span class="live${stale ? " stale" : ""}" id="live" data-finished="${esc(run.finishedAt)}" data-stale="Not running · last run ${dayOf(finished)}, ${clock(finished)}"><i aria-hidden="true"></i>${
      stale ? `Not running · last run ${dayOf(finished)}, ${clock(finished)}` : `Running on its own · last run ${clock(finished)}${input.nextRunAt ? ` · next ${clock(input.nextRunAt)}` : ""}`
    }</span>
  </div>

  <section class="box answer">
    ${meter(head, proven ? PROVEN_BASIS : undefined)}
    <div>
      <h1>${esc(headline(run))}</h1>
      <p>${waiting ? (input.canDecide ? "A post is drafted and waits for you. Nothing is posted on its own." : "A post is drafted and waits for its owner to approve it. Nothing is posted on its own.") : input.canDecide ? "Nothing needs you right now. It checks itself every hour and keeps the misses on the record." : "It checks itself every hour and keeps the misses on the record."}${earlier.length ? ` ${esc(earlierLine(first))}` : ""}</p>
      <div class="facts">
        <span class="fact"><b class="num">${count(made.made)}</b> forecasts made</span>
        <span class="fact"><b class="num">${count(made.settled)}</b> checked in all</span>
        <span class="fact"><b class="num">${count(made.open)}</b> still open</span>
        <span class="fact"><b class="num">${count(retiredTotal)}</b> ${retiredTotal === 1 ? "pattern" : "patterns"} dropped</span>
      </div>
    </div>
  </section>

  ${watchBlock(ledger, now)}
  ${(input.links ?? FILE_LINKS).play ? `<p style="margin:14px 4px 0">Think you can do better? <a href="${esc((input.links ?? FILE_LINKS).play)}"><b>Beat the agent ›</b></a> Your own percentage, written on Solana before the outcome and scored against the agent's. No money in it.</p>` : ""}

  <div class="runhead">
    <h2>The last run, step by step</h2>
    <button class="play" id="play" aria-pressed="true"><svg viewBox="0 0 14 14" aria-hidden="true"><path id="playicon" d="M2 1h3.5v12H2zM8.5 1H12v12H8.5z" fill="currentColor"/></svg><span id="playtext">Playing · tap to pause</span></button>
  </div>

  <div class="pipe" role="tablist" aria-label="Steps of the run">
    ${buttons}
  </div>

  ${panels}

  ${
    next.length
      ? `<section class="after"><h2>What happens next</h2><ul class="next">${next.map((row) => `<li><time class="num">${row.at ? when(row.at, now) : "Next run"}</time><span>${esc(row.text)}</span></li>`).join("")}</ul></section>`
      : ""
  }

  <p class="attr">Data powered by <a href="https://www.coingecko.com/en/api">Coingecko API</a> · On-chain data provided by <a href="https://www.geckoterminal.com">GeckoTerminal</a></p>
  ${TERMS_LINE}
</main>
<script>${SCRIPT}${HELP_SCRIPT}</script>
</body>
</html>
`;
}

export const CSS = `
  :root{--bg:#fff;--ink:#111a2b;--text:#2c3649;--muted:#5b6578;--line:#dfe4ec;--accent:#2f3fd0;--accent-soft:#eceeff;--accent-dark:#1f2a94;--up:#0b7a4d;--up-soft:#e3f4ec;--down:#b3362e;--down-soft:#fbeae8;--wait:#8a6400;--wait-soft:#fff5d6;color-scheme:light}
  *{box-sizing:border-box}
  html,body{margin:0}
  body{background:var(--bg);color:var(--text);font:16px/1.55 "Segoe UI Variable Text","Segoe UI",system-ui,-apple-system,Roboto,sans-serif;padding-bottom:48px}
  a{color:var(--accent)}
  button{font:inherit;cursor:pointer;color:inherit}
  :focus-visible{outline:3px solid var(--accent);outline-offset:2px;border-radius:8px}
  .wrap{max-width:1040px;margin:0 auto;padding:0 16px}
  .num{font-variant-numeric:tabular-nums}
  [hidden]{display:none!important}
  svg{display:block}
  h1{font-size:clamp(21px,2.6vw,27px);line-height:1.3;font-weight:650;color:var(--ink);margin:0;text-wrap:balance}
  h2{font-size:clamp(19px,2.2vw,22px);line-height:1.3;font-weight:650;color:var(--ink);margin:0;text-wrap:balance}
  h3{font-size:15px;font-weight:650;color:var(--ink);margin:20px 0 8px}
  .small{font-size:14px;color:var(--muted)}
  .top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px 16px;margin:18px 0 16px}
  .brand{font-weight:700;font-size:17px;color:var(--ink)}
  .where{display:inline-flex;gap:4px;background:#eef1f6;border:1px solid #dde4ef;border-radius:999px;padding:3px;margin-right:auto}
  .where a{padding:6px 14px;min-height:36px;display:inline-flex;align-items:center;border-radius:999px;font-size:14px;font-weight:600;color:var(--muted);text-decoration:none}
  .where a:hover{color:var(--ink)}
  .where a[aria-current="page"]{background:#fff;color:var(--ink);box-shadow:0 1px 2px rgba(17,26,43,.18)}
  .editor{margin-top:12px}
  .editor label{display:block;font-size:14px;font-weight:600;color:var(--ink);margin-bottom:6px}
  .editor textarea{width:100%;font:inherit;color:var(--ink);border:1.5px solid #b9c2d3;border-radius:12px;padding:12px;background:#fff;resize:vertical}
  .editor .small.bad{color:var(--down);font-weight:600}
  .live{display:inline-flex;align-items:center;gap:8px;font-size:14px;color:var(--muted)}
  .live i{width:9px;height:9px;border-radius:50%;background:var(--up);animation:beat 2.4s infinite}
  .live.stale{color:var(--wait);font-weight:600}
  .live.stale i{background:#c79a00;animation:none}
  @keyframes beat{0%{box-shadow:0 0 0 0 rgba(11,122,77,.45)}70%{box-shadow:0 0 0 9px rgba(11,122,77,0)}100%{box-shadow:0 0 0 0 rgba(11,122,77,0)}}
  .box{background:linear-gradient(180deg,#f6f8fc 0%,#eaeff7 100%);border:1px solid #dde4ef;border-bottom-color:#c5cedd;border-radius:18px;padding:22px;min-width:0;box-shadow:inset 0 1px 0 #fff,0 1px 1px rgba(17,26,43,.05),0 6px 12px -4px rgba(17,26,43,.11),0 18px 32px -14px rgba(17,26,43,.2)}
  .answer{display:grid;gap:18px 26px;grid-template-columns:minmax(0,1fr);align-items:center}
  @media(min-width:720px){.answer{grid-template-columns:auto minmax(0,1fr)}}
  .meter{display:grid;justify-items:center;text-align:center;gap:2px;min-width:150px;margin:0 auto;padding:14px 16px;border-radius:16px;background:#fff;border:1px solid #d3dae6;box-shadow:inset 0 2px 4px rgba(17,26,43,.05)}
  .meter b{font-size:34px;line-height:1.1;font-weight:700;color:var(--ink)}
  .meter.up b{color:var(--up)} .meter.down b{color:var(--down)}
  .meter span{font-size:14px;color:var(--text)}
  .meter small{font-size:13px;color:var(--muted)}
  .tag.nope{background:#eef1f6;color:var(--muted)}
  .ring{position:relative;width:132px;height:132px;margin:0 auto}
  .ring .mid{position:absolute;inset:0;display:grid;place-content:center;text-align:center}
  .ring .mid b{font-size:20px;line-height:1.1;color:var(--ink);font-weight:700}
  .ring .mid span{font-size:13px;color:var(--muted)}
  .answer p{margin:8px 0 0;max-width:60ch}
  .facts{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
  .fact{background:#fff;border:1px solid #d3dae6;border-radius:999px;padding:5px 12px;font-size:14px}
  .fact b{color:var(--ink)}
  .runhead{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px 14px;margin:30px 0 12px}
  .runhead h2,.after h2{font-size:18px}
  .play{display:inline-flex;align-items:center;gap:8px;border:1px solid #cfd7e4;background:#fff;border-radius:999px;padding:6px 14px;min-height:40px;font-size:14px;color:var(--ink);box-shadow:0 2px 0 #c9d1de}
  .play svg{width:14px;height:14px}
  .pipe{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));position:relative}
  .node{position:relative;border:0;background:transparent;padding:0;text-align:left;min-width:0}
  .node .card{display:block;position:relative;height:100%;margin:0 7px;padding:14px 14px 12px;border-radius:14px;background:#fff;border:1.5px solid #cfd7e4;box-shadow:0 3px 0 #c9d1de,0 10px 18px -12px rgba(17,26,43,.35);transition:transform .12s,box-shadow .12s,border-color .12s;overflow:hidden}
  .node:hover .card{transform:translateY(-2px);border-color:#9aa6bd;box-shadow:0 5px 0 #c9d1de,0 14px 22px -12px rgba(17,26,43,.4)}
  .node:active .card{transform:translateY(2px);box-shadow:0 1px 0 #c9d1de}
  .node[aria-selected="true"] .card{border-color:var(--accent);background:var(--accent-soft);box-shadow:0 3px 0 var(--accent-dark),0 12px 22px -12px rgba(47,63,208,.55)}
  .node:not(:last-child)::after{content:"";position:absolute;right:-5px;top:50%;width:10px;height:10px;border-top:2px solid #9aa6bd;border-right:2px solid #9aa6bd;transform:translateY(-50%) rotate(45deg);z-index:2}
  .node[aria-selected="true"]::before{content:"";position:absolute;left:50%;bottom:-22px;width:18px;height:18px;transform:translateX(-50%) rotate(45deg);background:#f6f8fc;border-left:1px solid #dde4ef;border-top:1px solid #dde4ef;z-index:3}
  .ico{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:var(--up-soft);color:var(--up)}
  .ico svg{width:20px;height:20px}
  .node.changed .ico{background:var(--accent);color:#fff}
  .node.waiting .ico{background:var(--wait-soft);color:var(--wait)}
  .node.quiet .ico{background:#e9edf4;color:var(--muted)}
  .nm{display:block;font-weight:650;color:var(--ink);font-size:15px;line-height:1.3;margin-top:10px}
  .nm .s{display:none}
  .out{display:block;font-size:14px;color:var(--text);margin-top:2px;min-height:2.9em}
  .st{display:flex;justify-content:space-between;align-items:center;gap:6px;margin-top:10px;font-size:13px;font-weight:600}
  .st .state{color:var(--up)}
  .node.changed .st .state{color:var(--accent)} .node.waiting .st .state{color:var(--wait)} .node.quiet .st .state{color:var(--muted)}
  .st .open{color:var(--accent);white-space:nowrap}
  .node[aria-selected="true"] .st .open{color:var(--muted)}
  .bar{position:absolute;left:0;bottom:0;height:3px;width:0;background:var(--accent)}
  .node[aria-selected="true"].playing .bar{animation:fill var(--dur,7s) linear forwards}
  @keyframes fill{to{width:100%}}
  .panel{margin-top:14px;position:relative}
  .panel .kicker{font-size:14px;color:var(--muted);margin:0 0 4px}
  .panel .lead{font-size:17px;color:var(--ink);margin:8px 0 0;max-width:62ch}
  .two{display:grid;gap:8px 28px;grid-template-columns:minmax(0,1fr)}
  @media(min-width:820px){.two{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}
  .nav{display:flex;justify-content:space-between;gap:10px;margin-top:22px;padding-top:16px;border-top:1px solid #d6dde9;flex-wrap:wrap}
  .btn{display:inline-flex;align-items:center;gap:8px;border-radius:10px;padding:9px 16px;min-height:44px;border:1px solid #cfd7e4;background:#fff;color:var(--ink);box-shadow:inset 0 1px 0 #fff,0 2px 0 #c9d1de}
  .btn.go{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600;box-shadow:inset 0 1px 0 rgba(255,255,255,.28),0 3px 0 var(--accent-dark)}
  .btn:active{transform:translateY(2px);box-shadow:none}
  .btn[disabled]{opacity:.4;cursor:default}
  .btn.sm{min-height:36px;padding:5px 12px;font-size:13px;font-weight:600;margin-top:10px;color:var(--accent);border-color:#c6cbf7}
  .btn.sm[aria-expanded="true"]{background:var(--accent-soft)}
  .proof{margin-top:10px;padding:12px;border-radius:10px;background:#f3f5f9;border:1px solid var(--line);font-size:13px;color:var(--text);min-width:0}
  .proof p{margin:0 0 8px}
  .proof p:last-child{margin-bottom:0}
  .proof code{display:block;font:12px/1.5 ui-monospace,"Cascadia Mono",Consolas,monospace;color:var(--ink);overflow-wrap:anywhere;margin-bottom:8px}
  .proof table{border-collapse:collapse;width:100%;margin-bottom:8px}
  .proof th{text-align:left;font-weight:600;color:var(--muted);padding:4px 8px 4px 0;border-bottom:1px solid #d6dde9}
  .proof td{padding:4px 8px 4px 0;border-bottom:1px solid #e3e8f0;color:var(--ink)}
  .calls{margin:0;padding:0 0 0 2.6em;max-height:320px;overflow:auto}
  .calls li{padding:2px 0}
  .calls code{display:inline;margin:0}
  .tag{display:inline-block;border-radius:999px;padding:1px 9px;font-size:12px;font-weight:600;white-space:nowrap}
  .tag.hit{background:var(--up-soft);color:var(--up)} .tag.miss{background:var(--down-soft);color:var(--down)}
  .tip{display:flex;gap:10px;align-items:flex-start;font-size:14px;color:var(--muted);margin:14px 0 0}
  .tip::before{content:"i";flex:none;width:20px;height:20px;border-radius:50%;border:1px solid #c3cbd9;display:grid;place-items:center;font-size:12px;font-weight:700;font-style:italic;font-family:Georgia,serif;background:#fff}
  .res{list-style:none;margin:0;padding:0;display:grid;gap:10px}
  .res li{background:#fff;border:1px solid #d3dae6;border-radius:12px;padding:10px 12px;min-width:0}
  .res .hd{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}
  .res b{color:var(--ink);font-weight:600;overflow-wrap:anywhere}
  .res b a{color:inherit;text-decoration-color:#b9c2d3;text-underline-offset:3px}
  .res .s{font-size:14px;color:var(--muted);margin-top:2px;overflow-wrap:anywhere}
  .vol{display:grid;grid-template-columns:52px minmax(0,1fr) auto;gap:4px 8px;align-items:center;font-size:13px;color:var(--muted);margin-top:8px}
  .vol i{display:block;height:8px;border-radius:4px;background:#a6b0c3}
  .vol i.after{background:var(--up)} .vol i.after.no{background:var(--down)}
  .cal{display:grid;gap:14px}
  .cal .t{display:flex;justify-content:space-between;gap:10px;font-size:14px;flex-wrap:wrap}
  .cal .b{height:10px;border-radius:5px;background:#a6b0c3;margin-top:4px;min-width:3px}
  .cal .b.h{background:var(--accent)}
  .legend{display:flex;gap:14px;font-size:13px;color:var(--muted);margin-top:10px}
  .legend i{display:inline-block;width:18px;height:8px;border-radius:4px;background:#a6b0c3;margin-right:6px}
  .legend i.h{background:var(--accent)}
  .versus{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;margin-top:14px}
  .versus div{background:#fff;border:1px solid #d3dae6;border-radius:12px;padding:12px}
  .versus b{display:block;font-size:26px;line-height:1.1;color:var(--ink);font-weight:700}
  .versus span{font-size:13px;color:var(--muted)}
  .post{border:1px solid #d3dae6;border-radius:14px;padding:14px;background:#fff;box-shadow:inset 0 2px 4px rgba(17,26,43,.06);margin-bottom:10px}
  .post p{margin:0 0 10px;color:var(--ink);overflow-wrap:anywhere}
  .post p:last-child{margin-bottom:0}
  .fig{background:var(--up-soft);border-bottom:2px solid var(--up);padding:0 3px;border-radius:3px 3px 0 0;white-space:nowrap}
  .acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
  .after{margin-top:26px}
  .next{list-style:none;margin:8px 0 0;padding:0;display:grid;gap:0 28px;grid-template-columns:minmax(0,1fr)}
  @media(min-width:720px){.next{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}
  .next li{display:grid;grid-template-columns:86px minmax(0,1fr);gap:10px;padding:9px 0;border-top:1px solid var(--line);font-size:15px}
  .next time{color:var(--muted);font-size:14px}
  .q{display:inline-grid;place-items:center;width:22px;height:22px;border-radius:50%;border:1px solid #c3cbd9;background:#fff;color:var(--muted);font-size:12px;font-weight:700;padding:0;vertical-align:1px;margin-left:4px;position:relative}
  .q::after{content:"";position:absolute;inset:-11px}
  .q[aria-expanded="true"]{background:var(--ink);color:#fff;border-color:var(--ink)}
  .pop{position:absolute;z-index:20;max-width:min(300px,calc(100vw - 24px));background:var(--ink);color:#fff;font-size:14px;line-height:1.45;padding:12px 14px;border-radius:12px;box-shadow:0 14px 30px -10px rgba(17,26,43,.5)}
  .pop b{display:block;margin-bottom:2px}
  .toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:30;background:var(--ink);color:#fff;padding:12px 18px;border-radius:12px;font-size:14px;max-width:calc(100vw - 32px)}
  .attr{font-size:13px;color:var(--muted);margin:28px 0 0}
  .trail{margin:8px 0 0;padding-left:1.4em;font-size:14px;color:var(--text)}
  .trail li{padding:2px 0}
  @media(max-width:760px){
    .box{padding:16px}
    .node .card{margin:0 3px;padding:8px 2px;text-align:center;border-radius:12px}
    .ico{margin:0 auto}
    .nm{font-size:12px;margin-top:6px}
    .nm .l{display:none} .nm .s{display:inline}
    .out,.st{display:none}
    .node:not(:last-child)::after{display:none}
    .node[aria-selected="true"]::before{bottom:-21px}
    .nav .btn{flex:1;justify-content:center}
    .nav .btn span.l{display:none}
  }
  @media (prefers-reduced-motion:reduce){.live i{animation:none}.node .card{transition:none}}
`;

// Runs in the reader's browser. No data is fetched: everything is already on the page.
export const SCRIPT = `
  var nodes = Array.prototype.slice.call(document.querySelectorAll(".node"));
  var panels = nodes.map(function (n) { return document.getElementById(n.getAttribute("aria-controls")); });
  var current = 0, timer = null, playing = false, STEP_MS = 7000;
  var play = document.getElementById("play"), playtext = document.getElementById("playtext"), playicon = document.getElementById("playicon");
  function show(i) {
    current = i;
    nodes.forEach(function (n, k) { n.setAttribute("aria-selected", String(k === i)); n.tabIndex = k === i ? 0 : -1; n.classList.remove("playing"); panels[k].hidden = k !== i; });
  }
  function tick() {
    var n = nodes[current]; void n.offsetWidth; n.classList.add("playing");
    timer = setTimeout(function () { if (current === nodes.length - 1) { stop("Replay the run"); return; } show(current + 1); tick(); }, STEP_MS);
  }
  function start() {
    playing = true; play.setAttribute("aria-pressed", "true"); playtext.textContent = "Playing · tap to pause";
    playicon.setAttribute("d", "M2 1h3.5v12H2zM8.5 1H12v12H8.5z");
    if (current === nodes.length - 1) show(0);
    tick();
  }
  function stop(label) {
    playing = false; clearTimeout(timer); nodes.forEach(function (n) { n.classList.remove("playing"); });
    play.setAttribute("aria-pressed", "false"); playtext.textContent = label || "Play the steps";
    playicon.setAttribute("d", "M3 1l10 6-10 6z");
  }
  play.onclick = function () { playing ? stop() : start(); };
  window.stopPlay = stop;
  nodes.forEach(function (n, i) {
    n.onclick = function () { stop(); show(i); };
    n.onkeydown = function (e) {
      var d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0; if (!d) return;
      var k = Math.max(0, Math.min(nodes.length - 1, i + d)); stop(); show(k); nodes[k].focus();
    };
  });
  document.querySelectorAll("[data-go]").forEach(function (b) {
    b.onclick = function () {
      stop(); show(Math.max(0, Math.min(nodes.length - 1, current + Number(b.dataset.go))));
      document.querySelector(".pipe").scrollIntoView({ behavior: "smooth", block: "nearest" });
    };
  });
  document.documentElement.style.setProperty("--dur", STEP_MS + "ms");
  // A saved copy of this page cannot know the time: the reader's clock says whether the last run is old.
  var liveEl = document.getElementById("live");
  if (liveEl && Date.now() - Date.parse(liveEl.dataset.finished) > 2 * 3600000) { liveEl.className = "live stale"; liveEl.lastChild.textContent = liveEl.dataset.stale; }
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) stop(); else start();
`;

// The help marks, the copy button and the creator's choices. Shared by both pages.
export const HELP_SCRIPT = `
  var HELP = {
    skill: ["How the score works", "Each forecast is a percentage. The score measures how far those percentages were from what happened, and compares that with a plain guess: guessing without looking at the pool. Four plain guesses are tried (always 50%; the usual rate for any pool; how often these forecasts came true; how often forecasts of the same speed came true; the last two are only known afterwards) and the agent is measured against whichever did best. Once the record is stamped on Solana, the score on top counts only forecasts that were on Solana before their outcome. Above zero is better than that, below zero is worse."],
    cal: ["How to read this", "If the agent says 36% many times, it should happen about 36% of the time. The closer the two bars, the more its numbers can be trusted."],
    pattern: ["Pattern", "A rule the agent found in past data, such as: a pool that just had a volume spike usually calms down soon."],
    retired: ["Retired", "The agent stops making forecasts with that pattern and says so in public. It does not delete the misses."]
  };
  var pop = null, opener = null;
  function closePop() { if (pop) { pop.remove(); pop = null; opener.setAttribute("aria-expanded", "false"); opener = null; } }
  document.addEventListener("click", function (e) {
    var q = e.target.closest(".q[data-help]");
    if (!q) { closePop(); return; }
    e.preventDefault(); e.stopPropagation();
    if (opener === q) { closePop(); return; }
    closePop(); if (window.stopPlay) window.stopPlay();
    var h = HELP[q.dataset.help];
    pop = document.createElement("div"); pop.className = "pop"; pop.setAttribute("role", "tooltip");
    var b = document.createElement("b"); b.textContent = h[0]; var s = document.createElement("span"); s.textContent = h[1];
    pop.appendChild(b); pop.appendChild(s); document.body.appendChild(pop);
    var r = q.getBoundingClientRect(), w = pop.offsetWidth;
    pop.style.left = Math.max(12, Math.min(r.left + r.width / 2 - w / 2, document.documentElement.clientWidth - w - 12)) + window.scrollX + "px";
    pop.style.top = r.bottom + 8 + window.scrollY + "px";
    opener = q; q.setAttribute("aria-expanded", "true");
  }, true);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closePop(); });

  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-proof]"); if (!b) return;
    if (window.stopPlay) window.stopPlay();
    var box = b.nextElementSibling; box.hidden = !box.hidden;
    b.setAttribute("aria-expanded", String(!box.hidden));
    b.textContent = b.textContent.replace(box.hidden ? "▴" : "▾", box.hidden ? "▾" : "▴");
  });
  var toast = null;
  function say(text) {
    if (toast) toast.remove();
    toast = document.createElement("div"); toast.className = "toast"; toast.setAttribute("role", "status"); toast.textContent = text;
    document.body.appendChild(toast); var mine = toast; setTimeout(function () { mine.remove(); }, 3200);
  }
  document.querySelectorAll("[data-copy]").forEach(function (b) {
    b.onclick = function () { navigator.clipboard.writeText(b.dataset.copy).then(function () { say("Copied."); }, function () { say("Could not copy. Select the text instead."); }); };
  });
  var editor = document.getElementById("editor"), editopen = document.getElementById("editopen");
  if (editor && editopen) {
    var msg = document.getElementById("editmsg"), area = document.getElementById("edittext");
    editopen.onclick = function () { if (window.stopPlay) window.stopPlay(); editor.hidden = false; area.focus(); };
    document.getElementById("editcancel").onclick = function () { editor.hidden = true; };
    editor.onsubmit = function (e) {
      e.preventDefault();
      fetch("/post", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: area.value }) })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, why: j.why }; }); })
        .then(function (r) { if (r.ok) { location.reload(); return; } msg.textContent = r.why || "Could not save."; msg.className = "small bad"; })
        .catch(function () { msg.textContent = "Could not save. Nothing was changed."; msg.className = "small bad"; });
    };
  }
  document.querySelectorAll("[data-decide]").forEach(function (b) {
    b.onclick = function () {
      fetch("/decision", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ choice: b.dataset.decide }) })
        .then(function (r) { if (!r.ok) throw new Error(); location.reload(); })
        .catch(function () { say("Could not save your choice. Nothing was posted."); });
    };
  });
`;

// ---------- reading what the agent saved ----------

export function latestRun(root: string): Run | null {
  const folder = join(root, "data", "runs");
  if (!existsSync(folder)) return null;
  const runs = readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as Run)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return runs.at(-1) ?? null;
}

/** The agent is started at five past every hour. */
export function nextHourlyRun(now: Date): Date {
  const next = new Date(now);
  next.setUTCMinutes(5, 0, 0);
  if (next <= now) next.setUTCHours(next.getUTCHours() + 1);
  return next;
}

export function buildPage(root: string, now = new Date(), extra: Pick<PageInput, "canDecide" | "decision" | "edit" | "links"> = {}): string | null {
  const run = latestRun(root);
  if (!run) return null;
  return renderPage({ run, ledger: readLedger(join(root, "data", "forecasts.json")), now, nextRunAt: nextHourlyRun(now), chain: readChain(join(root, "data", "chain.json")), stamps: readStamps(join(root, "data", "stamps.json")), ...extra });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const html = buildPage(root);
  if (!html) {
    console.log("No run saved yet. Run the agent first: npm run run");
  } else {
    const file = join(root, "data", "site", "index.html");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, html);
    console.log(`Page written -> ${file}`);
  }
}
