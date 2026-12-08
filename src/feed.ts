// A feed anyone can follow in a feed reader or a program: the forecasts the agent has just checked,
// newest first, hits and misses alike. A file like the others: no server, no account.
//
//   api/v1/feed.xml

import { money } from "./page.ts";
import { underCurrentRules } from "./ledger.ts";
import type { Forecast } from "./patterns.ts";

const SITE = "https://daily-move.github.io/daily-move/";
export const FEED_ENTRIES = 40;

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The latest checked forecasts under the current rules, as an Atom feed. */
export function feedXml(ledger: Forecast[], now: Date): string {
  const checked = underCurrentRules(ledger)
    .filter((f) => (f.status === "hit" || f.status === "miss") && f.resolvedAt)
    .sort((a, b) => (b.resolvedAt as string).localeCompare(a.resolvedAt as string) || a.id.localeCompare(b.id))
    .slice(0, FEED_ENTRIES);
  const entry = (f: Forecast) => `  <entry>
    <id>urn:daily-move:${xml(f.id)}</id>
    <title>${xml(`${f.pool.name}: ${f.status === "hit" ? "happened" : "did not happen"} (the agent said ${f.probabilityPct}%)`)}</title>
    <updated>${xml(f.resolvedAt as string)}</updated>
    <link href="${xml(f.pool.link)}"/>
    <summary>${xml(`${f.statement} Volume went from ${money(f.dayVolumeUsd ?? 0)} to ${money(f.checkVolumeUsd ?? 0)}. Written down ${f.madeAt}. About trading volume, never prices; not advice.`)}</summary>
  </entry>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${SITE}api/v1/feed.xml</id>
  <title>Daily Move: forecasts checked</title>
  <subtitle>Volume forecasts for Solana pools, each one checked afterwards. Misses included. Not advice.</subtitle>
  <updated>${now.toISOString()}</updated>
  <author><name>Daily Move</name></author>
  <link rel="self" href="${SITE}api/v1/feed.xml"/>
  <link href="${SITE}record.html"/>
${checked.map(entry).join("\n")}
</feed>
`;
}
