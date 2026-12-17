// Paper-sprint bot for the pumpfun-replay/v2 harness.
// The hello message sets capital and caps; each batch carries one slot of events,
// and the orders we return fill a couple of slots later. Strategy: scout young
// bonding curves, buy only after broad confirmed buying pressure, keep size
// small, recycle fast, and let a wide take-profit carry the tail while a tight
// stop and a drawdown guard cap the damage. Deterministic: no clock, no random.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters (young curve + confirmed pressure).
const MAX_AGE_SLOTS = 1800; // ~12 minutes at 0.4s slots
const MIN_TRADES = 40;
const MIN_BUYERS = 24;
const MIN_BUY_SHARE = 0.88; // buy volume share of total volume
const MIN_RISE = 1.8; // price vs first seen price
const MIN_REAL_SOL = 3;
const MAX_REAL_SOL = 25;
const RECENT_SLOTS = 250;
const MIN_RECENT_BUY_SHARE = 0.75;

// Sizing and exits. Revision after dev grade: V1 net was thin and
// tail-dependent (stress median negative), so size down a notch and
// demand broader, more recent buyer confirmation before entering.
const BASE_SIZE_SOL = 0.1;
const MIN_SIZE_SOL = 0.02;
const STOP_LOSS = 0.88; // sell at -12% of cost value
const TAKE_PROFIT = 3.5; // sell at +250%: the tail pays for the many small stops
const TRAIL_DROP = 0.72; // sell if price falls 28% below its peak while in profit
const MAX_HOLD_SLOTS = 6000;
const UNDERWATER_EXIT_SLOTS = 2200;
const EQUITY_FLOOR_SOL = 8.4; // stop opening new positions below this equity
const TARGET_ROUND_TRIPS = 20;

interface Coin {
  firstPrice: number;
  price: number;
  peakPrice: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  recent: { slot: number; buy: number; sell: number }[];
  traded: boolean;
}

interface Held {
  entrySlot: number;
  peakValue: number; // peak mark value / cost
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let firstSlot = -1;
let roundTrips = 0;
const countedRoundTrip = new Set<string>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      firstPrice: 0,
      price: 0,
      peakPrice: 0,
      buyers: new Set(),
      buyVol: 0,
      sellVol: 0,
      recent: [],
      traded: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function recentShare(c: Coin, slot: number): number {
  let buy = 0;
  let sell = 0;
  for (const r of c.recent) {
    if (slot - r.slot <= RECENT_SLOTS) {
      buy += r.buy;
      sell += r.sell;
    }
  }
  const total = buy + sell;
  return total > 0 ? buy / total : 0;
}

function equitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve) {
      equity += (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
    }
  }
  return equity;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];

    // Fold this slot's events into per-coin stats.
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      const c = coinFor(ev.mint);
      const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      if (p > 0) {
        if (c.firstPrice === 0) c.firstPrice = p;
        c.price = p;
        if (p > c.peakPrice) c.peakPrice = p;
      }
      const sol = Number(BigInt(ev.quote_amount)) / SOL;
      if (ev.is_buy) {
        c.buyers.add(ev.user);
        c.buyVol += sol;
        c.recent.push({ slot, buy: sol, sell: 0 });
      } else {
        c.sellVol += sol;
        c.recent.push({ slot, buy: 0, sell: sol });
      }
      if (c.recent.length > 400) c.recent.splice(0, c.recent.length - 400);
    }

    // Track round trips from fills for the guardrail counter.
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell' && !countedRoundTrip.has(fill.mint)) {
        countedRoundTrip.add(fill.mint);
        roundTrips += 1;
      }
    }

    // Exits first: frees position slots for fresh entries in the same reply.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let h = held.get(mint);
      if (!h) {
        h = { entrySlot: slot, peakValue: 1 };
        held.set(mint, h);
      }
      const markValue =
        (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
      const cost = Number(pos.cost_lamports) / SOL;
      const ratio = cost > 0 ? markValue / cost : 1;
      if (ratio > h.peakValue) h.peakValue = ratio;
      const age = slot - h.entrySlot;
      const c = coins.get(mint);
      const offPeak = c && c.peakPrice > 0 ? c.price / c.peakPrice : 1;

      const shouldSell =
        ratio <= STOP_LOSS ||
        ratio >= TAKE_PROFIT ||
        (h.peakValue >= 1.35 && offPeak <= TRAIL_DROP) ||
        age >= MAX_HOLD_SLOTS ||
        (age >= UNDERWATER_EXIT_SLOTS && ratio < 1);
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 1500,
        });
        held.delete(mint);
      }
    }

    // Entries.
    const elapsed = slot - firstSlot;
    const committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    // Late in the window, relax filters if the round-trip guardrail is at risk.
    const desperate = elapsed > 30000 && roundTrips + committed < TARGET_ROUND_TRIPS;
    const relaxed = elapsed > 18000 && roundTrips + committed < TARGET_ROUND_TRIPS;

    if (committed < maxPositions && equitySol(state) > EQUITY_FLOOR_SOL) {
      const candidates: { mint: string; score: number; realSol: number }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint)) continue;
        const c = coins.get(mint);
        if (!c || c.traded) continue;
        const created = curve.created_slot;
        if (created === null) continue;
        const age = slot - created;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const totalVol = c.buyVol + c.sellVol;
        const buyShare = totalVol > 0 ? c.buyVol / totalVol : 0;
        const rise = c.firstPrice > 0 ? c.price / c.firstPrice : 0;

        const minTrades = desperate ? 4 : relaxed ? 7 : MIN_TRADES;
        const minBuyers = desperate ? 3 : relaxed ? 5 : MIN_BUYERS;
        const minShare = desperate ? 0.6 : relaxed ? 0.7 : MIN_BUY_SHARE;
        const minRise = desperate ? 1.05 : relaxed ? 1.15 : MIN_RISE;
        const maxAge = desperate ? 9000 : MAX_AGE_SLOTS;

        if (age > maxAge) continue;
        if (curve.trades < minTrades) continue;
        if (c.buyers.size < minBuyers) continue;
        if (buyShare < minShare) continue;
        if (rise < minRise) continue;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        if (!desperate && recentShare(c, slot) < MIN_RECENT_BUY_SHARE) continue;

        const score = c.buyers.size * buyShare * Math.min(rise, 4);
        candidates.push({ mint, score, realSol });
      }
      candidates.sort((a, b) => b.score - a.score);

      let slotsLeft = maxPositions - committed;
      for (const cand of candidates) {
        if (slotsLeft <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const sizeSol = Math.min(BASE_SIZE_SOL, capSol * 0.92);
        if (sizeSol < MIN_SIZE_SOL) continue;
        if (sizeSol * SOL > Number(state.freeCashLamports())) continue;
        const c = coins.get(cand.mint);
        if (c) c.traded = true;
        held.set(cand.mint, { entrySlot: slot, peakValue: 1 });
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
          max_slippage_bps: 800,
        });
        slotsLeft -= 1;
      }
    }

    return orders;
  },
});
