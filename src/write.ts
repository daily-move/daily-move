// Step 3 of the agent: choose one move and write the card.
// The model sees only the brief and the findings. Whatever it writes goes
// through check(); a card that fails is sent back once with the problems, and
// if it fails again the agent publishes a safe SKIP instead.

import Anthropic from "@anthropic-ai/sdk";
import { type Brief, type Card, type Draft, DRAFT_SCHEMA, buildCard, check, safeSkip, show } from "./card.ts";
import type { Snapshot } from "./collect.ts";
import type { Finding } from "./find.ts";
import { baseLabelOf, outcomeOf } from "./patterns.ts";

export const SYSTEM = `You are the editorial and sales strategist for a creator who sells a product to a Solana audience. Your job is to choose the single best thing this creator could publish today. Returning SKIP is a valid result.

You are given the creator's brief and a list of findings. Each finding was computed by code from Coingecko data for the Solana network and lists its facts with exact figures and time windows. You have no other market data.

DECIDE
1. Pick the one finding that matters most to this specific audience. Prefer a contrast a reader would miss on a price chart alone. Never pick a finding marked weak.
2. Explain it in one plain-English sentence, using the figures and time windows given. Say what happened. Do not say why it happened: the data does not show causes, so do not use "because", "due to", "driven by" or similar.
3. Pick one move:
   TEACH when the finding is useful and the product link would feel forced.
   SELL when the product directly helps the reader act on or explore the finding. SELL is only possible when the brief has a product link.
   SKIP when the evidence is weak or no finding is relevant to this audience.

RULES FOR FIGURES
- Use only figures that appear in the chosen finding's facts, or the SOL figures given. You may round them honestly (7,740,473 may be written as $7.7M). Never write any other number.
- Do not invent numbers, links, audience demand or results.
- Refer to the pool by the name given.
- When a finding has a track record, you may cite it ("in 14 of 18 similar cases") and the forecast, using exactly the figures given. Present it as what happened in past cases, never as a certainty and never as advice. A finding with a track record is usually the stronger choice.
- A finding marked REPORT is the agent settling one of its own earlier forecasts. When there is one, prefer it and use TEACH: say what was forecast, what the volume did, and plainly whether the forecast came true. A miss is reported as plainly as a hit, with no excuses. You may add the agent's record so far, only as the facts give it: how many forecasts it has checked and how much closer to (or further from) what happened its percentages were than a plain guess. Never write the record as "X of Y came true": a forecast of 30% is meant to fail most of the time.

WHAT TO RETURN
- move: TEACH, SELL or SKIP.
- finding: the index of the chosen finding, or -1 for SKIP with no finding.
- why_today: the strongest reason in one sentence.
- posts: one short X post, or a two-post thread. Each at most 250 characters. Plain language, no hashtags, no emojis, no advice to buy or sell. Do not include the product link or a disclosure: the system adds them for SELL. Empty for SKIP.
- visual_title, visual_facts, visual_caption: a chart title, the indexes of the facts to plot (from the chosen finding), and a one-line caption. Empty for SKIP.
- measure: one metric tied to the goal. For SELL, purchases confirmed at checkout, not clicks.
- follow_up: one post to try if the result supports it.
- revisit_signal: for SKIP only, the specific signal that would make this story worth revisiting. Empty otherwise.`;

