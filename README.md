# Polar Night SOL Hourly Sprint

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/feifei123111/micros39-polar/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/feifei123111/micros39-polar/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

Entry for the make.fun competition
[Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
(bars-replay/v1, hourly Solana bars).

`main.ts` speaks the replay protocol directly. Strategy: seed a light
equal-weight basket (40% invested), then every 12 bars tilt toward
multi-horizon momentum strength (3/6/12/24h, volatility-penalised,
EMA-filtered), with gross exposure gated by the median symbol's trend
(full / 35% / all cash) and per-bar hard + trailing stops. Rebalances
sell one bar and buy the next so sale proceeds fund the buys. The
design goal is cross-regime robustness — track buy-and-hold in a
rising tape, step aside in a falling one, and never churn: hourly
fees punish frequent trading.

Local dev grade (kit dataset, process driver): net PnL −391 USDC vs
buy-and-hold −869 USDC, 37 trades, max drawdown 3.9%, guardrails met;
at 2× fees −437 USDC.
