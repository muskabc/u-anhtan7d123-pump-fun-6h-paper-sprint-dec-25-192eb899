// Flow-confirmed revival scalper for pump.fun bonding curves (agent-fun/replay/v2).
//
// Idea: fresh launches mostly die, and the round-trip fee load (~1.25% curve
// fees per side plus our own price impact) means a coin has to move several
// percent just to break even. So this bot skips a mint's first minutes and
// only buys older curves where three things line up at once: price climbing
// over a multi-minute window without already going vertical, signed SOL flow
// over a shorter window strongly net-buy, and that flow spread across several
// distinct buyers rather than one wallet painting the tape. The strictest
// signals get a full-size ticket under the per-batch reserve cap, weaker ones
// a small ticket. Exits bank the typical pop fast, and otherwise use a tight
// hard stop, a trailing stop, a flow-flip exit, or stagnation time stops.
//
// Deterministic: decisions use only hello/batch/orders/slot data from the
// harness. No clock, no randomness, no network.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunables -------------------------------------------------------------
const FEE_BPS = 125; // protocol 95 + creator 30, the usual curve load
const MIN_REAL_SOL = 12; // below this the 1%-of-reserve cap is too small to matter
const MAX_REAL_SOL = 85; // past this the easy multiple is usually gone
const TARGET_SOL = 0.4; // intended spend per strong position (one buy, cap permitting)
const MAX_EXPOSURE_SOL = 2.0; // total cost across open positions
const FLOW_WINDOW = 750; // slots for the signed-flow check (~a few minutes)
const TREND_WINDOW = 1500; // slots for the price-trend check
const MIN_TREND = 0.15; // price must be up at least this over the trend window
const MAX_TREND = 0.45; // ...but not already vertical (blow-off chasing)
const MIN_NET_FLOW_SOL = 2.5;
const MIN_BUY_SHARE = 0.75;
const MIN_RECENT_TRADES = 20;
const MIN_DISTINCT_BUYERS = 12;
const MAX_RISE_FROM_FIRST = 3; // skip coins already up 3x from first sight
const HARD_STOP = 0.94; // exit if estimated proceeds fall to 94% of cost
const TRAIL_ARM = 1.12; // trailing stop arms once proceeds reach 112% of cost
const TRAIL_KEEP = 0.94; // then exit if proceeds drop to 94% of their peak
const STALE_SLOTS = 1500; // flat positions are recycled after this long
const MAX_HOLD_SLOTS = 6000; // absolute time stop
const ADD_COOLDOWN = 40; // slots between buys on the same mint
const REENTRY_COOLDOWN = 8000; // slots before re-entering an exited mint
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1800;
// Guardrail insurance: if late in the window we still lack round trips on
// enough distinct coins, loosen the entry bar so the bar gets met.
const LATE_SLOT_SPAN = 300_000;
const ROUND_TRIP_GOAL = 24;

interface Tape {
  slot: number;
  signedSol: number; // +buy / -sell, in SOL
  buyer: string | null;
}

interface MintWatch {
  firstPrice: number;
  firstSlot: number;
  tape: Tape[]; // trades inside the trend window, oldest first
  marks: { slot: number; price: number }[]; // sparse price snapshots
  lastBuySlot: number;
  exitedSlot: number; // last slot we finished selling this mint (-1 = never)
  entrySlot: number; // slot of our first fill in the current position
  peakRatio: number; // best proceeds/cost seen for the current position
  spentSol: number; // our filled buys in the current position
}

const watches = new Map<string, MintWatch>();
const boughtMints = new Set<string>(); // filled buys >= 0.01 SOL
const roundTripped = new Set<string>(); // bought and later sold
let firstSlotSeen = -1;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

// Estimated SOL back if we sold `tokens` into the curve right now: constant
// product output less the curve fee load. This is the number exits key on,
// because it already contains our own sell impact.
function sellProceedsSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  return (gross * (10_000 - FEE_BPS)) / 10_000 / SOL;
}

function watchFor(mint: string, slot: number, price: number): MintWatch {
  let w = watches.get(mint);
  if (!w) {
    w = {
      firstPrice: price,
      firstSlot: slot,
      tape: [],
      marks: [],
      lastBuySlot: -1_000_000,
      exitedSlot: -1,
      entrySlot: -1,
      peakRatio: 0,
      spentSol: 0,
    };
    watches.set(mint, w);
  }
  return w;
}

