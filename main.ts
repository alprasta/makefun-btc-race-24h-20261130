// Steady Tranche — a two-layer CBBTC scalper, long only.
// Layer 1 (micro): small $105 tranches bought on a shallow dip under the
// 5-bar mean, exited fast on a small take, a small stop, age, or a bounce
// back over the 5-bar mean. Layer 2 (core): the whole cash balance bought
// on a deep dip under the 120-bar mean or a rally over it with a rising
// 120-bar slope, exited on a wide take (half) or a wide stop.
// After bar 1350 the bot only flattens: it never re-enters in the last
// hour, so nothing is left open to be sold at the final close by force.
// All money is BigInt in USDC raw units (6 decimals); every comparison
// is exact integer arithmetic. No clock, no randomness, no environment,
// no network, no files: two runs on the same bars give the same orders.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MICRO_SIZE = 105000000n;
const CORE_SLICE = 200000000n;
const MIN_PIECE = 105000000n;
const POSITION_CAP = 1000000000n;
const MAX_SLIPPAGE = 100;
const FLATTEN_SEQ = 1350;
const MICRO_DIP = 8n;
const MICRO_BOUNCE = 5n;
const MICRO_TAKE = 20n;
const MICRO_STOP = -40n;
const MICRO_MAX_AGE = 60;
const CORE_DIP = 60n;
const CORE_RALLY = 50n;
const CORE_TAKE = 200n;
const CORE_STOP = -200n;
const BRAKE_NUM = 95n;
const BRAKE_DEN = 100n;
const BPS = 10000n;

// Gain of price over entry, in basis points, truncating toward zero.
function gainBps(price, entry) {
  return ((price - entry) * BPS) / entry;
}

// True when close sits at least dip bps under mean.
function underBy(close, mean, dip) {
  return (mean - close) * BPS >= dip * mean;
}

// True when close sits at least dip bps over mean.
function overBy(close, mean, dip) {
  return (close - mean) * BPS >= dip * mean;
}

// Split a cash amount into CORE_SLICE pieces the way the core entry does:
// full $200 slices while one fits; a leftover of at least MIN_PIECE stands
// alone; a smaller leftover joins the last piece; a lone leftover under
// MIN_PIECE (only possible below the entry gate) goes out as one piece.
function splitCash(amount) {
  const pieces = [];
  let full = amount / CORE_SLICE;
  const rest = amount % CORE_SLICE;
  if (rest === 0n) {
    for (let i = 0n; i < full; i++) pieces.push(CORE_SLICE);
    return pieces;
  }
  if (rest >= MIN_PIECE) {
    for (let i = 0n; i < full; i++) pieces.push(CORE_SLICE);
    pieces.push(rest);
    return pieces;
  }
  if (full > 0n) {
    for (let i = 0n; i < full - 1n; i++) pieces.push(CORE_SLICE);
    pieces.push(CORE_SLICE + rest);
    return pieces;
  }
  pieces.push(rest);
  return pieces;
}

// ---- run state (all deterministic, driven only by the batches) ----
const closes = [];
const mean120Hist = [];
let tranches = [];
let nextUid = 1;
let peakEquity = 1000000000n;
const pendingBuys = new Map();
const pendingSells = new Map();

function meanOf(list) {
  let sum = 0n;
  for (const c of list) sum += c;
  return sum / BigInt(list.length);
}

function mean5() {
  if (closes.length < 5) return null;
  return meanOf(closes.slice(closes.length - 5));
}

function mean120() {
  if (closes.length < 120) return null;
  return meanOf(closes);
}

function slopeOk() {
  if (mean120Hist.length < 61) return true;
  return mean120Hist[mean120Hist.length - 1] >= mean120Hist[mean120Hist.length - 61];
}

// Fold this batch's fills into the tranche book. A filled buy opens a
// tranche; a filled sell shrinks its tranche by the filled amounts.
function foldFills(state, batch) {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.side === 'buy') {
      const pend = pendingBuys.get(fill.client_id);
      pendingBuys.delete(fill.client_id);
      if (!pend || fill.status !== 'filled') continue;
      tranches.push({
        uid: pend.uid,
        qty: BigInt(fill.qty),
        notional: BigInt(fill.notional_quote_units),
        entry: BigInt(fill.price),
        kind: pend.kind,
        fillSeq: state.seq,
      });
    } else {
      const pend = pendingSells.get(fill.client_id);
      pendingSells.delete(fill.client_id);
      if (!pend || fill.status !== 'filled') continue;
      const tr = tranches.find((t) => t.uid === pend.uid);
      if (!tr) continue;
      tr.qty -= BigInt(fill.qty);
      tr.notional -= BigInt(fill.notional_quote_units);
      if (tr.qty < 0n) tr.qty = 0n;
      if (tr.notional < 0n) tr.notional = 0n;
      if (tr.qty === 0n || tr.notional === 0n) {
        tranches = tranches.filter((t) => t.uid !== pend.uid);
      }
    }
  }
}

function buyOrder(kind, seq, uid, piece, notional) {
  const id = 'b' + kind + seq + 'u' + uid + 'p' + piece;
  pendingBuys.set(id, { uid, kind });
  return { side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE };
}

function sellOrder(seq, uid, piece, qty) {
  const id = 's' + seq + 'u' + uid + 'p' + piece;
  pendingSells.set(id, { uid });
  return { side: 'sell', client_id: id, symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE };
}

