# Daily Move

An agent that makes forecasts about Solana pools, checks them itself, and shows whether it was right. Misses included.

**See it running:** [the last run](https://daily-move.github.io/daily-move/) · [the full record](https://daily-move.github.io/daily-move/record.html) · [beat the agent](https://daily-move.github.io/daily-move/play.html). The pages are refreshed by the agent after every hourly run; if it stops, they say so.

Every hour it reads the trading volume of Solana pools from the CoinGecko API, writes down forecasts such as "there is a 62% chance this pool's volume falls by half in the next hour", and later reads the data again to see what happened. Everything it said stays on a public record, with the data request that settles each forecast, so anyone can repeat the check.

It forecasts trading volume only. It never says buy or sell, and it does not trade.

## Screenshots

The last run, with the score on top (8 Dec 2026):

![The last run](docs/screenshots/last-run.png)

The full record: the score, how honest the percentages were, and the agent against four plain guesses:

![The full record](docs/screenshots/full-record.png)

The same page on a phone:

<img src="docs/screenshots/phone.png" alt="The last run on a phone" width="320">

## What it does each hour

1. **Checks** the forecasts that came due, against fresh data, and keeps the request and the rows it read as proof.
2. **Reads the market**: the Solana pools that are trending on CoinGecko right now.
3. **Changes its mind**: a pattern whose live results fall clearly below what it stated is retired, by the agent, and the reason goes into its diary.
4. **Forecasts**: applies the patterns that still hold to the last finished hour or day.
5. **Drafts a post** for a creator about the most useful finding. Nothing is posted: a person approves, edits or skips it. In an edit the words may change; the figures may not.

## How the forecasts are made

- Patterns are learned from past candles of thousands of pools, including pools that died. A pattern is kept only if it beat the plain rate on a first half of the history, again on a second half, and again in the most recent week.
- Errors are measured across pools, not across forecasts: many forecasts on one pool are not independent evidence.
- The rate learned from history is pulled halfway back to the plain rate, then moved by the pattern's own live results. The agent stays silent when it has less than ten points to add to the plain rate.
- One forecast per pool and speed. Only finished hours and days are judged, and since 8 Dec 2026, 02:00 UTC a forecast is only made about a period that has not begun. The record page counts the earlier forecasts that were written down after their period had started.
- The agent stops forecasting at a speed where it is behind: with at least 20 checked forecasts at a speed and a score more than 5% below a plain guess, it makes no more forecasts at that speed and says so in its diary. The last speed standing is never stopped. On 8 Dec 2026 it stopped the daily and six-hour forecasts this way; they stay on the record and in the score.
- Who it is for: people who provide liquidity in new Solana pools, or build on them. They are paid from trading fees, and fees follow volume, so a pool about to lose half its volume matters to them. The first page has a search box (`src/search.ts`): type a pool's name or address and see what the agent has said about it and how its earlier forecasts on that pool went.
- The agent states its own doubts on the record page (`src/doubt.ts`): the range the score falls in when the pools are drawn again at random, the score at each speed, and the score of only those forecasts whose fingerprint was on Solana before their outcome.
- The score is not "how many came true". A 30% forecast is meant to fail most of the time. The score compares how close its percentages were to what happened with a plain guess (a Brier skill score). Four plain guesses are scored on the same forecasts: always 50%, the usual rate for any pool, the rate at which these very forecasts came true, and the rate at which forecasts of the same speed came true (the last two are known only afterwards). The agent is held to the best of the four. The fourth was added on 8 Dec 2026 after a fourth independent review showed it beat the agent where the first three did not. Since the same day the score on top of both pages counts only the strictest set: forecasts written down before their period began and whose fingerprint was on Solana before their outcome. The wider count, of every forecast under the current rules, is stated right under it. A second independent review (7 Dec 2026) showed that comparing only with the usual rate flattered the agent, because it speaks only about pools that are already unusual; the headline fell from about 19% to about 6% when this was fixed.
- The model gives a second opinion, and can earn the say. On up to eight new forecasts each hour (in practice all of them) the model is shown what the statistics do not use (the pool's volume hour by hour, how earlier forecasts on that same pool turned out, and what the closer look found) and states its own percentage before the outcome is known (`src/second.ts`). Both numbers are stored, sealed, and scored on the same forecasts on the record page. The rule for who decides is written in code, not chosen by hand: when 30 second opinions are checked and the model's numbers are closer to what happened than the statistics', the model's percentage becomes the stated one on the new forecasts it studies, with the statistics' number kept beside it; if the model falls behind, it loses the say. Both changes go into the diary. Until then the statistics decide, and the page says so. On the first ten second opinions (8 Dec) the model moved the number on two, by a few points, and on none of the eight checked: it was only shown facts the statistics already used. It is now shown more.
- The whole record is public as files, next to the pages: `forecasts.json`, `chain.json`, `stamps.json`. The history of the `gh-pages` branch shows what the pages said, hour by hour.

## How CoinGecko is used

All market data comes from the CoinGecko API (on-chain endpoints): pool lists, new pools, the pool filter (which also returns dead pools, so the history is not only survivors), hourly and daily OHLCV, and token holders for a closer look. Every figure on the pages traces to one of those requests. Each settled forecast also shows the same request on the public GeckoTerminal API, which needs no key, so a reader can repeat it.

## How Solana is used

Every pool the agent watches is a Solana pool. Beyond that it uses the chain itself in three ways (`src/solana.ts`, no Solana library: the memo transaction is built and signed in this code and every byte is tested).

**It reads the chain as a second source.** When the agent looks closer at a pool, one of its tools counts the pool's transactions straight from a Solana node (`getSignaturesForAddress`): how many touched the pool in the last hour and how many failed. That figure does not come from CoinGecko, and the request is listed on the page with the others.

**It writes its record's fingerprint to the chain.** Every run seals the forecasts it added (`data/chain.json`): each fingerprint depends on all the earlier ones, so changing an old forecast breaks every fingerprint after it. After the run the agent writes the newest fingerprint into a Solana memo, signed by its own wallet. From then on nobody, its makers included, can change an old forecast without the record ceasing to match the chain. The record page links the transaction and says what its memo must read.

The stamp needs a wallet of the agent's own, used only for the memo fee (0.000005 SOL per stamp). `npm run wallet` makes it and shows its address; the secret stays in `local/`, outside the repository. Without a funded wallet the page says "Not on Solana yet" and the agent carries on.

**It is the only database of a game.** On the [game page](https://daily-move.github.io/daily-move/play.html) anyone with a Solana wallet can state their own percentage on one of the agent's open forecasts. Their wallet writes it into a memo, in a transaction that also names the agent's wallet (a transfer of zero lamports; it moves no money, and the player pays only the network fee). There is no server: every hour the agent reads the new memos from the chain (`getSignaturesForAddress`, then `getTransaction`), keeps the ones Solana put in a block before the forecast's period began, one per wallet per forecast, and scores each against its own percentage with the same measure it is scored by. The table of players is rebuilt from the chain every run, and every forecast it counted is in `plays.json` with its transaction. Nothing can be won. The transaction is built in the page with no library (`src/play-client.js`), the tests check it byte for byte against `src/play.ts`, and the wallet is reached through the Wallet Standard.

## Public API

Two JSON files, rewritten after every run. No key, no sign-up, no server: they are served with the pages.

- `https://daily-move.github.io/daily-move/api/v1/open.json`: the forecasts not yet checked, surest first, each with its pool address, its percentage, what history alone said, and when it will be checked.
- `https://daily-move.github.io/daily-move/api/v1/score.json`: the agent's error beside the four plain guesses, on the same checked forecasts, and the stricter score that the pages put on top.
- `https://daily-move.github.io/daily-move/forecasts.json`: every forecast ever made, with the proof kept for each checked one.

`asOf` says when a file was written. If the agent stops, the files stop changing; check `asOf` before trusting them. They are forecasts about volume, not advice (see `TERMS.md`).

There is also a feed of the forecasts it has just checked, hits and misses alike, for a feed reader or a bot: `https://daily-move.github.io/daily-move/api/v1/feed.xml`.

## Run it

Needs Node 24 or newer.

```
npm install
copy .env.example .env      (fill in the keys; never commit .env)
copy brief.example.json brief.json
npm run history             (learns the patterns; takes a while)
npm run run                 (one run of the agent)
npm run serve               (the pages, at http://localhost:4330)
npm run wallet              (the agent's wallet for stamping the record on Solana)
npm run publish             (puts the two read-only pages on the repository's gh-pages branch; after that every run refreshes them)
npm run doctor              (says what is in place and what is missing)
npm test
```

Without a CoinGecko key it falls back to the public data, watches far fewer pools, and a run takes several minutes because the public API allows only a few requests a minute. Without `npm run history` first, a run makes no forecasts. Without a model key it still forecasts and checks, but writes no post.

The writing model is reached in one of two ways. With `ANTHROPIC_API_KEY` set, through the Anthropic API (needed on a server). Without it, through Claude Code if it is installed and signed in on the computer (`src/claude-code.ts`): the model gets no tools, only the text of the findings, and must answer in a fixed JSON shape. Either way every figure it writes is checked against the data before the post is shown.

## Known limits

- The record is young. A few hours of forecasts prove little; the score only means something after days of running.
- The lead is small and may be luck: the record page shows the range, and it has included zero. So far only the hour-by-hour forecasts are ahead of a plain guess; the six-hour and daily ones are behind.
- The first forecasts (made before 19:00 UTC on 6 Dec 2026) judged periods that were still running and stated the raw learned rate. An independent review found that, the rules were changed, and both sets stay on the record, scored separately.
- An hour with no candle is read as no trading. For a pool the API stopped covering this would count as a fall.
- On 8 Dec 2026, from 01:07 to about 02:35 UTC, the record page wrongly said its seals did not match. The model had given its second opinion to two forecasts that were sealed an hour earlier, and the check was hashing that opinion into the old seal. The forecasts themselves had not changed, and the three fingerprints on Solana are untouched. Since then a second opinion given after its forecast was sealed is sealed by the run that gives it (`src/chain.ts`).
- A stamp proves the record has not changed since that stamp. It says nothing about forecasts made before the first stamp, and the hours between a run and its stamp are covered only by the seal.
- Forecasts made before 13:00 UTC on 6 Dec 2026 have no saved run file, and the proof rows of the first 70 checked forecasts were added after the check.
- The game was tested with a stand-in wallet in the browser and by simulating a player's transaction on a Solana node, which accepted it. As of 8 Dec 2026 no real wallet has played it yet.
- It runs on one computer, on a Windows scheduled task. If the computer is off, it misses the hour and says so on the page.

## Licence

MIT. Market data: CoinGecko API. What the pages promise and do not promise: [TERMS.md](TERMS.md).
