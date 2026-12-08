// The game, in the reader's browser. No library: a player's transaction is small enough to build here,
// and the tests check that these bytes are the ones src/play.ts builds.
//
// It talks to the reader's own wallet through the Wallet Standard (Phantom, Solflare, Backpack and others
// announce themselves that way). The wallet shows the transaction and the reader approves it or not.
// Nothing is sent anywhere else, and what the reader locked is remembered only in this browser.
(function (root) {
  "use strict";
  var ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  var MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
  var CHAIN = "solana:mainnet";

  function base58(bytes) {
    var value = 0n, text = "", i;
    for (i = 0; i < bytes.length; i++) value = value * 256n + BigInt(bytes[i]);
    for (; value > 0n; value /= 58n) text = ALPHABET[Number(value % 58n)] + text;
    for (i = 0; i < bytes.length && bytes[i] === 0; i++) text = "1" + text;
    return text;
  }
  function unbase58(text) {
    var value = 0n, bytes = [], i;
    for (i = 0; i < text.length; i++) {
      var digit = ALPHABET.indexOf(text[i]);
      if (digit < 0) throw new Error("Not base58");
      value = value * 58n + BigInt(digit);
    }
    for (; value > 0n; value /= 256n) bytes.unshift(Number(value % 256n));
    for (i = 0; i < text.length && text[i] === "1"; i++) bytes.unshift(0);
    return bytes;
  }
  function compact(n) {
    var out = [];
    for (;;) {
      var byte = n & 0x7f;
      n >>= 7;
      if (n === 0) { out.push(byte); return out; }
      out.push(byte | 0x80);
    }
  }
  function memoFor(id, pct) { return "daily-move play 1 " + pct + " " + id; }
  // The same bytes as playMessage in src/play.ts: a memo signed by the player, and a transfer of zero lamports to the agent.
  function playMessage(payer, agent, blockhash, memo) {
    var data = Array.from(new TextEncoder().encode(memo));
    var zeros = new Array(32).fill(0);
    return Uint8Array.from([1, 0, 2].concat(
      compact(4), unbase58(payer), unbase58(agent), zeros, unbase58(MEMO_PROGRAM),
      unbase58(blockhash),
      compact(2),
      [3], compact(1), [0], compact(data.length), data,
      [2], compact(2), [0, 1], compact(12), [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    ));
  }
  // One empty place for the signature, then the message: the wallet fills the place in.
  function unsigned(message) {
    return Uint8Array.from(compact(1).concat(new Array(64).fill(0), Array.from(message)));
  }
  root.DailyMoveGame = { base58: base58, unbase58: unbase58, memoFor: memoFor, playMessage: playMessage, unsigned: unsigned };
  if (typeof document === "undefined" || !document.getElementById("game")) return;

  var data = JSON.parse(document.getElementById("game").textContent);
  var $ = function (id) { return document.getElementById(id); };
  var MARGIN = 2 * 60000; // a forecast is offered only while there is time to get it on Solana
  var KEY = "daily-move-plays";
  var index = 0, busy = false;

  // ---------- what this browser remembers ----------
  function mine() { try { return JSON.parse(localStorage.getItem(KEY) || "[]"); } catch (e) { return []; } }
  function remember(entry) { try { localStorage.setItem(KEY, JSON.stringify(mine().concat([entry]).slice(-50))); } catch (e) {} }
  function lockedOn(id) { return mine().filter(function (p) { return p.id === id; })[0] || null; }

  // ---------- the forecasts ----------
  function open() { return data.forecasts.filter(function (f) { return f.begins - Date.now() > MARGIN; }); }
  function hhmm(ms) { return new Date(ms).toISOString().slice(11, 16) + " UTC"; }
  function say(text, bad) { var m = $("g-msg"); m.hidden = !text; m.textContent = text || ""; m.className = bad ? "msg bad" : "msg"; }
  function show() {
    var list = open();
    $("g-none").hidden = list.length > 0; $("g-play").hidden = list.length === 0;
    if (!list.length) return;
    var f = list[index % list.length], locked = lockedOn(f.id);
    $("g-pool").textContent = f.pool; $("g-claim").textContent = f.claim; $("g-agent").textContent = f.agentPct + "%";
    $("g-until").textContent = "Open to play until " + hhmm(f.begins) + " · checked after " + hhmm(f.due) + (list.length > 1 ? " · " + list.length + " forecasts open" : "");
    $("g-pick").hidden = !!locked; $("g-locked").hidden = !locked;
    $("g-next").hidden = $("g-another").hidden = list.length < 2;
    $("g-wallets").hidden = true;
    if (locked) {
      $("g-mine").textContent = locked.pct;
      $("g-lockedtext").textContent = "Locked on Solana by wallet " + locked.wallet.slice(0, 4) + "…" + locked.wallet.slice(-4) + ". It joins the table after the agent's next run, at five past the hour, and is scored after " + hhmm(f.due) + ".";
      $("g-tx").href = "https://solscan.io/tx/" + locked.signature;
    }
    return f;
  }
  function yours() {
    var list = mine().slice().reverse(), box = $("g-yourlist");
    $("g-yours").hidden = list.length === 0; box.textContent = "";
    var words = { open: "on the table, waiting for the outcome", closer: "checked: you were closer than the agent", further: "checked: the agent was closer", level: "checked: a draw with the agent" };
    list.forEach(function (p) {
      var li = document.createElement("li"), a = document.createElement("a");
      var state = words[data.known[p.signature]] || (Date.parse(data.asOf) - p.at > 2 * 3600000 ? "not counted: it reached Solana after the period began, or was a second forecast on the same one" : "waiting for the agent's next run");
      li.textContent = p.pool + ": you said " + p.pct + "%, the agent said " + p.agentPct + "%. " + state.charAt(0).toUpperCase() + state.slice(1) + ". ";
      a.href = "https://solscan.io/tx/" + p.signature; a.rel = "noopener"; a.target = "_blank"; a.textContent = "Transaction";
      li.appendChild(a); box.appendChild(li);
    });
    var wallets = list.map(function (p) { return p.wallet; });
    document.querySelectorAll("tr[data-wallet]").forEach(function (row) { if (wallets.indexOf(row.dataset.wallet) >= 0) row.className = "you"; });
  }

  // ---------- the wallet ----------
  var wallets = [];
  function usable(w) { return w && w.features && w.features["standard:connect"] && w.features["solana:signAndSendTransaction"]; }
  var api = { register: function () { for (var i = 0; i < arguments.length; i++) if (usable(arguments[i]) && wallets.indexOf(arguments[i]) < 0) wallets.push(arguments[i]); return function () {}; } };
  window.addEventListener("wallet-standard:register-wallet", function (event) { try { event.detail(api); } catch (e) {} });
  try { window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api })); } catch (e) {}

  function rpc(method, params) {
    var urls = data.rpc.slice();
    function attempt() {
      var url = urls.shift();
      return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: params }) })
        .then(function (r) { return r.json(); })
        .then(function (j) { if (!j.result) throw new Error("no answer"); return j.result; })
        .catch(function (e) { if (urls.length) return attempt(); throw e; });
    }
    return attempt();
  }

  function lock(wallet) {
    var f = show(), pct = Number($("g-slider").value);
    if (!f || busy) return;
    busy = true; $("g-lock").disabled = true; $("g-wallets").hidden = true;
    say("Waiting for your wallet…");
    var account;
    wallet.features["standard:connect"].connect()
      .then(function (connected) {
        var accounts = (connected && connected.accounts) || wallet.accounts || [];
        account = accounts.filter(function (a) { return (a.chains || []).indexOf(CHAIN) >= 0; })[0] || accounts[0];
        if (!account) throw new Error("the wallet gave no account");
        return rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
      })
      .then(function (latest) {
        if (f.begins - Date.now() < 30000) throw new Error("this forecast's period is about to begin; pick another");
        var tx = unsigned(playMessage(account.address, data.agent, latest.value.blockhash, memoFor(f.id, pct)));
        say("Approve the transaction in your wallet. It moves no money.");
        return wallet.features["solana:signAndSendTransaction"].signAndSendTransaction({ account: account, chain: CHAIN, transaction: tx });
      })
      .then(function (out) {
        var signature = base58((out[0] || out).signature);
        remember({ id: f.id, pool: f.pool, pct: pct, agentPct: f.agentPct, wallet: account.address, signature: signature, at: Date.now() });
        say(""); show(); yours();
      })
      .catch(function (e) { say("Nothing was locked: " + String((e && e.message) || e).slice(0, 140) + ".", true); })
      .then(function () { busy = false; $("g-lock").disabled = false; });
  }

  $("g-slider").oninput = function () { $("g-pct").textContent = $("g-slider").value; };
  $("g-next").onclick = $("g-another").onclick = function () { index++; say(""); show(); };
  $("g-lock").onclick = function () {
    if (!wallets.length) {
      var box = $("g-msg"); say("No Solana wallet was found in this browser. Install Phantom, Solflare or Backpack, or on a phone ");
      var a = document.createElement("a"); a.href = "https://phantom.app/ul/browse/" + encodeURIComponent(location.href) + "?ref=" + encodeURIComponent(location.origin); a.textContent = "open this page in Phantom";
      box.appendChild(a); box.appendChild(document.createTextNode("."));
      return;
    }
    if (wallets.length === 1) { lock(wallets[0]); return; }
    var choose = $("g-wallets"); choose.textContent = ""; choose.hidden = false;
    wallets.forEach(function (w) {
      var b = document.createElement("button"); b.className = "btn"; b.textContent = "Use " + String(w.name || "wallet").slice(0, 30); b.onclick = function () { lock(w); };
      choose.appendChild(b);
    });
  };
  show(); yours();
  setInterval(function () { if (!busy) show(); }, 60000);
})(typeof window !== "undefined" ? window : globalThis);
