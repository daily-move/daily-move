// Publishing the two pages where anyone can open them: the gh-pages branch of
// the project's own repository, which GitHub serves as a website.
//
// Only the pages go there. They are the read-only pages the agent already
// writes after every run: no buttons that decide anything, no key, no wallet.
// With them goes the record itself (every forecast, the seals, the stamps), so
// anyone can recompute the score. Each hour is a new commit: the branch's
// history shows what the pages said and when.
//
// `npm run publish` sets it up the first time and publishes. After that every
// run publishes by itself, and a failure to publish never stops a run.

import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PAGES = ["index.html", "record.html"];
export const OPTIONAL_PAGES = ["play.html"]; // the game; published when it has been built
export const RECORD_FILES = ["forecasts.json", "chain.json", "stamps.json", "diary.json", "plays.json"]; // from data/; nothing else is ever copied
export const BRANCH = "gh-pages";

export type Git = (args: string[], cwd: string) => string;

const git: Git = (args, cwd) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 90_000,
    stdio: ["ignore", "pipe", "pipe"],
    // Never stop to ask for a password: an hourly run has nobody to answer.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  }).trim();

export const siteFolder = (root: string) => join(root, "local", "site");
export const isSetUp = (root: string) => existsSync(join(siteFolder(root), ".git"));

/** The address GitHub serves the pages at, worked out from the repository's own address. */
export function publicAddress(remote: string): string | null {
  const found = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote);
  return found ? `https://${found[1].toLowerCase()}.github.io/${found[2]}/` : null;
}

/** First time only: a small repository of its own for the pages, pointing at the same place as the code. */
export function setUp(root: string, run: Git = git): void {
  const folder = siteFolder(root);
  if (isSetUp(root)) return;
  mkdirSync(folder, { recursive: true });
  run(["init", "-q", "-b", BRANCH], folder);
  run(["config", "user.name", run(["config", "user.name"], root)], folder);
  run(["config", "user.email", run(["config", "user.email"], root)], folder);
  run(["remote", "add", "origin", run(["remote", "get-url", "origin"], root)], folder);
}

/** Copies the two pages and the record, and adds one commit to the branch. Returns the public address. */
export function publish(root: string, at: Date, run: Git = git): string | null {
  const folder = siteFolder(root);
  for (const page of PAGES) copyFileSync(join(root, "data", "site", page), join(folder, page));
  for (const page of OPTIONAL_PAGES) if (existsSync(join(root, "data", "site", page))) copyFileSync(join(root, "data", "site", page), join(folder, page));
  for (const file of RECORD_FILES) if (existsSync(join(root, "data", file))) copyFileSync(join(root, "data", file), join(folder, file));
  if (existsSync(join(root, "data", "site", "api"))) cpSync(join(root, "data", "site", "api"), join(folder, "api"), { recursive: true }); // the public API files
  writeFileSync(join(folder, ".nojekyll"), ""); // serve the files as they are
  run(["add", "-A"], folder);
  if (run(["status", "--porcelain"], folder) !== "") run(["commit", "-q", "-m", `The pages as of ${at.toISOString().slice(0, 16).replace("T", " ")} UTC`], folder);
  run(["push", "-q", "origin", BRANCH], folder);
  return publicAddress(run(["remote", "get-url", "origin"], folder));
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  if (!existsSync(join(root, "data", "site", "index.html"))) {
    console.log("No page yet. Run the agent first: npm run run");
  } else {
    setUp(root);
    const address = publish(root, new Date());
    console.log(`Published. ${address ? `Public address: ${address}` : ""}`);
  }
}
