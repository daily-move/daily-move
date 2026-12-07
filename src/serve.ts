// A small local server for the two pages. It rebuilds them on every visit from
// what the agent saved, and takes the creator's choices about the drafted post:
// edit its wording, approve it, or skip it. It never posts anything anywhere.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { figuresIn, grounded, POST_LIMIT } from "./card.ts";
import { buildPage, latestRun, type Decision, type Links, type PostEdit } from "./page.ts";
import { buildRecord } from "./record.ts";

type ByRun<T> = Record<string, T>; // by the run's start time
type Result = { ok: true } | { ok: false; why: string };

const LINKS: Links = { run: "/", record: "/record" };

function readByRun<T>(root: string, name: string): ByRun<T> {
  const file = join(root, "data", name);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as ByRun<T>) : {};
}
function writeByRun<T>(root: string, name: string, value: ByRun<T>): void {
  const file = join(root, "data", name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}
export const readDecisions = (root: string) => readByRun<Decision>(root, "decisions.json");
export const readEdits = (root: string) => readByRun<PostEdit>(root, "edits.json");

/** Records the creator's choice for the latest run. Returns why not, when it cannot. */
export function decide(root: string, choice: unknown, now = new Date()): Result {
  if (choice !== "approved" && choice !== "skipped") return { ok: false, why: "The choice must be approved or skipped." };
  const run = latestRun(root);
  if (!run || run.card.posts.length === 0) return { ok: false, why: "There is no drafted post to decide on." };
  const decisions = readDecisions(root);
  if (decisions[run.startedAt]) return { ok: false, why: "This post was already decided." };
  decisions[run.startedAt] = { choice, at: now.toISOString() };
  writeByRun(root, "decisions.json", decisions);
  return { ok: true };
}

const linksIn = (text: string) => text.match(/https?:\/\/\S+/g) ?? [];

/**
 * Keeps the creator's own wording of the drafted post. The words are theirs to change; the figures
 * are not: every figure in the new text must be one the agent's checked draft already carried.
 */
export function editPost(root: string, text: unknown, now = new Date()): Result {
  if (typeof text !== "string" || text.trim() === "") return { ok: false, why: "The post cannot be empty." };
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (clean.length > POST_LIMIT) return { ok: false, why: `The post is ${clean.length} characters. The limit is ${POST_LIMIT}.` };
  const run = latestRun(root);
  if (!run || run.card.posts.length === 0) return { ok: false, why: "There is no drafted post to edit." };
  if (readDecisions(root)[run.startedAt]) return { ok: false, why: "This post was already decided." };

  const original = run.card.posts[0];
  const allowed = figuresIn(original).map((figure) => figure.value);
  const unknown = figuresIn(clean).filter((figure) => !grounded(figure, allowed));
  if (unknown.length > 0) return { ok: false, why: `Not saved: ${unknown.map((figure) => figure.raw).join(", ")} ${unknown.length === 1 ? "is not a figure" : "are not figures"} the agent checked. Keep the figures from the draft.` };
  const known = linksIn(original);
  const added = linksIn(clean).filter((link) => !known.includes(link));
  if (added.length > 0) return { ok: false, why: "Not saved: the post has a link the draft did not have." };

  const edits = readEdits(root);
  edits[run.startedAt] = { text: clean, at: now.toISOString() };
  writeByRun(root, "edits.json", edits);
  return { ok: true };
}

async function bodyOf(request: IncomingMessage, limit = 4096): Promise<string> {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > limit) throw new Error("too long");
  }
  return text;
}

// The pages carry their own styles and scripts and load nothing from anywhere else.
const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export function makeServer(root: string, now = () => new Date()): Server {
  return createServer(async (request, response) => {
    const send = (status: number, type: string, body: string) => {
      response.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": CSP });
      response.end(body);
    };
    const json = (status: number, value: unknown) => send(status, "application/json", JSON.stringify(value));
    try {
      // Only answer when addressed as this computer: a web page elsewhere cannot reach it under another name.
      if (!LOCAL_HOST.test(String(request.headers.host ?? ""))) return send(421, "text/plain", "Not this server");
      const path = (request.url ?? "/").split("?")[0];
      if (request.method === "GET" && path === "/") {
        const run = latestRun(root);
        const html = buildPage(root, now(), {
          canDecide: true,
          decision: run ? (readDecisions(root)[run.startedAt] ?? null) : null,
          edit: run ? (readEdits(root)[run.startedAt] ?? null) : null,
          links: LINKS,
        });
        return send(html ? 200 : 503, "text/html", html ?? "<p>No run saved yet. Run the agent first.</p>");
      }
      if (request.method === "GET" && path === "/record") return send(200, "text/html", buildRecord(root, now(), LINKS));
      if (request.method === "POST" && (path === "/decision" || path === "/post")) {
        // Only this page may send a choice: another site open in the same browser may not.
        const origin = request.headers.origin;
        if (!origin || new URL(origin).host !== request.headers.host) return json(403, { ok: false, why: "Not from this page." });
        if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) return json(415, { ok: false, why: "Send JSON." });
        const body = JSON.parse(await bodyOf(request)) as { choice?: unknown; text?: unknown };
        const result = path === "/decision" ? decide(root, body.choice, now()) : editPost(root, body.text, now());
        return json(result.ok ? 200 : path === "/decision" ? 409 : 422, result);
      }
      return send(404, "text/plain", "Not found");
    } catch {
      return send(400, "text/plain", "Bad request");
    }
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  // DAILY_MOVE_ROOT points the server at another folder of saved runs, for trying the pages out.
  const root = process.env.DAILY_MOVE_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");
  const port = Number(process.env.PORT ?? 4330);
  // Local only: the pages are for the person at this computer until they are deployed.
  makeServer(root).listen(port, "127.0.0.1", () => console.log(`Daily Move -> http://localhost:${port}`));
}
