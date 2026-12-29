# predicted-crypto-week-02

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/dnshtm9/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/dnshtm9/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

**Kestrel Lattice** — a live crypto perpetuals bot for predicted.gg, built for
MPPM(gamma = 10) over the seven-day UTC-day splits. Market-neutral momentum core,
volatility-targeted, with a small trend sleeve.

## Strategy

Universe (10 Hyperliquid perpetuals listed on predicted.gg):
BTC, ETH, SOL, XRP, DOGE, ADA, NEAR, UNI, HYPE, ZEC.

Trading session: the bot is active **12:00–03:45 WIB (Asia/Jakarta, UTC+7) = 05:00–20:45 UTC**
and is flat (all perps closed, cash) outside it, then exits until the next daily launch, so it
runs on a desktop machine that is on during the day and off from 04:00 to 12:00 WIB. Once per
session at the open, from completed Hyperliquid daily bars only:

1. **Core — beta-hedged cross-sectional momentum.** Rank the 10 coins by 15-day
   close-to-close momentum. Long the top 3 (excluding BTC) equal weight; short
   BTC for the same notional as the long book. The proposed weights are scaled so
   the trailing 20-day realised portfolio volatility equals 15 %/yr (gross cap 3x).
2. **Sleeve — trend.** Long the single coin with the highest 20-day momentum when
   that momentum is positive, vol-targeted at 10 %/yr (gross cap 1.5x).
3. **Combine.** Add both books, cap total gross at 3.0x equity. All targets are
   implemented with market orders tagged `mf1.<commit8>.<n>` (one opening order
   no larger than 23 % of equity, under the venue's 25 % size cap).
4. **Risk.** Perp positions only (`asset_class: crypto`), venue leverage cap 5x.
   A -2.5 % UTC-day equity stop flattens every position and stands aside for the
   rest of that UTC day. Positions are held through the turn of the UTC split, so
   each split measures the close-to-close return of the book.

Why this shape: MPPM at gamma = 10 applies a steep variance penalty
(≈ (gamma/2)·sigma² per period), so the paid places go to steady, low-variance
returns. Directional 3-4x momentum on the hot coin has the highest expected return
but a gamma-10 score that is negative in most weeks; a beta-hedged, vol-targeted
long/short core is the only tested family with a positive MPPM expectation over 643
days of daily bars, and the small trend sleeve adds convexity while keeping the
daily swing (and score) controlled.

## Run it

```sh
cd bot && CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs
```

Environment: `CT_API_KEY` (or `~/.predicted-crypto/agent.json`, never committed),
`RACE_COMMIT8` (first 8 hex chars of the submitted commit), optional
`PREDICTED_API_URL`, `STATE_DIR` (default `~/.predicted-crypto`), `DRY_RUN=1`,
`ONCE=1`, `FORCE_WINDOW=1`, and the tuning knobs `CORE_LB`, `CORE_K`,
`CORE_VOL`, `SLEEVE_LB`, `SLEEVE_VOL`, `GROSS_CAP`, `DAILY_STOP`.

## Files

- `bot/bot.mjs` — the live bot (Node 22+, stdlib only: `node:fs`, `node:path`, `fetch`).
- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` from `/bot` to `/output/PREDICTED.json`.
- `PREDICTED.json` — bind-by-receipt file for the fresh agent (resting $1 BTC-USD limit, `mf1:` nonce, signed receipt).
- `.makefun/owner.json` — owning wallet.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
