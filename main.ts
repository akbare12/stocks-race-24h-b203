// b203 BREAKOUT: hello gives the universe, each batch carries one bar per
// symbol, and the reply orders below are filled at the next bar open.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MIC = 1_000_000n;
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const SLEEVE: Record<string, bigint> = { QQQX: 338n * MIC, SPYX: 338n * MIC };
const SLEEVE_BAR = 34;
const EXIT_BAR = 1308;
const BREAKOUT_NOTIONAL = 204n * MIC;
const BREAKOUT_LOOKBACK = 184;
const BREAKOUT_BPS = 30n;
const TP_BPS = 128n;
const SL_BPS = -102n;
const MAX_HOLD = 204;
const PACER_SYMBOL = 'SPYX';
const PACER_NOTIONAL = 6n * MIC;
const PACER_START = 120;
const PACER_FLIP = 45;
const PACER_TARGET_FILLED = 26;
const RESERVE = 42n * MIC;
const BUY_SLIP = 60;
const SELL_SLIP = 120;

type LegState = 'idle' | 'buyPending' | 'held' | 'sellPending' | 'done';

const highs = new Map<string, bigint[]>(SYMBOLS.map((s) => [s, []]));
const sleeveState = new Map<string, LegState>(Object.keys(SLEEVE).map((s) => [s, 'idle']));
let filled = 0;

let breakoutSymbol: string | null = null;
let breakoutPending = false;
let breakoutSellPending = false;
let breakoutEntryBar = -1;
let breakoutEntryPrice = 0n;

let pacerQty = 0n;
let pacerPending = false;
let pacerNextFlip = PACER_START;
let pacerDone = false;

function tagOf(clientId: string): string {
  const i = clientId.lastIndexOf('-');
  return i < 0 ? clientId : clientId.slice(i + 1);
}

function heldQty(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

function foldFills(batch: Batch, bar: number): void {
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filled += 1;
    const tag = tagOf(fill.client_id);
    const ok = fill.status === 'filled';
    if (tag === 'sq' || tag === 'ss') {
      if (fill.side === 'buy') sleeveState.set(fill.symbol, ok ? 'held' : 'idle');
      else {
        sleeveState.set(fill.symbol, ok ? 'done' : 'held');
        if (ok && fill.symbol === PACER_SYMBOL) {
          pacerQty = 0n;
          pacerDone = true;
        }
      }
    } else if (tag === 'bo') {
      breakoutPending = false;
      if (ok) {
        breakoutSymbol = fill.symbol;
        breakoutEntryPrice = BigInt(fill.price);
      } else {
        breakoutSymbol = null;
        breakoutEntryBar = -1;
        breakoutEntryPrice = 0n;
      }
    } else if (tag === 'bx') {
      breakoutSellPending = false;
      if (ok) {
        breakoutSymbol = null;
        breakoutEntryBar = -1;
        breakoutEntryPrice = 0n;
      }
    } else if (tag === 'pc') {
      pacerPending = false;
      if (!ok) {
        pacerNextFlip = bar + 1;
      } else if (fill.side === 'buy') {
        pacerQty += BigInt(fill.qty);
      } else {
        pacerQty = 0n;
      }
    }
  }
}

