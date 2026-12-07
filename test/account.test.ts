// The agent holding itself to account: the exception side of a forecast,
// retiring patterns that stop working, the diary, and the report-back post.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Draft } from "../src/card.ts";
import { Coingecko } from "../src/coingecko.ts";
import { reportFinding } from "../src/find.ts";
import { calibration, keepDiary, resolve, retiredKeys, score, standings, type DiaryEntry } from "../src/ledger.ts";
import { forecastsFor, learn, type Forecast, type PoolHistory } from "../src/patterns.ts";
import { runOnce, type Memory } from "../src/run.ts";

const DAY = 86_400;
const NOW = new Date();
const TODAY = Math.floor(NOW.getTime() / 1000 / DAY) * DAY;
const iso = (t: number) => new Date(t * 1000).toISOString();
const candle = (t: number, volume: number) => [t, 1, 1, 1, 1, volume];

function forecast(over: Partial<Forecast> = {}): Forecast {
  return {
    id: "2026-12-05:POOL:3d",
    pool: { name: "P / SOL", address: "POOL", link: "https://www.geckoterminal.com/solana/pools/POOL" },
    madeAt: "2026-12-05T18:00:00.000Z",
    day: "2026-12-05",
    checkDay: "2026-12-08",
    pattern: { id: "spike", label: "volume at least 3 times the average of its previous days" },
    probabilityPct: 80,
    cases: 40,
    hits: 32,
    basePct: 40,
    statement: "80% likely that this pool's volume on 2026-12-08 is below half of its volume on 2026-12-05.",
    status: "open",
    question: "fade3",
    horizonDays: 3,
    expect: "below",
    baseLabel: "any pool on any day",
    ...over,
  };
}

const at = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000;
function clientWith(list: number[][]) {
  let requests = 0;
  const fetchImpl = (async () => {
    requests++;
    return new Response(JSON.stringify({ data: { attributes: { ohlcv_list: list } } }), { status: 200 });
  }) as typeof fetch;
  return { client: new Coingecko({ fetchImpl }), requests: () => requests };
}

test("a forecast that the volume will hold is a hit when it holds, and a miss when it falls", async () => {
  const held = [forecast({ expect: "atLeast", question: "hold3" })];
  await resolve(held, clientWith([candle(at("2026-12-08"), 6_000_000), candle(at("2026-12-05"), 7_700_000)]).client, new Date("2026-12-09T08:00:00Z"));
  assert.equal(held[0].status, "hit");

  const fell = [forecast({ expect: "atLeast", question: "hold3" })];
  await resolve(fell, clientWith([candle(at("2026-12-08"), 900_000), candle(at("2026-12-05"), 7_700_000)]).client, new Date("2026-12-09T08:00:00Z"));
  assert.equal(fell[0].status, "miss");
});

test("two forecasts for the same pool are settled with one request", async () => {
  const ledger = [forecast({ id: "a", checkDay: "2026-12-06", horizonDays: 1, question: "fade1" }), forecast({ id: "b" })];
  const { client, requests } = clientWith([candle(at("2026-12-08"), 900_000), candle(at("2026-12-06"), 900_000), candle(at("2026-12-05"), 7_700_000)]);
  const settled = await resolve(ledger, client, new Date("2026-12-09T08:00:00Z"));
  assert.equal(settled.length, 2);
  assert.equal(requests(), 1);
});

/** `hits` of `total` settled forecasts, all made with the same pattern at 80%. */
function liveRecord(total: number, hits: number): Forecast[] {
  return Array.from({ length: total }, (_, i) =>
    forecast({ id: `f${i}`, pool: { name: `P${i} / SOL`, address: `POOL${i}`, link: `https://www.geckoterminal.com/solana/pools/POOL${i}` }, status: i < hits ? "hit" : "miss", resolvedAt: `2026-12-${String(10 + i).padStart(2, "0")}T08:00:00.000Z` }),
  );
}

test("a pattern whose live forecasts keep missing is retired, and the day is on record", () => {
  const bad = standings(liveRecord(10, 3))[0];
  assert.equal(bad.retired, true);
  assert.equal(bad.retiredOn, "2026-12-19");
  assert.equal(bad.statedPct, 80);

  const fine = standings(liveRecord(10, 7))[0]; // 70% against a stated 80% is within what chance explains
  assert.equal(fine.retired, false);

  const early = standings(liveRecord(6, 0))[0]; // too few to judge, however bad
  assert.equal(early.retired, false);
});

test("retirement sticks: later hits do not quietly bring the pattern back", () => {
  const ledger = [...liveRecord(10, 3), ...Array.from({ length: 30 }, (_, i) => forecast({ id: `late${i}`, status: "hit", resolvedAt: `2027-01-${String(1 + (i % 28)).padStart(2, "0")}T08:00:00.000Z` }))];
  assert.equal(standings(ledger)[0].retired, true);
});

