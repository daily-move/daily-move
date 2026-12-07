// A second way to reach the model: through Claude Code on this computer,
// signed in with a Claude subscription, instead of an API key.
//
// The model gets no tools here. It only reads the text it is given and returns
// JSON in a fixed shape; everything it writes still goes through the same checks.
// This route works only where Claude Code is installed and signed in, so a
// server needs the API key route instead.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRAFT_SCHEMA, type Draft } from "./card.ts";
import { MAX_LOOKS, type Investigator } from "./investigate.ts";
import type { Ask } from "./write.ts";

/** Where Claude Code is, or null. DAILY_MOVE_CLAUDE points at it when it is somewhere unusual. */
export function claudePath(env: Record<string, string | undefined> = process.env): string | null {
  const candidates = [env.DAILY_MOVE_CLAUDE, env.USERPROFILE && join(env.USERPROFILE, ".local", "bin", "claude.exe"), env.HOME && join(env.HOME, ".local", "bin", "claude")];
  return candidates.find((path): path is string => Boolean(path) && existsSync(path as string)) ?? bundled(env);
}

/** The Claude desktop app carries its own Claude Code, in a folder named after its version. The newest one is used. */
function bundled(env: Record<string, string | undefined>): string | null {
  const base = env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Claude-Data");
  if (!base || !existsSync(base)) return null;
  const found: { path: string; at: number }[] = [];
  const walk = (dir: string, depth: number) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < 4) walk(path, depth + 1);
      else if (entry.name === "claude.exe" && dir.includes("claude-code")) found.push({ path, at: statSync(path).mtimeMs });
    }
  };
  try {
    walk(base, 0);
  } catch {
    return null;
  }
  return found.sort((a, b) => b.at - a.at)[0]?.path ?? null;
}

/** Runs a program with text on its input and returns what it printed. Swappable so the tests never start Claude Code. */
export type Exec = (file: string, args: string[], input: string, options: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number }) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export const execFile: Exec = (file, args, input, options) =>
  new Promise((done, fail) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env as NodeJS.ProcessEnv, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), options.timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => { clearTimeout(timer); fail(error); });
    child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

export interface ClaudeCodeOptions {
  path: string;
  model?: string;
  exec?: Exec;
  timeoutMs?: number;
}

/** One question, one answer in the given shape. No tools, no project files, no memory of earlier calls. */
export async function askClaudeCodeFor<T>(options: ClaudeCodeOptions, system: string, user: string, schema: unknown): Promise<T> {
  const { path, model = process.env.DAILY_MOVE_CLAUDE_MODEL || "sonnet", exec = execFile, timeoutMs = 240_000 } = options;
  // An empty folder: nothing of this project (or any other) is loaded into the call.
  const dir = mkdtempSync(join(tmpdir(), "daily-move-claude-"));
  try {
    writeFileSync(join(dir, "system.txt"), system);
    // With a key in the environment Claude Code would bill the key, not the subscription.
    const env = { ...process.env };
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "COINGECKO_API_KEY"]) delete env[name];
    const args = ["-p", "Answer the request given on standard input.", "--output-format", "json", "--system-prompt-file", join(dir, "system.txt"), "--json-schema", JSON.stringify(schema), "--tools", "", "--strict-mcp-config", "--model", model];
    const { code, stdout, stderr } = await exec(path, args, user, { cwd: dir, env, timeoutMs });
    let answer: { result?: unknown; structured_output?: unknown; is_error?: unknown };
    try {
      answer = JSON.parse(stdout);
    } catch {
      throw new Error(`Claude Code did not answer (exit ${code}): ${(stderr || stdout).trim().slice(0, 200) || "no output"}`);
    }
    if (answer.structured_output && typeof answer.structured_output === "object") return answer.structured_output as T;
    if (code !== 0 || answer.is_error) throw new Error(`Claude Code failed: ${String(answer.result ?? stderr).slice(0, 200)}`);
    // No object in the documented place: accept the text only if it is exactly the JSON asked for.
    try {
      return JSON.parse(String(answer.result)) as T;
    } catch {
      throw new Error(`Claude Code returned no answer in the shape asked for: ${String(answer.result).slice(0, 200)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The writer, through Claude Code. */
export const askClaudeCode = (options: ClaudeCodeOptions): Ask => (system, user) => askClaudeCodeFor<Draft>(options, system, user, DRAFT_SCHEMA);

interface Step {
  action: "look" | "done";
  tool: string;
  finding: number;
  sentence: string;
}

/** The closer look, through Claude Code: one call per look, each told what the earlier looks returned. */
export function investigateWithClaudeCode(options: ClaudeCodeOptions): Investigator {
  return async (system, user, tools, call) => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["action", "tool", "finding", "sentence"],
      properties: {
        action: { type: "string", enum: ["look", "done"] },
        tool: { type: "string", enum: [...tools.map((tool) => tool.name), ""] },
        finding: { type: "integer" },
        sentence: { type: "string" },
      },
    };
    const rules = `${system}

HOW TO ANSWER HERE
You cannot call tools directly. Each reply is one step:
- to look closer: action "look", tool one of the names below, finding the index of the finding, sentence "".
- when you have seen enough: action "done", tool "", finding -1, sentence your one short sentence.
Tools:
${tools.map((tool) => `- ${tool.name}: ${tool.description}`).join("\n")}`;
    const seen: string[] = [];
    for (let turn = 0; turn <= MAX_LOOKS; turn++) {
      const prompt = seen.length ? `${user}\n\nWHAT YOUR LOOKS RETURNED SO FAR\n${seen.join("\n\n")}` : user;
      const step = await askClaudeCodeFor<Step>(options, rules, prompt, schema);
      if (step.action !== "look") return;
      const result = await call(step.tool, { finding: step.finding });
      seen.push(`${step.tool} on finding ${step.finding}:\n${result}`);
    }
  };
}
