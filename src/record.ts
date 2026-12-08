// The public record: every forecast the agent has made, whether it came true,
// how honest its percentages were, and what it changed its mind about.
// Nothing here can be decided or edited: it is a page to read.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkChain, readChain, type Seal } from "./chain.ts";
import { explorerLink, readStamps, type Stamp } from "./solana.ts";
import { secondBlock } from "./second.ts";
import { doubtBlock, lateLine, stampedBlock } from "./doubt.ts";
import { provenBeforeOutcome } from "./ledger.ts";
import { PROVEN_BASIS, widerLine } from "./page.ts";
import { calibration, dueAt, pausedSpeeds, readDiary, readLedger, score, standings, type DiaryEntry } from "./ledger.ts";
import { CSS, FILE_LINKS, HELP_SCRIPT, calibrationBars, clock, count, dayOf, esc, help, money, earlierLine, judgedOf, meter, pagesNav, plural, poolLink, proofBlock, rivalBlock, standingRow, TERMS_LINE, tip, verdictOf, type Links } from "./page.ts";
import { RULES, baseLabelOf, type Forecast } from "./patterns.ts";

export interface RecordInput {
  ledger: Forecast[];
  diary: DiaryEntry[];
  now: Date;
  links?: Links;
  chain?: Seal[];
  stamps?: Stamp[];
}

export const ROWS_SHOWN = 200; // per kind; the counts above the list are always of everything

const stamp = (iso: string) => `${dayOf(new Date(iso))}, ${clock(new Date(iso))}`;

function row(f: Forecast): string {
  const tag = f.status === "hit" ? '<span class="tag hit">✓ Happened</span>' : f.status === "miss" ? '<span class="tag nope">– Did not happen</span>' : '<span class="tag open">◷ Open</span>';
  const decided = f.status === "hit" || f.status === "miss";
  const before = f.dayVolumeUsd ?? 0;
  const after = f.checkVolumeUsd ?? 0;
  const top = Math.max(before, after, 1);
  const bars = decided
    ? `<div class="vol"><span>Before</span><i style="width:${Math.max(2, (before / top) * 100).toFixed(0)}%"></i><span class="num">${money(before)}</span><span>After</span><i class="after" style="width:${Math.max(2, (after / top) * 100).toFixed(0)}%"></i><span class="num">${money(after)}</span></div>`
    : "";
  return `<li data-s="${esc(f.status)}"><div class="hd"><b>${poolLink(f.pool)}</b>${tag}</div>
      <div class="s">Said: ${esc(f.statement)}${f.rules === RULES ? "" : ' <span class="tag open">first rules</span>'}</div>
      <div class="s">Based on ${count(f.hits)} of ${count(f.cases)} past cases; for ${esc(baseLabelOf(f))}: ${f.basePct}%. Written down ${stamp(f.madeAt)}${decided && f.resolvedAt ? `, checked ${stamp(f.resolvedAt)}` : `, due ${stamp(new Date(dueAt(f)).toISOString())}`}.</div>${f.second ? `<div class="s">${f.statsPct !== undefined ? `The model decided this percentage after a closer look; the statistics said <b class="num">${f.statsPct}%</b>.` : `The model, after a closer look, said <b class="num">${f.second.pct}%</b>.`} ${esc(f.second.reason)}</div>` : ""}${bars}${proofBlock(f)}</li>`;
}

/** The fingerprints written to Solana: there the agent cannot change them. Only stamps that match a seal are shown as proof. */
export function stampBlock(chain: Seal[], stamps: Stamp[]): string {
  const sealed = new Set(chain.map((seal) => seal.hash));
  const good = stamps.filter((stamp) => sealed.has(stamp.hash));
  if (good.length === 0) return '<p class="small"><span class="tag open">Not on Solana yet</span> The fingerprint has not been written to the chain yet. The agent writes it at the end of a run, once its wallet holds the fee.</p>';
  const last = good.at(-1) as Stamp;
  const isHead = last.hash === chain.at(-1)?.hash;
  return `<p><span class="tag hit">✓ Stamped on Solana</span> The agent has written ${plural(good.length, "fingerprint")} of this record into Solana, where it cannot change them. The latest, on ${stamp(last.at)}, covers the first ${count(last.upTo)} forecasts${isHead ? "" : "; the newest run is not stamped yet"}.</p>
        <p class="small"><a class="btn sm" href="${esc(explorerLink(last.signature))}" target="_blank" rel="noopener noreferrer">See the transaction on Solana ↗</a></p>
        <p class="small">To check it yourself: the memo of that transaction must read <code>daily-move record ${count(last.upTo).replace(/,/g, "")} ${esc(last.hash)}</code>, signed by <code>${esc(last.address)}</code>.</p>`;
}

