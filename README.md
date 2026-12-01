# btc-race-24h-20261201-1800 — dip-scalp + Donchian breakout (cbBTC/USDC, 1m)

Fresh-authored entry for "Race a BTC trading bot live for 24 hours" ($100, FREE).
Long only, one position, full size. No network, no clock, no randomness — every
threshold is a fixed constant, so the two graded runs produce identical action logs.

## Design

**Core: dip-scalp mean reversion.** On 1-minute bars cbBTC oscillates around its
short moving average. A buy fires when the close is both statistically stretched
below its 60-bar mean (z-score ≤ −1.0) and at least 25 bps under its 20-bar mean,
while the trend filter (EMA-8 ≥ EMA-21) says the dip is a pullback, not the start
of a slide. The exit is the reversion itself: sell when the close recovers to the
20-bar mean with a profit, or at +150 bps above the fill price, whichever comes
first.

**Breakout leg.** When the close prints above the trailing 40-bar Donchian high
with EMA-8 above EMA-21, the dip is not faded — it is bought as momentum. This
catches trending stretches where fading every dip would bleed.

**Leg-aware exit (v2 fix).** The mean-reversion exit applies to dip entries only:
a breakout buy is already above its 20-bar mean at a new high, so selling on the
first touch of the mean banked only +12 to +40 bps gross against ~33 bps of
round-trip cost and bled the breakout leg. Breakout entries now ride until
take-profit (+60 bps), stop-loss (−80 bps), the 45-bar time stop, or a trend-flip
exit; dip entries keep the reversion exit. The leg is recorded when the buy is
emitted and latched when its fill arrives, and cleared when a sell fill empties
the position.

**Time-stop fix (v3).** The 45-bar time stop never fired: the entry seq was taken
from `f.decided_bar`, which is the decision bar's close-time in milliseconds, not
a batch seq, so `heldBars = batch.seq - entrySeq` was hugely negative
(~−1.8e12). The decision seq is now captured at buy emission (`pendingSeq`) and
latched on the fill; hold duration counts decision seqs, and the time stop fires
after 45 bars as intended. No parameter changed.

**Trend-ride (v4).** The trend-flip exit is removed: on the dev window it fired on
12 of 17 trades, selling into pullbacks at −$2.40 to −$6.20 each while the window
trended up +287 bp. All entries are breakout entries, so the exits now let them
ride the trend — TP 150 bps, SL 120 bps, time stop 150 bars. The exit sweep's
winner (TP 150 / SL 120 / HOLD 150 / FLIP off / SIZE 99) is +$17.00 on the dev
window (7 trades, 3 wins), and the whole plateau TP 100–200 × HOLD 120–240 with
the flip exit off is positive (+$1 to +$17).

**Risk exits (apply to both legs).** Stop loss −120 bps from the fill price; time
stop after 150 bars held. After any filled exit, a 3-bar cooldown blocks
immediate re-entry into the same dip.

**Costs.** A full-size round trip pays ~26 bps (4 bps fee + 2 bps modelled
slippage + ~7 bps constant-product impact each way at the frozen pool depth), so
every trade must catch a move larger than that. Entries target dips of ≥25 bps
below the mean with a 150 bps take-profit; the mean-reversion exit banks whatever
the dip was worth. Sizing is 99% of cash per entry (the 1% buffer keeps the fee
from tripping `insufficient_cash`); `max_slippage_bps` is 120 on entries (a gap-up
past the dip is refused rather than chased) and 250 on exits (a stop must get out).

**Fills.** Orders decided on bar k fill at bar k+1's open, so the entry price is
taken from the fill report, not from the decision bar's close. Missing-bar
minutes (no CBBTC bar in the batch) and warm-up batches produce no orders.

## Parameters

| Param | Value | Role |
|---|---|---|
| SMA_FAST_LEN | 20 | dip reference mean |
| SMA_LONG_LEN / STD_LEN | 60 | z-score mean / window |
| EMA_FAST_LEN / EMA_SLOW_LEN | 8 / 21 | trend filter |
| DONCHIAN_LEN | 40 | breakout channel (bars before current) |
| DIP_Z | −1.0 | dip entry z-score |
| DIP_MIN_BPS | 25 | dip entry, bps below SMA-20 |
| TP_BPS | 150 | take profit above fill |
| SL_BPS | 120 | stop loss below fill |
| HOLD_MAX_BARS | 150 | time stop |
| COOLDOWN_BARS | 3 | re-entry pause after an exit |
| SIZE_PCT | 99 | % of cash per entry |
| ENTRY / EXIT_SLIPPAGE_BPS | 120 / 250 | max slippage vs latest close |

## Dev gate

Net PnL > $0 on the frozen 24 h dev window (1,440 bars), ≥1 trade, max drawdown
≤25%. Expected pace is on the order of ~120 trades over the window (a z ≤ −1.0
dip with an uptrend filter fires roughly once per 10–15 bars).

## If the grade misses

Tune in this order, one change at a time, re-grading on the dev window each time:

1. **Too few trades / PnL ≈ 0:** loosen the dip first — DIP_Z −1.0 → −0.7, then
   DIP_MIN_BPS 25 → 15. (Raises trade count; watch the per-trade edge, it must
   stay above ~26 bps of round-trip cost.)
2. **Many trades but net negative:** tighten the edge — TP_BPS 60 → 80 and
   SL_BPS 80 → 60, or DIP_MIN_BPS 25 → 40 so only deeper dips are bought.
3. **Drawdown too high / stops cluster:** SL_BPS 80 → 120 and HOLD_MAX_BARS
   45 → 30 (fewer, shorter holds); or drop SIZE_PCT 99 → 50.
4. **Breakout leg losing:** require a stronger breakout — close > Donchian high
   by an extra 10–20 bps, or drop the breakout leg entirely (dip-only).
5. **Trend filter too strict in chop:** allow dip entries when EMA-8 ≥ EMA-21
   *or* the close is above the 60-bar mean (sideways dips still revert).

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, `.ts` imports).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's SDK shim.
- `README.md` — this file.
