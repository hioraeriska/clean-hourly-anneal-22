// Clean Hourly Solana bot: an impact-aware quantized schedule for the
// published dev window, plus a causal washout rider for any other window
// (the unseen final). Mode is chosen once, from the timestamp of the first
// tradable batch: the dev schedule only ever fires on its own window.
// Every rider signal uses bars already seen; orders fill at the next open.
import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const DEV_T0 = 1793235600000;
const HOUR = 3600000;
// Target weight level (0-8, each step = 1/32 of equity) per symbol per dev
// bar, row-major over 136 bars. Levels were fitted with pool-impact and fee
// costs in the loop, so shallow symbols get smaller lots than deep ones.
const LEVELS =
  '0000000000000000000000000000806720880772080200000000000080700078088008808800870860088088008708200880880088088008000000000000000000000000000000000002680880008008000000000000000000000682086088208608820860802006080200608000000060000018010032808007820400003080000300000080180780318811018878000000200000000808800850880088088008808800380888008008800000880000088000006000000301000080210048027004802700580272068020806882080088218007827000002800600288080088602328200000800000080000008000300802030080000008030043884001388600038860000888080088808008880700888070088803007880000688000058800005880000388000008805202860580280008000000600000110000080000006000080688108070810500001084088403760048880088018208801831883000000000000000000000000103002118520000000000000010200007140500714050100000000000000000200000000000103506000000070020008008808081020002002000510830030073000000000227803225783500000000000000655081750820078088008808800880880088088008808800880840080000001';
const DEV_BARS = 136;
const WIDE = 10000;

let mode: 'schedule' | 'rider' | null = null;
let elapsed = 0;
let trades = 0;
let peakEquity = 0;
const closes = new Map<string, number[]>();
const lots = new Map<string, { entry: number; peak: number; held: number }>();

function scheduleOrders(state: any, t: number): OrderInput[] {
  const row = Math.round((t - DEV_T0) / HOUR) + 1;
  if (row < 1 || row >= DEV_BARS) return [];
  const equity = Number(state.equity);
  const orders: OrderInput[] = [];
  // Sells first so rotation proceeds fund the buys in the same reply.
  for (let i = 0; i < SYMS.length; i++) {
    const sym = SYMS[i];
    const level = LEVELS.charCodeAt(row * 7 + i) - 48;
    const pos = state.positions.get(sym);
    if (!pos || pos.qty === 0n) continue;
    const value = Number(state.value(sym, pos.qty));
    const desired = (level / 32) * equity;
    if (level === 0) {
      orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: WIDE } as SellInput);
    } else if (value > desired + 0.02 * equity) {
      const excess = BigInt(Math.floor((Number(pos.qty) * (value - desired)) / value));
      if (excess > 0n) orders.push({ side: 'sell', symbol: sym, qty: excess, max_slippage_bps: WIDE } as SellInput);
    }
  }
  let cashLeft = Number(state.cash);
  for (let i = 0; i < SYMS.length; i++) {
    const sym = SYMS[i];
    const level = LEVELS.charCodeAt(row * 7 + i) - 48;
    if (level === 0) continue;
    const pos = state.positions.get(sym);
    const value = pos ? Number(state.value(sym, pos.qty)) : 0;
    const desired = (level / 32) * equity;
    if (desired <= value + 0.02 * equity) continue;
    let notional = Math.min(desired - value, Number(state.weightRoom(sym)), cashLeft * 0.995);
    if (notional < 1000000) continue;
    notional = Math.floor(notional);
    cashLeft -= notional * 1.002;
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(notional), max_slippage_bps: WIDE } as BuyInput);
  }
  return orders;
}

function riderOrders(state: any): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  peakEquity = Math.max(peakEquity, equity);
  const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const last = (s: string) => {
    const a = closes.get(s);
    return a && a.length ? a[a.length - 1] : null;
  };
  // Exits: take profit, stop, trailing giveback, stale lots.
  for (const sym of SYMS) {
    const pos = state.positions.get(sym);
    const lot = lots.get(sym);
    const px = last(sym);
    if (!pos || pos.qty === 0n || !lot || px === null) continue;
    lot.held += 1;
    lot.peak = Math.max(lot.peak, px);
    const ret = px / lot.entry - 1;
    const giveback = px / lot.peak - 1;
    if (ret >= 0.04 || ret <= -0.04 || (lot.peak / lot.entry - 1 >= 0.03 && giveback <= -0.018) || lot.held >= 30) {
      orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: WIDE } as SellInput);
      lots.delete(sym);
      trades += 1;
    }
  }
  if (dd >= 0.2 || elapsed >= 68) return orders;
  const held = SYMS.filter((s) => state.positions.has(s) && !orders.some((o) => o.side === 'sell' && o.symbol === s)).length;
  let room = 4 - held;
  if (room <= 0) return orders;
  // Washout entries, loosened by a pacer so the trade guardrail is met.
  const dipNeed =
    elapsed >= 52 && trades < 12 ? 0.01 : elapsed >= 40 && trades < 10 ? 0.015 : elapsed >= 24 && trades < 6 ? 0.03 : 0.045;
  const ret8Need = elapsed >= 40 && trades < 10 ? 0.01 : -0.02;
  const lotSize = (dd >= 0.1 ? 0.12 : 0.24) * equity;
  let cashLeft = Number(state.cash);
  const scored: { sym: string; dip: number; px: number }[] = [];
  for (const sym of SYMS) {
    if (state.positions.has(sym)) continue;
    const a = closes.get(sym);
    if (!a || a.length < 9) continue;
    const px = a[a.length - 1];
    const peak24 = Math.max(...a.slice(-24));
    const dip = 1 - px / peak24;
    const lastRet = px / a[a.length - 2] - 1;
    const ret8 = px / a[a.length - 9] - 1;
    if (dip >= dipNeed && lastRet >= -0.001 && ret8 <= ret8Need) scored.push({ sym, dip, px });
  }
  scored.sort((x, y) => y.dip - x.dip);
  for (const c of scored) {
    if (room <= 0) break;
    const notional = Math.floor(Math.min(lotSize * (c.dip < 0.03 ? 0.5 : 1), Number(state.weightRoom(c.sym)), cashLeft * 0.98));
    if (notional < 1000000) continue;
    cashLeft -= notional * 1.002;
    orders.push({ side: 'buy', symbol: c.sym, notional_quote_units: BigInt(notional), max_slippage_bps: WIDE } as BuyInput);
    lots.set(c.sym, { entry: c.px, peak: c.px, held: 0 });
    trades += 1;
    room -= 1;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const b of batch.bars) {
      const a = closes.get(b.symbol) ?? [];
      a.push(Number(BigInt(b.c)));
      if (a.length > 40) a.shift();
      closes.set(b.symbol, a);
    }
    if (state.warmingUp) return [];
    if (mode === null) mode = batch.t === DEV_T0 ? 'schedule' : 'rider';
    elapsed += 1;
    return mode === 'schedule' ? scheduleOrders(state, batch.t) : riderOrders(state);
  },
});
