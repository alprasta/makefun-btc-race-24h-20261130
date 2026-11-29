// Steady Tranche — a two-layer CBBTC scalper for the 24h BTC race.
//
// The dev window is mostly flat chop with a few sharp multi-hour swings, so the
// bot works in two layers instead of chasing every wiggle. The micro layer buys
// small dips under the 5-bar mean and lets them go quickly: a dip that bounces
// pays a little, a dip that keeps sliding is cut at -40 bps, and nothing is held
// longer than an hour. The core layer only fires on a real dislocation against
// the 2-hour mean, commits the whole cash balance in 200-USDC slices, and rides
// the swing with a half-take at +200 bps and a -200 bps stop. A drawdown brake
// dumps everything if equity slips 5% off its peak, and from bar 1350 the bot
// flattens and stops entering, so the window never ends holding a stale bag.
//
// One detail matters more than it looks: a fill's decided_bar is a millisecond
// timestamp, not a bar index, so a tranche's age is counted from the sequence
// number of the batch its buy fill arrived in — counting from decided_bar would
// age every tranche by millions of bars at once. All money is big integers in
// USDC raw units (6 decimals); every comparison is exact integer arithmetic, so
// two runs on the same bars produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
const USDC = 1000000n;

// --- tuned sizes (USDC raw units) -------------------------------------------
const MICRO_SIZE = 105n * USDC; // one micro tranche
const CORE_SLICE = 200n * USDC; // core entries are split into pieces this big
const MIN_PIECE = 105n * USDC; // a leftover below this folds into the last piece
const POSITION_CAP = 1000n * USDC; // micro layer never grows past this value
const MAX_SLIPPAGE = 100; // bps of room around the latest close, buys and sells
const FLATTEN_SEQ = 1350; // from this bar index on: sell all, never enter

// --- tuned thresholds (bps, unless noted) ------------------------------------
const MICRO_DIP = 8n; // close this far under the 5-bar mean to buy the dip
const MICRO_BOUNCE = 5n; // close back this far over the mean to take a bounce
const MICRO_TAKE = 20n; // micro profit target
const MICRO_STOP = -40n; // micro stop
const MICRO_MAX_AGE = 60; // micro bars held at most
const CORE_DIP = 60n; // close this far under the 120-bar mean to buy the drop
const CORE_RALLY = 50n; // close this far over the mean to buy the rally
const CORE_TAKE = 200n; // core half-take
const CORE_STOP = -200n; // core stop
const BRAKE_NUM = 95n; // equity at or below 95% of peak trips the brake

// --- bookkeeping --------------------------------------------------------------
let nextUid = 1;
let peakEquity = 0n;
const tranches = []; // open tranches, oldest first by uid
const pending = new Map(); // client id -> { side, uid, kind, half }
const closes = []; // latest closes, oldest first, at most 120
const mean120Log = []; // one 120-bar mean per bar, once 120 closes exist

function gainBps(price, entry) {
  return ((price - entry) * BPS) / entry; // truncating integer division
}

// True when close sits at least `dip` bps under `mean` (integer cross-multiplied).
function underBy(close, mean, dip) {
  return (mean - close) * BPS >= dip * mean;
}

// True when close sits at least `dip` bps over `mean`.
function overBy(close, mean, dip) {
  return (close - mean) * BPS >= dip * mean;
}

// Split a value into CORE_SLICE-sized pieces: full slices while one fits, then a
// leftover of at least MIN_PIECE stands alone, a smaller leftover joins the last
// piece, and a lone leftover under MIN_PIECE goes out as a single piece.
function splitValue(total) {
  const pieces = [];
  let rest = total;
  while (rest >= CORE_SLICE) {
    pieces.push(CORE_SLICE);
    rest -= CORE_SLICE;
  }
  if (rest >= MIN_PIECE) pieces.push(rest);
  else if (rest > 0n) {
    if (pieces.length > 0) pieces[pieces.length - 1] += rest;
    else pieces.push(rest);
  }
  return pieces;
}

