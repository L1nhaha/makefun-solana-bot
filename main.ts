// Hourly Solana rotation bot with a market-regime exposure control.
//
// Beating equal-weight buy-and-hold over 72 hours is mostly about exposure timing:
// be fully invested when the broad tape rises, mostly in cash when it falls, and tilt
// toward the strongest symbols while invested. Churn is the enemy (fees plus slippage
// on every round trip), so the bot trades on a slow clock and with wide deadbands.
//
//   - Bar 0: buy every symbol equally with half the capital, so an immediate rally is
//     participated in before any history exists (and the trade count is satisfied).
//   - Every 12 bars from bar 12: score each symbol by a volatility-penalised blend of
//     its 6h/12h/24h returns. Market breadth (share of symbols above their 12-bar EMA)
//     and the median 12h return set the gross exposure target: ~95% in a broad uptrend,
//     ~50% when mixed, ~0% in a broad downtrend. The exposure is split over the top 4
//     scorers that are actually trending up with positive momentum, score-proportionally,
//     capped per symbol by the venue weight limit.
//   - Rebalancing is to target weights with a 3%-of-equity deadband in both directions;
//     sells go first and buys follow one bar later when the proceeds have landed.
//   - Between rebalances only an 8% disaster stop from the highest close since entry
//     can force an exit; ordinary noise is ignored.
//
// Fully deterministic: decisions depend only on bar closes and account state.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const FIRST_REBALANCE = 12;
const HOLD_N = 4;
const DISASTER_STOP = 0.08;
const DEADBAND = 0.03; // fraction of equity; smaller gaps are not traded
const MAX_SLIPPAGE_BPS = 300;

/** Close history per symbol (USDC price as a float), one entry per batch. */
const closes = new Map<string, number[]>();
/** Highest close seen since the current position was opened, per symbol. */
const peak = new Map<string, number>();
/** Target weights (fraction of equity) to buy toward on the next bar, after sells fill. */
let pendingTargets: Map<string, number> | null = null;
let started = false;

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  if (!bar) return null;
  const scale = state.symbols.get(symbol)?.price_scale ?? 0;
  return Number(BigInt(bar.c)) / 10 ** scale;
}

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars]!;
  const now = hist[hist.length - 1]!;
  return then > 0 ? now / then - 1 : null;
}

function ema(hist: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = hist[0]!;
  for (let i = 1; i < hist.length; i++) e += k * (hist[i]! - e);
  return e;
}

/** Hourly log-return volatility over the last up-to-24 bars. */
function vol(hist: number[]): number {
  const n = Math.min(hist.length - 1, 24);
  if (n < 4) return 0.01;
  let mean = 0;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    const r = Math.log(hist[i]! / hist[i - 1]!);
    rs.push(r);
    mean += r;
  }
  mean /= n;
  let v = 0;
  for (const r of rs) v += (r - mean) ** 2;
  return Math.sqrt(v / n);
}

interface Scored {
  symbol: string;
  score: number;
  blend: number;
  trendUp: boolean;
  ret12: number;
}

function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < FIRST_REBALANCE + 1) continue;
    const r6 = ret(hist, 6) ?? 0;
    const r12 = ret(hist, 12) ?? r6;
    const r24 = ret(hist, 24) ?? r12;
    const blend = 0.5 * r6 + 0.3 * r12 + 0.2 * r24;
    const score = blend / (1 + 8 * vol(hist));
    out.push({ symbol, score, blend, trendUp: hist[hist.length - 1]! > ema(hist, 12), ret12: r12 });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

/** Gross exposure target from market breadth and the median 12h return. */
function grossTarget(ranked: Scored[]): number {
  const breadth = ranked.filter((r) => r.trendUp).length / ranked.length;
  const medianRet12 = [...ranked].sort((a, b) => a.ret12 - b.ret12)[Math.floor(ranked.length / 2)]!.ret12;
  if (breadth >= 4 / 7 && medianRet12 > 0) return 0.95;
  if (breadth <= 2 / 7 || medianRet12 < -0.02) return 0;
  return 0.5;
}

