// One full run of the agent: collect -> find -> write -> check -> save for review.
// Nothing is ever posted from here. The card is saved with status "in_review".

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Brief, Card } from "./card.ts";
import { clientFromEnv, type Call, type Coingecko } from "./coingecko.ts";
import { collect, type Snapshot } from "./collect.ts";
import { find, reportFinding, type Finding } from "./find.ts";
import { readHistory } from "./history.ts";
import { investigate, investigateWithClaude, type Investigator } from "./investigate.ts";
import { keepDiary, liveRecord, pausedSpeeds, readDiary, readLedger, record, resolve, retiredKeys, score, underCurrentRules, writeDiary, writeLedger, type DiaryEntry, type Score } from "./ledger.ts";
import { forecastsFor, holding, learn, toBlocks, type Forecast, type Learned } from "./patterns.ts";
import { askClaude, userMessage, write, type Ask } from "./write.ts";
import { buildPage, judgedOf } from "./page.ts";
import { buildRecord } from "./record.ts";
import { extendChain, readChain, writeChain } from "./chain.ts";
import { readStamps, readWallet, rpcOver, stampRecord, writeStamps } from "./solana.ts";
import { askClaudeCode, askClaudeCodeFor, claudePath, investigateWithClaudeCode } from "./claude-code.ts";
import { isSetUp, publish } from "./publish.ts";
import { writeApi } from "./api.ts";
import { OPINION_SCHEMA, keepSay, modelHasSay, secondOpinions, type Opine } from "./second.ts";
import { agentAddress, buildPlay, collectPlays, readPlays, writePlays } from "./play.ts";

/** The counts behind the step lines, kept apart so the page does not have to read them out of sentences. */
export interface RunStats {
  pools: number;
  requests: number;
  contrasts: number;
  thin: number; // contrasts set aside because trading was too thin
  trusted: number; // patterns in use
  retired: number;
  cases: number; // past pool-days the patterns were learned from
  added: number; // forecasts new on the record in this run
}

export interface Run {
  startedAt: string;
  finishedAt: string;
  steps: string[]; // what the agent did, in order, in plain words
  calls: Call[]; // every data request, for tracing figures
  findings: number;
  card: Card;
  forecasts: Forecast[]; // every forecast made in this run, not only the one on the card
  settled: Forecast[]; // earlier forecasts whose outcome was checked in this run
  score: Score | null; // the agent's record so far
  diary: DiaryEntry[]; // what the agent changed its mind about in this run
  stats?: RunStats; // absent on runs saved before 6 Dec 2026, 17:00 UTC
}

/** What the agent remembers between runs. Without it the agent still works, it just has no past. */
export interface Memory {
  learned: Learned | null;
  ledger: Forecast[];
  diary?: DiaryEntry[];
}

export interface RunOptions {
  poolsWithHistory?: number; // how many pools get their daily history read, and so can get a forecast
  pages?: number; // pages of trending pools to read, 20 pools each
  investigator?: Investigator; // lets the model look closer before the card is written
  opine?: Opine; // lets the model state its own percentage on the forecasts it looked closer at; scored apart
  rules?: 1 | 2; // 2: the rules of 6 Dec 2026, 19:00 UTC (finished periods, cautious percentages). Default 1, as the first forecasts were made.
}

