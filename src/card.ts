// The campaign card, and the check every card must pass before anyone sees it.
//
// Division of labour: the model chooses and writes words. The code supplies
// every figure, date and link in the evidence and the chart, straight from the
// findings. The check then reads the model's words and rejects the card if
// they contain a figure that is not in the data.

import type { Snapshot } from "./collect.ts";
import type { Fact, Finding } from "./find.ts";
import type { Forecast } from "./patterns.ts";

export interface Brief {
  product: string; // what the creator sells, one sentence
  audience: string; // who they sell it to, one sentence
  productUrl?: string;
  disclosure?: string; // e.g. "I made it and I sell it."
}

/** What the model returns. No figures of its own are trusted. */
export interface Draft {
  move: "TEACH" | "SELL" | "SKIP";
  finding: number; // index into the findings list, -1 for none
  why_today: string;
  posts: string[]; // one post or a two-post thread; empty for SKIP
  visual_title: string;
  visual_facts: number[]; // indexes into the chosen finding's facts
  visual_caption: string;
  measure: string;
  follow_up: string;
  revisit_signal: string; // SKIP only: what would make this worth revisiting
}

export interface Evidence {
  text: string;
  date: string;
  source: string;
  calls: string[];
}

export interface Card {
  status: "in_review";
  date: string;
  move: Draft["move"];
  whyToday: string;
  subject: string | null; // the pool the card is about
  evidence: Evidence[];
  posts: string[]; // ready to post, link and disclosure included for SELL
  visual: { title: string; values: { label: string; value: number; unit: Fact["unit"]; shown: string }[]; caption: string } | null;
  productLink: string | null;
  measure: string;
  followUp: string;
  revisitSignal: string | null;
  forecast: Forecast | null; // written by code from the agent's own record of past cases
  report: Forecast | null; // the earlier forecast this card reports back on, if any
  writtenBy: "model" | "code"; // "code" when the agent fell back to a safe SKIP
}

export const DRAFT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["move", "finding", "why_today", "posts", "visual_title", "visual_facts", "visual_caption", "measure", "follow_up", "revisit_signal"],
  properties: {
    move: { type: "string", enum: ["TEACH", "SELL", "SKIP"] },
    finding: { type: "integer" },
    why_today: { type: "string" },
    posts: { type: "array", items: { type: "string" } },
    visual_title: { type: "string" },
    visual_facts: { type: "array", items: { type: "integer" } },
    visual_caption: { type: "string" },
    measure: { type: "string" },
    follow_up: { type: "string" },
    revisit_signal: { type: "string" },
  },
} as const;

// ---------- formatting figures for people ----------

