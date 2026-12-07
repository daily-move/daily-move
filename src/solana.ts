// What the agent does on Solana itself, not through CoinGecko.
//
// 1. Reads: when it looks closer at a pool it counts the pool's transactions
//    straight from a Solana node, as a second source next to CoinGecko.
// 2. Writes: after each run it can write the fingerprint of its record into a
//    Solana memo. From then on nobody, the agent's makers included, can change
//    an old forecast without the page's fingerprint ceasing to match the chain.
//
// The write needs a small wallet of the agent's own (a few cents of SOL for
// fees). Without one the agent says "not stamped" and carries on.
//
// No Solana library is used: a memo transaction is small enough to build here,
// and the tests check every byte of it.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const RPC_URL = "https://api.mainnet-beta.solana.com";
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const LAMPORTS_PER_STAMP = 5_000; // the network fee for one signature

// ---------- base58 ----------

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let text = "";
  for (; value > 0n; value /= 58n) text = ALPHABET[Number(value % 58n)] + text;
  for (const byte of bytes) {
    if (byte !== 0) break;
    text = "1" + text;
  }
  return text;
}

export function unbase58(text: string): Uint8Array {
  let value = 0n;
  for (const char of text) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error("Not base58");
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  for (; value > 0n; value /= 256n) bytes.unshift(Number(value % 256n));
  for (const char of text) {
    if (char !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

// ---------- the node ----------

/** One question to a Solana node. Swappable so the tests never touch the network. */
export type Rpc = (method: string, params: unknown[]) => Promise<any>;

export function rpcOver(url = process.env.SOLANA_RPC_URL || RPC_URL, fetchImpl: typeof fetch = fetch): Rpc {
  return async (method, params) => {
    const response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (!response.ok) throw new Error(`The Solana node answered ${response.status} for ${method}`);
    const answer = (await response.json()) as { result?: unknown; error?: { message?: string } };
    if (answer.error) throw new Error(`The Solana node refused ${method}: ${answer.error.message ?? "no reason given"}`);
    return answer.result;
  };
}

// ---------- reading ----------

export interface Activity {
  transactions: number; // transactions that touched the address in the window
  failed: number; // of those, how many failed
  minutes: number; // the window: up to 60 minutes, shorter when the address is busier than one answer can hold
  newest: string | null; // the newest transaction, so a reader can open it
}

const MOST = 1000; // the most a node returns in one answer

/** How many transactions touched an address in the last hour, read from the chain. */
export async function activityOf(address: string, now: Date, rpc: Rpc): Promise<Activity> {
  const list = ((await rpc("getSignaturesForAddress", [address, { limit: MOST }])) ?? []) as { blockTime: number | null; err: unknown; signature: string }[];
  const end = Math.floor(now.getTime() / 1000);
  const timed = list.filter((item) => typeof item.blockTime === "number") as { blockTime: number; err: unknown; signature: string }[];
  const inHour = timed.filter((item) => item.blockTime > end - 3600);
  // A full answer that does not reach back an hour: the count is for the stretch it does cover.
  const cut = list.length >= MOST && inHour.length === timed.length && timed.length > 0;
  const minutes = cut ? Math.max(1, Math.ceil((end - Math.min(...timed.map((item) => item.blockTime))) / 60)) : 60;
  return { transactions: inHour.length, failed: inHour.filter((item) => item.err !== null).length, minutes, newest: list[0]?.signature ?? null };
}

// ---------- the agent's wallet ----------

export interface Wallet {
  address: string;
  secret: Uint8Array; // 64 bytes: the 32-byte seed, then the 32-byte public key (the usual Solana key file)
}

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI = Buffer.from("302a300506032b6570032100", "hex");

export function newWallet(): Wallet {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { address: base58(pub), secret: Uint8Array.from([...seed, ...pub]) };
}

export function readWallet(file: string): Wallet | null {
  if (!existsSync(file)) return null;
  const secret = Uint8Array.from(JSON.parse(readFileSync(file, "utf8")) as number[]);
  if (secret.length !== 64) throw new Error("The wallet file is not a Solana key file.");
  return { address: base58(secret.subarray(32)), secret };
}

export function writeWallet(file: string, wallet: Wallet): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify([...wallet.secret]), { mode: 0o600 });
}

// ---------- the memo ----------

/** A length the way Solana writes it. */
export function compact(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = n & 0x7f;
    n >>= 7;
    if (n === 0) return [...out, byte];
    out.push(byte | 0x80);
  }
}

