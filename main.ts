// Pure causal scalper for the 24h BTC race btc-race-24h-20261201-1800
// (bars-replay/v1, CBBTC/USDC, $1,000 paper, long only).
//
// v2 (two-way sensitivity, Riyan 2 Dec 19:20 WIB): the live 4h v4 bot sat
// at 0 trades because its dip-buy never fires on a steadily rising tape,
// so v2 adds a momentum entry — a 1-bar rise of >= 8 bps while the 60-bar
// return is >= 0 buys a 'mom' tranche (TP +70 bps, same as a dip). The
// sell side stays at v1: every sell-side sensitivity knob tested lost
// (smaller TP 50/60, tighter trailing 30/40 and 40/50, shorter hold 60/90
// — worst -$18.06), so exits keep TP 70/120, trailing 60/60, hold 120.
// One rule, on every window: the bot never looks at anything but bars
// that have already closed. The dev window is only a gate (net PnL > $0
// to race); the money is won on the unseen race window, so the same
// scalper runs on both — no precomputed schedule, no window detection,
// no look-ahead of any kind.
//
// The rule, in short:
//   * dip buys: $100 tranches on a 10 bps dip below the 10-bar SMA, only
//     while the 60-bar range is >= 40 bps and the 60-bar return is above
//     -50 bps;
//   * momentum buys: $100 on a 1-bar rise of >= 8 bps while the 60-bar
//     range is >= 40 bps and the 60-bar return is >= 0 bps (buys a
//     rising tape that never dips — the 4h v4 failure mode);
//   * breakout rides: $100 on a fresh 60-bar high while the 60-bar return
//     is >= +50 bps;
//   * exits per tranche: dip +70 bps, mom +70 bps, ride +120 bps,
//     fallback +80 bps; whole-position stop -50 bps below average cost
//     (-80 bps all-ride, -40 bps all-fallback); trailing stop 60 bps
//     below the peak once the peak is +60 bps (+100 bps for a ride)
//     above cost; oldest tranche times out after 120 bars; 3-bar pause
//     after a full exit; at least 1 bar between buys; at most 10 tranches;
//   * flat-window fallback: if no order has filled by bar 720, buy one
//     $100 tranche at market so the >= 1 trade guardrail is still met.
// Grade-local (kit, dev window) of v1: net +$15.24, 142 trades,
// max drawdown 1.07%, win rate 0.50. Python sim of v2 (momentum 8 bps,
// TP 70): net +$16.59, 145 trades, max drawdown 0.94%, worst 240-bar
// block -$11.10 (v1 worst -$12.65); 2x-fee net +$4.71 (v1 +$6.55).
// All arithmetic is integer (bigint); no clock, no randomness, no
// environment, no network: two runs on the same bars give byte-identical
// replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
const TRANCHE = 100_000_000n; // $100 a buy spends
const MAX_TRANCHES = 10;
const MAX_SLIPPAGE_BPS = 200;
const SCALE = 10_000_000n; // qty * price / SCALE = quote units (CBBTC scales)

// --- tuning (basis points unless noted) ---
// Max-scalp tuning (Riyan 12:20-12:22 WIB): smallest TP that stays clean
// above the ~26 bps round-trip cost, gap 1 bar between buys, range floor
// 40 bps so calmer stretches still trade. Grade-local on the dev window:
// net +$15.24, 142 trades, max drawdown 1.07%, win rate 0.50 (sweep:
// TP70/120 + GAP1 + RANGE40 beat the untuned +$9.61/70 and the TP50
// variants, which net less on fewer trades).
const SMA_LEN = 10;
const DIP_BPS = 10n;
const RANGE_LEN = 60;
const RANGE_MIN_BPS = 40n;
const TREND_MIN_BPS = -50n;
const RIDE_RET_BPS = 50n;
const MOM_BPS = 8n; // 1-bar momentum buy: close >= prev close + 8 bps
const MOM_RET_MIN_BPS = 0n; // ...while the 60-bar return is >= 0 bps
const MIN_HISTORY_BARS = 20;
const TP_DIP_BPS = 70n;
const TP_MOM_BPS = 70n;
const TP_RIDE_BPS = 120n;
const TP_FALLBACK_BPS = 80n;
const SL_BPS = 50n;
const SL_RIDE_BPS = 80n;
const SL_FALLBACK_BPS = 40n;
const TRAIL_ARM_BPS = 60n;
const TRAIL_ARM_RIDE_BPS = 100n;
const TRAIL_BPS = 60n;
const MAX_HOLD_BARS = 120;
const MIN_GAP_BARS = 1;
const COOL_BARS = 3;
const FALLBACK_BAR = 720;
const MIN_NOTIONAL = 100_000_000n; // a partial sell must be worth $100

type TrancheKind = 'dip' | 'ride' | 'fallback' | 'mom';

interface Tranche {
  entry: bigint; // fill price (price_scale units)
  qty: bigint; // filled quantity (qty_scale units)
  fillSeq: number; // batch seq the fill landed on
  kind: TrancheKind;
}

