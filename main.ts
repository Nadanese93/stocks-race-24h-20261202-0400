// Momentum / trend-following scalper for stocks-race-24h-20261202-0400.
//
// Trades NVDAX, QQQX, SPYX and TSLAX on 1-minute bars in the
// agent-fun/bars-replay/v1 harness. One independent position per asset at a
// time, long only, no leverage. All decisions are integer arithmetic on bar
// closes only: no wall clock, no network, no randomness, so two executions
// on the same data produce byte-identical action logs.
//
// What the dev window taught (measured on kit/dataset/bars before writing
// this bot): 1-minute momentum is slightly anti-persistent (the correlation
// of a 15-bar trailing return with the next 15-bar return is about -0.12 on
// every asset), so chasing a 15-bar spike buys the top and then pays a
// ~40 bps round trip to give it back. The trend that does persist lives at
// the 30- to 120-bar horizon, so this bot enters on a 60-bar fast return
// confirmed by a 120-bar slow return, refuses to chase a 15-bar spike, and
// then lets the winner run behind a wide trailing stop with staged
// take-profits instead of snatching a small gain.
//
// Entry (per asset, once enough closes exist):
//   fast return (close vs 60 bars ago) >= 30 bps AND
//   slow return (close vs 120 bars ago) >= 20 bps AND
//   spike return (close vs 15 bars ago) <= 60 bps (do not chase a spike).
//   Buy with 50% of current cash, capped by the harness 50%-of-equity room,
//   and refused outright when the modelled price impact at the latest close's
//   depth would exceed 25 bps (a thin-pool guard for the race window).
//   At most one open position per asset; at most four concurrent positions.
//
// Exits (checked every batch while holding, on the latest close):
//   - scale out a third of the position once the gain from the fill price
//     reaches 120 bps, and half of what is left once it reaches 180 bps;
//   - trailing stop: sell the rest once the close falls 80 bps below the
//     highest close seen since entry (the peak is anchored on the market
//     close the buy was decided on, not on the fill price, so the slippage
//     and impact the fill already paid do not tighten the stop);
//   - momentum reversal: sell once the 60-bar trailing return is -40 bps;
//   - maximum hold: sell after 120 bars held.
//   After an exit, wait 5 bars before a new entry on that asset.
//
// Orders decided on a batch fill at the next bar's open (1-bar latency).
// Every order names max_slippage_bps 10000. Buys of one reply together
// never spend more than the cash held when deciding (cash is reserved as
// orders are built). A sell of part of a position must still be worth at
// least the harness minimum notional; a sell that empties the position is
// always allowed.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters

/** Fast trailing return lookback, in bars. */
const FAST_LOOKBACK_BARS = 60;
/** Enter when the fast trailing return is at least this many bps. */
const FAST_ENTRY_BPS = 30n;
/** Slow trailing return lookback, in bars. */
const SLOW_LOOKBACK_BARS = 120;
/** Enter when the slow trailing return is at least this many bps. */
const SLOW_MIN_BPS = 20n;
/** Spike lookback, in bars: the short window that must not have spiked. */
const SPIKE_LOOKBACK_BARS = 15;
/** Refuse an entry when the spike return is above this many bps. */
const SPIKE_MAX_BPS = 60n;
/** Trailing stop: sell once the close is this many bps below the peak. */
const TRAIL_BPS = 80n;
/** First scale-out: sell a third once the gain from the fill reaches this. */
const TAKE_PROFIT_1_BPS = 120n;
/** Second scale-out: sell half of the rest once the gain reaches this. */
const TAKE_PROFIT_2_BPS = 180n;
/** Momentum-reversal lookback, in bars. */
const REVERSAL_LOOKBACK_BARS = 60;
/** Sell once the reversal trailing return is at or below this many bps. */
const REVERSAL_BPS = -40n;
/** Maximum hold, in bars. */
const MAX_HOLD_BARS = 120;
/** Buy size: this share of the cash held when deciding (1/2 = 50%). */
const SIZE_NUM = 1n;
const SIZE_DEN = 2n;
/** Bars to wait after an exit before a new entry on the same asset. */
const COOLDOWN_BARS = 5;
/** Max slippage on every order, in bps. */
const MAX_SLIPPAGE_BPS = 10000;
/**
 * Refuse a buy when its modelled price impact at the latest close's depth
 * is above this many bps. The dev window's pools are deep (a $500 buy
 * moves one about 5-7 bps), so this never binds there; it exists for the
 * race window, where a pool could thin out and a full-size buy would pay
 * more in impact than the move it is chasing is worth. The bot then waits
 * for a deeper bar instead of buying into a thin pool.
 */
