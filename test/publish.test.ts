// Publishing the pages: only the two read-only pages leave the computer, the
// branch keeps one commit, and nothing here touches the network.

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
  writeFileSync(join(root, ".env"), "SECRET=1");
  mkdirSync(join(root, "local"), { recursive: true });
  writeFileSync(join(root, "local", "wallet.json"), "[1,2,3]");
  return root;
}

function fakeGit(root: string, hasCommit: boolean) {
  const seen: string[] = [];
  const run: Git = (args, cwd) => {
    seen.push(args.join(" "));
    if (args[0] === "init") mkdirSync(join(cwd, ".git"), { recursive: true });
    if (args.join(" ") === "config user.name") return "Daily Move";
    if (args.join(" ") === "config user.email") return "1+daily-move@users.noreply.github.com";
    if (args.join(" ") === "remote get-url origin") return "https://daily-move@github.com/Daily-Move/daily-move.git";
    if (args[0] === "rev-parse" && !hasCommit) throw new Error("no commit yet");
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
  const { run, seen } = fakeGit(root, false);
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

test("publishing copies the two pages and nothing else, and keeps one commit on the branch", () => {
  const root = project();
  const first = fakeGit(root, false);
  setUp(root, first.run);
  const address = publish(root, new Date("2026-12-07T23:07:00Z"), first.run);
  assert.equal(address, "https://daily-move.github.io/daily-move/");
  assert.deepEqual(readdirSync(siteFolder(root)).sort(), [".git", ".nojekyll", "index.html", "record.html"]);
  assert.equal(existsSync(join(siteFolder(root), ".env")), false);
  assert.ok(first.seen.includes("commit -q -m The pages as of 2026-12-07 23:07 UTC"));
  assert.equal(first.seen.at(-2), `push -q --force origin ${BRANCH}`);

  const later = fakeGit(root, true);
  publish(root, new Date("2026-12-08T00:07:00Z"), later.run);
  assert.ok(later.seen.includes("commit -q --amend -m The pages as of 2026-12-08 00:07 UTC")); // replaced, not added
});
