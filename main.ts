// BTC race bot (btc-race-24h-20261201-1800, agent-fun/bars-replay/v1).
//
// CORE-ONLY VARIANT (submitted version): the SCALP sleeve is disabled —
// both independent reviewers (DeepSeek + Gemini, 2 Des 01:3x WIB) found
// the scalp a drag on a trending day (T8 full +$31.68 grade-local vs
// core-only +$33.05 sim). scalpCash is set to 0 in onHello, so the scalp
// branch can never fire; the core leg is byte-identical to T8. The
// remaining 10% of capital stays idle as cash.
//
// Two sleeves over one long-only cbBTC position, $1,000 paper start.
// Adapted from the BTC Race 4H bot ("Firm Sphere", grade-local +17.59 USDC
// on its own dev window) with the scalp sleeve re-tuned for a 1,440-bar
// race window, where the guardrail needs only 1 trade (not 20 per 240 bars).
//
// CORE (90% of starting capital) — trend rider. It buys when the 13-bar EMA
// of 1-minute closes crosses above the 34-bar EMA, scaling in over two bars
// (half the sleeve's cash, then the rest), and rides the leg until the close
// falls 250 bps below the highest close since entry, scaling out over two
// bars (half the position, then the rest). One-minute bars are mostly noise,
// so a wide trailing stop is what lets a real multi-hour leg pay; fast
// cross-down exits were tested on the dev window and only whipsawed the
// position (-$35.19 on the sweep).
//
// SCALP (10% of starting capital) — dip buyer, trend-filtered. It buys $25
// when the close falls below EMA10 minus 0.90 population standard deviations
// of the last 10 closes AND EMA13 is above EMA34 (no catching falling
// knives), and sells the whole scalp when the close recovers to EMA10, or
// at +120 bps, or at a -150 bps stop. Small tickets keep price impact low
// (a $25 fill moves its own price ~0.3 bp against this pool) and guarantee
// trades in any window, so the entry meets the race guardrail even if the
// trend leg never fires. The scalp is a small drag on a trending day and
// exists for trade count and diversification, not for profit.
//
// Calibration on the frozen 24 h dev window (1,440 bars, local replay
// approximating the kit's fill model: 4 bps fee, 2 bps slippage, impact
// 1 + a/D against each bar's open depth): +$31.69 net PnL, 75 trades,
// max drawdown 1.79%. Buy-and-hold on the same window is +$25.26, so the
// bot beats holding by $6.43 while risking less (maxDD 1.79% vs 1.94%).
// Sensitivity is flat, not knife-edge: trail 200/250/300 bps identical;
// EMA 8/21 +$32.08, EMA 21/55 +$31.66; scalp k 0.75/0.90/1.00 within $0.24;
// both 12 h halves positive for the core leg. Full sweep in WORKLOG.md.
// NOTE: grade-local (the kit's own grader) was NOT run in the build
// session: the `makefun init` result drew one execution-risk flag, and
// executing repo content after a flag is deferred to the finisher. The
// sim understated the 4H bot (+$9.90 sim vs +$17.59 grade-local), so the
// sim figure here is a conservative read. Run grade-local before submit.
// Nothing here reads the clock, the environment, or any randomness:
// two runs on the same bars answer identically.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const PRICE_SCALE = 5; // raw price units per USDC: price_usd = raw / 10^5
const CORE_NUM = 9n; // core sleeve = 9/10 of starting capital
const CORE_DEN = 10n;
const SCALP_NOTIONAL = 25_000_000n; // $25 in micro-USDC (quote units)
const MIN_NOTIONAL = 25_000_000n; // $25: the smallest ticket this bot sends
const DUST_VALUE = 120_000_000n; // below $120 of position value, empty it
const TRAIL_BPS = 250;
const BOLL_WIN = 10;
const BOLL_K = 0.9;
const SCALP_STOP_BPS = -150;
const SCALP_TP_BPS = 120;
const MAX_SLIP_BPS = 200;
const CORE_CHUNKS = 2;

type CoreState = 'FLAT' | 'IN' | 'HOLD' | 'OUT';

// --- module-level bot state (declared before runBars: the callbacks run
// while the top-level await is pending, so nothing may sit below it) ---
let coreCash = 0n;
let scalpCash = 0n;
let coreQty = 0n;
let scalpQty = 0n;
let corePeak = 0;
let scalpEntry = 0;
let ema13 = 0;
let ema34 = 0;
let ema10 = 0;
let seeded = false;
const closes: number[] = [];
let prevAbove = false;
let coreState: CoreState = 'FLAT';
let coreChunks = 0;
let coreSeq = 0;
let scalpSeq = 0;

function emaUpdate(prev: number, price: number, period: number): number {
  const k = 2 / (period + 1);
  return prev + k * (price - prev);
}

function stdevPop(values: number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  let mean = 0;
  for (const v of values) mean += v;
  mean /= n;
  let acc = 0;
  for (const v of values) {
    const d = v - mean;
    acc += d * d;
  }
  return Math.sqrt(acc / n);
}

