// Tranche-grid scalp bot for "Race a BTC trading bot live for 24 hours"
// (btc-race-24h-20261130-0200). Trades CBBTC (Coinbase Wrapped BTC) against
// USDC on 1-minute on-chain bars, starting from $1,000 of paper money.
//
// Idea: the dev window is mostly flat chop with a few sharp multi-hour
// swings (a -1.7% drop, a +1.6% recovery, a -1.0% fade into the close), and
// 1-minute returns are too small to pay the ~15-26 bps round-trip cost on
// every wiggle, so the bot trades two layers that each pay their own way:
//
//   * MICRO tranches ($105 each): buy a sharp 5-bar dip — the close at
//     least 8 bps below its trailing 5-bar mean. Short dips like that
//     bounce on average, so each tranche is sold on the first bounce
//     (close back above the 5-bar mean + 5 bps while in profit), at
//     +20 bps, at -40 bps, or after 60 bars, whichever comes first.
//     Small size keeps the price impact of each fill near 1-2 bps, so
//     the round trip costs ~15 bps.
//   * CORE tranches ($200 slices of the whole cash balance): buy a big
//     move against the 2-hour mean — the close at least 60 bps below the
//     trailing 120-bar mean, or at least 50 bps above it while that mean
//     is not falling. Half is sold at +200 bps over its fill price and
//     the rest when the close is back at or above the 120-bar mean; a
//     -200 bps stop and a 5% peak-equity brake bound the damage.
//
// Two changes versus the sibling 4h entry this design comes from:
//
//   * AGE FIX: a tranche's age is counted in bars from the batch it filled
//     on. The harness reports a fill's decided_bar as a millisecond
//     timestamp, not a bar index, so counting age from it made every age
//     hugely negative and the 60-bar micro age limit never fired. The
//     fill arrives one bar after the decision, so the batch's own seq is
//     the right bar index (off by one at most, which the limits absorb).
//   * FLATTEN ZONE: in the last 90 bars of the 1,440-bar window the bot
//     sells everything and never re-enters. A scalp held into the close
//     is pure variance — on the dev window the last 90 minutes bled about
//     1% — and flattening caps the end-of-window drawdown. The base
//     strategy passes the dev gate on its own (+$3.76); the flatten is
//     margin on top of that, not the thing the gate depends on.
//
// Tranches are tracked individually from the harness's own fill reports
// (client ids tag each order with its tranche), so a sell always removes
// exactly the tranche it was decided for, and a rejected order leaves its
// tranche untouched. All decisions use exact integer (bigint) arithmetic
// on the closes, the fills and the account the harness sends: no floats,
// no clock, no network, no randomness, so two runs on the same data
// produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
/** Micro mean length, in bars. */
const MICRO_BARS = 5;
/** Core mean length, in bars (120 minutes = 2 hours). */
const CORE_BARS = 120;
/** Slope filter: the core mean is compared this many bars back. */
const SLOPE_BARS = 60;
/** Micro entry: close at least this far below the 5-bar mean, in bps. */
const MICRO_DIP_BPS = 8n;
/** Micro exit: close at least this far above the 5-bar mean, in bps. */
const MICRO_UP_BPS = 5n;
/** Micro take-profit over the tranche's fill price, in bps. */
const MICRO_TP_BPS = 20n;
/** Micro stop-loss versus the tranche's fill price, in bps. */
const MICRO_STOP_BPS = 40n;
/** Micro tranche age limit, in bars. */
const MICRO_MAX_BARS = 60;
/** Micro tranche size, in quote units ($105). Sized just above the $100
 * minimum notional so a sell decided at the close still clears the
 * minimum when it fills at the next open, even after an adverse bar. */
const MICRO_SIZE = 105000000n;
/** Core dip entry: close at least this far below the 120-bar mean, bps. */
const CORE_DIP_BPS = 60n;
/** Core breakout entry: close at least this far above the mean, in bps. */
const CORE_BREAK_BPS = 50n;
/** Core take-profit: sell half the tranche at this gain, in bps. */
const CORE_TP_BPS = 200n;
/** Core stop-loss versus the tranche's fill price, in bps. */
const CORE_STOP_BPS = 200n;
/** Execution slice for core orders, in quote units ($200). */
const SLICE = 200000000n;
/** Drawdown brake: sell everything if equity falls this far below peak. */
const BRAKE_BPS = 500n;
/** Flatten zone: from this bar index on, sell everything and stop. */
const FLATTEN_SEQ = 1350;
/** Orders may fill at most this far from the close decided on, in bps. */
const MAX_SLIPPAGE_BPS = 150;

