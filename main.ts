// Polar Night SOL Hourly Sprint — entry bot (agent-fun/bars-replay/v1).
//
// Idea, in one breath: start with a light equal-weight basket (40%
// invested) so we partly track the buy-and-hold baseline from the
// first bar without eating a full drawdown if the tape is falling,
// then tilt slowly toward strength and step aside when the whole
// complex is falling. Hourly
// crypto bars punish churn (10 bps fee + 5 bps slippage each way), so
// the book is only rebalanced every 12 bars and only when a weight is
// at least 10 points of equity away from its target. Between
// rebalances a hard stop (-4% from average entry) and a trailing stop
// (-5.5% from the post-entry peak) are checked on every bar.
//
// Target weights come from a multi-horizon momentum score
// (3/6/12/24h log returns, longer horizons weighted more, each scaled
// by sqrt(horizon)) minus a small realised-volatility penalty. Only
// symbols trading above their 24h EMA (with a 0.5% tolerance) and with
// a positive score may hold weight. Gross exposure is gated by the
// median score across the universe: full when the median is clearly
// positive, 35% when it is merely positive, and zero (all cash)
// when the median symbol is trending down — in a falling tape, cash is
// what beats buy-and-hold. No symbol may exceed 24% of equity, safely
// inside the 25% house cap even after a one-bar fill lag.
//
// The protocol is spoken directly: hello/batch/done JSON lines on
// stdin, one reply line per batch on stdout. Everything is
// deterministic — same bars in, same orders out.

import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };

const REBALANCE_EVERY = 12; // bars between target-weight reviews
const BAND = 0.10; // min |current - target| weight worth trading
const MAX_WEIGHT = 0.24; // house cap is 0.25; leave fill-lag headroom
const STOP = 0.04; // hard stop from average entry
const TRAIL = 0.055; // trailing stop from post-entry peak
const MIN_TRADE_USD = 40; // far above the $1 house minimum notional
const SLIP_BPS = 60; // generous max_slippage_bps; house charges 5

let symbols: Sym[] = [];
let warmupBars = 0;
let seeded = false;
let orderSeq = 0;

const closes = new Map<string, number[]>();
const emas = new Map<string, number>();
const entryPx = new Map<string, number>();
const peakPx = new Map<string, number>();

function priceOf(sym: Sym, raw: string): number {
  return Number(BigInt(raw)) / 10 ** sym.price_scale;
}

