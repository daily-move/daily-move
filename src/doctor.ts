// A readiness check: says plainly what works and what is missing, so that
// nothing fails silently. It never prints a key, only whether one is there.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkChain, readChain } from "./chain.ts";
import { claudePath } from "./claude-code.ts";
import { readStamps } from "./solana.ts";
import { readLedger, underCurrentRules } from "./ledger.ts";
import { latestRun } from "./page.ts";

export interface Check {
  name: string;
  ok: boolean;
  note: string;
}

/** The names set in a .env file, without their values. */
export function namesSetIn(file: string): Set<string> {
  const names = new Set<string>();
  if (!existsSync(file)) return names;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at < 1 || line.trimStart().startsWith("#")) continue;
    if (line.slice(at + 1).trim().length > 0) names.add(line.slice(0, at).trim());
  }
  return names;
}

export function checkUp(root: string, now = new Date(), env: Record<string, string | undefined> = process.env): Check[] {
  const has = (path: string) => existsSync(join(root, path));
  const set = namesSetIn(join(root, ".env"));
  const key = (name: string) => set.has(name) || Boolean(env[name]);
  const run = latestRun(root);
  const ledger = readLedger(join(root, "data", "forecasts.json"));
  const seal = checkChain(readChain(join(root, "data", "chain.json")), ledger);
  const hours = run ? (now.getTime() - Date.parse(run.finishedAt)) / 3600000 : Infinity;
  const current = underCurrentRules(ledger);
  const ignore = has(".gitignore") ? readFileSync(join(root, ".gitignore"), "utf8") : "";

  return [
    { name: "Node 24 or newer", ok: Number(process.versions.node.split(".")[0]) >= 24, note: `This is Node ${process.versions.node}.` },
    { name: "CoinGecko key", ok: key("COINGECKO_API_KEY"), note: key("COINGECKO_API_KEY") ? "Set." : "Missing: the agent falls back to the public data and watches far fewer pools." },
    {
      name: "A way to reach the writing model",
      ok: key("ANTHROPIC_API_KEY") || claudePath(env) !== null,
      note: key("ANTHROPIC_API_KEY") ? "API key set." : claudePath(env) ? "Claude Code is installed: the agent writes through it, on this computer only. It must be signed in." : "Missing: no API key and no Claude Code. The agent cannot write a post or look closer. It forecasts and checks, and says nothing else.",
    },
    {
      name: "The model wrote the last card",
      ok: run?.card.writtenBy === "model",
      note: !run ? "No run saved yet." : run.card.writtenBy === "model" ? "Yes." : "No: the last card is the safe fallback written by the code. The model has not produced one.",
    },
    { name: "Ran in the last two hours", ok: hours <= 2, note: run ? `Last run finished ${hours.toFixed(1)} hours ago.` : "No run saved yet." },
    { name: "Forecasts under the current rules", ok: current.length > 0, note: `${current.length} of ${ledger.length} forecasts.` },
    {
      name: "The record matches its seals",
      ok: seal.seals > 0 && seal.intact,
      note: seal.seals === 0 ? "Not sealed yet: the next run makes the first seal." : seal.intact ? `${seal.seals} seals, ${seal.covered} forecasts sealed.` : `Broken at the seal of ${seal.brokenAt}.`,
    },
    {
      name: "The record is stamped on Solana",
      ok: readStamps(join(root, "data", "stamps.json")).some((stamp) => stamp.hash === seal.head),
      note: !has("local/wallet.json") ? "No wallet: run npm run wallet, then send a little SOL to the address it shows." : readStamps(join(root, "data", "stamps.json")).length ? "Stamped." : "Wallet is there; no stamp yet. It needs SOL for the fee, and a run.",
    },
    { name: "Keys stay out of the repository", ok: /^\.env$/m.test(ignore), note: /^\.env$/m.test(ignore) ? ".env is ignored." : ".env is not in .gitignore." },
    { name: "Your own brief", ok: has("brief.json"), note: has("brief.json") ? "brief.json is there. Check it describes the real product and audience." : "Missing: copy brief.example.json to brief.json and fill it in." },
    { name: "README", ok: has("README.md"), note: has("README.md") ? "There." : "Missing." },
    { name: "Licence", ok: has("LICENSE"), note: has("LICENSE") ? "There." : "Missing." },
    { name: "Git repository", ok: has(".git"), note: has(".git") ? "There." : "Missing: run git init, then push to a public repository." },
  ];
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const checks = checkUp(join(dirname(fileURLToPath(import.meta.url)), ".."));
  for (const check of checks) console.log(`${check.ok ? "OK  " : "MISS"}  ${check.name}: ${check.note}`);
  const missing = checks.filter((check) => !check.ok).length;
  console.log(missing ? `\n${missing} of ${checks.length} still missing.` : "\nEverything is in place.");
  process.exitCode = missing ? 1 : 0;
}