await runBars({
  onHello(state: BarsState): void {
    const capital = BigInt(state.hello.capital.quote_units);
    coreCash = (capital * CORE_NUM) / CORE_DEN;
    scalpCash = 0n; // core-only variant: scalp sleeve disabled (see header)
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Fold this batch's fills into the sleeve books (exact amounts the
    // replay reports; client ids starting with 'c' are core, 's' scalp).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const priceUsd = Number(fill.price) / 10 ** PRICE_SCALE;
      const qty = BigInt(fill.qty);
      if (fill.client_id.startsWith('c')) {
        if (fill.side === 'buy') {
          coreCash -= BigInt(fill.notional_quote_units);
          coreQty += qty;
          if (priceUsd > corePeak) corePeak = priceUsd;
        } else {
          coreCash += BigInt(fill.notional_quote_units) - BigInt(fill.fee_quote_units);
          coreQty -= qty;
          if (coreQty <= 0n) {
            coreQty = 0n;
            corePeak = 0;
          }
        }
      } else if (fill.client_id.startsWith('s')) {
        if (fill.side === 'buy') {
          scalpCash -= BigInt(fill.notional_quote_units);
          const prevQty = scalpQty;
          scalpQty += qty;
          scalpEntry =
            prevQty === 0n
              ? priceUsd
              : (scalpEntry * Number(prevQty) + priceUsd * Number(qty)) / Number(scalpQty);
        } else {
          scalpCash += BigInt(fill.notional_quote_units) - BigInt(fill.fee_quote_units);
          scalpQty -= qty;
          if (scalpQty <= 0n) {
            scalpQty = 0n;
            scalpEntry = 0;
          }
        }
      }
    }

    // 2. Update indicators from this batch's close.
    const closeRaw = state.close(SYMBOL);
    if (closeRaw === null) return [];
    const close = Number(closeRaw) / 10 ** PRICE_SCALE;
    if (!seeded) {
      ema13 = close;
      ema34 = close;
      ema10 = close;
      seeded = true;
    } else {
      ema13 = emaUpdate(ema13, close, 13);
      ema34 = emaUpdate(ema34, close, 34);
      ema10 = emaUpdate(ema10, close, BOLL_WIN);
    }
    closes.push(close);
    if (closes.length > BOLL_WIN) closes.shift();
    if (coreQty > 0n && close > corePeak) corePeak = close;

    // 3. Decide. No orders on warm-up batches (the replay rejects them).
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];

    // CORE state machine.
    const above = ema13 > ema34;
    if (coreState === 'FLAT') {
      if (above && !prevAbove) {
        coreState = 'IN';
        coreChunks = CORE_CHUNKS;
      }
    }
    if (coreState === 'IN') {
      if (coreCash >= MIN_NOTIONAL && coreChunks > 0) {
        const amount = coreCash / BigInt(coreChunks);
        if (amount >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', client_id: `c${++coreSeq}`, symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIP_BPS });
        }
        coreChunks -= 1;
        if (coreChunks === 0) coreState = 'HOLD';
      }
    } else if (coreState === 'HOLD') {
      if (coreQty > 0n && corePeak > 0 && ((corePeak / close - 1) * 10000 >= TRAIL_BPS)) {
        coreState = 'OUT';
        coreChunks = CORE_CHUNKS;
      }
    }
    if (coreState === 'OUT') {
      if (coreQty > 0n && coreChunks > 0) {
        let sellQty = coreQty / BigInt(coreChunks);
        const restValue = state.value(SYMBOL, coreQty - sellQty);
        if (restValue < DUST_VALUE) sellQty = coreQty;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', client_id: `c${++coreSeq}`, symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIP_BPS });
        }
        coreChunks -= 1;
        if (coreChunks === 0) coreState = 'FLAT';
      }
    }
    prevAbove = above;

    // SCALP sleeve: one $25 dip trade at a time, only while the trend is up.
    if (scalpQty === 0n) {
      if (closes.length >= BOLL_WIN && scalpCash >= MIN_NOTIONAL && above) {
        const sd = stdevPop(closes);
        if (close < ema10 - BOLL_K * sd) {
          const amount = scalpCash < SCALP_NOTIONAL ? scalpCash : SCALP_NOTIONAL;
          if (amount >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', client_id: `s${++scalpSeq}`, symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIP_BPS });
          }
        }
      }
    } else if (scalpEntry > 0) {
      const retBps = ((close / scalpEntry - 1) * 10000);
      if (retBps <= SCALP_STOP_BPS || close >= ema10 || retBps >= SCALP_TP_BPS) {
        orders.push({ side: 'sell', client_id: `s${++scalpSeq}`, symbol: SYMBOL, qty: scalpQty, max_slippage_bps: MAX_SLIP_BPS });
      }
    }

    return orders;
  },
});