/** The message of a transaction with one instruction: a memo, signed by the payer. */
export function memoMessage(payer: string, blockhash: string, memo: string): Uint8Array {
  const data = Buffer.from(memo, "utf8");
  return Uint8Array.from([
    1, 0, 1, // one signer; no read-only signers; one read-only account that does not sign (the memo program)
    ...compact(2), ...unbase58(payer), ...unbase58(MEMO_PROGRAM),
    ...unbase58(blockhash),
    ...compact(1), // one instruction
    1, // the program: account 1
    ...compact(1), 0, // one account: the payer, so the memo program records who signed
    ...compact(data.length), ...data,
  ]);
}

/** The signed transaction, in base64, ready to send. */
export function memoTransaction(wallet: Wallet, blockhash: string, memo: string): string {
  const message = memoMessage(wallet.address, blockhash, memo);
  const key = createPrivateKey({ key: Buffer.concat([PKCS8, wallet.secret.subarray(0, 32)]), format: "der", type: "pkcs8" });
  const signature = sign(null, message, key);
  return Buffer.from([...compact(1), ...signature, ...message]).toString("base64");
}

/** Does a signed transaction carry a valid signature of its payer? */
export function signedBy(transaction: string, address: string): boolean {
  const bytes = Buffer.from(transaction, "base64");
  const key = createPublicKey({ key: Buffer.concat([SPKI, unbase58(address)]), format: "der", type: "spki" });
  return bytes[0] === 1 && verify(null, bytes.subarray(65), key, bytes.subarray(1, 65));
}

// ---------- stamping the record ----------

export interface Stamp {
  at: string; // when it was sent
  hash: string; // the fingerprint of the record that was stamped
  upTo: number; // how many forecasts the record held
  signature: string; // the Solana transaction
  address: string; // the agent's wallet
}

export const memoFor = (hash: string, upTo: number) => `daily-move record ${upTo} ${hash}`;
export const readStamps = (file: string): Stamp[] => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Stamp[]) : []);
export function writeStamps(file: string, stamps: Stamp[]): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(stamps, null, 2));
}

/** Writes the record's fingerprint to Solana, unless that fingerprint is already there. Returns the new stamp, or null. */
export async function stampRecord(stamps: Stamp[], seal: { hash: string; upTo: number }, wallet: Wallet, rpc: Rpc, at: string, pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))): Promise<Stamp | null> {
  if (stamps.some((stamp) => stamp.hash === seal.hash)) return null;
  const balance = Number((await rpc("getBalance", [wallet.address]))?.value ?? 0);
  if (balance < LAMPORTS_PER_STAMP) throw new Error(`the agent's wallet ${wallet.address} holds too little SOL for the fee`);
  const blockhash = String((await rpc("getLatestBlockhash", [{ commitment: "finalized" }])).value.blockhash);
  const signature = String(await rpc("sendTransaction", [memoTransaction(wallet, blockhash, memoFor(seal.hash, seal.upTo)), { encoding: "base64" }]));
  // Sending is not landing: the stamp is written down only when the chain says the transaction is in.
  let landed = false;
  for (let attempt = 0; attempt < 20 && !landed; attempt++) {
    await pause(2000);
    const status = (await rpc("getSignatureStatuses", [[signature]]))?.value?.[0];
    if (status?.err) throw new Error(`Solana refused the stamp ${signature}`);
    landed = status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized";
  }
  if (!landed) throw new Error(`the stamp ${signature} was sent but Solana did not confirm it in time; it is not counted`);
  const stamp: Stamp = { at, hash: seal.hash, upTo: seal.upTo, signature, address: wallet.address };
  stamps.push(stamp);
  return stamp;
}

export const explorerLink = (signature: string) => `https://solscan.io/tx/${signature}`;