function spikeWorld(): PoolHistory[] {
  const start = TODAY - 60 * DAY;
  const pools: PoolHistory[] = [];
  for (let i = 0; i < 80; i++) {
    const s = start + (i % 10) * DAY;
    pools.push({ address: `b${i}`, name: `B${i} / SOL`, createdAt: iso(s + 60), candles: [candle(s, 5_000_000), candle(s + DAY, 800_000), candle(s + 2 * DAY, 100_000), candle(s + 3 * DAY, 30_000)] });
  }
  for (let i = 0; i < 40; i++) {
    pools.push({ address: `s${i}`, name: `S${i} / SOL`, createdAt: iso(start - 300 * DAY), candles: Array.from({ length: 12 }, (_, d) => candle(start + d * DAY, 300_000)) });
  }
  return pools;
}

test("a retired pattern makes no more forecasts", () => {
  const learned = learn(spikeWorld(), NOW.toISOString());
  const fresh: PoolHistory = { address: "new1", name: "NEW / SOL", createdAt: iso(TODAY + 60), candles: [candle(TODAY, 7_700_000)] };
  const before = forecastsFor(fresh, learned, NOW.toISOString());
  assert.equal(before.length, 2);
  const used = new Set(before.map((f) => `${f.question}/${f.pattern.id}`));
  const after = forecastsFor(fresh, learned, NOW.toISOString(), used);
  assert.ok(after.every((f) => !used.has(`${f.question}/${f.pattern.id}`)));
});

test("the diary records a change of mind once, not on every run", () => {
  const learned = learn(spikeWorld(), NOW.toISOString());
  const diary: DiaryEntry[] = [];
  const first = keepDiary(diary, learned, [], "2026-12-06");
  assert.ok(first.length > 0);
  assert.ok(first.every((entry) => entry.kind === "adopted"));
  assert.match(first[0].text, /Started trusting a pattern: when .+ in \d+ of \d+ past cases/);
  assert.equal(keepDiary(diary, learned, [], "2026-12-07").length, 0);

  const ledger = liveRecord(10, 3);
  const retired = keepDiary(diary, null, ledger, "2026-12-20");
  assert.equal(retired.length, 1);
  assert.equal(retired[0].kind, "retired");
  assert.equal(retired[0].date, "2026-12-19");
  assert.match(retired[0].text, /3 of 10 came true, where the agent had stated about 80%/);
  assert.equal(keepDiary(diary, null, ledger, "2026-12-21").length, 0);
  assert.deepEqual([...retiredKeys(ledger)], ["fade3/spike"]);
});

test("a pattern that stops holding after more history is dropped in the diary", () => {
  const diary: DiaryEntry[] = [];
  keepDiary(diary, learn(spikeWorld(), NOW.toISOString()), [], "2026-12-06");
  const dropped = keepDiary(diary, learn([], NOW.toISOString()), [], "2026-12-07");
  assert.ok(dropped.length > 0);
  assert.ok(dropped.every((entry) => entry.kind === "dropped"));
});

test("calibration: when the agent said about 80%, how often did it happen", () => {
  const buckets = calibration([...liveRecord(10, 7), forecast({ id: "open" }), forecast({ id: "low", probabilityPct: 35, status: "miss" })]);
  const eighty = buckets.find((b) => b.from === 80)!;
  assert.equal(eighty.forecasts, 10);
  assert.equal(eighty.statedPct, 80);
  assert.equal(eighty.happenedPct, 70);
  assert.equal(buckets.find((b) => b.from === 30)!.happenedPct, 0);
  assert.equal(buckets.find((b) => b.from === 50)!.happenedPct, null); // nothing said there, nothing claimed
});

test("a settled forecast becomes a finding with the real volumes, hit or miss", () => {
  const missed = forecast({ status: "miss", dayVolumeUsd: 7_700_000, checkVolumeUsd: 6_160_000, call: "c1" });
  const finding = reportFinding(missed, score([missed]))!;
  assert.equal(finding.rule, "report");
  assert.match(finding.what, /did not come true/);
  assert.equal(finding.facts[2].value, 80); // 6.16M is 80% of 7.7M
  assert.equal(finding.facts[4].value, 1);
  assert.equal(finding.facts.length, 5); // one checked forecast is too few to state a score
  const many = Array.from({ length: 20 }, (_, i) => forecast({ id: `m${i}`, probabilityPct: i < 14 ? 80 : 35, basePct: 40, status: i < 14 ? "hit" : "miss", dayVolumeUsd: 100, checkVolumeUsd: 10 }));
  const scored = reportFinding(many[0], score(many))!;
  assert.equal(scored.facts[4].value, 20);
  assert.match(scored.facts[5].label, /how much closer to what happened its percentages were than a plain guess/);
  assert.ok(scored.facts[5].value > 0);
  assert.ok(!scored.facts.some((fact) => /came true/.test(fact.label))); // hits are never handed to the writer as a tally
  assert.equal(reportFinding(forecast(), score([])), null); // still open: nothing to report
});