function sellWhole(seq, tr) {
  return [sellOrder(seq, tr.uid, 0, tr.qty)];
}

// Sell exactly half of a tranche's remaining quantity, split into
// ~CORE_SLICE pieces by current value (same leftover rule as splitCash).
// The last piece takes whatever quantity is left, so the pieces sum to
// exactly half the tranche.
function sellHalf(seq, tr, close) {
  const halfQty = tr.qty / 2n;
  if (halfQty <= 0n) return [sellOrder(seq, tr.uid, 0, tr.qty)];
  const halfValue = (halfQty * close) / 10000000n;
  const values = splitCash(halfValue);
  const orders = [];
  let used = 0n;
  for (let i = 0; i < values.length; i++) {
    let q;
    if (i === values.length - 1) {
      q = halfQty - used;
    } else {
      q = (values[i] * 10000000n) / close;
    }
    if (q <= 0n) continue;
    if (q > halfQty - used) q = halfQty - used;
    used += q;
    orders.push(sellOrder(seq, tr.uid, i, q));
    if (used >= halfQty) break;
  }
  if (orders.length === 0) return [sellOrder(seq, tr.uid, 0, halfQty)];
  return orders;
}

function positionValue(state, close) {
  const pos = state.positions.get(SYMBOL);
  if (!pos) return 0n;
  return state.value(SYMBOL, pos.qty, close);
}

// ---- per-bar decision ----
async function onBatch(state, batch) {
  const cap = state.hello.caps.max_orders_per_bar;
  const trim = (orders) => orders.slice(0, cap);

  // (1) Fold the batch's fills.
  foldFills(state, batch);

  // (2) Append this bar's close and record the 120-bar mean.
  for (const bar of batch.bars) {
    if (bar.symbol !== SYMBOL) continue;
    closes.push(BigInt(bar.c));
    if (closes.length > 120) closes.shift();
    if (closes.length >= 120) mean120Hist.push(mean120());
  }

  const close = state.close(SYMBOL);
  if (close === null) return [];

  // (3) Warm-up bars build history only.
  if (state.warmingUp) return [];

  // (4) Track the equity peak for the drawdown brake.
  if (state.equity > peakEquity) peakEquity = state.equity;

  const seq = state.seq;
  const byUid = (a, b) => a.uid - b.uid;
  const ordered = [...tranches].sort(byUid);

  // (5) FLATTEN ZONE, checked first every bar: from bar 1350 on, sell
  // everything open and never enter, never fall through to any other rule.
  if (seq >= FLATTEN_SEQ) {
    if (ordered.length === 0) return [];
    const orders = [];
    for (const tr of ordered) orders.push(...sellWhole(seq, tr));
    return trim(orders);
  }

  // (6) Drawdown brake: equity at or below 95% of peak, sell everything.
  if (ordered.length > 0 && state.equity * BRAKE_DEN <= peakEquity * BRAKE_NUM) {
    const orders = [];
    for (const tr of ordered) orders.push(...sellWhole(seq, tr));
    return trim(orders);
  }

  // (7) PER-TRANCHE EXITS, oldest uid first. If any fires, return only
  // the exit orders for this bar.
  const m5 = mean5();
  const m120 = mean120();
  const exits = [];
  for (const tr of ordered) {
    const gain = gainBps(close, tr.entry);
    const age = seq - tr.fillSeq;
    if (tr.kind === 'micro') {
      const bounce = gain > 0n && m5 !== null && overBy(close, m5, MICRO_BOUNCE);
      if (gain <= MICRO_STOP || gain >= MICRO_TAKE || age >= MICRO_MAX_AGE || bounce) {
        exits.push(...sellWhole(seq, tr));
      }
    } else if (tr.kind === 'core') {
      if (gain <= CORE_STOP) {
        exits.push(...sellWhole(seq, tr));
      } else if (gain >= CORE_TAKE) {
        // Half take: mark the remainder core2 AT DECISION TIME, so this
        // take cannot fire a second time on the next bar.
        tr.kind = 'core2';
        exits.push(...sellHalf(seq, tr, close));
      }
    } else {
      // core2: wide stop, or the price is back at/above its 120-bar mean.
      if (gain <= CORE_STOP || (m120 !== null && close >= m120)) {
        exits.push(...sellWhole(seq, tr));
      }
    }
  }
  if (exits.length > 0) return trim(exits);

  // (8) ENTRIES, at most one per bar: core first, else micro.
  const hasCore = ordered.some((t) => t.kind === 'core' || t.kind === 'core2');
  if (!hasCore && state.cash >= MIN_PIECE && m120 !== null) {
    const dip = underBy(close, m120, CORE_DIP);
    const rally = overBy(close, m120, CORE_RALLY) && slopeOk();
    if (dip || rally) {
      const pieces = splitCash(state.cash);
      const orders = [];
      for (let i = 0; i < pieces.length; i++) {
        orders.push(buyOrder('core', seq, nextUid++, i, pieces[i]));
      }
      return trim(orders);
    }
  }
  if (m5 !== null && underBy(close, m5, MICRO_DIP) && state.cash >= MICRO_SIZE && positionValue(state, close) < POSITION_CAP) {
    return trim([buyOrder('micro', seq, nextUid++, 0, MICRO_SIZE)]);
  }
  return [];
}

await runBars({ onBatch });
