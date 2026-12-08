// The feed: the latest checked forecasts, hits and misses alike, newest first, and safe to parse.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeApi } from "../src/api.ts";
import { FEED_ENTRIES, feedXml } from "../src/feed.ts";
import type { Forecast } from "../src/patterns.ts";

const NOW = new Date("2026-12-08T02:06:00.000Z");

function forecast(id: string, over: Partial<Forecast> = {}): Forecast {
  return {
    id,
    pool: { name: `${id} / SOL`, address: `addr-${id}`, link: `https://www.geckoterminal.com/solana/pools/addr-${id}` },
    madeAt: "2026-12-08T00:06:00.000Z",
    day: "2026-12-07 23:00 UTC",
    checkDay: "2026-12-08 01:00 UTC",
    pattern: { id: "spike", label: "a spike" },
    probabilityPct: 60,
    cases: 100,
    hits: 70,
    basePct: 37,
    statement: "60% likely that this pool's volume falls below half.",
    status: "hit",
    resolvedAt: "2026-12-08T02:05:30.000Z",
    dayVolumeUsd: 1000,
    checkVolumeUsd: 200,
    grain: "1h",
    rules: 2,
    ...over,
  } as Forecast;
}

test("the feed lists checked forecasts newest first, a miss as plainly as a hit, and nothing still open", () => {
  const ledger = [
    forecast("HIT", { resolvedAt: "2026-12-08T01:05:30.000Z" }),
    forecast("MISS", { status: "miss", checkVolumeUsd: 900 }),
    forecast("OPEN", { status: "open", resolvedAt: undefined }),
    forecast("OLD", { rules: undefined }),
  ];
  const feed = feedXml(ledger, NOW);
  assert.ok(feed.indexOf("MISS / SOL: did not happen (the agent said 60%)") < feed.indexOf("HIT / SOL: happened (the agent said 60%)"));
  assert.ok(!feed.includes("OPEN / SOL"));
  assert.ok(!feed.includes("OLD / SOL"), "the feed follows the rules being scored");
  assert.match(feed, /Volume went from \$1,000 to \$900\./);
  assert.match(feed, /not advice/);
  assert.equal((feed.match(/<entry>/g) ?? []).length, 2);
});

test("a pool's name cannot break the feed, and a long record is cut", () => {
  const feed = feedXml([forecast('<b>&"x')], NOW);
  assert.ok(feed.includes("&lt;b&gt;&amp;&quot;x / SOL"));
  assert.ok(!feed.includes("<b>"));
  const many = Array.from({ length: FEED_ENTRIES + 10 }, (_, i) => forecast(`P${i}`));
  assert.equal((feedXml(many, NOW).match(/<entry>/g) ?? []).length, FEED_ENTRIES);
});

test("the feed is written beside the other public files", () => {
  const folder = mkdtempSync(join(tmpdir(), "dm-feed-"));
  writeApi(folder, [forecast("HIT")], NOW);
  assert.match(readFileSync(join(folder, "api", "v1", "feed.xml"), "utf8"), /^<\?xml version="1\.0" encoding="utf-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);
});
