// Both pages in one file, for places that can host a single page only.
// It is a snapshot: it says when it was taken and does not pretend to be live.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readDiary, readLedger } from "./ledger.ts";
import { latestRun, renderPage, type Links } from "./page.ts";
import { renderRecord } from "./record.ts";
import type { Run } from "./run.ts";
import type { DiaryEntry } from "./ledger.ts";
import type { Forecast } from "./patterns.ts";

const HASH_LINKS: Links = { run: "#run", record: "#record" };
const between = (html: string, open: string, close: string) => html.slice(html.indexOf(open) + open.length, html.lastIndexOf(close));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function renderSingle(run: Run, ledger: Forecast[], diary: DiaryEntry[], now: Date): string {
  // No next run is promised: a snapshot cannot know whether the agent is still running.
  const runPage = renderPage({ run, ledger, now, nextRunAt: null, links: HASH_LINKS });
  const recordPage = renderRecord({ ledger, diary, now, links: HASH_LINKS });
  // The help marks are already in the run page's script; a second copy would answer every tap twice.
  const recordScript = between(recordPage, "<script>", "</script>");
  const recordOnly = recordScript.slice(recordScript.indexOf("var chips = "));
  const taken = `${now.getUTCDate()} ${MONTHS[now.getUTCMonth()]} ${now.getUTCFullYear()}, ${now.toISOString().slice(11, 16)} UTC`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Daily Move</title>
<style>${between(recordPage, "<style>", "</style>")}
  .snapshot{background:var(--wait-soft);color:#4d3b00;font-size:14px;padding:9px 0}
</style>
</head>
<body>
<div class="snapshot"><div class="wrap"><b>Snapshot.</b> Taken ${taken}. This copy does not update by itself; the agent keeps running and its newer results are not here.</div></div>
<div id="view-run"><main class="wrap">${between(runPage, '<main class="wrap">', "</main>")}</main></div>
<div id="view-record" hidden><main class="wrap">${between(recordPage, '<main class="wrap">', "</main>")}</main></div>
<script>${between(runPage, "<script>", "</script>")}</script>
<script>${recordOnly}</script>
<script>
  function route() {
    var record = location.hash === "#record";
    document.getElementById("view-run").hidden = record;
    document.getElementById("view-record").hidden = !record;
    if (record && window.stopPlay) window.stopPlay();
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", route);
  route();
</script>
</body>
</html>
`;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const run = latestRun(root);
  if (!run) {
    console.log("No run saved yet. Run the agent first: npm run run");
  } else {
    const file = join(root, "data", "site", "single", "index.html");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, renderSingle(run, readLedger(join(root, "data", "forecasts.json")), readDiary(join(root, "data", "diary.json")), new Date()));
    console.log(`Single page written -> ${file}`);
  }
}