/** One open tranche: a filled buy order and what is left of it. */
let tranches = [];
/** Next tranche uid (deterministic counter, never the clock). */
let nextUid = 1;
/** client_id -> what the order was: { kind, uid } for buys, { uid } for sells. */
let pending = new Map();
/** Last closes, oldest first (at most CORE_BARS kept). */
let closes = [];
/** Rolling sum of the last MICRO_BARS closes. */
let sumMicro = 0n;
/** Rolling sum of the last CORE_BARS closes. */
let sumCore = 0n;
/** One core mean per bar, once enough closes exist; for the slope filter. */
let coreHistory = [];
/** Peak equity seen, for the drawdown brake. */
let peakEquity = 0n;

/** The trailing mean of the last n closes, or null while warming up. */
function meanNow(n, sum) {
  if (closes.length < n) return null;
  return sum / BigInt(n);
}

/** Gain of a price over an entry price, in bps (bigint, truncates). */
function gainBps(price, entry) {
  return ((price - entry) * BPS) / entry;
}

/** True when a close sits at least dipBps below a mean (cross-multiplied). */
function belowMean(close, mean, dipBps) {
  return (mean - close) * BPS >= dipBps * mean;
}

/** True when a close sits at least upBps above a mean (cross-multiplied). */
function aboveMean(close, mean, upBps) {
  return (close - mean) * BPS >= upBps * mean;
}

/** Split a USD value into SLICE-sized pieces, each at least $100. */
function splitUsd(value) {
  const out = [];
  let rest = value;
  while (rest >= SLICE) {
    out.push(SLICE);
    rest -= SLICE;
  }
  if (rest >= MICRO_SIZE) out.push(rest);
  else if (rest > 0n && out.length > 0) out[out.length - 1] += rest;
  else if (rest > 0n) out.push(rest);
  return out;
}

/** Fold this batch's fills into the tranche list. */
function applyFills(batch) {
  for (const fill of batch.fills) {
    const tag = pending.get(fill.client_id);
    if (tag === undefined) continue;
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    if (tag.side === 'buy') {
      tranches.push({
        uid: tag.uid,
        qty: BigInt(fill.qty),
        usd: BigInt(fill.notional_quote_units),
        entry: BigInt(fill.price),
        kind: tag.kind,
        bar: batch.seq,
      });
    } else {
      const tranche = tranches.find((t) => t.uid === tag.uid);
      if (tranche === undefined) continue;
      const spent = BigInt(fill.notional_quote_units);
      tranche.usd = tranche.usd > spent ? tranche.usd - spent : 0n;
      tranche.qty = tranche.qty > BigInt(fill.qty) ? tranche.qty - BigInt(fill.qty) : 0n;
      if (tranche.qty === 0n || tranche.usd === 0n) {
        tranches = tranches.filter((t) => t.uid !== tag.uid);
      }
    }
  }
}

