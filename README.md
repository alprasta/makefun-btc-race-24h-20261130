# makefun-btc-race-24h-20261130

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/alprasta/makefun-btc-race-24h-20261130/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/alprasta/makefun-btc-race-24h-20261130/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A tranche-grid scalp bot for make.fun's "Race a BTC trading bot live for 24 hours" bounty. It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars, starting from $1,000 of paper money. It runs two layers: $105 micro tranches that buy sharp 5-bar dips (close at least 8 bps below the trailing 5-bar mean) and sell on the first bounce, at +20 bps, at -40 bps, or after 60 bars; and core tranches that buy a big move against the 2-hour mean (at least 60 bps below, or 50 bps above while the mean is not falling), selling half at +200 bps and the rest when the close is back at the mean, under a -200 bps stop and a 5% peak-equity brake. In the last 90 bars of the window it flattens everything and stops trading, so a scalp is never held into the close. Tranches are tracked individually from the harness's own fill reports, and all decisions use exact integer arithmetic — no floats, no clock, no network, no randomness — so two runs produce byte-identical action logs. Dev-window grade (local, kit harness): net PnL +$20.74 on $1,000, 35 trades, max drawdown 1.14%, 0 rejected orders. The base strategy passes the dev gate on its own (+$3.76 without the flatten zone); the flatten is margin on top of that.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=58yp00jq&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