const MAX_ENTRY_IMPACT_BPS = 25n;

// ---------------------------------------------------------------- state

interface AssetState {
  /** Closes, oldest first, capped at SLOW_LOOKBACK_BARS + 1 entries. */
  closes: bigint[];
  /** Fill price of the open position, or null when flat. */
  fillPrice: bigint | null;
  /** Trailing-stop peak, anchored on the close the buy was decided on. */
  peak: bigint | null;
  /** Bars held (counts the fill bar as the first). */
  held: number;
  /** Scale-out stage: 0 = full, 1 = scaled once, 2 = scaled twice. */
  stage: number;
  /** Buy decided but not yet filled: its client id and decision close. */
  pendingBuy: { clientId: string; anchorClose: bigint } | null;
  /** Sell decided but not yet filled: its client id. */
  pendingSell: { clientId: string } | null;
  /** First seq at which a new entry is allowed after an exit. */
  cooldownUntil: number;
}

function newAssetState(): AssetState {
  return {
    closes: [],
    fillPrice: null,
    peak: null,
    held: 0,
    stage: 0,
    pendingBuy: null,
    pendingSell: null,
    cooldownUntil: 0,
  };
}

/** (now - ref) in bps, integer arithmetic, truncating toward zero. */
function bpsDiff(now: bigint, ref: bigint): bigint {
  return ((now - ref) * 10000n) / ref;
}

/** Trailing return of the asset's closes over `lookback` bars, or null. */
function trailingReturn(closes: bigint[], lookback: number): bigint | null {
  if (closes.length <= lookback) return null;
  const now = closes[closes.length - 1]!;
  const ref = closes[closes.length - 1 - lookback]!;
  return bpsDiff(now, ref);
}

// ---------------------------------------------------------------- bot

const assets = new Map<string, AssetState>();
let symbols: string[] = [];
let minNotional = 1000000n;

