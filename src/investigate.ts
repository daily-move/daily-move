// Between finding and writing, the agent looks closer. The model is handed the
// findings and a few tools, and decides for itself which pools deserve another
// look and what to ask about them. It never receives raw numbers to retype:
// each tool computes facts in code, attaches them to the finding with the
// request they came from, and the writing step may then cite them like any
// other fact. What the model asked for, in order, is kept as the trail.

import Anthropic from "@anthropic-ai/sdk";
import type { Coingecko } from "./coingecko.ts";
import type { Snapshot } from "./collect.ts";
import type { Fact, Finding } from "./find.ts";
import { activityOf, rpcOver, type Rpc } from "./solana.ts";

export const MAX_LOOKS = 6; // tool calls per run, so a run always ends

export interface ToolSpec {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

const forFinding = {
  type: "object",
  additionalProperties: false,
  required: ["finding"],
  properties: { finding: { type: "integer", description: "Index of the finding whose pool to look at." } },
};

export const TOOLS: ToolSpec[] = [
  {
    name: "recent_trades",
    description:
      "Reads the pool's most recent trades (up to 300, last 24 hours). Returns how concentrated the trading is: the largest single trade, the share of volume from the three largest trades, how many different wallets traded, and buy against sell volume. Use it when a pool's volume looks too large for its size, to see whether many traders or a few are behind it.",
    input_schema: forFinding,
  },
  {
    name: "hourly_volume",
    description:
      "Reads the pool's volume hour by hour for the last 24 hours. Returns the busiest hour, its share of the day's volume, and how many hours had any trading. Use it to tell a burst that lasted an hour from trading that ran all day.",
    input_schema: forFinding,
  },
  {
    name: "token_holders",
    description:
      "Reads who holds the pool's token: the number of holders and the share held by the ten largest. Use it when it matters whether a token is widely held or sits in a few wallets. Not every token has this data.",
    input_schema: forFinding,
  },
  {
    name: "onchain_activity",
    description:
      "Counts the pool's transactions straight from a Solana node, not from Coingecko: how many touched the pool in the last hour (or a shorter stretch for a very busy pool) and how many of them failed. Use it as a second source: is the pool active right now, and is much of the activity failing.",
    input_schema: forFinding,
  },
];

const round = (value: number, digits = 1) => Number(value.toFixed(digits));
const number = (value: unknown) => {
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : null;
};
const extra = (label: string, value: number, unit: Fact["unit"], window: string, call: string): Fact => ({ label, value, unit, window, calls: [call], computed: true, extra: true });

type Look = (client: Coingecko, finding: Finding, snapshot: Snapshot, rpc: Rpc) => Promise<Fact[]>;

const recentTrades: Look = async (client, finding) => {
  const answer = await client.onchain("solana", `/pools/${finding.pool.address}/trades`);
  const trades = ((answer.body.data ?? []) as any[])
    .map((item) => ({ usd: number(item.attributes?.volume_in_usd), kind: String(item.attributes?.kind), wallet: String(item.attributes?.tx_from_address ?? "") }))
    .filter((trade): trade is { usd: number; kind: string; wallet: string } => trade.usd !== null && trade.usd > 0);
  if (trades.length === 0) return [];
  const total = trades.reduce((sum, t) => sum + t.usd, 0);
  const sorted = [...trades].sort((a, b) => b.usd - a.usd);
  const topThree = sorted.slice(0, 3).reduce((sum, t) => sum + t.usd, 0);
  const buys = trades.filter((t) => t.kind === "buy").reduce((sum, t) => sum + t.usd, 0);
  const window = `the pool's last ${trades.length} trades`;
  const call = answer.call.id;
  return [
    extra("Recent trades read", trades.length, "count", window, call),
    extra("Largest single trade", round(sorted[0].usd, 0), "usd", window, call),
    extra("Share of that volume from the 3 largest trades", round((topThree / total) * 100), "share", window, call),
    extra("Different wallets among those trades", new Set(trades.map((t) => t.wallet).filter(Boolean)).size, "count", window, call),
    extra("Buy volume in those trades", round(buys, 0), "usd", window, call),
    extra("Sell volume in those trades", round(total - buys, 0), "usd", window, call),
  ];
};

const hourlyVolume: Look = async (client, finding) => {
  const answer = await client.onchain("solana", `/pools/${finding.pool.address}/ohlcv/hour`, { limit: "24" });
  const volumes = ((answer.body.data?.attributes?.ohlcv_list ?? []) as number[][]).map((c) => c[5]).filter((v) => Number.isFinite(v));
  const total = volumes.reduce((sum, v) => sum + v, 0);
  if (volumes.length === 0 || total <= 0) return [];
  const busiest = Math.max(...volumes);
  const window = "the last 24 hourly candles";
  const call = answer.call.id;
  return [
    extra("Volume in the busiest hour", round(busiest, 0), "usd", window, call),
    extra("Share of the 24 hours' volume traded in the busiest hour", round((busiest / total) * 100), "share", window, call),
    extra("Hours with trading, out of the last 24", volumes.filter((v) => v > 0).length, "count", window, call),
  ];
};

const tokenHolders: Look = async (client, finding, snapshot) => {
  const token = snapshot.pools.find((pool) => pool.address === finding.pool.address)?.baseToken;
  if (!token) return [];
  const answer = await client.onchain("solana", `/tokens/${token}/info`);
  const holders = answer.body.data?.attributes?.holders;
  const count = number(holders?.count);
  const topTen = number(holders?.distribution_percentage?.top_10);
  const call = answer.call.id;
  const facts: Fact[] = [];
  if (count !== null) facts.push(extra("Holders of the token", count, "count", "now", call));
  if (topTen !== null) facts.push(extra("Share of the token held by the 10 largest holders", round(topTen), "share", "now", call));
  return facts;
};

/** Read from the chain itself. The request is listed with the others, marked as coming from a Solana node. */
const onchainActivity: Look = async (client, finding, _snapshot, rpc) => {
  const now = new Date();
  const activity = await activityOf(finding.pool.address, now, rpc);
  const id = "c" + (client.calls.length + 1);
  client.calls.push({ id, provider: "solana-node", path: "getSignaturesForAddress", params: { address: finding.pool.address, limit: "1000" }, url: "Solana JSON-RPC: getSignaturesForAddress", status: 200, fetchedAt: now.toISOString() });
  if (activity.transactions === 0) return [];
  const window = `the last ${activity.minutes} minutes, read from a Solana node`;
  return [
    extra("Transactions on Solana that touched the pool", activity.transactions, "count", window, id),
    extra("Of those, transactions that failed", activity.failed, "count", window, id),
  ];
};

const LOOKS: Record<string, { look: Look; did: string }> = {
  onchain_activity: { look: onchainActivity, did: "counted its transactions on Solana itself" },
  recent_trades: { look: recentTrades, did: "read its most recent trades" },
  hourly_volume: { look: hourlyVolume, did: "read its volume hour by hour" },
  token_holders: { look: tokenHolders, did: "read who holds the token" },
};

/** Runs one tool for the model. Always answers in words; never throws. */
export type CallTool = (name: string, input: unknown) => Promise<string>;

/** The model's side of the loop. Swappable so the tests never call the API. */
export type Investigator = (system: string, user: string, tools: ToolSpec[], call: CallTool) => Promise<void>;

export const INVESTIGATE_SYSTEM = `You are preparing to choose the one thing a creator should publish today for a Solana audience. You have a list of findings computed from Coingecko data; one tool reads Solana itself. Before the choice is made, you may look closer at the pools behind the most promising findings.

Use the tools to answer the questions a careful reader would ask: is this volume many traders or a few, did it last all day or one hour, is the token widely held. Look only where the answer could change which finding is worth publishing, or how it should be told. You have at most ${MAX_LOOKS} looks; you do not have to use them all. Never look at a finding marked WEAK.

Each tool returns facts that are attached to the finding for the writing step. Do not write the post now. When you have seen enough, reply with one short sentence saying which finding now looks strongest.`;

export interface Investigation {
  looks: { finding: number; pool: string; tool: string; facts: number }[];
  steps: string[]; // the trail, in plain words
}

export async function investigate(findings: Finding[], snapshot: Snapshot, client: Coingecko, user: string, investigator: Investigator, rpc: Rpc = rpcOver()): Promise<Investigation> {
  const result: Investigation = { looks: [], steps: [] };
  const done = new Set<string>();

  const call: CallTool = async (name, input) => {
    const index = (input as { finding?: unknown })?.finding;
    const finding = typeof index === "number" ? findings[index] : undefined;
    const tool = LOOKS[name];
    if (!tool) return `There is no tool called ${name}.`;
    if (!finding) return `There is no finding ${String(index)}.`;
    if (finding.weak) return "That finding is marked weak; it cannot be used.";
    if (result.looks.length >= MAX_LOOKS) return "No looks left. Reply with your one sentence now.";
    const key = `${name}:${finding.pool.address}`;
    if (done.has(key)) return "You already have that for this pool.";
    done.add(key);

    let facts: Fact[];
    try {
      facts = await tool.look(client, finding, snapshot, rpc);
    } catch (error) {
      result.steps.push(`Looked closer at ${finding.pool.name}: asked for more, but the data could not be read.`);
      return `The data could not be read (${(error as Error).message}). Nothing was added.`;
    }
    result.looks.push({ finding: index as number, pool: finding.pool.name, tool: name, facts: facts.length });
    if (facts.length === 0) {
      result.steps.push(`Looked closer at ${finding.pool.name}: ${tool.did}, and there was nothing to read.`);
      return "This data is not available for that pool. Nothing was added.";
    }
    // The new facts belong to the pool, so every finding about that pool gets them.
    for (const other of findings) {
      if (other.pool.address !== finding.pool.address) continue;
      for (const fact of facts) if (!other.facts.some((f) => f.label === fact.label)) other.facts.push(fact);
    }
    result.steps.push(`Looked closer at ${finding.pool.name}: ${tool.did} (${facts.length} new facts).`);
    return facts.map((fact) => `${fact.label} = ${fact.value} ${fact.unit} (${fact.window})`).join("\n");
  };

  await investigator(INVESTIGATE_SYSTEM, user, TOOLS, call);
  return result;
}

export function investigateWithClaude(model = process.env.DAILY_MOVE_MODEL || "claude-opus-5-5"): Investigator {
  return async (system, user, tools, call) => {
    const client = new Anthropic();
    const messages: any[] = [{ role: "user", content: user }];
    // One more turn than there are looks, so the model can always give its closing sentence.
    for (let turn = 0; turn <= MAX_LOOKS + 1; turn++) {
      const response: any = await client.messages.create({
        model,
        max_tokens: 4000,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        tools,
        messages,
      } as any);
      if (response.stop_reason !== "tool_use") return;
      messages.push({ role: "assistant", content: response.content });
      const results = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        results.push({ type: "tool_result", tool_use_id: block.id, content: await call(block.name, block.input) });
      }
      messages.push({ role: "user", content: results });
    }
  };
}
