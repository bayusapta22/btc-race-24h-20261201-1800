// btc-race-24h-20261201-1800 — dip-scalp mean-reversion core with a Donchian-breakout filter.
//
// Idea: on 1-minute cbBTC bars the price mean-reverts around its short moving average
// often enough that buying a dip below the average and selling the recovery clears the
// ~26 bps round-trip cost (4 bps fee + 2 bps modelled slippage + ~7 bps impact each way
// at full size). A breakout leg catches the days when the dip keeps running: a close
// above the trailing 40-bar Donchian high, with the fast EMA above the slow one, is
// bought as momentum instead of faded. Long only, one position at a time, full size.
//
// Everything is deterministic: no clock, no environment, no randomness. All thresholds
// are fixed constants, so the two graded executions produce byte-identical action logs.
//
// Units: prices arrive as integer strings at the symbol's price_scale; they are converted
// once to plain USDC numbers for indicator math. Money (cash, notionals) stays bigint.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- tunables (see README.md for the sweep order) ---
const SMA_FAST_LEN = 20; // dip reference: mean of the last 20 closes
const SMA_LONG_LEN = 60; // z-score reference window
const STD_LEN = 60; // z-score window (same as SMA_LONG_LEN)
const EMA_FAST_LEN = 8; // trend filter, fast leg
const EMA_SLOW_LEN = 21; // trend filter, slow leg
const DONCHIAN_LEN = 40; // breakout channel, bars before the current one
const DIP_Z = -1.0; // dip entry: z-score of close vs SMA_LONG_LEN must be <= this
const DIP_MIN_BPS = 25; // ...and close must sit >= this many bps below SMA_FAST_LEN
const TP_BPS = 60; // take profit, bps above the fill price
const SL_BPS = 80; // stop loss, bps below the fill price
const HOLD_MAX_BARS = 45; // time stop: exit at the latest after this many bars held
const COOLDOWN_BARS = 3; // bars to wait after an exit before the next entry
const SIZE_PCT = 99; // % of cash committed per entry (leaves room for the fee)
const ENTRY_SLIPPAGE_BPS = 120; // entries: refuse a fill >120 bps above the latest close
const EXIT_SLIPPAGE_BPS = 250; // exits: refuse a fill >250 bps below the latest close
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units

// --- run state ---
let priceScale = 6; // from hello; overwritten in onHello
let closes: number[] = [];
let highs: number[] = [];
let lows: number[] = [];
let emaFast = 0;
let emaSlow = 0;
let emaReady = false;
// Entry tracking, filled in from the batch's fills one bar after the buy is decided.
let entryPrice = 0; // USDC per unit, the fill price of the buy that opened the position
let entrySeq = -1; // seq of the batch on which the buy was decided
// Leg tracking: which entry leg opened the position, so the mean-reversion exit
// only applies to dip entries. Set when a buy is emitted, latched on its fill,
// cleared when a sell fill empties the position.
let pendingLeg: 'dip' | 'breakout' | '' = ''; // leg of the buy order awaiting fill
let pendingSeq = -1; // seq of the batch on which the pending buy was decided
let entryLeg: 'dip' | 'breakout' | '' = ''; // leg that opened the current position
let cooldownUntil = -1; // first seq on which a new entry is allowed again

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function std(xs: number[], m: number): number {
  let s = 0;
  for (const x of xs) {
    const d = x - m;
    s += d * d;
  }
  return Math.sqrt(s / xs.length);
}

function toUsd(raw: string): number {
  return Number(BigInt(raw)) / 10 ** priceScale;
}

