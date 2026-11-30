// tiny-bot-sol: a trend-gated basket bot for the make.fun "Tiny Bot, Easy $2:
// Beat Buy-and-Hold on Solana" competition (bars-replay/v1, hourly bars over
// FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF).
//
// The bar this contest sets is buy-and-hold: an equal slice of every symbol,
// held through whatever the window does. That wins in a clean uptrend and
// bleeds in everything else, so this bot splits its book by regime, per
// symbol:
//
// Core (the trend book). A symbol earns a core position only while its own
// trend is genuinely up: the fast EMA (6 bars) above the slow EMA (20
// bars), the close above the slow EMA, the slow EMA itself rising over the
// last 6 bars, and a 20-bar return above +2% — a real uptrend, not a bounce
// inside a falling one (the dev window's bounces pass a bare EMA cross and
// then keep falling, which is why the extra conditions exist) — and the
// close within 3% of the highest close so far, so a bounce still deep under
// its high is never mistaken for a breakout. Entries are staged: half the
// target once the signal has held for 2 straight batches, the second half
// 4 bars later if the trend still holds and the price has not slipped
// under the entry close, so a false breakout costs half as much and a real
// trend is fully held a few bars later. Candidates
// are ranked by their 12-bar momentum and filled strongest first, at most
// five positions, each sized at the smaller of 25% of equity (the harness
// weight cap) and an equal share of a 96%-of-equity budget, so a broad
// uptrend is held almost as fully as buy-and-hold holds it, concentrated in
// its leaders. A core position is sold when the trend breaks (fast EMA back
// under the slow one) or when the close falls 5% under the highest close
// since entry, a trailing stop wide enough to sit outside hourly noise
// (these pools move 0.5-1.1% an hour) and close enough to keep a slide from
// becoming the window's story. In a downtrend no symbol qualifies, the book
// sits in USDC, and the bot keeps the ~9% buy-and-hold gives back on a
// falling window like the dev one.
//
// Sleeve (the dip book). Symbols the core does not hold can still be traded
// in miniature, but only the relatively strong ones (20-bar return better
// than -3%: a bounce is traded, a collapse is not): after a 3-bar drop of
// 3% or more that has paused — the latest close back above the one before —
// buy a 2%-of-equity slice. The slice is sold on a 2% bounce off the
// fill, a 1.8% stop, or a 12-bar fuse, then the symbol rests 4 bars. The
// sleeve exists so choppy and falling windows still produce the contest's
// 8-trade minimum with small, capped losses instead of forcing the core to
// trade a trend that is not there; if the trade count is still short late
// in the window its guards relax a step (a 1.6% dip, a 12% freefall limit),
// because a guardrail miss ranks below every entry that meets it.
//
// Costs shape everything: a fill pays 10 bps of fee plus 5 bps of modelled
// slippage plus constant-product impact, so the bot trades on state changes
// only (a trend flip, a stop, a fresh dip), never rebalances a held
// position, and caps every order's slippage at 300 bps. Entries fill at the
// next bar's open, so each decision reads only closes already seen.
//
// Everything is decided from the bars and fills the harness reports: no
// clock, no randomness, no state outside this file, so two runs over the
// same bars answer byte for byte the same.

import { BPS, runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, BuyInput, OrderInput, SellInput } from './vendor/makefun-bars.ts';