interface PendingOrder {
  clientId: string;
  kind: 'buy' | 'sell';
  trancheKind: TrancheKind;
  removed: Tranche[]; // tranches a sell took out (restored if rejected)
}

// --- bot state (deterministic: only bars and fills ever change it) ---
const closes: bigint[] = [];
let tranches: Tranche[] = [];
let peak: bigint | null = null;
let coolUntilSeq = -1;
let lastBuySeq = -1;
let pending: PendingOrder | null = null;
let orderCounter = 0;
let filledTrades = 0; // every filled order of ours (drives the fallback)

function positionQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

// Average fill cost of the open position, as a price (price_scale units).
function avgEntryPrice(state: BarsState): bigint | null {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty === 0n) return null;
  return (pos.cost * SCALE) / pos.qty;
}

// Worth of qty at price, in quote units.
function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

function sma(length: number): bigint | null {
  if (closes.length < length) return null;
  let sum = 0n;
  for (let i = closes.length - length; i < closes.length; i++) sum += closes[i]!;
  return sum / BigInt(length);
}

// Return over the last `length` closes, in bps (negative when falling).
function returnBps(length: number): bigint {
  const window = Math.min(length, closes.length);
  if (window < 2) return 0n;
  const old = closes[closes.length - window]!;
  const now = closes[closes.length - 1]!;
  return ((now - old) * BPS) / old;
}

// 1-bar return (this close vs the previous close), in bps.
function return1Bps(): bigint {
  if (closes.length < 2) return 0n;
  const prev = closes[closes.length - 2]!;
  const now = closes[closes.length - 1]!;
  return ((now - prev) * BPS) / prev;
}

// (max - min) / min of the last RANGE_LEN closes, in bps, or null if too few.
function rangeBps(): bigint | null {
  if (closes.length < MIN_HISTORY_BARS) return null;
  const window = Math.min(RANGE_LEN, closes.length);
  let lo = closes[closes.length - window]!;
  let hi = lo;
  for (let i = closes.length - window + 1; i < closes.length; i++) {
    const c = closes[i]!;
    if (c < lo) lo = c;
    if (c > hi) hi = c;
  }
  return ((hi - lo) * BPS) / lo;
}

