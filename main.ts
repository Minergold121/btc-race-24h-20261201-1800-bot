// Ladder Scalp — regime-gated ladder scalper for the BTC 24h race.
//
// Idea in plain terms: ride an uptrend in small slices, never all at once.
// The bot holds at most eight equal slices of $125. It only starts a new
// ladder when the fast trend sits above the slow trend, or when it has sat
// flat for a long while (a patience entry, so a flat market still trades).
// Once in a ladder it exits the whole way when the price falls a fixed
// distance below what it paid, when it falls the same distance below the
// best price the ladder saw, when the slow trend flips, or when the ladder
// has been held too long. A deep equity drawdown flattens everything and
// rests the bot for a while. Entries pause when the market is thrashing.
//
// Money is integer micro-USDC throughout; trend math is plain floats over
// closes. No clock, no network, no files, no randomness: the same bars
// always produce the same orders.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// One ladder slice: $125 of notional. Sized above the $100 floor so a
// slice's mark value stays above the minimum notional after price impact.
const SLICE = 125_000_000n;
const MAX_SLICES = 8;
const BUYS_PER_BATCH = 2;
const SELLS_PER_BATCH = 4;

// Trend: exponential averages of the close over 12 and 48 bars.
const EMA_FAST = 12;
const EMA_SLOW = 48;

// Exits: 80 bps below the ladder's average cost, 80 bps below the best
// close the ladder saw, or 120 bars held, whichever comes first.
const STOP_BPS = 80;
const TRAIL_BPS = 80;
const MAX_HOLD_BARS = 120;

// Patience: enter anyway after this many flat bars, so flat regimes trade.
const PATIENCE_BARS = 30;

// Drawdown guard: flatten and rest this many bars after a 20% equity fall.
const DD_BPS = 2000;
const REST_BARS = 30;

// Volatility gate: skip new entries while the mean absolute 1-bar move over
// the last 30 bars is at or above 30 bps, or the latest bar moved over
// 100 bps on its own.
const VOL_WINDOW = 30;
const VOL_CAP_BPS = 30;
const SPIKE_BPS = 100;

// Slippage allowance on every order, measured from the latest close.
const MAX_SLIPPAGE_BPS = 100;

interface RunState {
  priceScale: number;
  qtyScale: number;
  quoteScale: number;
  minNotional: bigint;
  emaFast: number | null;
  emaSlow: number | null;
  prevClose: number | null;
  absReturns: number[];
  peakEquity: bigint;
  cyclePeak: number | null;
  barsHeld: number;
  flatBars: number;
  restUntilSeq: number;
}

function freshRun(): RunState {
  return {
    priceScale: 0,
    qtyScale: 0,
    quoteScale: 6,
    minNotional: 1_000_000n,
    emaFast: null,
    emaSlow: null,
    prevClose: null,
    absReturns: [],
    peakEquity: 0n,
    cyclePeak: null,
    barsHeld: 0,
    flatBars: 0,
    restUntilSeq: -1,
  };
}

let run = freshRun();

function emaUpdate(prev: number | null, close: number, period: number): number {
  if (prev === null) return close;
  const k = 2 / (period + 1);
  return close * k + prev * (1 - k);
}

function toFloat(raw: bigint, scale: number): number {
  return Number(raw) / 10 ** scale;
}

// Average cost of the held position as a price in the symbol's price units.
function avgCostPrice(
  state: BarsState,
  qty: bigint,
  cost: bigint,
): number | null {
  if (qty <= 0n || cost <= 0n) return null;
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return null;
  return (
    (Number(cost) * 10 ** (sym.qty_scale + sym.price_scale)) /
    (Number(qty) * 10 ** state.hello.capital.quote_scale)
  );
}

function qtyForValue(
  state: BarsState,
  valueQuoteUnits: bigint,
  price: number,
): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined || price <= 0) return 0n;
  const numerator =
    Number(valueQuoteUnits) * 10 ** (sym.qty_scale + sym.price_scale);
  const denominator = price * 10 ** state.hello.capital.quote_scale;
  return BigInt(Math.floor(numerator / denominator));
}