export function show(fact: Pick<Fact, "value" | "unit">): string {
  const v = fact.value;
  const abs = Math.abs(v);
  const compact = (n: number) =>
    n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : n.toFixed(n < 10 ? 2 : 0);
  switch (fact.unit) {
    case "usd":
      return `${v < 0 ? "-" : ""}$${compact(abs)}`;
    case "percent":
      return `${v > 0 ? "+" : ""}${v.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
    case "share":
      return `${v.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
    case "times":
      return `${v.toLocaleString("en-US", { maximumFractionDigits: 1 })}x`;
    case "days":
      return `${v} days`;
    default:
      return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  }
}

// ---------- reading figures out of text ----------

export interface Written {
  raw: string;
  value: number;
  step: number; // the size of the last digit the writer chose to show
}

const SCALES: Record<string, number> = {
  k: 1e3, K: 1e3, thousand: 1e3, m: 1e6, M: 1e6, million: 1e6, b: 1e9, B: 1e9, bn: 1e9, billion: 1e9,
};

export function figuresIn(text: string): Written[] {
  const withoutLinks = text.replace(/https?:\/\/\S+/g, " ");
  const pattern = /(?<![A-Za-z\d.,])\$?(\d[\d,]*(?:\.\d+)?)(?:\s?(k|K|M|m|B|b|bn|thousand|million|billion)\b)?/g;
  const found: Written[] = [];
  for (const match of withoutLinks.matchAll(pattern)) {
    const digits = match[1].replace(/,/g, "");
    const scale = match[2] ? SCALES[match[2]] : 1;
    const decimals = digits.includes(".") ? digits.split(".")[1].length : 0;
    let step = scale * 10 ** -decimals;
    if (decimals === 0 && scale === 1) {
      // "30,000" is a round figure: its precision is its trailing zeros.
      const zeros = digits.length - digits.replace(/0+$/, "").length;
      if (zeros > 0 && zeros < digits.length) step = 10 ** zeros;
    }
    found.push({ raw: match[0].trim(), value: Number.parseFloat(digits) * scale, step });
  }
  return found;
}

/** A written figure is grounded when rounding a real figure gives exactly what was written. */
export function grounded(written: Written, allowed: number[]): boolean {
  return allowed.some((real) => Math.abs(Math.abs(real) - written.value) <= written.step / 2 + 1e-9);
}

// ---------- building and checking the card ----------

const CAUSE_WORDS = /\b(because|due to|caused by|thanks to|driven by|as a result of)\b/i;
const URL_LENGTH_ON_X = 23;
export const POST_LIMIT = 280;

function postLength(post: string): number {
  return [...post.replace(/https?:\/\/\S+/g, "x".repeat(URL_LENGTH_ON_X))].length;
}

function allowedFigures(snapshot: Snapshot, finding: Finding | null, brief: Brief, findings: Finding[]): number[] {
  const date = new Date(snapshot.collectedAt);
  const allowed = [
    1, // "1 day", "1 pool"
    snapshot.sol.priceUsd.value,
    snapshot.sol.change24hPct.value,
    snapshot.sol.change7dPct.value,
    snapshot.sol.volume24hUsd.value,
    date.getUTCDate(),
    date.getUTCFullYear(),
    snapshot.pools.length,
    findings.length,
  ];
  const facts = finding ? finding.facts : [];
  for (const fact of facts) {
    allowed.push(fact.value);
    for (const n of figuresIn(`${fact.window} ${fact.label}`)) allowed.push(n.value);
  }
  if (finding?.forecast) {
    const f = finding.forecast;
    allowed.push(f.probabilityPct, f.cases, f.hits, f.basePct, f.cases - f.hits, 100 - f.probabilityPct, 50, f.horizonDays ?? 3);
    for (const n of figuresIn(`${f.statement} ${f.pattern.label} ${f.horizonLabel ?? ""}`)) allowed.push(n.value);
  }
  if (finding?.report) {
    const r = finding.report;
    allowed.push(r.probabilityPct, 100 - r.probabilityPct, 50);
    for (const n of figuresIn(`${r.statement} ${r.day} ${r.checkDay} ${r.horizonLabel ?? ""}`)) allowed.push(n.value);
  }
  for (const n of figuresIn("last 24 hours, 7 days, 3 days")) allowed.push(n.value);
  for (const n of figuresIn(`${brief.product} ${brief.audience}`)) allowed.push(n.value);
  return allowed;
}

export function buildCard(draft: Draft, findings: Finding[], snapshot: Snapshot, brief: Brief): Card {
  const date = snapshot.collectedAt.slice(0, 10);
  const finding = findings[draft.finding] ?? null;
  const sell = draft.move === "SELL";
  const skip = draft.move === "SKIP";

  const base = (finding?.facts ?? []).filter((fact) => !fact.extra).slice(0, finding?.report ? 4 : 3);
  const looked = (finding?.facts ?? []).filter((fact) => fact.extra).slice(0, 3); // what the closer look added
  const evidence: Evidence[] = [...base, ...looked].map((fact) => ({
    text: `${finding!.pool.name} — ${fact.label}: ${show(fact)} (${fact.window})${fact.computed ? ", calculated from the figures in this request" : ""}`,
    date,
    source: finding!.pool.link,
    calls: fact.calls,
  }));
  if (skip && evidence.length === 0) {
    evidence.push({
      text: `SOL price change: ${show({ value: snapshot.sol.change24hPct.value, unit: "percent" })} (last 24 hours)`,
      date,
      source: "https://www.coingecko.com/en/coins/solana",
      calls: [snapshot.sol.change24hPct.call],
    });
  }

  const posts = skip ? [] : draft.posts.map((post) => post.trim());
  if (sell && brief.productUrl && posts.length > 0) {
    const tail = [brief.disclosure, brief.productUrl].filter(Boolean).join(" ");
    posts[posts.length - 1] = `${posts[posts.length - 1]}\n\n${tail}`;
  }

  const plotted = finding ? draft.visual_facts.map((i) => finding.facts[i]).filter(Boolean) : [];
  return {
    status: "in_review",
    date,
    move: draft.move,
    whyToday: draft.why_today.trim(),
    subject: finding?.pool.name ?? null,
    evidence,
    posts,
    visual: skip || plotted.length === 0
      ? null
      : {
          title: draft.visual_title.trim(),
          values: plotted.map((fact) => ({ label: fact.label, value: fact.value, unit: fact.unit, shown: show(fact) })),
          caption: draft.visual_caption.trim(),
        },
    productLink: sell ? brief.productUrl ?? null : null,
    measure: draft.measure.trim(),
    followUp: draft.follow_up.trim(),
    revisitSignal: skip ? draft.revisit_signal.trim() : null,
    forecast: skip ? null : finding?.forecast ?? null,
    report: skip ? null : finding?.report ?? null,
    writtenBy: "model",
  };
}

/** Returns the list of problems. An empty list means the card may be shown. */
export function check(draft: Draft, findings: Finding[], snapshot: Snapshot, brief: Brief): string[] {
  const problems: string[] = [];
  const finding = findings[draft.finding] ?? null;
  const skip = draft.move === "SKIP";

  if (!["TEACH", "SELL", "SKIP"].includes(draft.move)) problems.push(`Unknown move "${draft.move}".`);
  if (!draft.why_today.trim()) problems.push("why_today is empty.");
  if (!draft.measure.trim()) problems.push("measure is empty.");

  if (skip) {
    if (!draft.revisit_signal.trim()) problems.push("A SKIP needs revisit_signal: the specific signal that would make this worth revisiting.");
    if (draft.posts.length > 0) problems.push("A SKIP has no posts.");
  } else {
    if (!finding) problems.push(`finding ${draft.finding} does not exist; choose an index from 0 to ${findings.length - 1}.`);
    if (finding?.weak) problems.push("The chosen finding is marked weak (too little trading). Choose another finding or SKIP.");
    if (draft.posts.length < 1 || draft.posts.length > 2) problems.push("Write one post or a two-post thread.");
    if (!draft.visual_title.trim() || !draft.visual_caption.trim()) problems.push("The visual needs a title and a one-line caption.");
    if (finding) {
      if (draft.visual_facts.length === 0) problems.push("visual_facts is empty: name the facts to plot.");
      for (const i of draft.visual_facts) {
        if (!finding.facts[i]) problems.push(`visual_facts names fact ${i}, which the finding does not have.`);
      }
    }
    if (draft.move === "SELL" && !brief.productUrl) problems.push("SELL needs a product link, and the brief has none. Choose TEACH or SKIP.");
  }

  // Every figure the model wrote must be a rounding of a figure in the data.
  const allowed = allowedFigures(snapshot, finding, brief, findings);
  const names = [finding?.pool.name ?? "", ...(finding?.pool.name.split(/[\s/]+/) ?? [])].filter((n) => n.length > 1);
  const written: Record<string, string> = {
    why_today: draft.why_today,
    visual_title: skip ? "" : draft.visual_title,
    visual_caption: skip ? "" : draft.visual_caption,
    revisit_signal: "", // a threshold for the future, not a claim about today
  };
  draft.posts.forEach((post, i) => (written[`post ${i + 1}`] = post.replace(/^\s*\d\/\d\s*/, "")));
  for (const [where, text] of Object.entries(written)) {
    let cleaned = text;
    for (const name of names) cleaned = cleaned.split(name).join(" ");
    for (const figure of figuresIn(cleaned)) {
      if (!grounded(figure, allowed)) {
        problems.push(`${where}: the figure "${figure.raw}" is not in the data for this finding. Use only the figures given, rounded honestly.`);
      }
    }
    if (CAUSE_WORDS.test(text)) {
      problems.push(`${where}: it states a cause ("${text.match(CAUSE_WORDS)![0]}"). The data shows what happened, not why.`);
    }
  }

  if (!skip) {
    const card = buildCard(draft, findings, snapshot, brief);
    card.posts.forEach((post, i) => {
      const length = postLength(post);
      if (length > POST_LIMIT) problems.push(`post ${i + 1} is ${length} characters once the link and disclosure are added; the limit is ${POST_LIMIT}.`);
    });
  }
  return problems;
}

/** The card the agent shows when it cannot produce a verified one. Written by code, so it always passes. */
export function safeSkip(snapshot: Snapshot, reason: string): Card {
  const date = snapshot.collectedAt.slice(0, 10);
  return {
    status: "in_review",
    date,
    move: "SKIP",
    whyToday: reason,
    subject: null,
    evidence: [
      {
        text: `SOL price change: ${show({ value: snapshot.sol.change24hPct.value, unit: "percent" })} (last 24 hours)`,
        date,
        source: "https://www.coingecko.com/en/coins/solana",
        calls: [snapshot.sol.change24hPct.call],
      },
    ],
    posts: [],
    visual: null,
    productLink: null,
    measure: "Nothing to measure today.",
    followUp: "The agent checks again on its next daily run.",
    revisitSignal: "A finding from a pool with enough trading, described in a card that passes the figure check.",
    forecast: null,
    report: null,
    writtenBy: "code",
  };
}