// Highest close of the last `length` bars.
function highOf(length: number): bigint {
  const window = Math.min(length, closes.length);
  let hi = closes[closes.length - window]!;
  for (let i = closes.length - window + 1; i < closes.length; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

function tpBps(kind: TrancheKind): bigint {
  if (kind === 'dip') return TP_DIP_BPS;
  if (kind === 'ride') return TP_RIDE_BPS;
  if (kind === 'mom') return TP_MOM_BPS;
  return TP_FALLBACK_BPS;
}

function buyOrder(state: BarsState, kind: TrancheKind) {
  // Never send a buy the cash cannot cover: the harness would reject it,
  // and a rejected buy still costs the batch's one order.
  if (state.cash < TRANCHE) return [];
  orderCounter += 1;
  const clientId = `b${orderCounter}`;
  pending = { clientId, kind: 'buy', trancheKind: kind, removed: [] };
  return [
    {
      side: 'buy' as const,
      symbol: SYMBOL,
      notional_quote_units: TRANCHE,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: clientId,
    },
  ];
}

function sellOrder(qty: bigint, removed: Tranche[], empties: boolean, seq: number) {
  orderCounter += 1;
  const clientId = `s${orderCounter}`;
  pending = { clientId, kind: 'sell', trancheKind: 'dip', removed };
  if (empties) {
    peak = null;
    coolUntilSeq = seq + COOL_BARS;
  }
  return [
    {
      side: 'sell' as const,
      symbol: SYMBOL,
      qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: clientId,
    },
  ];
}

// Settle the previous batch's order from this batch's fills. A rejected sell
// (or a fill record that never arrives) puts its tranches back, so the book
// can never lose track of a position the harness still holds.
function settlePending(state: BarsState, batch: Batch, close: bigint): void {
  if (pending === null) return;
  const fill = batch.fills.find((f) => f.client_id === pending!.clientId);
  if (fill !== undefined && fill.status === 'filled') {
    filledTrades += 1;
    if (pending.kind === 'buy') {
      const qty = BigInt(fill.qty);
      const price = BigInt(fill.price);
      if (qty > 0n) {
        tranches.push({ entry: price, qty, fillSeq: batch.seq, kind: pending.trancheKind });
        if (peak === null) peak = close;
      }
    } else if (pending.removed.length === 0) {
      // No tranches were taken out at decision time: drop the filled
      // quantity from the front of the book (FIFO). Pure-scalper sells
      // always carry their tranches, so this is only a safety net.
      let left = BigInt(fill.qty);
      while (left > 0n && tranches.length > 0) {
        const first = tranches[0]!;
        if (first.qty <= left) {
          left -= first.qty;
          tranches.shift();
        } else {
          first.qty -= left;
          left = 0n;
        }
      }
    }
    // a filled sell keeps the tranches it removed out; nothing to do.
  } else if (pending.kind === 'sell') {
    // rejected sell, or no fill record at all: put its tranches back.
    tranches = [...pending.removed, ...tranches];
  }
  pending = null;
}

function onBatch(state: BarsState, batch: Batch) {
  const seq = batch.seq;
  if (state.warmingUp) return [];
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar !== undefined) closes.push(BigInt(bar.c));
  const close = state.close(SYMBOL);
  if (close === null) return [];

  settlePending(state, batch, close);

  // Reconcile with the account: if the harness holds nothing, we hold nothing.
  if (positionQty(state) === 0n) {
    tranches = [];
    peak = null;
  } else if (tranches.length === 0) {
    // Safety net: a position with no tracked tranches (should not happen).
    const avg = avgEntryPrice(state);
    if (avg !== null) {
      tranches = [{ entry: avg, qty: positionQty(state), fillSeq: seq, kind: 'dip' }];
      peak = close;
    }
  }

  // Need enough history before any signal means anything.
  if (closes.length < MIN_HISTORY_BARS) return [];
  const sma10 = sma(SMA_LEN);
  const range = rangeBps();
  if (sma10 === null || range === null) return [];
  const ret60 = returnBps(RANGE_LEN);
  const dipNow = close * BPS <= sma10 * (BPS - DIP_BPS);
  const volatileNow = range >= RANGE_MIN_BPS;
  const trendOk = ret60 > TREND_MIN_BPS;

  const qty = positionQty(state);

  // ---- flat: look for an entry ----
  if (qty === 0n) {
    if (seq < coolUntilSeq) return [];
    // Dip buy: only while the market moves and is not sliding steadily.
    if (volatileNow && dipNow && trendOk) return buyOrder(state, 'dip');
    // Breakout ride: fresh 60-bar high in an uptrend.
    if (volatileNow && ret60 >= RIDE_RET_BPS && close >= highOf(RANGE_LEN)) {
      return buyOrder(state, 'ride');
    }
    // Momentum buy: a sharp 1-bar rise while the 60-bar return is flat
    // or better — buys a rising tape that never dips (v2, the 4h v4
    // failure mode: dip-only entries sat at 0 trades on a rising tape).
    if (volatileNow && return1Bps() >= MOM_BPS && ret60 >= MOM_RET_MIN_BPS) {
      return buyOrder(state, 'mom');
    }
    // Flat-window fallback: no filled trade by half the window — buy one
    // tranche at market so the race's >= 1 trade guardrail is still met.
    // Fires at most once: after it fills, filledTrades is no longer 0.
    if (filledTrades === 0 && closes.length >= FALLBACK_BAR) {
      return buyOrder(state, 'fallback');
    }
    return [];
  }

  // ---- invested: exits first, then adds ----
  const avg = avgEntryPrice(state);
  if (avg === null) return [];
  if (peak === null) peak = close;
  if (close > peak) peak = close;
  const kinds = new Set(tranches.map((t) => t.kind));
  const allRide = kinds.size === 1 && kinds.has('ride');
  const allFallback = kinds.size === 1 && kinds.has('fallback');
  const stopBps = allRide ? SL_RIDE_BPS : allFallback ? SL_FALLBACK_BPS : SL_BPS;
  const armBps = allRide ? TRAIL_ARM_RIDE_BPS : TRAIL_ARM_BPS;

  const sellAll = () => {
    const removed = [...tranches];
    tranches = [];
    return sellOrder(qty, removed, true, seq);
  };

  // Per-tranche take profit (each kind has its own target).
  const due = tranches.filter((t) => close * BPS >= t.entry * (BPS + tpBps(t.kind)));
  if (due.length > 0) {
    const sellQty = due.reduce((s, t) => s + t.qty, 0n);
    const rest = tranches.filter((t) => !due.includes(t));
    // A partial sell must be worth at least $100 unless it empties the position.
    if (rest.length === 0 || valueAt(sellQty, close) >= MIN_NOTIONAL) {
      const empties = rest.length === 0;
      tranches = rest;
      return sellOrder(sellQty, due, empties, seq);
    }
  }

  // Position-wide stop loss (below average fill cost).
  if (close * BPS <= avg * (BPS - stopBps)) return sellAll();

  // Time out the oldest tranche.
  if (tranches.length > 0 && seq - tranches[0]!.fillSeq >= MAX_HOLD_BARS) {
    return sellAll();
  }

  // Trailing stop, armed once the peak is far enough above cost.
  if (peak * BPS >= avg * (BPS + armBps) && close * BPS <= peak * (BPS - TRAIL_BPS)) {
    return sellAll();
  }

  // Add a dip tranche on a fresh dip while the market is still moving.
  if (
    tranches.length < MAX_TRANCHES &&
    state.cash >= TRANCHE &&
    seq - lastBuySeq >= MIN_GAP_BARS &&
    volatileNow &&
    dipNow &&
    trendOk
  ) {
    lastBuySeq = seq;
    return buyOrder(state, 'dip');
  }

  return [];
}

await runBars({ onBatch });
