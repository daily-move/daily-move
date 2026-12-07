// What the agent does on Solana itself: counting a pool's transactions from a
// node, and writing the record's fingerprint into a memo. No test touches the
// network or holds a real key.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stampBlock } from "../src/record.ts";
import { LAMPORTS_PER_STAMP, MEMO_PROGRAM, activityOf, base58, compact, memoFor, memoMessage, memoTransaction, newWallet, readWallet, signedBy, stampRecord, unbase58, writeWallet, type Rpc, type Stamp } from "../src/solana.ts";

const NOW = new Date("2026-12-07T08:05:00Z");
const T = Math.floor(NOW.getTime() / 1000);
const BLOCKHASH = base58(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const HASH = "ab".repeat(32);

test("base58 and Solana's lengths are written the way the chain reads them", () => {
  assert.equal(unbase58(MEMO_PROGRAM).length, 32);
  assert.equal(base58(unbase58(MEMO_PROGRAM)), MEMO_PROGRAM);
  assert.equal(base58(Uint8Array.from([0, 0, 1])), "112"); // leading zeros are kept
  assert.equal(base58(new Uint8Array(32)), "1".repeat(32)); // the system program's address
  assert.deepEqual(compact(5), [5]);
  assert.deepEqual(compact(127), [127]);
  assert.deepEqual(compact(128), [128, 1]);
  assert.deepEqual(compact(300), [172, 2]);
  assert.throws(() => unbase58("0OIl"), /Not base58/);
});

test("the memo transaction: one signer, one instruction to the memo program, carrying exactly the fingerprint", () => {
  const wallet = newWallet();
  const memo = memoFor(HASH, 541);
  assert.equal(memo, `daily-move record 541 ${HASH}`);
  const message = Buffer.from(memoMessage(wallet.address, BLOCKHASH, memo));
  assert.deepEqual([...message.subarray(0, 4)], [1, 0, 1, 2]);
  assert.equal(base58(message.subarray(4, 36)), wallet.address);
  assert.equal(base58(message.subarray(36, 68)), MEMO_PROGRAM);
  assert.equal(base58(message.subarray(68, 100)), BLOCKHASH);
  assert.deepEqual([...message.subarray(100, 105)], [1, 1, 1, 0, memo.length]);
  assert.equal(message.subarray(105).toString("utf8"), memo);

  const transaction = memoTransaction(wallet, BLOCKHASH, memo);
  assert.equal(signedBy(transaction, wallet.address), true);
  assert.equal(signedBy(transaction, newWallet().address), false); // someone else's key does not match
  const tampered = Buffer.from(transaction, "base64");
  tampered[tampered.length - 1] ^= 1; // one character of the fingerprint changed
  assert.equal(signedBy(tampered.toString("base64"), wallet.address), false);
});

test("the wallet file is the usual Solana key file and reads back to the same address", () => {
  const file = join(mkdtempSync(join(tmpdir(), "daily-move-wallet-")), "local", "wallet.json");
  assert.equal(readWallet(file), null);
  const wallet = newWallet();
  writeWallet(file, wallet);
  const back = readWallet(file)!;
  assert.equal(back.address, wallet.address);
  assert.equal(back.secret.length, 64);
  assert.equal(signedBy(memoTransaction(back, BLOCKHASH, "x"), wallet.address), true);
});

test("the agent counts a pool's transactions from the chain, and says so when the pool is too busy for a full hour", async () => {
  const quiet: Rpc = async (method, params) => {
    assert.equal(method, "getSignaturesForAddress");
    assert.deepEqual(params, ["POOL", { limit: 1000 }]);
    return [
      { signature: "new", blockTime: T - 60, err: null },
      { signature: "bad", blockTime: T - 600, err: { InstructionError: [] } },
      { signature: "old", blockTime: T - 7200, err: null }, // more than an hour ago: not counted
      { signature: "untimed", blockTime: null, err: null },
    ];
  };
  assert.deepEqual(await activityOf("POOL", NOW, quiet), { transactions: 2, failed: 1, minutes: 60, newest: "new" });

  // A thousand transactions in ten minutes: the count is for those ten minutes, not for an hour.
  const busy: Rpc = async () => Array.from({ length: 1000 }, (_, i) => ({ signature: `s${i}`, blockTime: T - Math.floor((i * 600) / 1000), err: i % 4 === 0 ? {} : null }));
  assert.deepEqual(await activityOf("POOL", NOW, busy), { transactions: 1000, failed: 250, minutes: 10, newest: "s0" });
  assert.deepEqual(await activityOf("POOL", NOW, async () => []), { transactions: 0, failed: 0, minutes: 60, newest: null });
});

const NO_WAIT = async () => {};
function node(balance: number, confirms = true) {
  const sent: string[] = [];
  const rpc: Rpc = async (method, params) => {
    if (method === "getBalance") return { value: balance };
    if (method === "getLatestBlockhash") return { value: { blockhash: BLOCKHASH } };
    if (method === "sendTransaction") {
      sent.push(params[0] as string);
      return "SIGNATURE" + sent.length;
    }
    if (method === "getSignatureStatuses") return { value: [confirms ? { err: null, confirmationStatus: "confirmed" } : null] };
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, sent };
}

test("stamping: the fingerprint goes to Solana once, signed by the agent, and never twice", async () => {
  const wallet = newWallet();
  const stamps: Stamp[] = [];
  const { rpc, sent } = node(1_000_000);
  const stamp = await stampRecord(stamps, { hash: HASH, upTo: 541 }, wallet, rpc, NOW.toISOString(), NO_WAIT);
  assert.deepEqual(stamp, { at: NOW.toISOString(), hash: HASH, upTo: 541, signature: "SIGNATURE1", address: wallet.address });
  assert.equal(signedBy(sent[0], wallet.address), true);
  assert.ok(Buffer.from(sent[0], "base64").toString("latin1").endsWith(`daily-move record 541 ${HASH}`));
  // Same fingerprint again: nothing is sent.
  assert.equal(await stampRecord(stamps, { hash: HASH, upTo: 541 }, wallet, rpc, NOW.toISOString(), NO_WAIT), null);
  assert.equal(sent.length, 1);
  // A new fingerprint is a new stamp.
  await stampRecord(stamps, { hash: "cd".repeat(32), upTo: 560 }, wallet, rpc, NOW.toISOString(), NO_WAIT);
  assert.equal(stamps.length, 2);
  // Sent but never confirmed by the chain: it is not written down as a stamp.
  const lost = node(1_000_000, false);
  const none: Stamp[] = [];
  await assert.rejects(stampRecord(none, { hash: "ef".repeat(32), upTo: 600 }, wallet, lost.rpc, NOW.toISOString(), NO_WAIT), /did not confirm it in time; it is not counted/);
  assert.equal(lost.sent.length, 1);
  assert.equal(none.length, 0);
});

test("stamping: an empty wallet sends nothing and says why", async () => {
  const { rpc, sent } = node(LAMPORTS_PER_STAMP - 1);
  const stamps: Stamp[] = [];
  await assert.rejects(stampRecord(stamps, { hash: HASH, upTo: 1 }, newWallet(), rpc, NOW.toISOString()), /holds too little SOL for the fee/);
  assert.equal(sent.length, 0);
  assert.equal(stamps.length, 0);
});

test("the record page shows a stamp only when it matches a seal, with the transaction and how to check it", () => {
  const chain = [{ at: "2026-12-07T07:06:00.000Z", upTo: 520, hash: "11".repeat(32) }, { at: "2026-12-07T08:06:00.000Z", upTo: 541, hash: HASH }];
  assert.match(stampBlock(chain, []), /Not on Solana yet/);
  const stamp: Stamp = { at: "2026-12-07T08:06:10.000Z", hash: HASH, upTo: 541, signature: "5igNaTuRe", address: "AgentAddr" };
  const html = stampBlock(chain, [stamp]);
  assert.match(html, /✓ Stamped on Solana/);
  assert.match(html, /href="https:\/\/solscan\.io\/tx\/5igNaTuRe"/);
  assert.match(html, new RegExp(`daily-move record 541 ${HASH}`));
  assert.match(html, /covers the first 541 forecasts\./);
  // A stamp of a fingerprint the record does not have is not shown as proof.
  assert.match(stampBlock(chain, [{ ...stamp, hash: "ff".repeat(32) }]), /Not on Solana yet/);
  // The newest run not stamped yet: said plainly.
  assert.match(stampBlock(chain, [{ ...stamp, hash: "11".repeat(32), upTo: 520 }]), /the newest run is not stamped yet/);
  // Nothing from the stamp file can inject markup.
  assert.doesNotMatch(stampBlock(chain, [{ ...stamp, signature: '"><script>', address: "<b>" }]), /<script>|<b>/);
});