// ---------- a whole run that reports back ----------

function market(checkCandles: number[][]) {
  const pool = {
    attributes: {
      address: "NEWPOOL",
      name: "NEW / SOL",
      pool_created_at: iso(TODAY - 400 * DAY),
      base_token_price_usd: "0.002",
      reserve_in_usd: "900000",
      volume_usd: { h24: "300000" },
      price_change_percentage: { h24: "1.2" },
      transactions: { h24: { buys: 900, sells: 800 } },
    },
    relationships: { dex: { data: { id: "raydium" } } },
  };
  const fetchImpl = (async (url: string) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.includes("/coins/markets")) return json([{ current_price: 56.33, price_change_percentage_24h_in_currency: -1.2, price_change_percentage_7d_in_currency: -3.5, total_volume: 10_111_895_145 }]);
    if (url.includes("/trending_pools")) return json({ data: url.includes("page=1") ? [pool] : [] });
    if (url.includes("/pools/OLDPOOL/ohlcv/day")) return json({ data: { attributes: { ohlcv_list: checkCandles } } });
    return json({ data: { attributes: { ohlcv_list: [] } } });
  }) as typeof fetch;
  return new Coingecko({ fetchImpl });
}

const brief = { product: "A course on reading Solana pools.", audience: "People who trade new Solana tokens." };
const due = (): Forecast =>
  forecast({
    id: "old:OLDPOOL:3d",
    pool: { name: "OLD / SOL", address: "OLDPOOL", link: "https://www.geckoterminal.com/solana/pools/OLDPOOL" },
    day: iso(TODAY - 5 * DAY).slice(0, 10),
    checkDay: iso(TODAY - 2 * DAY).slice(0, 10),
    probabilityPct: 56,
    statement: `56% likely that this pool's volume on ${iso(TODAY - 2 * DAY).slice(0, 10)} is below half of its volume on ${iso(TODAY - 5 * DAY).slice(0, 10)}.`,
  });

test("the day a forecast comes due, the agent offers the post that reports back on it, even a miss", async () => {
  const memory: Memory = { learned: null, ledger: [due()] };
  const client = market([candle(TODAY - 2 * DAY, 3_600_000), candle(TODAY - 5 * DAY, 4_000_000)]); // volume held: the forecast missed
  let seen = "";
  const ask = async (_system: string, user: string): Promise<Draft> => {
    seen = user;
    return {
      move: "TEACH",
      finding: 0,
      why_today: "The agent's forecast for OLD / SOL came due and it missed.",
      posts: ["I said 56% likely that OLD / SOL volume would fall below half. It did not: $3.6M against $4M, 90% of the day I called. A miss, on the record."],
      visual_title: "Forecast day against checked day",
      visual_facts: [0, 1],
      visual_caption: "Volume on the two days, same scale.",
      measure: "Replies to the post.",
      follow_up: "Post the running record at the end of the week.",
      revisit_signal: "",
    };
  };
  const run = await runOnce(brief, client, ask, () => NOW, memory);
  assert.match(seen, /REPORT: this is the agent settling its own forecast\..+DID NOT COME TRUE/);
  assert.equal(run.card.move, "TEACH");
  assert.equal(run.card.writtenBy, "model");
  assert.equal(run.card.report?.status, "miss");
  assert.equal(run.card.subject, "OLD / SOL");
  assert.equal(run.card.evidence.length, 4);
});

test("PLANTED FAKE: a report that turns a miss into better numbers is rejected", async () => {
  const memory: Memory = { learned: null, ledger: [due()] };
  const client = market([candle(TODAY - 2 * DAY, 3_600_000), candle(TODAY - 5 * DAY, 4_000_000)]);
  const ask = async (): Promise<Draft> => ({
    move: "TEACH",
    finding: 0,
    why_today: "The forecast came due.",
    posts: ["I said 85% likely OLD / SOL volume would fall. It dropped to $1.2M. Called it."],
    visual_title: "Forecast day against checked day",
    visual_facts: [0, 1],
    visual_caption: "Volume on the two days.",
    measure: "Replies.",
    follow_up: "More.",
    revisit_signal: "",
  });
  const run = await runOnce(brief, client, ask, () => NOW, memory);
  assert.equal(run.card.move, "SKIP");
  assert.equal(run.card.writtenBy, "code");
  assert.equal(memory.ledger[0].status, "miss"); // the record itself cannot be talked out of the miss
});