export async function runOnce(brief: Brief, client: Coingecko, ask: Ask, now = () => new Date(), memory: Memory | null = null, options: RunOptions | number = {}): Promise<Run> {
  const { poolsWithHistory = 5, pages = 1, investigator = undefined, opine = undefined, rules = 1 } = typeof options === "number" ? { poolsWithHistory: options } : options;
  // Under the current rules only forecasts made under them say how a pattern is doing.
  const judged = (ledger: Forecast[]) => (rules === 2 ? underCurrentRules(ledger) : ledger);
  const startedAt = now().toISOString();
  const steps: string[] = [];
  const stats: RunStats = { pools: 0, requests: 0, contrasts: 0, thin: 0, trusted: 0, retired: 0, cases: 0, added: 0 };

  // First, hold itself to account: check the forecasts whose day has come.
  let settled: Forecast[] = [];
  if (memory && memory.ledger.some((f) => f.status === "open")) {
    settled = await resolve(memory.ledger, client, now());
    const hits = settled.filter((f) => f.status === "hit").length;
    const misses = settled.filter((f) => f.status === "miss").length;
    steps.push(settled.length === 0 ? "Checked its open forecasts: none is due yet." : `Checked ${settled.length} earlier forecast(s): ${hits} came true, ${misses} did not.`);
  }

  const snapshot: Snapshot = await collect(client, poolsWithHistory, pages);
  steps.push(`Read the Solana market: SOL and ${snapshot.pools.length} trending pools (${snapshot.calls.length} requests).`);

  const contrasts: Finding[] = find(snapshot);
  const weak = contrasts.filter((f) => f.weak).length;
  Object.assign(stats, { pools: snapshot.pools.length, requests: snapshot.calls.length, contrasts: contrasts.length, thin: weak });
  steps.push(`Looked for contrasts: ${contrasts.length} found, ${weak} set aside as too thin.`);

  // The forecasts it has just settled become stories of their own: "I said this, here is what happened."
  const reports: Finding[] = memory
    ? settled
        // The post quotes the score under the current rules, so it tells of a forecast that counts toward it.
        .filter((forecast) => judgedOf(memory.ledger).judged.includes(forecast))
        .map((forecast) => reportFinding(forecast, score(judgedOf(memory.ledger).judged)))
        .filter((finding): finding is Finding => finding !== null)
        .sort((a, b) => b.strength - a.strength)
        .slice(0, 3)
    : [];
  const findings: Finding[] = [...reports, ...contrasts];

  // Then apply what it has learned: a forecast for every pool that matches a confirmed pattern.
  const forecasts: Forecast[] = [];
  const fresh = new Set<string>(); // the forecasts new on the record in this run: not sealed yet
  let diary: DiaryEntry[] = [];
  if (memory) {
    memory.diary ??= [];
    diary = keepDiary(memory.diary, memory.learned, judged(memory.ledger), snapshot.collectedAt.slice(0, 10));
    // Who decides the percentage: the model earns the say, and loses it, on its checked second opinions.
    const say = keepSay(memory.diary, memory.ledger, snapshot.collectedAt.slice(0, 10));
    if (say) diary.push(say);
    for (const entry of diary) steps.push(`Changed its mind: ${entry.text}`);
  }
  if (memory?.learned) {
    const retiredPatterns = retiredKeys(judged(memory.ledger));
    const retired = new Set([...retiredPatterns, ...pausedSpeeds(judged(memory.ledger), memory.diary ?? [])]);
    const live = rules === 2 ? liveRecord(memory.ledger) : undefined;
    for (const pool of snapshot.pools) {
      if (!pool.daily) continue;
      const made = forecastsFor({ address: pool.address, name: pool.name, createdAt: pool.createdAt, candles: pool.daily.candles, blocks: pool.hourly ? toBlocks(pool.hourly.candles) : undefined, hours: pool.hourly?.candles, holders: pool.holders?.days }, memory.learned, snapshot.collectedAt, retired, live);
      if (made.length === 0) continue;
      forecasts.push(...made);
      // The card carries the most confident of them.
      const best = [...made].sort((a, b) => b.probabilityPct - a.probabilityPct)[0];
      for (const finding of contrasts) if (finding.pool.address === pool.address) finding.forecast = best;
    }
    const trusted = holding(memory.learned).filter((h) => !retired.has(h.key)).length;
    const known = new Set(memory.ledger.map((f) => f.id));
    const added = record(memory.ledger, forecasts);
    for (const f of forecasts) if (!known.has(f.id)) fresh.add(f.id);
    Object.assign(stats, { trusted, retired: retiredPatterns.size, cases: memory.learned.cases, added });
    steps.push(`Applied what it has learned (${trusted} pattern(s) it trusts, ${retiredPatterns.size} retired, from ${memory.learned.cases} past pool-days): ${forecasts.length} forecast(s) today, ${added} new on the record.`);
  }

  // Before writing, the model may look closer at the pools it finds most promising.
  if (investigator && findings.some((finding) => !finding.weak)) {
    try {
      const looked = await investigate(findings, snapshot, client, userMessage(brief, findings, snapshot), investigator);
      steps.push(...looked.steps);
      if (looked.looks.length === 0) steps.push("Considered looking closer at a pool and decided it had enough.");
    } catch (error) {
      steps.push(`Could not look closer today (${(error as Error).message}); went on with what it had.`);
    }
  }

  // Then the model states its own percentage on the newest forecasts. Once it has earned the say, its number is the stated one on this run's forecasts.
  if (opine && memory) steps.push(...(await secondOpinions(findings, memory.ledger, snapshot, opine, now().toISOString(), { fresh, decides: modelHasSay(memory.diary ?? []) })));

  const written = await write(brief, findings, snapshot, ask);
  written.attempts.forEach((attempt, i) => {
    steps.push(
      attempt.problems.length === 0
        ? `Draft ${i + 1}: every figure matched the data.`
        : attempt.problems[0].startsWith("The model call failed")
          ? attempt.problems[0]
          : `Draft ${i + 1} rejected by the check: ${attempt.problems.join(" | ")}`,
    );
  });
  steps.push(written.note);
  steps.push(`Saved the card for review. Today's move: ${written.card.move}. Nothing was posted.`);

  return {
    startedAt,
    finishedAt: now().toISOString(),
    steps,
    calls: snapshot.calls,
    findings: findings.length,
    card: written.card,
    forecasts,
    settled,
    score: memory ? score(memory.ledger) : null,
    diary,
    stats: { ...stats, requests: snapshot.calls.length },
  };
}

