// The agent's own small wallet, used only to pay the fee of the memo that
// stamps the record on Solana (0.000005 SOL per stamp). It never trades and
// never sends SOL to anyone.
//
// `npm run wallet` creates the wallet the first time and shows its address and
// balance. The secret stays in local/wallet.json, which is not in the
// repository, and is never printed.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LAMPORTS_PER_STAMP, newWallet, readWallet, rpcOver, writeWallet } from "./solana.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = join(root, "local", "wallet.json");
let wallet = readWallet(file);
if (!wallet) {
  wallet = newWallet();
  writeWallet(file, wallet);
  console.log("A new wallet was made for the agent. Its secret is in local/wallet.json: keep that file private, and never send it to anyone.");
}
console.log(`\nThe agent's address:\n${wallet.address}\n`);
try {
  const lamports = Number((await rpcOver()("getBalance", [wallet.address]))?.value ?? 0);
  console.log(`Balance: ${lamports / 1e9} SOL, enough for ${Math.floor(lamports / LAMPORTS_PER_STAMP)} stamps.`);
  if (lamports < LAMPORTS_PER_STAMP) console.log("Send a small amount of SOL to the address above (0.01 SOL pays for 2,000 stamps). Send only a little: this wallet lives on this computer.");
} catch (error) {
  console.log(`Could not read the balance (${(error as Error).message}).`);
}
