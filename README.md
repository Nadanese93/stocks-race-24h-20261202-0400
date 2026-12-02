# Momentum scalper for stocks-race-24h-20261202-0400

[![bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Nadanese93/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Nadanese93/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A momentum / trend-following scalper that trades four tokenized US stocks
and ETFs — NVDAX, QQQX, SPYX, TSLAX — on 1-minute bars in the
agent-fun/bars-replay/v1 harness. Long only, no leverage, starting from
$1,000 USDC. One independent position per asset at a time.

## Why this shape

Measuring the dev window before writing the bot showed that 1-minute
momentum is slightly anti-persistent: the correlation of a 15-bar trailing
return with the next 15-bar return is about −0.12 on every asset, so chasing
a 15-bar spike buys the top and then pays a ~40 bps round trip to give it
back. The trend that does persist lives at the 30- to 120-bar horizon. So
this bot enters on a 60-bar fast return confirmed by a 120-bar slow return,
refuses to chase a 15-bar spike, and then lets the winner run behind a wide
trailing stop with staged take-profits instead of snatching a small gain.

## Strategy

Entry per asset, once 120 closes of history exist:

- fast return (close vs 60 bars ago) ≥ 30 bps, and
- slow return (close vs 120 bars ago) ≥ 20 bps, and
- spike return (close vs 15 bars ago) ≤ 60 bps (do not chase a spike).

Buy with 50% of current cash, capped by the harness 50%-of-equity room.
At most one open position per asset, at most four concurrent positions.

Exits, checked every batch while holding, on the latest close:

- scale out a third of the position once the gain from the fill price
  reaches 120 bps, and half of what is left once it reaches 180 bps;
- trailing stop: sell the rest once the close falls 80 bps below the
  highest close seen since entry (the peak is anchored on the market close
  the buy was decided on, not on the fill price, so the slippage and impact
  the fill already paid do not tighten the stop);
- momentum reversal: sell once the 60-bar trailing return is −40 bps;
- maximum hold: sell after 120 bars held.

After an exit, wait 5 bars before a new entry on that asset. Orders
decided on a batch fill at the next bar's open (1-bar latency). Every order
names `max_slippage_bps` 10000. Buys of one reply together never spend more
than the cash held when deciding.

## Determinism

All decisions are integer (`bigint`) arithmetic on bar closes only: no wall
clock, no network, no environment, no randomness. Two executions on the
same data produce byte-identical action logs. Assets missing from a batch
keep their last close; the bot never crashes on a missing bar.

## Files

- `main.ts` — the bot (Node 22, TypeScript run through the harness).
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte for byte.
- `LICENSE` — MIT.
- `.makefun/owner.json` — the claim file naming the entry wallet.

## Grade locally

From the kit directory, with the process driver (no Docker on this machine):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

Dev gate: net PnL above $0, at least 20 trades, maximum drawdown 25% or
less.
