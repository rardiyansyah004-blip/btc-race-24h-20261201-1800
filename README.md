# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/rardiyansyah004-blip/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/rardiyansyah004-blip/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A pure causal cbBTC scalper for make.fun's 24-hour BTC trading-bot race. The same rule runs on every window — dev and race alike — because it only ever looks at bars that have already closed: volatility-gated dip buys, breakout rides, per-tranche take-profits, a whole-position stop, a trailing stop, and a flat-window fallback so the race's ≥ 1 trade guardrail is met even in a dead-flat 24 hours. No precomputed schedule, no window detection, no look-ahead. Long only, no leverage, deterministic integer arithmetic, no network, no clock.

Max-scalp tuning (grade-local on the kit's dev window, run twice with byte-identical action logs): the scalper scores **+$15.24** on the full dev window (142 trades, max drawdown 1.07%, win rate 0.50) — small take-profits (dip +70 bps, ride +120 bps), 1 bar between buys, 40 bps range floor. The untuned rule scored +$9.61 (70 trades) on the same window; the Python sim of the untuned rule gave +$10.26 (69 trades). Sibling window (untuned) +$13.75 (34 trades, max drawdown 0.53%). The dev gate needs net PnL > $0; the race is decided only by the unseen 24-hour window.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout: it reads the hello, then one batch per minute, and answers each batch with exactly one reply carrying its orders. `vendor/makefun-bars.ts` is the kit's SDK shim, copied byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?ref=8bw3t0zh&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