const bot = {
  onHello(state: BarsState): void {
    run = freshRun();
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) {
      run.priceScale = sym.price_scale;
      run.qtyScale = sym.qty_scale;
    }
    run.quoteScale = state.hello.capital.quote_scale;
    run.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    run.peakEquity = state.equity;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = toFloat(BigInt(bar.c), run.priceScale);

    // Indicators update on every bar, warm-up included.
    if (run.prevClose !== null && run.prevClose > 0) {
      const retBps = Math.abs(close / run.prevClose - 1) * 10000;
      run.absReturns.push(retBps);
      if (run.absReturns.length > VOL_WINDOW) run.absReturns.shift();
    }
    run.prevClose = close;
    run.emaFast = emaUpdate(run.emaFast, close, EMA_FAST);
    run.emaSlow = emaUpdate(run.emaSlow, close, EMA_SLOW);

    if (state.warmingUp) return [];

    // Equity peak and drawdown guard.
    if (state.equity > run.peakEquity) run.peakEquity = state.equity;
    const drawnDown =
      run.peakEquity > 0n &&
      state.equity * 10000n <= run.peakEquity * BigInt(10000 - DD_BPS);

    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    const cost = held?.cost ?? 0n;
    const posValue = qty > 0n ? state.value(SYMBOL, qty) : 0n;

    let targetSlices = 0;

    if (qty > 0n) {
      run.flatBars = 0;
      run.barsHeld += 1;
      run.cyclePeak =
        run.cyclePeak === null ? close : Math.max(run.cyclePeak, close);
      const avg = avgCostPrice(state, qty, cost);
      const stopHit =
        avg !== null && close <= avg * (1 - STOP_BPS / 10000);
      const trailHit =
        run.cyclePeak !== null &&
        close <= run.cyclePeak * (1 - TRAIL_BPS / 10000);
      const trendFlipped =
        run.emaSlow !== null && close < run.emaSlow;
      const heldTooLong = run.barsHeld >= MAX_HOLD_BARS;
      if (drawnDown || stopHit || trailHit || trendFlipped || heldTooLong) {
        targetSlices = 0;
        if (drawnDown) run.restUntilSeq = batch.seq + REST_BARS;
      } else {
        targetSlices = MAX_SLICES;
      }
    } else {
      run.barsHeld = 0;
      run.cyclePeak = null;
      run.flatBars += 1;
      const meanAbs =
        run.absReturns.length === 0
          ? 0
          : run.absReturns.reduce((a, b) => a + b, 0) / run.absReturns.length;
      const lastJump =
        run.absReturns.length === 0
          ? 0
          : run.absReturns[run.absReturns.length - 1];
      const calm = meanAbs < VOL_CAP_BPS && lastJump < SPIKE_BPS;
      const trending =
        run.emaFast !== null &&
        run.emaSlow !== null &&
        close > run.emaFast &&
        run.emaFast > run.emaSlow;
      const patient = run.flatBars >= PATIENCE_BARS;
      const resting = batch.seq <= run.restUntilSeq;
      if (!resting && calm && (trending || patient)) {
        targetSlices = MAX_SLICES;
      } else {
        targetSlices = 0;
      }
    }

    const orders: OrderInput[] = [];

    // Slices currently held, rounded up so dust still counts as a slice.
    const heldSlices =
      qty <= 0n
        ? 0
        : Math.min(
            MAX_SLICES,
            Math.max(1, Number((posValue + SLICE - 1n) / SLICE)),
          );

    if (targetSlices > heldSlices) {
      // Ladder in: at most two $125 slices per batch, bounded by cash and
      // by the position-weight room, and never below the $100 floor.
      const room = state.weightRoom(SYMBOL);
      let budget = state.cash < room ? state.cash : room;
      let need = targetSlices - heldSlices;
      let sent = 0;
      while (need > 0 && sent < BUYS_PER_BATCH && budget >= SLICE) {
        orders.push({
          side: "buy",
          symbol: SYMBOL,
          notional_quote_units: SLICE.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        budget -= SLICE;
        need -= 1;
        sent += 1;
      }
    } else if (targetSlices < heldSlices && qty > 0n) {
      // Ladder out: split the position into at most four sells per batch.
      const out = heldSlices - targetSlices;
      const parts = Math.min(SELLS_PER_BATCH, out);
      // Partition qty into `out` equal chunks (floor division, remainder in
      // the last chunk overall) and sell the first `parts` of them now; the
      // rest stays held for later batches.
      for (let i = 0; i < parts; i += 1) {
        const sellQty =
          (qty * BigInt(out - i)) / BigInt(out) -
          (qty * BigInt(out - i - 1)) / BigInt(out);
        if (sellQty <= 0n) continue;
        const empties = parts === out && i === parts - 1;
        const sellValue = state.value(SYMBOL, sellQty);
        if (!empties && sellValue < run.minNotional) continue;
        orders.push({
          side: "sell",
          symbol: SYMBOL,
          qty: sellQty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    return orders;
  },
};

await runBars(bot);