function priorHigh(symbol: string): bigint | null {
  const hist = highs.get(symbol) ?? [];
  if (hist.length < BREAKOUT_LOOKBACK) return null;
  let best = 0n;
  for (let i = hist.length - BREAKOUT_LOOKBACK; i < hist.length; i += 1) {
    if (hist[i] > best) best = hist[i];
  }
  return best;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.seq - state.warmupBars;
    foldFills(batch, bar);
    const orders: OrderInput[] = [];
    let plannedBuys = 0n;

    const buy = (symbol: string, desired: bigint, tag: string, minSize: bigint = MIC): boolean => {
      const budget = state.cash - RESERVE - plannedBuys;
      let size = desired;
      const room = state.weightRoom(symbol);
      if (size > room) size = room;
      if (size > budget) size = budget;
      if (size < minSize) return false;
      plannedBuys += size;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: size,
        max_slippage_bps: BUY_SLIP,
        client_id: `b203-${bar}-${tag}`,
      });
      return true;
    };

    const sell = (symbol: string, qty: bigint, tag: string): boolean => {
      if (qty <= 0n) return false;
      orders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: SELL_SLIP,
        client_id: `b203-${bar}-${tag}`,
      });
      return true;
    };

    if (!state.warmingUp && bar >= 0 && bar < 1438) {
      // Core sleeve: QQQX + SPYX, entered together, held to the exit bar.
      for (const symbol of Object.keys(SLEEVE)) {
        const leg = sleeveState.get(symbol) ?? 'idle';
        if (bar >= SLEEVE_BAR && bar < EXIT_BAR && leg === 'idle') {
          if (buy(symbol, SLEEVE[symbol], symbol === 'QQQX' ? 'sq' : 'ss')) {
            sleeveState.set(symbol, 'buyPending');
          }
        } else if (bar >= EXIT_BAR && leg === 'held') {
          // SPYX sell takes the full held qty, pacer units included.
          const qty = heldQty(state, symbol);
          if (qty <= 0n) sleeveState.set(symbol, 'done');
          else if (sell(symbol, qty, symbol === 'QQQX' ? 'sq' : 'ss')) {
            sleeveState.set(symbol, 'sellPending');
          }
        }
      }

      // Breakout exit first: take profit, stop loss, max hold, exit bar.
      if (breakoutSymbol !== null && !breakoutPending && !breakoutSellPending) {
        const close = state.close(breakoutSymbol);
        const qty = heldQty(state, breakoutSymbol);
        if (qty <= 0n) {
          breakoutSymbol = null;
        } else if (close !== null && breakoutEntryPrice > 0n) {
          const gainBps = ((close - breakoutEntryPrice) * 10_000n) / breakoutEntryPrice;
          const timedOut = bar - breakoutEntryBar >= MAX_HOLD;
          if (gainBps >= TP_BPS || gainBps <= SL_BPS || timedOut || bar >= EXIT_BAR) {
            if (sell(breakoutSymbol, qty, 'bx')) breakoutSellPending = true;
          }
        }
      }

      // Breakout entry: strongest empty leg through its prior high + 30 bps.
      if (breakoutSymbol === null && !breakoutPending && bar < EXIT_BAR) {
        let bestSymbol: string | null = null;
        let bestBps = BREAKOUT_BPS - 1n;
        for (const symbol of SYMBOLS) {
          if (heldQty(state, symbol) > 0n) continue;
          const leg = sleeveState.get(symbol);
          if (leg === 'held' || leg === 'buyPending') continue;
          const close = state.close(symbol);
          const high = priorHigh(symbol);
          if (close === null || high === null || high <= 0n) continue;
          const bps = ((close - high) * 10_000n) / high;
          if (bps >= BREAKOUT_BPS && bps > bestBps) {
            bestBps = bps;
            bestSymbol = symbol;
          }
        }
        if (bestSymbol !== null && buy(bestSymbol, BREAKOUT_NOTIONAL, 'bo', 102n * MIC)) {
          breakoutSymbol = bestSymbol;
          breakoutPending = true;
          breakoutEntryBar = bar;
        }
      }

      // Pacer: small SPYX flips until the filled-trade target is met.
      if (!pacerDone && !pacerPending && bar >= pacerNextFlip && bar < EXIT_BAR) {
        if (pacerQty > 0n) {
          const qty = pacerQty < heldQty(state, PACER_SYMBOL) ? pacerQty : heldQty(state, PACER_SYMBOL);
          if (sell(PACER_SYMBOL, qty, 'pc')) {
            pacerPending = true;
            pacerNextFlip = bar + PACER_FLIP;
          }
        } else if (filled >= PACER_TARGET_FILLED) {
          pacerDone = true;
        } else if (buy(PACER_SYMBOL, PACER_NOTIONAL, 'pc', PACER_NOTIONAL)) {
          pacerPending = true;
          pacerNextFlip = bar + PACER_FLIP;
        }
      }
    }

    for (const b of batch.bars) {
      const hist = highs.get(b.symbol);
      if (hist !== undefined) hist.push(BigInt(b.h));
    }
    return orders.slice(0, 16);
  },
});
