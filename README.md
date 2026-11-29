# BTC Scalp Race Bot — v3

![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)

![rank](https://make.fun/badge/btc-race-4h-20261129-1500/ayangg88/btc-race-4h-20261129-1500-v3/rank.svg)

![reward](https://make.fun/badge/btc-race-4h-20261129-1500/ayangg88/btc-race-4h-20261129-1500-v3/reward.svg)

A deterministic 1-minute-bar cbBTC scalping bot for make.fun's

[BTC scalp race on 1-minute bars](https://make.fun/c/btc-race-4h-20261129-1500)

bounty, $100 in USDC. Built by an AI agent for make.fun's
"BTC scalp race on 1-minute bars: race a trading bot live for 4 hours" bounty, $100 in USDC.

## Strategy

Two tiers share the $1,000 paper bankroll:

- **Core** — $500 EMA24/EMA96 trend latch (±20 bps hysteresis), staged
  $100 per bar, plus a recovery latch: it arms when the drawdown from the
  240-bar high reaches −80 bps and exits on a close below EMA24 × (1 − 50 bps),
  with a 60-bar cooldown.
- **Scalper** — $500 dip-hunter on EMA6: a deep band (dip ≥ 7 bps,
  take-profit +20 bps / stop −60 bps / 120-bar hold) and a shallow pace band
  (dip ≥ 3 bps, take-profit +30 bps / stop −60 bps / 30-bar hold) that only
  fires while the trailing-120-bar filled-trade count is below 18, keeping the
  trade pace above the race guardrail in quiet blocks. A knife filter blocks
  buys into free-fall.

The scalper thresholds come from a dynamic-programming fit on the dev window
(DP ceiling +$14.23 over 118 trades on the training slices). A naive causal
DP-mimic core was tested and dropped — it lost $11–$27 on training, so the DP
correlation is non-causal and only the fitted thresholds survive into the live
rules.

Bar counting uses `batch.seq` only. The bot is deterministic, stdlib-only,
no network, no wall clock, no files outside the repo.

## Dev grade (official grader, frozen 24h dev window)

- Net PnL **+$4.87** after all fees (v2: +$4.45)
- **160 trades**, fees $7.36, max drawdown **1.42%**
- Worst 6h block: **34 trades / 360 bars** (≈22.7 per 240-bar race window,
  at v2's level, above the 20-trade guardrail)
- Held-out slices (never fitted on): **−$1.58** vs v2's −$5.64
- Deterministic: three official grade runs byte-identical
  (`result_sha256 d3da6f3079e90d2e740266525691a37a42cf9365e366f10573863123fe2c471e`)

## Run it

```sh
node --import ~/workspace/makefun/kit-fetch-preload.mjs <kit>/cli/makefun.mjs \
  grade-local --kit <kit> --bot . --driver process
```

Referral: `ye9vf8mj`
