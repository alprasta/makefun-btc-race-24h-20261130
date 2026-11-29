# Steady Tranche — BTC scalp race 24h

A two-layer scalper for the make.fun **Race a BTC trading bot live for 24 hours**
competition (`btc-race-24h-20261130-0200`): it trades Coinbase Wrapped BTC
(CBBTC) against USDC on 1-minute bars with $1,000 of paper money, long only,
no leverage, no clock, no network — every decision is exact big-integer
arithmetic, so two runs on the same bars produce identical orders.

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![Rank](https://make.fun/badge/btc-race-24h-20261130-0200/alprasta/makefun-btc-race-24h-20261130/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![Reward](https://make.fun/badge/btc-race-24h-20261130-0200/alprasta/makefun-btc-race-24h-20261130/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

## What the bot does

The dev window is mostly flat chop with a few sharp multi-hour swings, so the
bot works in two layers instead of chasing every wiggle:

- **Micro layer — dip scalps.** When the latest close sits at least 8 bps
  below the trailing 5-bar mean, it buys one 105-USDC tranche (only while cash
  covers it and the position is worth under 1,000 USDC). The tranche leaves on
  whichever comes first: a −40 bps stop, a +20 bps target, 60 bars of age, or
  a profitable bounce back to 5 bps above the 5-bar mean.
- **Core layer — swing trades.** When the close sits at least 60 bps below the
  trailing 120-bar mean, or at least 50 bps above it while that mean is not
  falling, it commits the entire cash balance, split into 200-USDC slices, with
  at most one core position open at a time. At +200 bps it sells half and the
  remainder rides; the remainder (and any core tranche) is stopped at −200 bps,
  and the remainder is also sold when the close climbs back to the 120-bar mean.

Two guards sit above both layers: a **drawdown brake** sells everything if
equity falls 5% or more below its peak, and a **flatten zone** from bar 1350
onward sells everything and never enters again, so the window never ends
holding a stale bag. Each bar the bot checks, in order: flatten, brake,
per-tranche exits (oldest first — if any fires, exits only that bar), then
entries (core first, then micro, at most one per bar).

A fill arrives one bar after its order was decided, and its `decided_bar` is a
millisecond timestamp rather than a bar index — so a tranche's age is counted
from the sequence number of the batch its buy fill arrived in.

## Tuned numbers

| Parameter | Value |
|---|---|
| Micro dip under 5-bar mean | 8 bps |
| Micro size / position cap | 105 USDC / 1,000 USDC |
| Micro take / stop / max age | +20 bps / −40 bps / 60 bars |
| Micro bounce exit | close 5 bps over 5-bar mean, in profit |
| Core dip / rally vs 120-bar mean | 60 bps / 50 bps (rally needs a non-falling mean) |
| Core slice size | 200 USDC, whole cash committed |
| Core half-take / stop | +200 bps (half) / −200 bps |
| Drawdown brake | equity ≤ 95% of peak |
| Flatten zone | from bar 1350 of 1,440 |
| Max slippage per order | 100 bps |

## Dev-gate result

Graded locally on the frozen dev window with the kit's official grader
(`grade-local`, process driver), run twice:

- **Net PnL: +$20.74** (20,741,237 micro-USDC)
- **Trades: 35**
- **Max drawdown: 1.14%** (0.011355417)
- **Determinism: identical** — both runs produced the same action log
  (sha256 `e94eb1fb0b632e61e7682e6e1e48aa606a748fef1b523d57bd0dcdafaeb95285`)

Net PnL above $0 passes the dev gate, so the entry qualifies to race.

## How to grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process --json
```

Syntax-check the entrypoint first (Node 22, plain JavaScript — no TypeScript
annotations, so `node --check` passes):

```sh
node --check main.ts
```

## Repo layout

- `main.ts` — the bot: strategy, tranche bookkeeping, and the bar-replay
  callback. Runs as `node main.ts` under Node 22.
- `vendor/makefun-bars.ts` — the kit's vendored bars-replay shim (the wire
  protocol: stdin/stdout JSON lines, account state, order validation).
- `LICENSE` — MIT.

## Bounty

[Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261130-0200) on make.fun — $100 in prizes, 50 places paid, 1st place $20.
