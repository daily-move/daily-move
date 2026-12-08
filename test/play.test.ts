// The game: a player's forecast is a Solana memo; the agent keeps only those that were on Solana
// before the period began, and scores each against its own percentage. Nothing here touches the network.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { accept, beginsAt, board, collectPlays, parsePlay, playMemo, playMessage, playable, renderPlay, verdictOf, type Play, type PlayStore } from "../src/play.ts";
import { FILE_LINKS, pagesNav } from "../src/page.ts";
import { MEMO_PROGRAM, base58, newWallet, unbase58, type Rpc } from "../src/solana.ts";
import type { Forecast } from "../src/patterns.ts";

const START = Date.parse("2026-12-08T14:00:00Z") / 1000;
const forecast = (over: Partial<Forecast> = {}): Forecast =>
  ({
    id: "2026-12-08 11:00 UTC:PoolAddress:3h:r2",
    pool: { name: "Bonk / SOL", address: "PoolAddress", link: "https://www.geckoterminal.com/solana/pools/PoolAddress" },
    madeAt: "2026-12-08T12:06:00.000Z",
    day: "2026-12-08 11:00 UTC",
    checkDay: "2026-12-08 14:00 UTC",
    pattern: { id: "spike", label: "a spike" },
    probabilityPct: 68,
    cases: 100,
    hits: 68,
    basePct: 37,
    statement: "68% likely that this pool's volume in the hour from 2026-12-08 14:00 UTC is below half of its volume in the hour from 2026-12-08 11:00 UTC.",
    status: "open",
    grain: "1h",
    start: START - 3 * 3600,
    checkStart: START,
    rules: 2,
    ...over,
  }) as Forecast;

const AGENT = newWallet().address;
const PLAYER = newWallet().address;
const play = (over: Partial<Play> = {}): Play => ({ signature: "sig1", wallet: PLAYER, forecastId: forecast().id, pct: 80, at: "2026-12-08T13:10:00.000Z", ...over });
const empty = (): PlayStore => ({ newest: null, plays: [] });

test("a player's memo says a whole percentage and the forecast it is about, and nothing else passes", () => {
  const memo = playMemo(forecast().id, 80);
  assert.equal(memo, "daily-move play 1 80 2026-12-08 11:00 UTC:PoolAddress:3h:r2");
  assert.deepEqual(parsePlay(memo), { pct: 80, forecastId: forecast().id });
  for (const bad of ["daily-move play 1 0 x", "daily-move play 1 100 x", "daily-move play 1 8.5 x", "daily-move play 2 80 x", "daily-move record 834 abc", "daily-move play 1 80 "]) assert.equal(parsePlay(bad), null, bad);
});

