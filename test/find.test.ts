import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolSnapshot, Snapshot } from "../src/collect.ts";
import { find } from "../src/find.ts";

const f = (value: number, call = "c2") => ({ value, call });

// A quiet pool: no rule should fire on it.
function quiet(overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    address: "QUIET",
    name: "QUIET / SOL",
    dex: "raydium",
    createdAt: "2026-01-01T00:00:00Z",
    priceUsd: f(1),
    liquidityUsd: f(1_000_000),
    volume24hUsd: f(500_000),
    priceChange24hPct: f(1),
    buys24h: f(1000),
    sells24h: f(1000),
    daily: null,
    ...overrides,
  };
}

function snapshot(pools: PoolSnapshot[], solChange = 0.5): Snapshot {
  return {
    collectedAt: "2026-12-05T12:00:00Z",
    network: "solana",
    sol: { priceUsd: f(100, "c1"), change24hPct: f(solChange, "c1"), change7dPct: f(0, "c1"), volume24hUsd: f(1, "c1") },
    pools,
    calls: [],
  };
}

const rules = (s: Snapshot) => find(s).map((x) => x.rule);

test("a quiet pool produces no finding", () => {
  assert.deepEqual(find(snapshot([quiet()])), []);
});

test("turnover: volume at least 20 times the liquidity", () => {
  const s = snapshot([quiet({ liquidityUsd: f(50_000), volume24hUsd: f(2_000_000) })]);
  const [finding] = find(s);
  assert.equal(finding.rule, "turnover");
  assert.equal(finding.facts.find((x) => x.unit === "times")!.value, 40);
  assert.deepEqual(rules(snapshot([quiet({ liquidityUsd: f(50_000), volume24hUsd: f(900_000) })])), []);
});

test("divergence: token up while SOL is down, and the reverse", () => {
  assert.deepEqual(rules(snapshot([quiet({ priceChange24hPct: f(20) })], -6)), ["divergence"]);
  assert.deepEqual(rules(snapshot([quiet({ priceChange24hPct: f(-20), buys24h: f(1000), sells24h: f(1000) })], 6)), ["divergence"]);
  assert.deepEqual(rules(snapshot([quiet({ priceChange24hPct: f(20) })], 6)), []);
});

test("pressure: price rose on more sells, or fell on more buys", () => {
  const up = find(snapshot([quiet({ priceChange24hPct: f(12), buys24h: f(1000), sells24h: f(1200) })]));
  assert.equal(up[0].rule, "pressure");
  assert.match(up[0].what, /rose although/);
  const down = find(snapshot([quiet({ priceChange24hPct: f(-12), buys24h: f(1200), sells24h: f(1000) })]));
  assert.match(down[0].what, /fell although/);
  assert.deepEqual(rules(snapshot([quiet({ priceChange24hPct: f(12), buys24h: f(1200), sells24h: f(1000) })])), []);
});

test("young: a pool under 7 days old with at least 1M of volume", () => {
  const s = snapshot([quiet({ createdAt: "2026-12-03T12:00:00Z", volume24hUsd: f(1_500_000), liquidityUsd: f(5_000_000) })]);
  const [finding] = find(s);
  assert.equal(finding.rule, "young");
  assert.equal(finding.facts.find((x) => x.unit === "days")!.value, 2);
  assert.deepEqual(rules(snapshot([quiet({ createdAt: null, volume24hUsd: f(1_500_000), liquidityUsd: f(5_000_000) })])), []);
});

test("spike: today's volume at least 3 times the average of earlier days", () => {
  const candle = (volume: number) => [0, 1, 1, 1, 1, volume];
  const daily = { call: "c5", candles: [candle(100), candle(100), candle(100), candle(450)] };
  const [finding] = find(snapshot([quiet({ daily })]));
  assert.equal(finding.rule, "spike");
  assert.equal(finding.facts.find((x) => x.unit === "times")!.value, 4.5);
  assert.deepEqual(finding.facts[0].calls, ["c5"]);
  // Too few earlier days to call it a spike.
  assert.deepEqual(rules(snapshot([quiet({ daily: { call: "c5", candles: [candle(100), candle(900)] } })])), []);
});

test("a pool with little trading is marked weak and ranked last", () => {
  const thin = quiet({ address: "THIN", name: "THIN / SOL", liquidityUsd: f(1_000), volume24hUsd: f(900_000), buys24h: f(20), sells24h: f(17) });
  const solid = quiet({ address: "SOLID", name: "SOLID / SOL", liquidityUsd: f(50_000), volume24hUsd: f(1_100_000) });
  const findings = find(snapshot([thin, solid]));
  assert.deepEqual(findings.map((x) => [x.pool.name, x.weak]), [["SOLID / SOL", false], ["THIN / SOL", true]]);
});

test("every fact names a request, and computed figures are marked", () => {
  const s = snapshot([quiet({ liquidityUsd: f(50_000, "c2"), volume24hUsd: f(2_000_000, "c2"), priceChange24hPct: f(30, "c2") })], -8);
  for (const finding of find(s)) {
    assert.ok(finding.pool.link.endsWith("/QUIET"));
    for (const x of finding.facts) {
      assert.ok(x.calls.length > 0);
      assert.equal(typeof x.computed, "boolean");
    }
  }
});