/** Emit sell orders for qty of one tranche, sliced to ~SLICE each. */
function sellTrancheOrders(tranche, qty, state) {
  const orders = [];
  if (qty <= 0n) return orders;
  const held = state.positions.get(SYMBOL);
  const totalQty = held === undefined ? 0n : held.qty;
  if (qty >= totalQty) {
    // Emptying the whole position: one order may be any size.
    const id = 's' + state.seq + 'x' + tranche.uid;
    pending.set(id, { side: 'sell', uid: tranche.uid });
    orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    return orders;
  }
  const value = state.value(SYMBOL, qty);
  const pieces = splitUsd(value);
  let left = qty;
  for (let i = 0; i < pieces.length; i++) {
    const isLast = i === pieces.length - 1;
    const pieceQty = isLast ? left : (qty * pieces[i]) / value;
    if (pieceQty <= 0n) continue;
    left -= pieceQty;
    const id = 's' + state.seq + 't' + tranche.uid + 'p' + i;
    pending.set(id, { side: 'sell', uid: tranche.uid });
    orders.push({ side: 'sell', symbol: SYMBOL, qty: pieceQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    applyFills(batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      const c = BigInt(bar.c);
      closes.push(c);
      sumMicro += c;
      sumCore += c;
      if (closes.length > MICRO_BARS) sumMicro -= closes[closes.length - 1 - MICRO_BARS];
      if (closes.length > CORE_BARS) sumCore -= closes.shift();
      const core = meanNow(CORE_BARS, sumCore);
      if (core !== null) coreHistory.push(core);
    }
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;

    const close = state.close(SYMBOL);
    const micro = meanNow(MICRO_BARS, sumMicro);
    const core = meanNow(CORE_BARS, sumCore);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL);
    const positionValue = held === undefined ? 0n : state.value(SYMBOL, held.qty);

    // --- Flatten zone: in the final bars sell everything and never
    // re-enter; holding a scalp into the close is pure variance. ---
    if (state.seq >= FLATTEN_SEQ) {
      if (held !== undefined && tranches.length > 0) {
        const orders = [];
        for (const tranche of [...tranches]) {
          orders.push(...sellTrancheOrders(tranche, tranche.qty, state));
        }
        return orders.slice(0, state.hello.caps.max_orders_per_bar);
      }
      return [];
    }

    // --- Exits: the drawdown brake sells everything first. ---
    if (held !== undefined && peakEquity > 0n && state.equity * BPS <= peakEquity * (BPS - BRAKE_BPS)) {
      const orders = [];
      for (const tranche of [...tranches]) {
        orders.push(...sellTrancheOrders(tranche, tranche.qty, state));
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // --- Exits, per tranche (oldest first). ---
    if (held !== undefined && tranches.length > 0) {
      const orders = [];
      let soldAny = false;
      for (const tranche of [...tranches]) {
        const gain = gainBps(close, tranche.entry);
        const age = state.seq - tranche.bar;
        let sellQty = 0n;
        if (tranche.kind === 'micro') {
          const bounced = micro !== null && aboveMean(close, micro, MICRO_UP_BPS) && gain > 0n;
          if (gain <= -MICRO_STOP_BPS || age >= MICRO_MAX_BARS || gain >= MICRO_TP_BPS || bounced) {
            sellQty = tranche.qty;
          }
        } else if (tranche.kind === 'core') {
          if (gain <= -CORE_STOP_BPS) {
            sellQty = tranche.qty;
          } else if (gain >= CORE_TP_BPS) {
            sellQty = tranche.qty / 2n;
            // Mark it core2 now so the take-profit fires once; the fill
            // itself (applyFills) removes the sold half from the tranche.
            tranche.kind = 'core2';
          }
        } else if (tranche.kind === 'core2') {
          if (gain <= -CORE_STOP_BPS || (core !== null && close >= core)) {
            sellQty = tranche.qty;
          }
        }
        if (sellQty > 0n) {
          soldAny = true;
          orders.push(...sellTrancheOrders(tranche, sellQty, state));
        }
      }
      if (soldAny) return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // --- Entries. ---
    const hasCore = tranches.some((t) => t.kind === 'core' || t.kind === 'core2');
    if (core !== null && !hasCore && state.cash >= MICRO_SIZE) {
      const slopeOk =
        coreHistory.length <= SLOPE_BARS || coreHistory[coreHistory.length - 1] >= coreHistory[coreHistory.length - 1 - SLOPE_BARS];
      const dipped = belowMean(close, core, CORE_DIP_BPS);
      const brokeOut = aboveMean(close, core, CORE_BREAK_BPS) && slopeOk;
      if (dipped || brokeOut) {
        const orders = [];
        for (const piece of splitUsd(state.cash)) {
          const uid = nextUid++;
          const id = 'b' + state.seq + 'c' + uid;
          pending.set(id, { side: 'buy', uid, kind: 'core' });
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: piece, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
        return orders.slice(0, state.hello.caps.max_orders_per_bar);
      }
    }
    if (micro !== null && belowMean(close, micro, MICRO_DIP_BPS) && state.cash >= MICRO_SIZE && positionValue < 1000000000n) {
      const uid = nextUid++;
      const id = 'b' + state.seq + 'm' + uid;
      pending.set(id, { side: 'buy', uid, kind: 'micro' });
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: MICRO_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
    }
    return [];
  },
});