test("a player's transaction is a memo and a transfer of nothing to the agent, and the browser builds the same bytes", () => {
  const blockhash = base58(new Uint8Array(32).fill(7));
  const memo = playMemo(forecast().id, 80);
  const message = playMessage(PLAYER, AGENT, blockhash, memo);
  assert.deepEqual([...message.subarray(0, 4)], [1, 0, 2, 4]); // one signer, two programs that only read, four accounts
  assert.deepEqual([...message.subarray(4, 36)], [...unbase58(PLAYER)]);
  assert.deepEqual([...message.subarray(36, 68)], [...unbase58(AGENT)]);
  assert.deepEqual([...message.subarray(68, 100)], new Array(32).fill(0)); // the system program
  assert.deepEqual([...message.subarray(100, 132)], [...unbase58(MEMO_PROGRAM)]);
  assert.ok(Buffer.from(message).includes(Buffer.from(memo)));
  // The transfer: instruction 2 of the system program, and eight zero bytes for the amount.
  assert.deepEqual([...message.subarray(-17)], [2, 2, 0, 1, 12, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

  const sandbox: { DailyMoveGame?: any; TextEncoder: typeof TextEncoder; Uint8Array: typeof Uint8Array } = { TextEncoder, Uint8Array };
  vm.runInNewContext(readFileSync(new URL("../src/play-client.js", import.meta.url), "utf8"), sandbox);
  const game = sandbox.DailyMoveGame;
  assert.equal(game.memoFor(forecast().id, 80), memo);
  assert.deepEqual([...game.playMessage(PLAYER, AGENT, blockhash, memo)], [...message]);
  assert.equal(game.base58(Uint8Array.from(unbase58(AGENT))), AGENT);
  const tx = game.unsigned(message);
  assert.equal(tx.length, 1 + 64 + message.length);
  assert.deepEqual([...tx.subarray(0, 65)], [1, ...new Array(64).fill(0)]); // one empty place for the wallet's signature
});

test("a forecast counts only when it was on Solana before the period began, once per wallet", () => {
  const ledger = [forecast()];
  const store = empty();
  assert.equal(beginsAt(ledger[0]), START * 1000);
  assert.equal(accept(store, ledger, play()), true);
  assert.equal(accept(store, ledger, play({ signature: "sig2", pct: 20 })), false, "a second forecast by the same wallet");
  assert.equal(accept(store, ledger, play({ signature: "sig3", wallet: newWallet().address, at: "2026-12-08T14:00:00.000Z" })), false, "the period had begun");
  assert.equal(accept(store, ledger, play({ signature: "sig4", wallet: newWallet().address, at: "2026-12-08T12:00:00.000Z" })), false, "before the agent's forecast existed");
  assert.equal(accept(store, ledger, play({ signature: "sig5", wallet: newWallet().address, forecastId: "unknown" })), false);
  assert.equal(accept(store, ledger, play({ signature: "sig6", wallet: "<script>" })), false);
  assert.equal(accept(store, ledger, play({ signature: "sig7", wallet: newWallet().address, pct: 100 })), false);
  assert.equal(store.plays.length, 1);
});

test("the agent reads the players' memos from Solana, skips its own and the failed, and remembers where it stopped", async () => {
  const ledger = [forecast()];
  const other = newWallet().address;
  const at = Date.parse("2026-12-08T13:10:00Z") / 1000;
  const memo = playMemo(ledger[0].id, 80);
  const tx = (wallet: string, text: string) => ({ meta: { err: null }, transaction: { message: { accountKeys: [{ pubkey: wallet }, { pubkey: AGENT }], instructions: [{ programId: MEMO_PROGRAM, program: "spl-memo", parsed: text }, { programId: "11111111111111111111111111111111", parsed: { type: "transfer" } }] } } });
  const chain: Record<string, any> = { good: tx(PLAYER, memo), own: tx(AGENT, memo), late: tx(other, playMemo(ledger[0].id, 30)), again: tx(PLAYER, playMemo(ledger[0].id, 10)) };
  const asked: unknown[][] = [];
  const rpc: Rpc = async (method, params) => {
    asked.push([method, ...params]);
    if (method === "getTransaction") return chain[params[0] as string];
    // Newest first, as a node answers.
    return (params[1] as { until?: string }).until
      ? []
      : [
          { signature: "again", blockTime: at + 60, err: null, memo: `[40] ${playMemo(ledger[0].id, 10)}` },
          { signature: "late", blockTime: START + 5, err: null, memo: `[40] ${playMemo(ledger[0].id, 30)}` },
          { signature: "failed", blockTime: at, err: { InstructionError: [] }, memo: `[40] ${memo}` },
          { signature: "stamp", blockTime: at, err: null, memo: "[86] daily-move record 834 abc" },
          { signature: "own", blockTime: at, err: null, memo: `[40] ${memo}` },
          { signature: "good", blockTime: at, err: null, memo: `[40] ${memo}` },
        ];
  };
  const store = empty();
  assert.equal(await collectPlays(store, AGENT, ledger, rpc, 200, async () => {}), 1);
  assert.deepEqual(store.plays, [{ signature: "good", wallet: PLAYER, forecastId: ledger[0].id, pct: 80, at: new Date(at * 1000).toISOString() }]);
  assert.equal(store.newest, "again");
  assert.deepEqual(asked.filter((a) => a[0] === "getTransaction").map((a) => a[1]), ["good", "own", "late", "again"], "the stamp and the failed one are not fetched");
  assert.equal(await collectPlays(store, AGENT, ledger, rpc, 200, async () => {}), 0);
  assert.deepEqual((asked.at(-1) as any[])[2], { limit: 1000, until: "again" });
});

test("a node that stops answering ends the look early and the rest waits", async () => {
  const ledger = [forecast()];
  const at = Date.parse("2026-12-08T13:10:00Z") / 1000;
  const rpc: Rpc = async (method) => {
    if (method === "getTransaction") throw new Error("429");
    return [{ signature: "b", blockTime: at, err: null, memo: `[40] ${playMemo(ledger[0].id, 80)}` }, { signature: "a", blockTime: at, err: null, memo: "[5] hello" }];
  };
  const store = empty();
  assert.equal(await collectPlays(store, AGENT, ledger, rpc, 200, async () => {}), 0);
  assert.equal(store.newest, "a", "the one that could not be read is asked for again next run");
});

test("closer means a smaller gap to what happened, and the table puts the players furthest ahead first", () => {
  const hit = forecast({ status: "hit" });
  const miss = forecast({ id: "second", status: "miss" });
  const open = forecast({ id: "third" });
  assert.equal(verdictOf(play({ pct: 80 }), hit), "closer");
  assert.equal(verdictOf(play({ pct: 60 }), hit), "further");
  assert.equal(verdictOf(play({ pct: 68 }), hit), "level");
  assert.equal(verdictOf(play({ pct: 80 }), miss), "further");
  assert.equal(verdictOf(play(), open), "open");
  const other = newWallet().address;
  const newcomer = newWallet().address;
  const rows = board(
    [play({ pct: 80 }), play({ signature: "s2", forecastId: "second", pct: 90 }), play({ signature: "s3", wallet: other, pct: 90 }), play({ signature: "s4", wallet: newcomer, forecastId: "third" }), play({ signature: "s5", forecastId: "third" })],
    [hit, miss, open],
  );
  assert.deepEqual(rows.map((r) => r.wallet), [other, PLAYER, newcomer]);
  assert.deepEqual(rows[1], { wallet: PLAYER, checked: 2, closer: 1, further: 1, level: 0, open: 1 });
});

test("the game page offers only forecasts whose period has not begun, and shows the table", () => {
  const now = new Date("2026-12-08T13:00:00Z");
  const begun = forecast({ id: "begun", checkStart: START - 7200 });
  const done = forecast({ id: "done", status: "hit", pool: { name: "<b>Odd</b> / SOL", address: "x", link: "" } });
  const ledger = [forecast(), begun, done];
  assert.deepEqual(playable(ledger, now).map((f) => f.id), [forecast().id]);
  assert.equal(playable(ledger, now)[0].claim, "This pool's volume in the hour from 2026-12-08 14:00 UTC is below half of its volume in the hour from 2026-12-08 11:00 UTC.");
  const html = renderPlay({ ledger, store: { newest: null, plays: [play({ forecastId: "done" })] }, agent: AGENT, now });
  const data = JSON.parse(/<script type="application\/json" id="game">(.*?)<\/script>/s.exec(html)?.[1] ?? "");
  assert.equal(data.agent, AGENT);
  assert.deepEqual(data.forecasts.map((f: { id: string }) => f.id), [forecast().id]);
  assert.deepEqual(data.known, { sig1: "closer" });
  assert.ok(html.includes("Players were closer than the agent on 1 of 1 checked forecast."));
  assert.ok(html.includes("&lt;b&gt;Odd&lt;/b&gt; / SOL") && !html.includes("<b>Odd</b>"));
  assert.ok(html.includes(`data-wallet="${PLAYER}"`));
  // With no wallet for the agent there is nowhere to send a forecast.
  const none = renderPlay({ ledger, store: empty(), agent: null, now });
  assert.ok(none.includes('"forecasts":[]') && none.includes("Nobody has played yet"));
});

test("the pages link to the game only where it exists", () => {
  assert.ok(pagesNav(FILE_LINKS, "play").includes('<a href="play.html" aria-current="page">Beat the agent</a>'));
  assert.ok(!pagesNav({ run: "/", record: "/record" }, "run").includes("Beat the agent"));
});