// ---- tuning ----
const FAST_SPAN = 6; // core trend: fast EMA span, bars
const SLOW_SPAN = 20; // core trend: slow EMA span, bars
const MOM_BARS = 12; // momentum ranking lookback, bars
const MAX_CORE = 5; // most core positions held at once
const BUDGET_BPS = 9_600n; // core book budget: 96% of equity
const TRAIL_STOP = 0.05; // core exit: close this far under the peak close since entry
const CORE_MIN_RET20 = 0.02; // core entry: the 20-bar return must clear this (a trend, not a bounce)
const SLOW_RISE_BARS = 6; // core entry: the slow EMA must have risen over this many bars
const BREAKOUT_KEEP = 0.97; // core entry: the close must sit within 3% of the highest close so far
const SIGNAL_BARS = 2; // core entry: batches the signal must hold before the first tranche
const ADD_AFTER = 4; // core: bars after the first tranche before the second may follow
const ADD_GIVE_UP = 16; // core: bars after which a half position is simply held
const DIP_3BAR = -0.03; // sleeve entry: 3-bar return at or under this
const FREEFALL_20BAR = -0.03; // sleeve guard: only assets whose 20-bar return beats this
const SLEEVE_BPS = 200n; // sleeve slice: 2% of equity
const MAX_SLEEVES = 3; // most sleeve positions held at once
const SLEEVE_TAKE = 0.02; // sleeve exit: bounce off the fill
const SLEEVE_STOP = -0.018; // sleeve exit: the dip kept falling
const SLEEVE_FUSE = 12; // sleeve exit: bars held
const SLEEVE_COOLDOWN = 4; // bars a symbol rests after a sleeve sale
const RELAX_AFTER_BATCHES = 48; // batches after which a short trade count relaxes the sleeve
const RELAX_DIP = -0.016; // relaxed sleeve entry dip
const RELAX_FREEFALL = -0.12; // relaxed freefall guard
const MIN_TRADES = 8; // the contest guardrail the relaxation protects
const SLIPPAGE_CAP_BPS = 300; // binds only on a wild gap

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  closes: number[];
  fast: Ema;
  slow: Ema;
  slowHist: number[]; // the slow EMA's value at each close (NaN until it seeds)
  high: number; // the highest close seen so far
  mode: 'flat' | 'core' | 'sleeve';
  peak: number; // highest close since the core entry
  coreStage: number; // 0 = no core, 1 = first tranche held, 2 = full position
  signalBars: number; // consecutive batches the core entry signal has held while flat
  entryClose: number; // close on the batch that decided the first tranche
  stageSeq: number; // seq of the batch whose fills carried the first tranche
  tranche: bigint; // notional of the first tranche, the second tranche's size
  sleeveQty: bigint;
  sleeveEntry: number; // fill price of the sleeve buy, price-scale int as number
  sleeveSince: number; // seq of the batch whose fills carried the sleeve buy
  sleeveStuck: boolean; // the sleeve slice fell under the minimum order and cannot be sold
  cooldownUntil: number; // seq before which no new sleeve buy on this symbol
  buyPending: boolean;
  sellPending: boolean;
}

const book = new Map<string, Series>();
let orderCounter = 0;
let trades = 0; // filled orders so far, the count the guardrail reads
let batches = 0;

function nextId(tag: string): string {
  orderCounter += 1;
  return `${tag}-${orderCounter}`;
}

function ema(span: number): Ema {
  return { span, warm: [], value: null };
}

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function series(symbol: string): Series {
  let s = book.get(symbol);
  if (s === undefined) {
    s = {
      closes: [], fast: ema(FAST_SPAN), slow: ema(SLOW_SPAN), slowHist: [], high: 0,
      mode: 'flat', peak: 0, coreStage: 0, signalBars: 0, entryClose: 0, stageSeq: -1, tranche: 0n, sleeveQty: 0n, sleeveEntry: 0, sleeveSince: -1,
      sleeveStuck: false, cooldownUntil: -1, buyPending: false, sellPending: false,
    };
    book.set(symbol, s);
  }
  return s;
}

/** Return over the last n bars of a series, or null while it has fewer. */
function ret(s: Series, n: number): number | null {
  const k = s.closes.length - 1;
  if (k < n) return null;
  const then = s.closes[k - n]!;
  if (then === 0) return null;
  return s.closes[k]! / then - 1;
}

function trendUp(s: Series): boolean {
  if (s.fast.value === null || s.slow.value === null) return false;
  const k = s.slowHist.length - 1;
  if (k < SLOW_RISE_BARS) return false;
  const slowThen = s.slowHist[k - SLOW_RISE_BARS]!;
  if (Number.isNaN(slowThen) || s.slow.value <= slowThen) return false; // the trend line itself must rise
  const ret20 = ret(s, SLOW_SPAN);
  if (ret20 === null || ret20 <= CORE_MIN_RET20) return false;
  const close = s.closes[s.closes.length - 1]!;
  if (s.high > 0 && close < s.high * BREAKOUT_KEEP) return false; // no buying a bounce still deep under the high
  return s.fast.value > s.slow.value && close > s.slow.value;
}