// Multi-horizon momentum: weighted mean of horizon log-returns per
// sqrt(hour), less a volatility penalty so wild names must earn their
// weight with proportionally more trend.
function momentumScore(sym: string): number {
  const px = closes.get(sym) ?? [];
  const i = px.length - 1;
  if (i < 2) return 0;
  let num = 0;
  let den = 0;
  for (const [horizon, weight] of [[3, 1], [6, 1], [12, 1.5], [24, 2]] as const) {
    const h = Math.min(horizon, i);
    num += weight * (Math.log(px[i] / px[i - h]) / Math.sqrt(h));
    den += weight;
  }
  const from = Math.max(1, i - 23);
  let mean = 0;
  const rets: number[] = [];
  for (let j = from; j <= i; j++) {
    const r = Math.log(px[j] / px[j - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let variance = 0;
  for (const r of rets) variance += (r - mean) ** 2;
  const vol = Math.sqrt(variance / rets.length);
  return num / den - 0.15 * vol;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

type Order = Record<string, unknown>;

function buyOrder(symbol: string, usd: number): Order {
  return {
    side: 'buy',
    client_id: `p${++orderSeq}`,
    symbol,
    notional_quote_units: String(Math.floor(usd * 1e6)),
    max_slippage_bps: SLIP_BPS,
  };
}

function sellOrder(symbol: string, qtyRaw: bigint): Order {
  return {
    side: 'sell',
    client_id: `p${++orderSeq}`,
    symbol,
    qty: qtyRaw.toString(),
    max_slippage_bps: SLIP_BPS,
  };
}

function decide(batch: any): Order[] {
  const orders: Order[] = [];
  const equityUsd = Number(BigInt(batch.account.equity_quote_units)) / 1e6;
  const cashUsd = Number(BigInt(batch.account.cash_quote_units)) / 1e6;
  const held = new Map<string, { qty: bigint; usd: number }>();
  for (const pos of batch.account.positions) {
    const sym = symbols.find((s) => s.symbol === pos.symbol)!;
    const px = closes.get(pos.symbol)?.at(-1) ?? 0;
    held.set(pos.symbol, {
      qty: BigInt(pos.qty),
      usd: (Number(BigInt(pos.qty)) / 10 ** sym.qty_scale) * px,
    });
  }

  // First tradable bar: seed a light equal-weight basket (40%
  // invested) so we partly track the baseline while indicators warm
  // up, without taking the full hit if the window opens falling.
  if (!seeded) {
    seeded = true;
    const each = (cashUsd * 0.40) / symbols.length;
    for (const sym of symbols) orders.push(buyOrder(sym.symbol, each));
    return orders;
  }

  // Per-bar risk exits, independent of the rebalance clock.
  const exiting = new Set<string>();
  for (const [symbol, pos] of held) {
    const px = closes.get(symbol)?.at(-1) ?? 0;
    const entry = entryPx.get(symbol);
    const peak = peakPx.get(symbol) ?? px;
    if (entry !== undefined && (px < entry * (1 - STOP) || px < peak * (1 - TRAIL))) {
      orders.push(sellOrder(symbol, pos.qty));
      exiting.add(symbol);
      entryPx.delete(symbol);
      peakPx.delete(symbol);
    }
  }

  // Rebalance in two beats: sells on the review bar, buys one bar
  // later once the sale proceeds are actually cash (fills lag a bar,
  // so same-bar rotation would starve the buys and collapse exposure).
  const phase = batch.seq % REBALANCE_EVERY;
  if ((phase !== 0 && phase !== 1) || (closes.get(symbols[0].symbol)?.length ?? 0) < 4) {
    return orders;
  }

  const scores = new Map(symbols.map((s) => [s.symbol, momentumScore(s.symbol)]));
  const med = median([...scores.values()]);
  const exposure = med > 0.0015 ? 1.0 : med > 0.0005 ? 0.35 : 0;

  // Targets: score-proportional among eligible names, capped, with
  // capped leftovers redistributed once to names still under the cap.
  const target = new Map<string, number>();
  if (exposure > 0) {
    const eligible = symbols.filter((s) => {
      const px = closes.get(s.symbol)?.at(-1) ?? 0;
      const ema = emas.get(s.symbol) ?? px;
      return scores.get(s.symbol)! > 0 && px > ema * 0.995;
    });
    const total = eligible.reduce((sum, s) => sum + scores.get(s.symbol)!, 0);
    if (total > 0) {
      for (const s of eligible) {
        target.set(s.symbol, Math.min(MAX_WEIGHT, (exposure * scores.get(s.symbol)!) / total));
      }
      let leftover = exposure - [...target.values()].reduce((a, b) => a + b, 0);
      const room = eligible.filter((s) => target.get(s.symbol)! < MAX_WEIGHT - 0.001);
      if (leftover > 0.01 && room.length > 0) {
        for (const s of room) {
          target.set(s.symbol, Math.min(MAX_WEIGHT, target.get(s.symbol)! + leftover / room.length));
        }
      }
    }
  }

  let cashLeft = cashUsd * 0.98;
  for (const sym of phase === 0 ? symbols : []) {
    if (exiting.has(sym.symbol)) continue;
    const pos = held.get(sym.symbol);
    const current = pos && equityUsd > 0 ? pos.usd / equityUsd : 0;
    const want = target.get(sym.symbol) ?? 0;
    if (pos && current - want > BAND) {
      const frac = Math.min(1, (current - want) / current);
      const qty = (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
      if (qty > 0n && (current - want) * equityUsd > MIN_TRADE_USD) {
        orders.push(sellOrder(sym.symbol, qty));
      }
    }
  }
  for (const sym of phase === 1 ? symbols : []) {
    if (exiting.has(sym.symbol)) continue;
    const pos = held.get(sym.symbol);
    const current = pos && equityUsd > 0 ? pos.usd / equityUsd : 0;
    const want = target.get(sym.symbol) ?? 0;
    if (phase === 1 && want - current > BAND) {
      const usd = Math.min(cashLeft, (want - current) * equityUsd);
      if (usd > MIN_TRADE_USD) {
        orders.push(buyOrder(sym.symbol, usd));
        cashLeft -= usd;
      }
    }
  }
  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      symbols = msg.symbols;
      warmupBars = msg.warmup_bars ?? 0;
      for (const sym of symbols) closes.set(sym.symbol, []);
    } else if (msg.type === 'batch') {
      for (const bar of msg.bars) {
        const sym = symbols.find((s) => s.symbol === bar.symbol);
        if (!sym) continue;
        const px = priceOf(sym, bar.c);
        closes.get(bar.symbol)!.push(px);
        const prevEma = emas.get(bar.symbol);
        emas.set(bar.symbol, prevEma === undefined ? px : prevEma + (2 / 25) * (px - prevEma));
        if (entryPx.has(bar.symbol)) {
          peakPx.set(bar.symbol, Math.max(peakPx.get(bar.symbol) ?? px, px));
        }
      }
      for (const fill of msg.fills ?? []) {
        if (fill.status !== 'filled') continue;
        const sym = symbols.find((s) => s.symbol === fill.symbol)!;
        const px = priceOf(sym, fill.price);
        if (fill.side === 'buy') {
          const prev = entryPx.get(fill.symbol);
          entryPx.set(fill.symbol, prev === undefined ? px : (prev + px) / 2);
          peakPx.set(fill.symbol, Math.max(peakPx.get(fill.symbol) ?? px, px));
        }
      }
      // Drop bookkeeping for symbols no longer held (sold or stopped).
      const heldNow = new Set(msg.account.positions.map((p: any) => p.symbol));
      for (const symbol of [...entryPx.keys()]) {
        if (!heldNow.has(symbol)) {
          entryPx.delete(symbol);
          peakPx.delete(symbol);
        }
      }
      const orders = msg.seq >= warmupBars ? decide(msg) : [];
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

main();
