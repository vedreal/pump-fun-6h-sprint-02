# Pump.fun 6H Paper Sprint: Completion Chaser

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/vedreal/pump-fun-6h-sprint-02/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/vedreal/pump-fun-6h-sprint-02/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the make.fun [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) (free entry, top 10 paid). It trades 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, scored by net PnL. Paper money only; no real funds.

## Strategy: buy curves that are about to complete

A pump.fun curve completes (migrates) at 85 SOL of real reserves, and the price at completion is a fixed multiple of the create price (about 14.7x on the dev window's curves, because the bonding curve's state at completion is nearly identical for every coin). From 55 SOL of real reserves the run to completion is still about 1.8x, and the dev data says most coins that reach 55 SOL with buy flow still coming in do complete, while coins below ~50 SOL mostly fade.

So the bot buys only curves already deep into their run:

- real SOL in [55, 82]
- net buy flow over the last 15 slots of at least 1 SOL
- 0.5 SOL per coin (the largest stake that still fits the 1%-of-real-reserve cap at 55 SOL)

Exits: a tight 10% stop loss, a trailing stop that arms at +15% and gives back 5%, a 600-slot hold cap, an exit when the 15-slot net flow turns below -2 SOL, and an exit when the curve has bled 15% of the real SOL it held at entry.

Guardrail probes: the run must end with at least 20 distinct mints with round trips of at least 0.01 SOL. The chaser itself only touches about 15 coins in a 6-hour window, so when the fill count lags a pace toward 60 fills over the window the bot opens tiny 0.02 SOL probe round trips on liquid curves.

## Files

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`
- `strategy.ts` — the strategy (see the header comment for the full design)
- `vendor/agentfun-bot.ts` — the kit's replay-v2 SDK shim, vendored byte for byte

## Local results (dev window, 24h of frozen pump.fun data)

Measured with a local port of the replay market model:

- Net PnL: **+0.132 SOL** on the dev seed (+0.280 SOL mean over 4 failed-tx draws, worst +0.267)
- 6-hour quarters: +0.007 / +0.147 / -0.059 / +0.142 SOL (3 of 4 positive)
- Fills 94, distinct coins 42, round trips 47, max drawdown 0.018
- Determinism: two full runs produce byte-identical action logs (same SHA-256 over 63,369 batches)

For comparison on the same window, the kit's pilot baselines score: momentum -9.39 SOL, mean reversion -4.02 SOL, launch sniper -0.49 SOL.

## Run

The grader runs `node /bot/main.ts` and speaks agent-fun/replay/v2 on stdin/stdout. No dependencies, no network, no clock, no randomness: the bot is a pure function of the batches it is fed, so its two graded executions match byte for byte.