function targetWeights(state: BarsState, ranked: Scored[]): Map<string, number> {
  const gross = grossTarget(ranked);
  const targets = new Map<string, number>();
  if (gross <= 0) return targets;
  const picks = ranked.slice(0, HOLD_N).filter((r) => r.trendUp && r.blend > 0);
  if (picks.length === 0) return targets;
  const capWeight = state.hello.caps.max_weight_bps / 10_000;
  // Score-proportional weights, water-filled so the gross target is actually deployed
  // even when the strongest pick hits the per-symbol cap.
  let remaining = gross;
  let pool = picks.map((r) => ({ symbol: r.symbol, w: Math.max(r.score, 0.001) }));
  while (pool.length > 0 && remaining > 0) {
    const total = pool.reduce((s, x) => s + x.w, 0);
    const capped = pool.filter((x) => (x.w / total) * remaining >= capWeight);
    if (capped.length === 0) {
      for (const x of pool) targets.set(x.symbol, (x.w / total) * remaining);
      break;
    }
    for (const x of capped) {
      targets.set(x.symbol, capWeight);
      remaining -= capWeight;
    }
    pool = pool.filter((x) => !capped.includes(x));
  }
  return targets;
}

/** Sells that bring every position down to its target weight (0 if not targeted). */
function trimSells(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, p] of state.positions) {
    const heldValue = state.value(symbol, p.qty);
    const want = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(state.equity)));
    const excess = heldValue - want;
    if (excess <= BigInt(Math.floor(DEADBAND * Number(state.equity)))) continue;
    if (want === 0n) {
      orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peak.delete(symbol);
    } else {
      // Sell the excess fraction of the position, rounded down.
      const qty = (p.qty * excess) / heldValue;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Buys that move target symbols up to their target weights using current cash. */
function topUpBuys(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cashLeft = (state.cash * 995n) / 1000n;
  for (const [symbol, weight] of targets) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    const want = BigInt(Math.floor(weight * Number(state.equity)));
    let spend = want - heldValue;
    if (spend <= BigInt(Math.floor(DEADBAND * Number(state.equity)))) continue;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= spend;
    const now = price(state, symbol);
    if (now !== null && !peak.has(symbol)) peak.set(symbol, now);
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const p = price(state, symbol);
      const hist = closes.get(symbol) ?? [];
      if (p !== null) hist.push(p);
      closes.set(symbol, hist);
      if (state.positions.has(symbol) && p !== null) {
        peak.set(symbol, Math.max(peak.get(symbol) ?? p, p));
      }
    }
    if (state.warmingUp) return [];

    // First tradeable bar: half capital, equal weight across the universe.
    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      started = true;
      const cap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const even = state.cash / 2n / BigInt(priced.length);
      const slice = even < cap ? even : cap;
      if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      return priced.map((symbol) => ({
        side: 'buy' as const, symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }

    // Buys queued by the last rebalance, now that sell proceeds are in cash.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return topUpBuys(state, targets);
    }

    // Disaster stop between rebalances.
    const stops: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const now = price(state, symbol);
      const pk = peak.get(symbol);
      if (now !== null && pk !== undefined && now < pk * (1 - DISASTER_STOP)) {
        stops.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peak.delete(symbol);
      }
    }
    if (stops.length > 0) return stops;

    if (batch.seq >= FIRST_REBALANCE && batch.seq % REBALANCE_EVERY === 0) {
      const ranked = scoreAll(state);
      if (ranked.length === 0) return [];
      const targets = targetWeights(state, ranked);
      const sells = trimSells(state, targets);
      if (sells.length > 0) {
        pendingTargets = targets;
        return sells;
      }
      return topUpBuys(state, targets);
    }
    return [];
  },
});