await runBars({
  onHello(state: BarsState): void {
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) priceScale = sym.price_scale;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // symbol absent this minute: no decision
    if (state.warmingUp) return []; // warm-up bars: orders would be rejected anyway

    const close = toUsd(bar.c);
    const high = toUsd(bar.h);
    const low = toUsd(bar.l);
    closes.push(close);
    highs.push(high);
    lows.push(low);

    // EMAs, seeded on the first close.
    const aFast = 2 / (EMA_FAST_LEN + 1);
    const aSlow = 2 / (EMA_SLOW_LEN + 1);
    if (!emaReady) {
      emaFast = close;
      emaSlow = close;
      emaReady = true;
    } else {
      emaFast = close * aFast + emaFast * (1 - aFast);
      emaSlow = close * aSlow + emaSlow * (1 - aSlow);
    }

    // Fold this batch's fills into the entry record. A buy fill opens the position;
    // a sell fill that empties it clears the entry and starts the cooldown.
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      if (f.side === 'buy') {
        entryPrice = toUsd(f.price);
        // NOTE: f.decided_bar is the decision bar's close-time in milliseconds,
        // NOT a batch seq — using it made heldBars hugely negative, so the
        // 45-bar time stop could never fire. The decision seq is captured at
        // buy emission in pendingSeq instead; f.fill_bar is a ms timestamp too.
        entrySeq = pendingSeq;
        entryLeg = pendingLeg;
      } else if (f.side === 'sell') {
        const stillHeld = state.positions.get(SYMBOL)?.qty ?? 0n;
        if (stillHeld === 0n) {
          entryPrice = 0;
          entrySeq = -1;
          entryLeg = '';
          cooldownUntil = batch.seq + COOLDOWN_BARS;
        }
      }
    }

    const pos = state.positions.get(SYMBOL);
    const heldQty = pos?.qty ?? 0n;

    // --- exit logic (holding a position) ---
    if (heldQty > 0n && entryPrice > 0) {
      const pnlBps = ((close - entryPrice) / entryPrice) * 10000;
      const smaFast = closes.length >= SMA_FAST_LEN ? mean(closes.slice(-SMA_FAST_LEN)) : 0;
      const heldBars = batch.seq - entrySeq;
      const trendDown = emaFast < emaSlow;

      let exit = false;
      if (pnlBps >= TP_BPS) exit = true; // take profit
      else if (pnlBps <= -SL_BPS) exit = true; // stop loss
      else if (entryLeg === 'dip' && smaFast > 0 && close >= smaFast && pnlBps > 0) exit = true; // reverted to the mean (dip leg only)
      else if (heldBars >= HOLD_MAX_BARS) exit = true; // time stop
      else if (trendDown && pnlBps < 0) exit = true; // trend flipped against a loser

      if (exit) {
        return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: EXIT_SLIPPAGE_BPS }];
      }
      return [];
    }

    // --- entry logic (flat) ---
    if (closes.length < SMA_LONG_LEN) return []; // not enough history yet
    if (batch.seq < cooldownUntil) return [];

    const smaFast = mean(closes.slice(-SMA_FAST_LEN));
    const smaLong = mean(closes.slice(-SMA_LONG_LEN));
    const sd = std(closes.slice(-STD_LEN), smaLong);
    const z = sd > 0 ? (close - smaLong) / sd : 0;
    const dipBps = ((smaFast - close) / smaFast) * 10000;
    const trendUp = emaFast >= emaSlow;

    // Donchian high over the bars *before* the current one.
    let donchianHigh = 0;
    const prevHighs = highs.slice(-(DONCHIAN_LEN + 1), -1);
    for (const h of prevHighs) if (h > donchianHigh) donchianHigh = h;

    const dipEntry = trendUp && z <= DIP_Z && dipBps >= DIP_MIN_BPS;
    const breakoutEntry = trendUp && donchianHigh > 0 && close > donchianHigh;

    if (!dipEntry && !breakoutEntry) return [];

    // Record which leg opened this trade: a dip buy reverts to the mean, a
    // breakout buy rides the trend and must not be cut by the reversion exit.
    // (Both legs firing at once is a dip buy: it was bought >=25 bps below SMA-20.)
    pendingLeg = dipEntry ? 'dip' : 'breakout';
    pendingSeq = batch.seq; // decision seq of this buy, latched on its fill

    const notional = (state.cash * BigInt(SIZE_PCT)) / 100n;
    if (notional < MIN_NOTIONAL) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: ENTRY_SLIPPAGE_BPS }];
  },
});