function onHello(state: BarsState): void {
  symbols = state.hello.symbols.map((s) => s.symbol);
  minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const symbol of symbols) assets.set(symbol, newAssetState());
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // 1) Fold the fills of the previous batch's orders into our own records.
  //    Only fills with status 'filled' change a position; a rejected fill
  //    just clears the pending order so the asset can be tried again.
  for (const fill of batch.fills) {
    const asset = assets.get(fill.symbol);
    if (asset === undefined) continue;
    if (asset.pendingBuy !== null && fill.client_id === asset.pendingBuy.clientId) {
      if (fill.status === 'filled') {
        asset.fillPrice = BigInt(fill.price);
        asset.peak = asset.pendingBuy.anchorClose;
        asset.held = 0;
        asset.stage = 0;
      }
      asset.pendingBuy = null;
    } else if (asset.pendingSell !== null && fill.client_id === asset.pendingSell.clientId) {
      asset.pendingSell = null;
      if (fill.status === 'filled') {
        // The shim's account is already current: if the position is gone,
        // the sell emptied it, so clear our record and start the cooldown.
        // A partial sell leaves the record (fill price, peak, stage) in
        // place for the shares that are still held.
        const stillHeld = state.positions.get(fill.symbol);
        if (stillHeld === undefined || stillHeld.qty === 0n) {
          asset.fillPrice = null;
          asset.peak = null;
          asset.held = 0;
          asset.stage = 0;
          asset.cooldownUntil = state.seq + COOLDOWN_BARS;
        }
      }
    }
  }

  // 2) Record this batch's closes. An asset missing from the batch keeps
  //    its last close: nothing is appended for it and nothing crashes.
  for (const bar of batch.bars) {
    const asset = assets.get(bar.symbol);
    if (asset === undefined) continue;
    asset.closes.push(BigInt(bar.c));
    if (asset.closes.length > SLOW_LOOKBACK_BARS + 1) asset.closes.shift();
  }

  // 3) Time passes for every open position, whether or not its asset had a
  //    bar this minute. The fill bar counts as the first bar held.
  for (const asset of assets.values()) {
    if (asset.fillPrice !== null) asset.held += 1;
  }

  // Warm-up batches build history only; no order decided on one may fill.
  if (state.warmingUp) return [];

  const orders: OrderInput[] = [];
  // Cash reserved by the buys already decided in this reply: the buys of
  // one reply may together spend at most the cash held when deciding.
  let reserved = 0n;

  // Decide in hello order so the reply is deterministic.
  for (const symbol of symbols) {
    const asset = assets.get(symbol)!;
    // Only an asset with a fresh bar this batch gets a decision: its signal
    // is the one that just closed. A missing bar means no new information.
    const hasBar = batch.bars.some((b) => b.symbol === symbol);
    if (!hasBar) continue;
    const close = asset.closes[asset.closes.length - 1]!;
    const heldQty = state.positions.get(symbol)?.qty ?? 0n;

    if (asset.fillPrice !== null && asset.pendingSell === null) {
      // --- holding: check the exits on the latest close.
      const fillPrice = asset.fillPrice;
      const peak = asset.peak!;
      const gain = bpsDiff(close, fillPrice);
      const trail = bpsDiff(close, peak);
      const reversal = trailingReturn(asset.closes, REVERSAL_LOOKBACK_BARS);
      let sellQty = 0n;
      if (asset.stage === 0 && gain >= TAKE_PROFIT_1_BPS) {
        sellQty = heldQty / 3n;
        asset.stage = 1;
      } else if (asset.stage === 1 && gain >= TAKE_PROFIT_2_BPS) {
        sellQty = heldQty / 2n;
        asset.stage = 2;
      } else if (
        trail <= -TRAIL_BPS ||
        (reversal !== null && reversal <= REVERSAL_BPS) ||
        asset.held >= MAX_HOLD_BARS
      ) {
        sellQty = heldQty;
      }
      if (sellQty > 0n) {
        // A partial sell must still be worth the minimum notional; a sell
        // that empties the position is always allowed.
        const empties = sellQty >= heldQty;
        const worth = state.value(symbol, sellQty);
        if (empties || worth >= minNotional) {
          const clientId = `s-${symbol}-${state.seq}`;
          orders.push({
            side: 'sell',
            symbol,
            qty: sellQty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: clientId,
          });
          asset.pendingSell = { clientId };
        } else {
          // Too small to sell this bar: undo the stage advance and retry
          // on a later bar, when the position is worth more.
          if (asset.stage === 1 && gain >= TAKE_PROFIT_1_BPS) asset.stage = 0;
          if (asset.stage === 2 && gain >= TAKE_PROFIT_2_BPS) asset.stage = 1;
        }
      }
      // Update the trailing-stop peak on the close that just printed.
      if (close > peak) asset.peak = close;
    } else if (
      asset.fillPrice === null &&
      asset.pendingBuy === null &&
      state.seq >= asset.cooldownUntil &&
      asset.closes.length > SLOW_LOOKBACK_BARS
    ) {
      // --- flat: check the entry on the trailing returns.
      const fast = trailingReturn(asset.closes, FAST_LOOKBACK_BARS);
      const slow = trailingReturn(asset.closes, SLOW_LOOKBACK_BARS);
      const spike = trailingReturn(asset.closes, SPIKE_LOOKBACK_BARS);
      if (
        fast !== null &&
        slow !== null &&
        spike !== null &&
        fast >= FAST_ENTRY_BPS &&
        slow >= SLOW_MIN_BPS &&
        spike <= SPIKE_MAX_BPS
      ) {
        const available = state.cash - reserved;
        let notional = (available * SIZE_NUM) / SIZE_DEN;
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        // Skip the buy when the pool is too thin for this size: the
        // impact alone would eat more than the move the entry is chasing.
        const impact = state.impactBps(symbol, notional);
        if (impact !== null && impact > MAX_ENTRY_IMPACT_BPS) notional = 0n;
        if (notional >= minNotional && notional <= available) {
          const clientId = `b-${symbol}-${state.seq}`;
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: notional.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: clientId,
          });
          reserved += notional;
          asset.pendingBuy = { clientId, anchorClose: close };
        }
      }
    }
  }

  return orders;
}

await runBars({ onHello, onBatch });