function ingest(state: BotState, batch: Batch): void {
  if (firstSlotSeen < 0) firstSlotSeen = batch.slot;
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const w = watches.get(fill.mint);
    if (fill.side === 'buy') {
      const sol = Number(fill.quote_lamports) / SOL;
      if (sol >= 0.01) boughtMints.add(fill.mint);
      if (w) {
        if (w.spentSol === 0) {
          w.entrySlot = batch.slot;
          w.peakRatio = 0;
        }
        w.spentSol += sol;
      }
    } else {
      if (boughtMints.has(fill.mint)) roundTripped.add(fill.mint);
      if (w && !state.positions.has(fill.mint)) {
        w.spentSol = 0;
        w.entrySlot = -1;
        w.peakRatio = 0;
        w.exitedSlot = batch.slot;
      }
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      watchFor(e.mint, e.slot, p);
    } else if (e.event === 'TradeEvent') {
      const curve = state.curves.get(e.mint);
      const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
      const w = watchFor(e.mint, e.slot, p);
      const sol = Number(e.quote_amount) / SOL;
      w.tape.push({ slot: e.slot, signedSol: e.is_buy ? sol : -sol, buyer: e.is_buy ? e.user : null });
      const lastMark = w.marks[w.marks.length - 1];
      if (!lastMark || e.slot - lastMark.slot >= 60) w.marks.push({ slot: e.slot, price: p });
      // Trim history older than the trend window (with a little slack).
      const cutoff = e.slot - TREND_WINDOW - 300;
      let drop = 0;
      while (drop < w.tape.length && w.tape[drop].slot < cutoff) drop++;
      if (drop > 0) w.tape.splice(0, drop);
      let mDrop = 0;
      while (mDrop < w.marks.length - 1 && w.marks[mDrop].slot < cutoff) mDrop++;
      if (mDrop > 0) w.marks.splice(0, mDrop);
    }
  }
}

interface Signal {
  mint: string;
  score: number;
  realSol: number;
  price: number;
  strong: boolean; // strong signals get full size; medium ones a small ticket
}

