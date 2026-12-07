// The second way to reach the model: Claude Code on this computer. The tests
// never start it; they stand in for the program and read what it was sent.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { askClaudeCode, askClaudeCodeFor, claudePath, investigateWithClaudeCode, type Exec } from "../src/claude-code.ts";
import { TOOLS } from "../src/investigate.ts";

const DRAFT = { move: "SKIP", finding: -1, why_today: "Nothing stands out.", posts: [], visual_title: "", visual_facts: [], visual_caption: "", measure: "", follow_up: "", revisit_signal: "A pool with real volume." };

function fake(answers: unknown[]) {
  const seen: { file: string; args: string[]; input: string; cwd: string; env: Record<string, string | undefined>; system: string }[] = [];
  const exec: Exec = async (file, args, input, options) => {
    const system = readFileSync(args[args.indexOf("--system-prompt-file") + 1], "utf8");
    seen.push({ file, args, input, cwd: options.cwd, env: options.env, system });
    const answer = answers[seen.length - 1];
    return typeof answer === "string" ? { code: 1, stdout: answer, stderr: "" } : { code: 0, stdout: JSON.stringify(answer), stderr: "" };
  };
  return { exec, seen };
}

test("the writer through Claude Code: no tools, no key, an empty folder, and the answer in the asked shape", async () => {
  const { exec, seen } = fake([{ result: "", structured_output: DRAFT }]);
  process.env.ANTHROPIC_API_KEY = "sk-ant-SHOULD-NOT-PASS";
  process.env.COINGECKO_API_KEY = "CG-SHOULD-NOT-PASS";
  try {
    const draft = await askClaudeCode({ path: "claude.exe", exec })("SYSTEM TEXT", "USER TEXT");
    assert.deepEqual(draft, DRAFT);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.COINGECKO_API_KEY;
  }
  const [sent] = seen;
  assert.equal(sent.input, "USER TEXT");
  assert.equal(sent.system, "SYSTEM TEXT");
  assert.equal(sent.args[0], "-p");
  assert.equal(sent.args[sent.args.indexOf("--tools") + 1], ""); // no tools at all
  assert.ok(sent.args.includes("--strict-mcp-config"));
  assert.equal(JSON.parse(sent.args[sent.args.indexOf("--json-schema") + 1]).required[0], "move");
  // With a key in the environment the call would be billed to the key; neither key reaches the program.
  assert.equal(sent.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(sent.env.COINGECKO_API_KEY, undefined);
  assert.ok(!JSON.stringify(sent.args).includes("SHOULD-NOT-PASS"));
  assert.equal(existsSync(sent.cwd), false); // the empty folder is removed afterwards
});

test("when Claude Code is not signed in or answers nonsense, the call fails plainly (and the agent falls back to a safe SKIP)", async () => {
  await assert.rejects(askClaudeCodeFor({ path: "claude.exe", exec: fake(["Not logged in · Please run /login"]).exec }, "s", "u", {}), /Claude Code did not answer \(exit 1\): Not logged in/);
  await assert.rejects(askClaudeCodeFor({ path: "claude.exe", exec: fake([{ result: "I would rather chat.", is_error: false }]).exec }, "s", "u", {}), /no answer in the shape asked for/);
  await assert.rejects(askClaudeCodeFor({ path: "claude.exe", exec: fake([{ result: "Usage limit reached", is_error: true }]).exec }, "s", "u", {}), /Claude Code failed: Usage limit reached/);
});

test("the closer look through Claude Code: one call per look, each told what the earlier ones returned, and it stops", async () => {
  const { exec, seen } = fake([
    { structured_output: { action: "look", tool: "hourly_volume", finding: 2, sentence: "" } },
    { structured_output: { action: "done", tool: "", finding: -1, sentence: "Finding 2 looks strongest." } },
  ]);
  const calls: [string, unknown][] = [];
  await investigateWithClaudeCode({ path: "claude.exe", exec })("INVESTIGATE", "FINDINGS", TOOLS, async (name, input) => {
    calls.push([name, input]);
    return "busiest hour share = 81 % (last 24 hours)";
  });
  assert.deepEqual(calls, [["hourly_volume", { finding: 2 }]]);
  assert.equal(seen.length, 2);
  assert.match(seen[0].system, /You cannot call tools directly/);
  assert.match(seen[0].system, /- token_holders: /);
  assert.equal(seen[0].input, "FINDINGS");
  assert.match(seen[1].input, /WHAT YOUR LOOKS RETURNED SO FAR\nhourly_volume on finding 2:\nbusiest hour share = 81 %/);

  // A model that never says "done" is stopped after the allowed number of looks.
  const endless = fake(Array.from({ length: 20 }, () => ({ structured_output: { action: "look", tool: "recent_trades", finding: 0, sentence: "" } })));
  await investigateWithClaudeCode({ path: "claude.exe", exec: endless.exec })("I", "F", TOOLS, async () => "x");
  assert.equal(endless.seen.length, 7);
});

test("Claude Code is found only where it really is", () => {
  assert.equal(claudePath({ USERPROFILE: "Z:\\nobody-here" }), null);
  assert.equal(claudePath({ DAILY_MOVE_CLAUDE: process.execPath }), process.execPath);
});
