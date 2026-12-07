// Publishing the pages: only the read-only pages and the record leave the
// computer, each hour adds a commit, and nothing here touches the network.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BRANCH, PAGES, isSetUp, publicAddress, publish, setUp, siteFolder, type Git } from "../src/publish.ts";

function project() {
  const root = mkdtempSync(join(tmpdir(), "daily-move-publish-"));
  mkdirSync(join(root, "data", "site"), { recursive: true });
  for (const page of PAGES) writeFileSync(join(root, "data", "site", page), `<p>${page}</p>`);
  writeFileSync(join(root, "data", "forecasts.json"), "[]");
  writeFileSync(join(root, "data", "chain.json"), "[]");
  writeFileSync(join(root, "data", "agent.log"), "private log"); // in data/, but never published
  writeFileSync(join(root, ".env"), "SECRET=1");
  mkdirSync(join(root, "local"), { recursive: true });
  writeFileSync(join(root, "local", "wallet.json"), "[1,2,3]");
  return root;
}

function fakeGit(changed: boolean) {
  const seen: string[] = [];
  const run: Git = (args, cwd) => {
    seen.push(args.join(" "));
    if (args[0] === "init") mkdirSync(join(cwd, ".git"), { recursive: true });
    if (args.join(" ") === "config user.name") return "Daily Move";
    if (args.join(" ") === "config user.email") return "1+daily-move@users.noreply.github.com";
    if (args.join(" ") === "remote get-url origin") return "https://daily-move@github.com/Daily-Move/daily-move.git";
    if (args.join(" ") === "status --porcelain") return changed ? "M index.html" : "";
    return "";
  };
  return { run, seen };
}

test("the public address comes from the repository's own address", () => {
  assert.equal(publicAddress("https://daily-move@github.com/Daily-Move/daily-move.git"), "https://daily-move.github.io/daily-move/");
  assert.equal(publicAddress("git@github.com:someone/thing.git"), "https://someone.github.io/thing/");
  assert.equal(publicAddress("https://example.com/x/y.git"), null);
});

test("setting up makes a repository for the pages only, under the project's own name", () => {
  const root = project();
  const { run, seen } = fakeGit(true);
  assert.equal(isSetUp(root), false);
  setUp(root, run);
  assert.equal(isSetUp(root), true);
  assert.ok(seen.includes(`init -q -b ${BRANCH}`));
  assert.ok(seen.includes("config user.name Daily Move"));
  assert.ok(seen.includes("remote add origin https://daily-move@github.com/Daily-Move/daily-move.git"));
  const before = seen.length;
  setUp(root, run); // a second time changes nothing
  assert.equal(seen.length, before);
});

test("publishing copies the pages and the record, nothing private, and adds a commit each hour", () => {
  const root = project();
  const first = fakeGit(true);
  setUp(root, first.run);
  const address = publish(root, new Date("2026-12-07T23:07:00Z"), first.run);
  assert.equal(address, "https://daily-move.github.io/daily-move/");
  // stamps.json and diary.json do not exist in this project yet: they are simply left out.
  assert.deepEqual(readdirSync(siteFolder(root)).sort(), [".git", ".nojekyll", "chain.json", "forecasts.json", "index.html", "record.html"]);
  for (const secret of [".env", "wallet.json", "agent.log"]) assert.equal(existsSync(join(siteFolder(root), secret)), false);
  assert.ok(first.seen.includes("commit -q -m The pages as of 2026-12-07 23:07 UTC"));
  assert.ok(first.seen.includes(`push -q origin ${BRANCH}`));
  // History is kept: nothing is amended and nothing is forced.
  assert.ok(!first.seen.some((command) => /--amend|--force/.test(command)));

  // Nothing changed since the last hour: no empty commit.
  const same = fakeGit(false);
  publish(root, new Date("2026-12-08T00:07:00Z"), same.run);
  assert.ok(!same.seen.some((command) => command.startsWith("commit")));
});