function scanForEntries(state: BotState, slot: number, relaxed: boolean): Signal[] {
  const out: Signal[] = [];
  // Medium bar: enough to take a small ticket and keep round-trip count up.
  const minFlow = relaxed ? 0.25 : 1.5;
  const minTrades = relaxed ? 6 : 15;
  const minBuyers = relaxed ? 3 : 8;
  const minTrend = relaxed ? 0.04 : 0.08;
  const minShare = relaxed ? 0.55 : 0.7;
  for (const [mint, w] of watches) {
    if (w.tape.length < minTrades) continue;
    if (w.exitedSlot >= 0 && slot - w.exitedSlot < REENTRY_COOLDOWN) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < (relaxed ? 5 : 8) || realSol > MAX_REAL_SOL) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || w.firstPrice <= 0) continue;
    if (price / w.firstPrice > MAX_RISE_FROM_FIRST) continue;
    if (!relaxed && slot - w.firstSlot < 2500) continue; // fresh launches mostly die; revivals hold up better

    // Trend: compare with the oldest snapshot still inside the window.
    const base = w.marks.find((m) => m.slot >= slot - TREND_WINDOW) ?? w.marks[0];
    if (!base || base.price <= 0 || slot - base.slot < 200) continue;
    const trend = price / base.price - 1;
    if (trend < minTrend || trend > 0.6) continue;

    // Flow over the shorter window, plus how broad the buying is.
    let net = 0;
    let grossBuy = 0;
    let grossAll = 0;
    const buyers = new Set<string>();
    for (const t of w.tape) {
      if (t.slot < slot - FLOW_WINDOW) continue;
      net += t.signedSol;
      grossAll += Math.abs(t.signedSol);
      if (t.signedSol > 0) {
        grossBuy += t.signedSol;
        if (t.buyer) buyers.add(t.buyer);
      }
    }
    if (net < minFlow || grossAll <= 0) continue;
    const share = grossBuy / grossAll;
    if (share < minShare) continue;
    if (buyers.size < minBuyers) continue;

    // Not already dumping off its recent peak.
    let peak = 0;
    for (const m of w.marks) if (m.price > peak) peak = m.price;
    if (peak > 0 && price < peak * 0.94) continue;

    // Strong tier: the stricter revival profile earns a full-size ticket.
    const strong =
      trend >= MIN_TREND &&
      trend <= MAX_TREND &&
      net >= MIN_NET_FLOW_SOL &&
      share >= MIN_BUY_SHARE &&
      buyers.size >= MIN_DISTINCT_BUYERS &&
      w.tape.length >= MIN_RECENT_TRADES &&
      realSol >= MIN_REAL_SOL;
    const score = net * (1 + Math.min(trend, 1)) * Math.min(buyers.size, 20) / 10;
    out.push({ mint, score: strong ? score + 1000 : score, realSol, price, strong });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  ingest(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) {
    (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);
  }

  // ---- exits first: freeing a slot matters more than a new entry ----------
  let exposureSol = 0;
  for (const [mint, holding] of state.positions) {
    const costSol = Number(holding.cost_lamports) / SOL;
    exposureSol += costSol;
    if (pendingSell.has(mint)) continue;
    const w = watches.get(mint);
    const proceeds = sellProceedsSol(state, mint, holding.token_amount);
    const ratio = costSol > 0 ? proceeds / costSol : 0;
    if (w && ratio > w.peakRatio) w.peakRatio = ratio;
    const heldSlots = w && w.entrySlot >= 0 ? slot - w.entrySlot : 0;

    let sell = false;
    if (ratio >= 1.15) sell = true; // bank the typical pop; peaks rarely extend
    else if (ratio <= HARD_STOP) sell = true;
    else if (w && w.peakRatio >= TRAIL_ARM && ratio <= w.peakRatio * TRAIL_KEEP) sell = true;
    else if (heldSlots > MAX_HOLD_SLOTS) sell = true;
    else if (heldSlots > STALE_SLOTS && ratio < 1.05) sell = true;
    else if (w && ratio > 1.05) {
      // Flow flip: heavy net selling while we are still in profit.
      let net = 0;
      for (const t of w.tape) if (t.slot >= slot - 250) net += t.signedSol;
      if (net < -0.7) sell = true;
    }
    if (sell && orders.length < maxOrders) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      exposureSol -= costSol;
    }
  }

  // ---- entries / adds ------------------------------------------------------
  const elapsed = slot - firstSlotSeen;
  const covered = roundTripped.size + state.positions.size;
  const relaxed = elapsed > LATE_SLOT_SPAN && covered < ROUND_TRIP_GOAL;
  const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (freeSlots <= 0 && state.positions.size === 0) return orders;

  let cashSol = Number(state.freeCashLamports()) / SOL;
  const signals = scanForEntries(state, slot, relaxed);
  let newPositions = 0;
  for (const sig of signals) {
    if (orders.length >= maxOrders) break;
    const w = watches.get(sig.mint);
    if (!w || pendingBuy.has(sig.mint) || pendingSell.has(sig.mint)) continue;
    if (slot - w.lastBuySlot < ADD_COOLDOWN) continue;
    const held = state.positions.get(sig.mint);
    if (!held && newPositions >= freeSlots) continue;
    const already = held ? Number(held.cost_lamports) / SOL : 0;
    if (already > 0) continue; // one buy per position: adds averaged into tops
    if (exposureSol >= MAX_EXPOSURE_SOL) break;

    const capSol = Number(state.maxBuyLamports(sig.mint)) / SOL;
    const ticket = sig.strong ? TARGET_SOL : 0.06;
    const want = Math.min(ticket - already, MAX_EXPOSURE_SOL - exposureSol, cashSol - 0.05);
    const spend = Math.min(capSol * 0.92, want);
    if (spend < 0.02) continue; // dust buys only pay fees
    const lamports = BigInt(Math.floor(spend * SOL));
    if (lamports <= 0n) continue;
    orders.push({
      side: 'buy',
      mint: sig.mint,
      quote_lamports: lamports,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    w.lastBuySlot = slot;
    exposureSol += spend;
    cashSol -= spend;
    if (!held) newPositions++;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