// Fold this batch's fills into the bookkeeping. Fills carry the client ids
// chosen below, so core and sleeve fills on the same symbol stay apart; a
// rejection just clears the pending flag so the logic may try again.
function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const s = book.get(fill.symbol);
    if (s === undefined) continue;
    const isCore = fill.client_id.startsWith('core');
    const isSleeve = fill.client_id.startsWith('slv');
    if (fill.status === 'filled') {
      trades += 1;
      if (isCore && fill.side === 'buy') {
        s.buyPending = false;
        if (s.coreStage === 0) {
          s.mode = 'core';
          s.coreStage = 1;
          s.stageSeq = fill.fill_bar;
          s.peak = s.closes[s.closes.length - 1] ?? 0;
        } else {
          s.coreStage = 2;
        }
      } else if (isCore && fill.side === 'sell') {
        s.mode = 'flat';
        s.sellPending = false;
        s.peak = 0;
        s.coreStage = 0;
        s.signalBars = 0;
        s.tranche = 0n;
      } else if (isSleeve && fill.side === 'buy') {
        s.mode = 'sleeve';
        s.buyPending = false;
        s.sleeveQty = BigInt(fill.qty);
        s.sleeveEntry = Number(fill.price);
        s.sleeveSince = fill.fill_bar;
      } else if (isSleeve && fill.side === 'sell') {
        s.mode = 'flat';
        s.sellPending = false;
        s.sleeveQty = 0n;
        s.sleeveEntry = 0;
        s.cooldownUntil = fill.fill_bar + SLEEVE_COOLDOWN;
      }
    } else {
      if (isCore) { s.buyPending = false; s.sellPending = false; }
      if (isSleeve && fill.side === 'buy') s.buyPending = false;
      if (isSleeve && fill.side === 'sell') {
        s.sellPending = false;
        if (fill.reason === 'below_min_notional') s.sleeveStuck = true; // flattened at the end instead
      }
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    absorbFills(batch);
    batches += 1;
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const s = series(bar.symbol);
      const c = Number(bar.c);
      s.closes.push(c);
      if (c > s.high) s.high = c;
      step(s.fast, c);
      step(s.slow, c);
      s.slowHist.push(s.slow.value ?? NaN);
      fresh.add(bar.symbol);
    }
    // The entry signal must persist: count the consecutive batches it has
    // held on each flat symbol, so a one-bar spike never opens a position.
    for (const { symbol } of state.hello.symbols) {
      const s = book.get(symbol);
      if (s === undefined || s.mode !== 'flat' || s.buyPending) continue;
      s.signalBars = trendUp(s) ? s.signalBars + 1 : 0;
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const seq = state.seq;
    const orders: OrderInput[] = [];

    // ---- sells first: core exits, then sleeve exits ----
    let heldCount = 0;
    let sleeveCount = 0;
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held !== undefined) heldCount += 1;
      const s = book.get(symbol);
      if (s === undefined || held === undefined) continue;
      if (s.mode === 'sleeve') sleeveCount += 1;
      if (!fresh.has(symbol) || s.sellPending) continue;
      const close = s.closes[s.closes.length - 1]!;
      if (s.mode === 'core') {
        if (close > s.peak) s.peak = close;
        const trendBroke = s.fast.value !== null && s.slow.value !== null && s.fast.value < s.slow.value;
        const trailed = s.peak > 0 && close <= s.peak * (1 - TRAIL_STOP);
        if (trendBroke || trailed) {
          orders.push({ side: 'sell', client_id: nextId('coreexit'), symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
          s.sellPending = true;
        }
      } else if (s.mode === 'sleeve' && !s.sleeveStuck && s.sleeveEntry > 0) {
        const change = close / s.sleeveEntry - 1;
        if (change >= SLEEVE_TAKE || change <= SLEEVE_STOP || seq - s.sleeveSince >= SLEEVE_FUSE) {
          orders.push({ side: 'sell', client_id: nextId('slvexit'), symbol, qty: s.sleeveQty, max_slippage_bps: SLIPPAGE_CAP_BPS });
          s.sellPending = true;
        }
      }
    }

    // ---- core entries: trending symbols, strongest momentum first ----
    // Staged: half the target once the signal has held for SIGNAL_BARS
    // batches, the second half ADD_AFTER bars later if the trend still
    // holds and the price has not slipped under the entry close. A false
    // breakout therefore costs half as much, and a real trend is fully
    // held a few bars later.
    const slots = Math.min(MAX_CORE, caps.max_open_positions) - heldCount;
    if (slots > 0) {
      const candidates: { symbol: string; mom: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        const s = book.get(symbol);
        if (s === undefined || !fresh.has(symbol)) continue;
        if (state.positions.has(symbol) || s.buyPending || s.mode !== 'flat') continue;
        if (s.signalBars < SIGNAL_BARS) continue;
        const mom = ret(s, MOM_BARS);
        if (mom === null) continue;
        candidates.push({ symbol, mom });
      }
      candidates.sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      let cash = state.cash;
      let room = slots;
      for (const { symbol } of candidates) {
        if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
        const budgetLeft = (BUDGET_BPS * state.equity) / BPS;
        let full = byWeight < budgetLeft ? byWeight : budgetLeft;
        if (cash < full) full = cash;
        const tranche = full / 2n;
        if (tranche < minNotional) break;
        const s = book.get(symbol)!;
        orders.push({ side: 'buy', client_id: nextId('corebuy'), symbol, notional_quote_units: tranche, max_slippage_bps: SLIPPAGE_CAP_BPS });
        s.buyPending = true;
        s.tranche = tranche;
        s.entryClose = s.closes[s.closes.length - 1]!;
        cash -= tranche;
        room -= 1;
        heldCount += 1;
      }
    }

    // ---- core second tranches ----
    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= caps.max_orders_per_bar) break;
      const s = book.get(symbol);
      if (s === undefined || s.mode !== 'core' || s.coreStage !== 1 || s.buyPending || s.sellPending) continue;
      if (seq - s.stageSeq < ADD_AFTER) continue;
      if (seq - s.stageSeq > ADD_GIVE_UP) { s.coreStage = 2; continue; } // the moment passed; hold the half
      if (!trendUp(s)) continue;
      const close = s.closes[s.closes.length - 1]!;
      if (close < s.entryClose) continue;
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const valueNow = state.value(symbol, held.qty);
      let tranche = s.tranche;
      if (valueNow + tranche > byWeight) tranche = byWeight - valueNow;
      if (state.cash < tranche) tranche = state.cash;
      if (tranche < minNotional) { s.coreStage = 2; continue; }
      orders.push({ side: 'buy', client_id: nextId('coreadd'), symbol, notional_quote_units: tranche, max_slippage_bps: SLIPPAGE_CAP_BPS });
      s.buyPending = true;
    }

    // ---- sleeve entries: small dip buys on symbols the core leaves flat ----
    const relaxed = trades < MIN_TRADES && batches > RELAX_AFTER_BATCHES;
    const dipLimit = relaxed ? RELAX_DIP : DIP_3BAR;
    const fallLimit = relaxed ? RELAX_FREEFALL : FREEFALL_20BAR;
    if (sleeveCount < MAX_SLEEVES) {
      for (const { symbol } of state.hello.symbols) {
        if (orders.length >= caps.max_orders_per_bar || sleeveCount >= MAX_SLEEVES) break;
        if (heldCount >= caps.max_open_positions) break;
        const s = book.get(symbol);
        if (s === undefined || !fresh.has(symbol)) continue;
        if (state.positions.has(symbol) || s.buyPending || s.mode !== 'flat') continue;
        if (seq < s.cooldownUntil) continue;
        const dip = ret(s, 3);
        const fall = ret(s, SLOW_SPAN);
        if (dip === null || fall === null) continue;
        if (dip > dipLimit || fall < fallLimit) continue;
        // The dip must have paused: buy the first uptick, not the cascade.
        const n = s.closes.length;
        if (n < 2 || s.closes[n - 1]! <= s.closes[n - 2]!) continue;
        let slice = (SLEEVE_BPS * state.equity) / BPS;
        if (state.cash < slice) slice = state.cash;
        if (slice < minNotional) continue;
        orders.push({ side: 'buy', client_id: nextId('slvbuy'), symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE_CAP_BPS });
        s.buyPending = true;
        sleeveCount += 1;
        heldCount += 1;
      }
    }

    return orders;
  },
});