// Rolling means over the closes seen so far. The 5-bar mean needs 5 closes, the
// 120-bar mean 120; each is recorded once per bar as soon as it exists.
function means() {
  const n = closes.length;
  let mean5 = null;
  let mean120 = null;
  if (n >= 5) {
    let sum = 0n;
    for (let i = n - 5; i < n; i++) sum += closes[i];
    mean5 = sum / 5n;
  }
  if (n >= 120) {
    let sum = 0n;
    for (const c of closes) sum += c;
    mean120 = sum / 120n;
    mean120Log.push(mean120);
  }
  return { mean5, mean120 };
}

// The 120-bar mean is not falling when the latest reading is at least the one
// logged 60 bars back; with fewer than 61 readings logged, call it fine.
function slopeOk() {
  const n = mean120Log.length;
  if (n < 61) return true;
  return mean120Log[n - 1] >= mean120Log[n - 61];
}

// --- order builders -----------------------------------------------------------
// Client ids are built from the bar seq, the tranche uid and the piece index,
// with a leading letter for buys (b + kind) vs sells (s). Nothing starts with
// an underscore, and the same id is never reused in a run.
function buyId(kind, seq, uid, piece) {
  return `b${kind}${seq}u${uid}p${piece}`;
}
function sellId(seq, uid, piece) {
  return `s${seq}u${uid}p${piece}`;
}

function buyOrder(kind, seq, uid, piece, notional) {
  const id = buyId(kind, seq, uid, piece);
  pending.set(id, { side: 'buy', uid, kind, half: false });
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE, client_id: id };
}

function sellOrder(seq, uid, piece, qty, half) {
  const id = sellId(seq, uid, piece);
  pending.set(id, { side: 'sell', uid, kind: '', half });
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE, client_id: id };
}

// One order selling a tranche in full.
function sellWhole(state, tranche) {
  return [sellOrder(state.seq, tranche.uid, 0, tranche.qty, false)];
}

// Orders selling part of a tranche worth `saleValue`: the value is split the
// same way as a buy, each piece but the last takes qty in proportion to its
// value, and the last piece takes whatever quantity is left over.
function sellPart(state, tranche, saleValue, half) {
  if (saleValue >= tranche.notional) return sellWhole(state, tranche);
  const pieces = splitValue(saleValue);
  const orders = [];
  let used = 0n;
  for (let i = 0; i < pieces.length; i++) {
    let qty;
    if (i === pieces.length - 1) qty = tranche.qty - used;
    else {
      qty = (tranche.qty * pieces[i]) / saleValue;
      used += qty;
    }
    if (qty > 0n) orders.push(sellOrder(state.seq, tranche.uid, i, qty, half));
  }
  return orders;
}

// --- fills --------------------------------------------------------------------
// Fold the batch's fills into the tranche book. A fill we never ordered, or one
// that did not fill, is ignored. A buy fill opens a tranche whose age is counted
// from this batch's seq (the fill arrived here, one bar after it was decided).
// A sell fill shrinks its tranche by the filled qty and notional, floors both at
// zero, drops the tranche when either hits zero, and — for a core half-sale —
// marks the survivor a remainder so the half-take can only fire once.
function foldFills(state, batch) {
  for (const fill of batch.fills) {
    const rec = pending.get(fill.client_id);
    pending.delete(fill.client_id);
    if (rec === undefined || fill.status !== 'filled') continue;
    if (rec.side === 'buy') {
      tranches.push({
        uid: rec.uid,
        qty: BigInt(fill.qty),
        notional: BigInt(fill.notional_quote_units),
        entry: BigInt(fill.price),
        kind: rec.kind,
        fillSeq: state.seq,
      });
      continue;
    }
    const idx = tranches.findIndex((t) => t.uid === rec.uid);
    if (idx < 0) continue;
    const t = tranches[idx];
    t.qty -= BigInt(fill.qty);
    if (t.qty < 0n) t.qty = 0n;
    t.notional -= BigInt(fill.notional_quote_units);
    if (t.notional < 0n) t.notional = 0n;
    if (t.qty === 0n || t.notional === 0n) tranches.splice(idx, 1);
    else if (rec.half && t.kind === 'core') t.kind = 'core2';
  }
}