const RECORD_AT = "https://daily-move.github.io/daily-move/";

export function renderRecord(input: RecordInput): string {
  const { ledger, diary, now } = input;
  const { judged, earlier } = judgedOf(ledger);
  const total = score(judged);
  const proven = input.stamps?.length ? score(provenBeforeOutcome(ledger, input.chain ?? [], input.stamps)) : null;
  const head = proven ?? total;
  const all = score(ledger);
  const live = standings(judged).filter((s) => s.settled > 0);
  const seal = checkChain(input.chain ?? [], ledger);
  const retired = live.filter((s) => s.retired).length;
  const voided = ledger.filter((f) => f.status === "void").length;

  const newest = (a: Forecast, b: Forecast) => (b.resolvedAt ?? "").localeCompare(a.resolvedAt ?? "") || b.probabilityPct - a.probabilityPct;
  const hits = ledger.filter((f) => f.status === "hit").sort(newest);
  const misses = ledger.filter((f) => f.status === "miss").sort(newest);
  const open = ledger.filter((f) => f.status === "open").sort((a, b) => dueAt(a) - dueAt(b));
  const shown = [...hits.slice(0, ROWS_SHOWN), ...misses.slice(0, ROWS_SHOWN), ...open.slice(0, ROWS_SHOWN)];
  const cut = [hits, misses, open].some((list) => list.length > ROWS_SHOWN);

  const verdict = `${verdictOf(head)}${proven ? ` ${widerLine(total)}` : ""}${earlier.length ? ` ${earlierLine(score(earlier))}` : ""}`;

  const aboutModel = (entry: DiaryEntry) => entry.key.startsWith("model:");
  const changes = diary.filter((entry) => entry.kind !== "adopted" || aboutModel(entry)).reverse();
  const adopted = diary.filter((entry) => entry.kind === "adopted" && !aboutModel(entry)).reverse();
  const diaryRow = (entry: DiaryEntry) =>
    `<li><time class="num">${dayOf(new Date(`${entry.date}T00:00:00Z`))}</time><span>${entry.kind === "adopted" ? "" : '<span class="tag miss">✕</span> '}${esc(entry.text)}</span></li>`;
  const bars = calibrationBars(calibration(judged, 20));

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Daily Move: the full record</title>
<style>${CSS}${RECORD_CSS}</style>
</head>
<body>
<main class="wrap">
  <div class="top">
    <span class="brand">Daily Move</span>
    ${pagesNav(input.links ?? FILE_LINKS, "record")}
    <span class="live" style="animation:none">As of ${dayOf(now)}, ${clock(now)}</span>
  </div>

  <section class="box answer">
    ${meter(head, proven ? PROVEN_BASIS : undefined)}
    <div>
      <h1>Every forecast the agent has made, with the misses left in.</h1>
      <p>${verdict}</p>
      <div class="facts">
        <span class="fact"><b class="num">${count(all.made)}</b> forecasts made</span>
        <span class="fact"><b class="num">${count(all.settled)}</b> checked in all</span>
        <span class="fact"><b class="num">${count(all.open)}</b> still open</span>
        <span class="fact"><b class="num">${count(retired)}</b> ${retired === 1 ? "pattern" : "patterns"} dropped</span>
      </div>
    </div>
  </section>

  ${bars ? `<section class="part"><div class="box">${bars.replace("<h3>", '<h2 class="h">').replace("</h3>", "</h2>")}${tip("Each forecast is written down once, before the outcome is known. Its words and its percentage are never changed; the outcome and its proof are added when it is checked.")}</div></section>` : ""}

  ${rivalBlock(total) ? `<section class="part"><div class="box">${rivalBlock(total)}</div></section>` : ""}

  ${doubtBlock(judged) ? `<section class="part"><div class="box">${doubtBlock(judged, pausedSpeeds(judged, diary))}</div></section>` : ""}

  ${secondBlock(ledger, diary) ? `<section class="part"><div class="box">${secondBlock(ledger, diary)}</div></section>` : ""}

  ${
    live.length
      ? `<section class="part"><h2 class="h">How each pattern${help("pattern", "What is a pattern?")} is doing live</h2><ul class="res grid">${live.map(standingRow).join("")}</ul>${tip("A pattern is retired when its live results fall clearly below what the agent stated. Retired patterns make no more forecasts.")}</section>`
      : ""
  }

  ${
    diary.length
      ? `<section class="part"><h2 class="h">What it changed its mind about</h2>
    ${changes.length ? `<ul class="diary">${changes.map(diaryRow).join("")}</ul>` : `<p class="small">It has not dropped a pattern yet.</p>`}
    ${adopted.length ? `<button class="btn more" id="adoptedopen" aria-expanded="false" aria-controls="adopted">Show the ${plural(adopted.length, "pattern")} it started trusting ▾</button><ul class="diary" id="adopted" hidden>${adopted.map(diaryRow).join("")}</ul>` : ""}
  </section>`
      : ""
  }

  <section class="part"><h2 class="h">Has the record been changed?</h2><div class="box seal">${
    seal.seals === 0
      ? "<p>The record is not sealed yet. The first seal is made on the agent's next run.</p>"
      : `<p><span class="tag ${seal.intact ? "hit" : "miss"}">${seal.intact ? "✓ Seals match" : "✕ Seals do not match"}</span> ${
          seal.intact
            ? `Every run seals the forecasts it adds with a fingerprint that depends on all the earlier ones. When this page was built, all ${plural(seal.seals, "seal")} were recomputed from the record and matched (${plural(seal.covered, "forecast")} sealed${seal.unsealed ? `, ${count(seal.unsealed)} waiting for the next run` : ""}${seal.waiting ? `; ${plural(seal.waiting, "second opinion")} given after ${seal.waiting === 1 ? "its forecast was" : "their forecasts were"} sealed ${seal.waiting === 1 ? "waits" : "wait"} for the next run's seal` : ""}).`
            : `A forecast sealed on or before ${stamp(seal.brokenAt as string)} no longer matches its seal. Something in the record was changed.`
        }</p>
        <p class="small">Latest fingerprint: <code>${esc(seal.head)}</code></p>
        ${stampBlock(input.chain ?? [], input.stamps ?? [])}
        ${stampedBlock(ledger, input.chain ?? [], input.stamps ?? [])}
        ${lateLine(ledger)}
        <p class="small">Sealing began on ${stamp(seal.since as string)}; the forecasts made before that were sealed together then. ${(input.stamps ?? []).length ? "" : "The fingerprint is not yet published anywhere outside this agent's own computer, so this shows the record is consistent, not that nobody could have rewritten all of it. "}Forecasts written down before 13:00 UTC on 6 Dec have no saved run file.</p>`
  }</div></section>

  <section class="part">
    <h2 class="h">Every forecast</h2>
    <div class="filters" role="group" aria-label="Which forecasts to show">
      <button class="chip" data-f="hit,miss" aria-pressed="true">Checked <b class="num">${count(hits.length + misses.length)}</b></button>
      <button class="chip" data-f="hit" aria-pressed="false">Happened <b class="num">${count(hits.length)}</b></button>
      <button class="chip" data-f="miss" aria-pressed="false">Did not happen <b class="num">${count(misses.length)}</b></button>
      <button class="chip" data-f="open" aria-pressed="false">Open <b class="num">${count(open.length)}</b></button>
    </div>
    ${cut ? `<p class="small">Showing the latest ${count(ROWS_SHOWN)} of each kind. The counts above are of all of them.</p>` : ""}
    <p class="small">The whole record, to recompute the score yourself: <a href="${RECORD_AT}forecasts.json" rel="noopener">every forecast</a> · <a href="${RECORD_AT}chain.json" rel="noopener">the seals</a> · <a href="https://github.com/daily-move/daily-move/commits/gh-pages" rel="noopener">what these pages said, hour by hour</a>. For programs: <a href="${RECORD_AT}api/v1/open.json" rel="noopener">open forecasts</a> · <a href="${RECORD_AT}api/v1/score.json" rel="noopener">the score</a> · <a href="${RECORD_AT}api/v1/feed.xml" rel="noopener">a feed of checked forecasts</a>.</p>
    ${voided ? `<p class="small">${plural(voided, "forecast")} could not be checked because the pool had no data for the hour or day it was made in. ${voided === 1 ? "It counts" : "They count"} neither way.</p>` : ""}
    <ul class="res grid" id="rows">${shown.map(row).join("")}</ul>
    <p class="small" id="empty" hidden>Nothing of this kind yet.</p>
    ${tip("Forecasts are about trading volume. They are not advice to buy or sell. Each pool name opens its page on GeckoTerminal.")}
  </section>

  <p class="attr">Data powered by <a href="https://www.coingecko.com/en/api">Coingecko API</a> · On-chain data provided by <a href="https://www.geckoterminal.com">GeckoTerminal</a></p>
  ${TERMS_LINE}
</main>
<script>${HELP_SCRIPT}${RECORD_SCRIPT}</script>
</body>
</html>
`;
}

const RECORD_CSS = `
  .part{margin-top:30px}
  .seal p{margin:0 0 8px}
  ul.plain{margin:0;padding-left:18px}
  ul.plain li{margin:2px 0}
  .seal p:last-child{margin-bottom:0}
  .seal code{font:12px/1.5 ui-monospace,"Cascadia Mono",Consolas,monospace;overflow-wrap:anywhere;color:var(--ink)}
  .h{font-size:18px;margin:0 0 12px}
  .res.grid{grid-template-columns:minmax(0,1fr)}
  @media(min-width:820px){.res.grid{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}
  .tag.open{background:#eef1f6;color:var(--muted)}
  .diary{list-style:none;margin:0;padding:0}
  .diary li{display:grid;grid-template-columns:64px minmax(0,1fr);gap:10px;padding:10px 0;border-top:1px solid var(--line);font-size:15px}
  .diary li:first-child{border-top:0}
  .diary time{color:var(--muted);font-size:14px}
  .more{margin-top:12px}
  .filters{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}
  .chip{display:inline-flex;align-items:center;gap:8px;border:1.5px solid #cfd7e4;background:#fff;border-radius:999px;padding:7px 14px;min-height:44px;font-size:14px;font-weight:600;color:var(--ink);box-shadow:0 2px 0 #c9d1de}
  .chip b{font-weight:700;color:var(--muted)}
  .chip[aria-pressed="true"]{border-color:var(--accent);background:var(--accent-soft);box-shadow:0 2px 0 var(--accent-dark)}
  .chip[aria-pressed="true"] b{color:var(--accent)}
`;

const RECORD_SCRIPT = `
  var chips = Array.prototype.slice.call(document.querySelectorAll(".chip")), rows = Array.prototype.slice.call(document.querySelectorAll("#rows li"));
  function filter(chip) {
    var want = chip.dataset.f.split(","), any = false;
    chips.forEach(function (c) { c.setAttribute("aria-pressed", String(c === chip)); });
    rows.forEach(function (r) { var on = want.indexOf(r.dataset.s) >= 0; r.hidden = !on; any = any || on; });
    document.getElementById("empty").hidden = any;
  }
  chips.forEach(function (c) { c.onclick = function () { filter(c); }; });
  if (chips.length) filter(chips[0]);
  var more = document.getElementById("adoptedopen");
  if (more) more.onclick = function () { var list = document.getElementById("adopted"); list.hidden = !list.hidden; more.setAttribute("aria-expanded", String(!list.hidden)); };
`;

export function buildRecord(root: string, now = new Date(), links?: Links): string {
  return renderRecord({ ledger: readLedger(join(root, "data", "forecasts.json")), diary: readDiary(join(root, "data", "diary.json")), now, links, chain: readChain(join(root, "data", "chain.json")), stamps: readStamps(join(root, "data", "stamps.json")) });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const file = join(root, "data", "site", "record.html");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, buildRecord(root));
  console.log(`Record written -> ${file}`);
}