export function describeFindings(findings: Finding[], snapshot: Snapshot): string {
  const lines = [
    `Date: ${snapshot.collectedAt.slice(0, 10)} (UTC)`,
    `SOL: price ${show({ value: snapshot.sol.priceUsd.value, unit: "usd" })}, 24h change ${snapshot.sol.change24hPct.value.toFixed(2)}%, 7d change ${snapshot.sol.change7dPct.value.toFixed(2)}%`,
    "",
    "FINDINGS",
  ];
  findings.forEach((finding, index) => {
    lines.push(`[${index}] ${finding.pool.name}${finding.pool.dex ? ` on ${finding.pool.dex}` : ""}${finding.weak ? " (WEAK: too little trading)" : ""} — ${finding.what}`);
    finding.facts.forEach((fact, i) => {
      lines.push(`    fact ${i}: ${fact.label} = ${fact.value} ${fact.unit} (${fact.window})`);
    });
    if (finding.forecast) {
      const f = finding.forecast;
      lines.push(`    track record: this pool matches a pattern the agent has measured (${f.pattern.label}). In ${f.hits} of ${f.cases} past cases ${outcomeOf(f)}; for ${baseLabelOf(f)} that happens ${f.basePct}% of the time. Forecast: ${f.statement}`);
    }
    if (finding.report) {
      const r = finding.report;
      lines.push(`    REPORT: this is the agent settling its own forecast. On ${r.day} it said: "${r.statement}" Outcome on ${r.checkDay}: the forecast ${r.status === "hit" ? "CAME TRUE" : "DID NOT COME TRUE"}.`);
    }
  });
  if (findings.length === 0) lines.push("(none today)");
  return lines.join("\n");
}

export function userMessage(brief: Brief, findings: Finding[], snapshot: Snapshot, problems: string[] = []): string {
  const parts = [
    "BRIEF",
    `Product: ${brief.product}`,
    `Audience: ${brief.audience}`,
    `Product link: ${brief.productUrl ? "available (the system adds it for SELL)" : "none"}`,
    "",
    describeFindings(findings, snapshot),
  ];
  if (problems.length > 0) {
    parts.push("", "YOUR PREVIOUS CARD WAS REJECTED BY THE CHECK. Fix every problem below and return the full card again:", ...problems.map((p) => `- ${p}`));
  }
  return parts.join("\n");
}

/** Asks the model for one draft. Swappable so the tests never call the API. */
export type Ask = (system: string, user: string) => Promise<Draft>;

export function askClaude(model = process.env.DAILY_MOVE_MODEL || "claude-opus-5-5"): Ask {
  return async (system, user) => {
    // Created here so that missing credentials end in a safe SKIP, not a crash.
    const client = new Anthropic();
    const response = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      // The instructions never change, so they are cached between runs.
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      output_config: { effort: "medium", format: { type: "json_schema", schema: DRAFT_SCHEMA } },
      messages: [{ role: "user", content: user }],
    } as any);
    if (response.stop_reason === "refusal") throw new Error("The model declined this request.");
    if (response.stop_reason === "max_tokens") throw new Error("The model's answer was cut off.");
    const text = response.content.find((block: any) => block.type === "text") as { text: string } | undefined;
    if (!text) throw new Error("The model returned no text.");
    return JSON.parse(text.text) as Draft;
  };
}

export interface Written {
  card: Card;
  attempts: { problems: string[] }[]; // one entry per draft the model wrote
  note: string; // one line for the run log
}

export async function write(brief: Brief, findings: Finding[], snapshot: Snapshot, ask: Ask, maxAttempts = 2): Promise<Written> {
  const usable = findings.filter((finding) => !finding.weak);
  if (usable.length === 0) {
    return {
      card: safeSkip(snapshot, "No finding today comes from a pool with enough trading to build a post on."),
      attempts: [],
      note: "No usable finding: SKIP written by code, the model was not called.",
    };
  }

  const attempts: Written["attempts"] = [];
  let problems: string[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let draft: Draft;
    try {
      draft = await ask(SYSTEM, userMessage(brief, findings, snapshot, problems));
    } catch (error) {
      const failure = `The model call failed: ${(error as Error).message}`;
      attempts.push({ problems: [failure] });
      return {
        card: safeSkip(snapshot, "The writing model was not available, so the agent is not suggesting a post today."),
        attempts,
        note: "The model could not be reached: SKIP written by code.",
      };
    }
    problems = check(draft, findings, snapshot, brief);
    attempts.push({ problems });
    if (problems.length === 0) {
      return {
        card: buildCard(draft, findings, snapshot, brief),
        attempts,
        note: `Card written by the model and passed the check on attempt ${attempt}.`,
      };
    }
  }
  return {
    card: safeSkip(snapshot, "The agent could not produce a card that passed its own figure check, so it is not suggesting a post today."),
    attempts,
    note: `No draft passed the check after ${attempts.length} attempt(s): SKIP written by code.`,
  };
}
