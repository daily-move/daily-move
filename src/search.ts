// "Is your pool on its list?": a visitor types a pool's name or address and sees what the agent
// has said about it and how its earlier forecasts on that pool went. Everything is already in the
// page; nothing is sent anywhere.

import { dueAt, underCurrentRules } from "./ledger.ts";
import { clock, dayOf } from "./page.ts";
import type { Forecast } from "./patterns.ts";

export interface PoolEntry {
  n: string; // name
  a: string; // address
  l: string; // its page on GeckoTerminal
  s?: string; // the open forecast it is most sure of, in its own words
  p?: number; // its percentage
  d?: string; // when it is checked
  c: number; // forecasts on this pool checked so far
  h: number; // of those, how many happened
}

/** One entry per pool the agent has spoken about under its current rules. */
export function poolIndex(ledger: Forecast[], now: Date): PoolEntry[] {
  const pools = new Map<string, { entry: PoolEntry; open: Forecast | null }>();
  for (const f of underCurrentRules(ledger)) {
    const seen = pools.get(f.pool.address) ?? { entry: { n: f.pool.name, a: f.pool.address, l: f.pool.link, c: 0, h: 0 }, open: null };
    if (f.status === "hit" || f.status === "miss") {
      seen.entry.c++;
      if (f.status === "hit") seen.entry.h++;
    } else if (f.status === "open" && dueAt(f) > now.getTime() && (!seen.open || f.probabilityPct > seen.open.probabilityPct)) seen.open = f;
    pools.set(f.pool.address, seen);
  }
  return [...pools.values()]
    .map(({ entry, open }) => (open ? { ...entry, s: open.statement, p: open.probabilityPct, d: `${dayOf(new Date(dueAt(open)))}, ${clock(new Date(dueAt(open)))}` } : entry))
    .sort((a, b) => Number(b.s !== undefined) - Number(a.s !== undefined) || a.n.localeCompare(b.n));
}

export const NOTHING_SAID = "The agent has said nothing about that pool. It speaks only about trending Solana pools where a pattern it trusts applies.";

/** The search box, its data and its script. Pool names come from outside, so they are only ever written as text. */
export function searchBlock(ledger: Forecast[], now: Date): string {
  const index = poolIndex(ledger, now);
  if (index.length === 0) return "";
  const data = JSON.stringify(index).replace(/</g, "\\u003c");
  return `<style>${SEARCH_CSS}</style><div class="find">
      <label for="poolq"><b>Is your pool on its list?</b> <span class="small">${index.length} pools so far</span></label>
      <input id="poolq" type="search" placeholder="Pool name or address" autocomplete="off" spellcheck="false">
      <ul class="res" id="poolr"></ul>
      <p class="small" id="poolnone" hidden>${NOTHING_SAID}</p>
    </div>
    <script type="application/json" id="pooldata">${data}</script>
    <script>${SEARCH_SCRIPT}</script>`;
}

export const SEARCH_CSS = `
  .find{margin-top:16px;padding-top:14px;border-top:1px solid var(--line)}
  .find label{display:block;margin-bottom:8px}
  .find input{width:100%;box-sizing:border-box;min-height:44px;padding:9px 12px;border:1.5px solid #cfd7e4;border-radius:10px;font:inherit;color:var(--ink);background:#fff}
  .find input:focus{outline:2px solid var(--accent);outline-offset:1px}
  .find .res{margin-top:10px}
`;

const SEARCH_SCRIPT = `
  (function () {
    var data = JSON.parse(document.getElementById("pooldata").textContent), q = document.getElementById("poolq"), out = document.getElementById("poolr"), none = document.getElementById("poolnone");
    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    q.oninput = function () {
      var v = q.value.trim().toLowerCase();
      out.textContent = "";
      if (v.length < 2) { none.hidden = true; return; }
      var found = data.filter(function (p) { var a = p.a.toLowerCase(); return p.n.toLowerCase().indexOf(v) >= 0 || a === v || (v.length >= 6 && a.indexOf(v) === 0); }).slice(0, 8);
      none.hidden = found.length > 0;
      found.forEach(function (p) {
        var li = el("li"), hd = el("div", "hd"), b = el("b"), a = el("a", null, p.n);
        a.href = p.l; a.rel = "noopener"; b.appendChild(a); b.appendChild(el("span", "small", " " + p.a.slice(0, 4) + "…" + p.a.slice(-4))); hd.appendChild(b);
        if (p.s) hd.appendChild(el("span", "tag open num", p.p + "%"));
        li.appendChild(hd);
        li.appendChild(el("div", "s", p.s ? p.s + " Checked after " + p.d + "." : "No open forecast on this pool right now."));
        li.appendChild(el("div", "s", p.c ? "Its earlier forecasts on this pool: " + p.c + " checked, " + p.h + " happened." : "No forecast on this pool has been checked yet."));
        out.appendChild(li);
      });
    };
  })();
`;
