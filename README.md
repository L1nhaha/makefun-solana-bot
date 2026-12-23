# Hourly Solana Trading Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/L1nhaha/makefun-solana-bot/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/L1nhaha/makefun-solana-bot/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript bot for the hourly Solana bars replay (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF), built on the vendored `agent-fun/bars-replay/v1` shim in
`vendor/makefun-bars.ts`. Entry point: `main.ts`, run with `node main.ts`.

## Strategy

Beating equal-weight buy-and-hold over 72 hours is mostly exposure timing: be fully
invested when the broad tape rises, mostly in cash when it falls, and tilt toward the
strongest symbols while invested. Churn is the enemy, so the bot trades on a slow clock
with wide deadbands.

- **Initial entry:** on the first tradeable bar, half the capital is split equally across
  all symbols, so an immediate rally is participated in before any history exists.
- **Scoring (every 12 bars from bar 12):** each symbol gets a volatility-penalised blend
  of its 6h/12h/24h returns.
- **Regime exposure control:** market breadth (share of symbols above their 12-bar EMA)
  and the median 12h return set the gross exposure target — about 95% in a broad
  uptrend, 50% when mixed, 0% (cash) in a broad downtrend.
- **Allocation:** the gross target is split over the top 4 scorers that are trending up
  with positive momentum, score-proportionally and water-filled under the per-symbol
  weight cap so the target is actually deployed.
- **Rebalancing:** to target weights with a 3%-of-equity deadband in both directions;
  sells go first and buys follow one bar later when proceeds have landed.
- **Risk control:** between rebalances only an 8% disaster stop from the highest close
  since entry can force an exit; ordinary noise is ignored.

Decisions depend only on bar closes and account state — no clock, randomness, or
network — so two runs produce byte-identical action logs.

## Local result (dev window)

Graded locally with the competition kit (`grade-local`, process driver) on the frozen
dev window, a falling market: net PnL about -328 USDC on 10,000 USDC starting capital
(30 trades, max drawdown 3.3%, guardrails met), versus about -869 USDC for the
buy-and-hold baseline on the same window.