export function readBrief(file: string): Brief {
  if (!existsSync(file)) {
    throw new Error(`No brief found at ${file}. Copy brief.example.json to brief.json and fill it in.`);
  }
  const brief = JSON.parse(readFileSync(file, "utf8")) as Brief;
  if (!brief.product?.trim() || !brief.audience?.trim()) {
    throw new Error("The brief needs a product and an audience, one sentence each.");
  }
  return brief;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const brief = readBrief(join(root, "brief.json"));
  const history = readHistory(join(root, "data", "history.json"));
  const ledgerFile = join(root, "data", "forecasts.json");
  const diaryFile = join(root, "data", "diary.json");
  const memory: Memory = { learned: history ? learn(history.pools, history.collectedAt) : null, ledger: readLedger(ledgerFile), diary: readDiary(diaryFile) };
  // Said once, in the agent's own diary: its rules were changed by people after an independent review.
  const RULES_ENTRY: DiaryEntry = {
    date: new Date().toISOString().slice(0, 10),
    kind: "changed",
    key: "rules/2",
    text: "Its rules were changed by its makers after an independent review found the first forecasts worse than a plain guess. It now judges only finished hours and days, starts every learned rate halfway back to the plain rate, moves it with each live result, makes one forecast per pool and speed, and stays silent when it has nothing to add to the plain rate. Every pattern starts a fresh live record; the first forecasts stay on the record as they were.",
  };
  const rulesAreNew = !(memory.diary ?? []).some((entry) => entry.key === RULES_ENTRY.key);
  if (rulesAreNew) (memory.diary ??= []).push(RULES_ENTRY);
  const client = clientFromEnv();
  // With a key the agent can watch far more pools; without one the public fallback allows about 20.
  const wide = client.plan !== "none";
  // Said at the start, so nobody watches a silent screen wondering whether it hung.
  console.log(wide ? "Running. This takes two to three minutes; the steps are printed at the end." : "Running without a CoinGecko key: public data, one request every 2.5 seconds. This takes several minutes; the steps are printed at the end.");
  if (!history) console.log("No history learned yet (npm run history): this run reads the market and writes a card, but makes no forecasts.");
  // Two ways to reach the model: an API key, or Claude Code signed in on this computer. The key wins when both are there.
  const claude = process.env.ANTHROPIC_API_KEY ? null : claudePath();
  const run = await runOnce(brief, client, claude ? askClaudeCode({ path: claude }) : askClaude(), () => new Date(), memory, {
    poolsWithHistory: Number(process.env.DAILY_MOVE_POOLS_WITH_HISTORY ?? (wide ? 100 : 20)),
    pages: Number(process.env.DAILY_MOVE_PAGES ?? (wide ? 5 : 1)),
    investigator: claude ? investigateWithClaudeCode({ path: claude }) : investigateWithClaude(),
    // Through Claude Code only: the API-key route has not been tried with this question.
    opine: claude ? (system, user) => askClaudeCodeFor({ path: claude }, system, user, OPINION_SCHEMA) : undefined,
    rules: 2,
  });
  if (rulesAreNew) {
    // Patterns dropped in this run were dropped by the stricter rules, not by new history: say so.
    const was = "after reading more history: it no longer beats the plain rate on both halves of the pools";
    const is = "under the stricter rules: it does not beat the plain rate by enough on the later half of the history, or in the most recent week";
    for (const entry of [...run.diary, ...(memory.diary ?? [])]) if (entry.kind === "dropped" && entry.date === RULES_ENTRY.date) entry.text = entry.text.replace(was, is);
    run.steps = run.steps.map((step) => step.replace(was, is));
    run.diary.unshift(RULES_ENTRY);
    run.steps.splice(Math.max(0, run.steps.findIndex((step) => step.startsWith("Applied what it has learned"))), 0, `Changed its mind: ${RULES_ENTRY.text}`);
  }
  writeLedger(ledgerFile, memory.ledger);
  // Seal what this run added to the record.
  const chainFile = join(root, "data", "chain.json");
  const chain = readChain(chainFile);
  if (extendChain(chain, memory.ledger, new Date().toISOString())) writeChain(chainFile, chain);
  // Stamp the newest fingerprint on Solana, when the agent has a wallet. A failed stamp never stops a run.
  const wallet = readWallet(join(root, "local", "wallet.json"));
  const head = chain.at(-1);
  if (wallet && head) {
    const stampsFile = join(root, "data", "stamps.json");
    const stamps = readStamps(stampsFile);
    try {
      const stamp = await stampRecord(stamps, head, wallet, rpcOver(), new Date().toISOString());
      if (stamp) {
        writeStamps(stampsFile, stamps);
        run.steps.push(`Stamped the record on Solana: ${head.upTo} forecasts, transaction ${stamp.signature}.`);
      }
    } catch (error) {
      run.steps.push(`Could not stamp the record on Solana this hour (${(error as Error).message}).`);
    }
  }
  // The game: read the players' forecasts that reached Solana since the last run. A failure here never stops a run.
  const agent = agentAddress(root);
  if (agent) {
    const playsFile = join(root, "data", "plays.json");
    const plays = readPlays(playsFile);
    try {
      const kept = await collectPlays(plays, agent, memory.ledger, rpcOver());
      writePlays(playsFile, plays);
      if (kept) run.steps.push(`Read ${kept} new forecast(s) from players on Solana.`);
    } catch (error) {
      run.steps.push(`Could not read the players' forecasts from Solana this hour (${(error as Error).message}).`);
    }
  }
  writeDiary(diaryFile, memory.diary ?? []);
  // One file per hour: the agent may run many times a day, and each run is kept.
  const file = join(root, "data", "runs", `${run.startedAt.slice(0, 13)}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(run, null, 2));
  // Both pages are rebuilt after every run, from what was just saved.
  const page = buildPage(root);
  if (page) {
    mkdirSync(join(root, "data", "site"), { recursive: true });
    writeFileSync(join(root, "data", "site", "index.html"), page);
    writeFileSync(join(root, "data", "site", "record.html"), buildRecord(root));
    writeFileSync(join(root, "data", "site", "play.html"), buildPlay(root));
    writeApi(join(root, "data", "site"), readLedger(ledgerFile), new Date(), readChain(chainFile), readStamps(join(root, "data", "stamps.json")));
    // Once the public pages are set up (npm run publish), every run refreshes them. A failure here never stops a run.
    if (isSetUp(root)) {
      try {
        console.log(`Public pages refreshed -> ${publish(root, new Date())}`);
      } catch (error) {
        console.log(`Could not refresh the public pages this hour (${(error as Error).message.split("\n")[0]}).`);
      }
    }
  }

  for (const step of run.steps) console.log(`- ${step}`);
  console.log(`\nTODAY'S MOVE: ${run.card.move}${run.card.subject ? ` (${run.card.subject})` : ""}`);
  console.log(`Why today: ${run.card.whyToday}`);
  for (const e of run.card.evidence) console.log(`  evidence: ${e.text} [${e.date}] ${e.source}`);
  run.card.posts.forEach((post, i) => console.log(`\nPost ${i + 1}:\n${post}`));
  if (run.card.revisitSignal) console.log(`Revisit when: ${run.card.revisitSignal}`);
  for (const f of run.forecasts) console.log(`  forecast: ${f.pool.name} — ${f.statement} (${f.hits} of ${f.cases} past cases; plain rate ${f.basePct}%)`);
  if (run.score) console.log(`Record so far: ${run.score.made} forecasts, ${run.score.settled} checked, ${run.score.hits} came true, ${run.score.open} open.`);
  console.log(`\nSaved for review -> ${file}`);
}
