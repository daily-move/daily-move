// The search box: one entry per pool, the surest open forecast, the pool's own record,
// and a pool name from outside can never become markup.

import assert from "node:assert/strict";
import { test } from "node:test";
import { watchBlock } from "../src/page.ts";
import type { Forecast } from "../src/patterns.ts";
import { NOTHING_SAID, poolIndex, searchBlock } from "../src/search.ts";

const NOW = new Date("2026-12-08T01:06:00.000Z");
const SECONDS = Math.floor(NOW.getTime() / 1000) - 360; // 01:00 UTC, the start of the hour now running

function forecast(id: string, pool: string, over: Partial<Forecast> = {}): Forecast {
  return {
    id,
    pool: { name: `${pool} / SOL`, address: `addr${pool}`, link: `https://www.geckoterminal.com/solana/pools/addr${pool}` },
    madeAt: NOW.toISOString(),
    day: "2026-12-08 00:00 UTC",
    checkDay: "2026-12-08 03:00 UTC",
    pattern: { id: "spike", label: "a spike" },
    probabilityPct: 60,
    cases: 100,
    hits: 70,
    basePct: 37,
    statement: `${over.probabilityPct ?? 60}% likely that this pool's volume falls below half.`,
    status: "open",
    grain: "1h",
    checkStart: SECONDS + 7200,
    rules: 2,
    ...over,
  } as Forecast;
}

test("the index has one entry per pool: its surest open forecast and how its checked ones went", () => {
  const ledger = [
    forecast("a1", "ALPHA", { status: "hit" }),
    forecast("a2", "ALPHA", { status: "miss" }),
    forecast("a3", "ALPHA", { probabilityPct: 62 }),
    forecast("a4", "ALPHA", { probabilityPct: 71 }),
    forecast("b1", "BETA", { status: "hit" }),
    forecast("due", "GAMMA", { checkStart: SECONDS - 7200 }), // its period is over: not something to wait for
    forecast("old", "OLD", { rules: undefined }),
  ];
  const index = poolIndex(ledger, NOW);
  assert.deepEqual(index.map((p) => p.n), ["ALPHA / SOL", "BETA / SOL", "GAMMA / SOL"]); // open first; first rules left out
  assert.deepEqual({ p: index[0].p, c: index[0].c, h: index[0].h }, { p: 71, c: 2, h: 1 });
  assert.match(index[0].d ?? "", /^8 Dec, 04:00 UTC$/);
  assert.equal(index[1].s, undefined);
  assert.equal(index[2].s, undefined);
});

test("the box is part of what the agent is waiting to see, and a pool's name is never markup", () => {
  const ledger = [forecast("x", "</script><img src=x onerror=alert(1)>")];
  const html = watchBlock(ledger, NOW);
  assert.match(html, /Is your pool on its list\?/);
  assert.match(html, /fees follow volume/);
  const data = html.split('<script type="application/json" id="pooldata">')[1].split("</script>")[0];
  assert.ok(!data.includes("<"), "no tag can start inside the data");
  assert.equal(JSON.parse(data)[0].n, "</script><img src=x onerror=alert(1)> / SOL");
  assert.ok(html.includes(NOTHING_SAID));
  assert.ok(!/innerHTML/.test(html), "names are written as text only");
  assert.equal(searchBlock([], NOW), "");
});