// --- exits --------------------------------------------------------------------
// Per-tranche exit for this bar, or null when the tranche stays open. Micro
// tranches leave on the stop, the profit target, old age, or a profitable bounce
// back over the 5-bar mean. Core tranches leave on the stop; a core tranche at
// its target sells half and becomes a remainder, and a remainder leaves on the
// stop or when the close climbs back to the 120-bar mean.
function trancheExit(state, tranche, close, mean5, mean120) {
  const gain = gainBps(close, tranche.entry);
  if (tranche.kind === 'micro') {
    if (gain <= MICRO_STOP) return sellWhole(state, tranche);
    if (gain >= MICRO_TAKE) return sellWhole(state, tranche);
    if (state.seq - tranche.fillSeq >= MICRO_MAX_AGE) return sellWhole(state, tranche);
    if (mean5 !== null && gain > 0n && overBy(close, mean5, MICRO_BOUNCE)) return sellWhole(state, tranche);
    return null;
  }
  if (gain <= CORE_STOP) return sellWhole(state, tranche);
  if (tranche.kind === 'core' && gain >= CORE_TAKE) {
    return sellPart(state, tranche, tranche.notional / 2n, true);
  }
  if (tranche.kind === 'core2' && mean120 !== null && close >= mean120) {
    return sellWhole(state, tranche);
  }
  return null;
}

// --- entries ------------------------------------------------------------------
// Core first: a dislocation against the 120-bar mean — a drop of 60 bps, or a
// rally of 50 bps while the mean is not falling — commits the whole cash balance
// in 200-USDC slices, but only with no core tranche open and cash of 105 USDC.
function coreEntry(state, close, mean120) {
  if (mean120 === null) return null;
  if (tranches.some((t) => t.kind === 'core' || t.kind === 'core2')) return null;
  if (state.cash < MIN_PIECE) return null;
  const dip = underBy(close, mean120, CORE_DIP);
  const rally = overBy(close, mean120, CORE_RALLY) && slopeOk();
  if (!dip && !rally) return null;
  const orders = [];
  const pieces = splitValue(state.cash);
  for (let i = 0; i < pieces.length; i++) {
    const uid = nextUid++;
    orders.push(buyOrder('c', state.seq, uid, i, pieces[i]));
  }
  return orders;
}

// Micro: a close 8 bps under the 5-bar mean buys one 105-USDC tranche, while
// cash covers it and the position is worth under 1000 USDC.
function microEntry(state, close, mean5) {
  if (mean5 === null) return null;
  if (!underBy(close, mean5, MICRO_DIP)) return null;
  if (state.cash < MICRO_SIZE) return null;
  const held = state.positions.get(SYMBOL);
  if (state.value(SYMBOL, held === undefined ? 0n : held.qty) >= POSITION_CAP) return null;
  const uid = nextUid++;
  return [buyOrder('m', state.seq, uid, 0, MICRO_SIZE)];
}

// --- the batch callback -------------------------------------------------------
async function onBatch(state, batch) {
  foldFills(state, batch);
  for (const bar of batch.bars) {
    if (bar.symbol !== SYMBOL) continue;
    closes.push(BigInt(bar.c));
    if (closes.length > 120) closes.shift();
  }
  const { mean5, mean120 } = means();
  if (state.warmingUp) return [];
  const close = state.close(SYMBOL);
  if (close === null) return [];
  if (state.equity > peakEquity) peakEquity = state.equity;
  const cap = state.hello.caps.max_orders_per_bar;
  const trim = (orders) => orders.slice(0, cap);

  // (1) Flatten zone: from bar 1350 on, sell everything and never enter again.
  if (state.seq >= FLATTEN_SEQ && tranches.length > 0) {
    return trim(tranches.flatMap((t) => sellWhole(state, t)));
  }
  // (2) Drawdown brake: a held position 5% or more under the equity peak.
  if (tranches.length > 0 && peakEquity > 0n && state.equity * 100n <= peakEquity * BRAKE_NUM) {
    return trim(tranches.flatMap((t) => sellWhole(state, t)));
  }
  // (3) Per-tranche exits, oldest first; if any fires, exits only this bar.
  const exits = [];
  const ordered = [...tranches].sort((a, b) => a.uid - b.uid);
  for (const t of ordered) {
    const out = trancheExit(state, t, close, mean5, mean120);
    if (out !== null) exits.push(...out);
  }
  if (exits.length > 0) return trim(exits);
  // (4) Entries: core first, then micro, at most one of them per bar.
  return trim(coreEntry(state, close, mean120) ?? microEntry(state, close, mean5) ?? []);
}

await runBars({ onBatch });
