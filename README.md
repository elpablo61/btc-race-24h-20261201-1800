# BTC Race 24H — Trend Rider + Dip Scalp

[![make.fun](https://img.shields.io/badge/make.fun-btc--race--24h--20261201--1800-blue)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://img.shields.io/badge/rank-unranked-lightgrey)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![entries](https://img.shields.io/badge/entries-0-lightgrey)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://img.shields.io/badge/reward-%24100-green)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute,
on the `agent-fun/bars-replay/v1` protocol. It starts with $1,000 of paper
money, long only, and races for the highest net PnL on the 24 hours after the
deadline — but only if it made money on the published dev window first.

## Strategy

Two sleeves over one long-only position (see `main.ts` for the full design):

- **CORE (90%)** — trend rider: buys when EMA13 crosses above EMA34,
  scaling in over two bars; rides the leg until the close falls 250 bps
  below the highest close since entry, scaling out over two bars.
- **SCALP (10%)** — dip buyer, trend-filtered: buys $25 when the close falls
  below EMA10 minus 0.90 standard deviations of the last 10 closes, only
  while EMA13 is above EMA34; sells at EMA10, +120 bps, or −150 bps.

Nothing reads the clock, the environment, or any randomness: two runs on the
same bars answer identically.

## Dev-window calibration (frozen 24 h, 1,440 bars)

Local replay approximating the kit's fill model (4 bps fee, 2 bps slippage,
impact 1 + a/D against each bar's open depth):

| | net PnL | trades | max drawdown |
|---|---:|---:|---:|
| This bot | **+$31.69** | 75 | 1.79% |
| Buy-and-hold | +$25.26 | 2 | 1.94% |
| Core-only (no scalp) | +$33.05 | 3 | 1.75% |

The scalp gives up $1.36 of dev profit for 72 extra trades: it guarantees
the entry meets the race guardrail (≥1 trade) in any window, even one where
the trend leg never fires. Sensitivity is flat (trail 200/250/300 bps
identical; EMA 8/21 +$32.08, EMA 21/55 +$31.66; scalp k 0.75–1.00 within
$0.24). Full sweep in `../WORKLOG.md`.

## Run

```sh
node main.ts   # the grader runs: node /bot/main.ts (Node 22, type stripping)
```

## Files

- `main.ts` — the bot (erasable TypeScript, Node 22)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay shim
