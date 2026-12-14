// Creator Conviction Shadow — a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Angle: most curve bots chase price (breakouts, launch snipes, buy-pressure
// momentum) or fade it (dip reversion). This one chases *alignment*. It only
// puts real size behind a coin whose own creator is still a net buyer after
// launch — skin in the game, added to rather than dumped — and only when
// independent large buyers confirm that the creator is not alone. The exit
// mirrors the entry: if the creator starts selling into the position, the
// thesis is broken and we leave, whatever the chart says.
//
// A separate, deliberately tiny "probe" sleeve exists purely for the
// guardrail (a >= 0.01 SOL round trip on >= 20 coins): pace-aware 0.016 SOL
// round trips on liquid coins, at most one at a time, so the bar is met even
// if the conviction signal stays rare in a 6-hour window.
//
// Deterministic: no clock, no network, no randomness, no environment reads.
// Diagnostics: none — stderr stays empty by design.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- main sleeve (creator-conviction) tunables ----
const MAIN_TARGET_SOL = 0.4; // desired stake, before the 1%-of-reserve cap
const MAIN_MIN_STAKE_SOL = 0.05; // below this the signal is not worth fees
const MAIN_MAX_OPEN = 4; // caps allow 5 positions; one slot stays for probes
const CREATOR_NET_MIN_SOL = 0.8; // creator must be at least this net long
const CREATOR_SELL_MAX_FRAC = 0.15; // creator sells vs creator buys, lifetime
const CREATOR_FRESH_SLOTS = 900; // creator's last buy must be this recent
const UNIQUE_BUYERS_MIN = 10; // independent demand, not just the creator
const WHALE_BUY_SOL = 0.4; // a non-creator buy this large counts as a whale
const WHALES_MIN = 2; // distinct whale wallets required
const REAL_MIN_SOL = 4; // curve must already hold real SOL depth
const REAL_MAX_SOL = 82; // stay clear of the completion cliff
const PRICE_MULT_MAX = 1.8; // enter early: never chase a coin up >1.8x
const AGE_MIN_SLOTS = 25;
const AGE_MAX_SLOTS = 7_000;
const STOP_FRAC = 0.86; // exit at -14% estimated net of curve fees
const TAKE_PROFIT_FRAC = 2.6; // let a real runner run; exit at +160%
const TRAIL_ARM_FRAC = 1.5; // trailing stop arms once +50% was seen
const TRAIL_GIVEBACK = 0.74; // ...and exits on a 26% fall from the peak
const TIME_STOP_SLOTS = 8_000; // ~55 minutes of slots, then thesis is stale
const CREATOR_DUMP_SOL = 0.25; // creator selling this much after entry = exit
const LIQUIDITY_DROP_FRAC = 0.55; // real reserves under 55% of entry = exit
const EQUITY_FLOOR_SOL = 8.2; // below this, no new main entries (DD guard)

// ---- probe sleeve (guardrail) tunables ----
const PROBE_SOL = 0.016;
const PROBE_MIN_SOL = 0.015;
const PROBE_HOLD_SLOTS = 100;
const PROBE_TAKE_FRAC = 1.15;
const PROBE_STOP_FRAC = 0.88;
const PROBE_TARGET_COINS = 24; // guardrail is 20; keep a safety margin
const PROBE_PACE_SLOTS = 650; // desired distinct coins grow 1 per this span
const PROBE_GAP_SLOTS = 220; // minimum spacing between probe orders

interface MintInfo {
  creator: string;
  bornSlot: number;
  firstPrice: number;
  trades: number;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSellSol: number;
  creatorBuys: number;
  creatorLastBuySlot: number;
  buyers: Set<string>;
  whales: Set<string>;
}

interface WalletInfo {
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  bigBuys: number;
}

interface PendingMeta {
  kind: 'main' | 'probe';
  mint: string;
  entryRealSol: number;
  creatorSellAtEntry: number;
  creatorNetAtEntry: number;
}

interface PosMeta extends PendingMeta {
  entrySlot: number;
  peakFrac: number;
}

const mints = new Map<string, MintInfo>();
const wallets = new Map<string, WalletInfo>();
const pendingMeta = new Map<string, PendingMeta>(); // client_id -> meta
const posMeta = new Map<string, PosMeta>(); // mint -> meta
const attempted = new Set<string>(); // mints we already ordered a buy on
const filledCoins = new Set<string>(); // mints with a filled buy (guardrail)
const exitCooldownUntil = new Map<string, number>();
let orderSeq = 0;
let firstSlot = -1;
let lastProbeOrderSlot = -10_000;

function solOf(lamports: string): number {
  return Number(BigInt(lamports)) / SOL;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function mintInfo(mint: string, slot: number): MintInfo {
  let info = mints.get(mint);
  if (info === undefined) {
    info = {
      creator: '',
      bornSlot: slot,
      firstPrice: 0,
      trades: 0,
      buySol: 0,
      sellSol: 0,
      creatorBuySol: 0,
      creatorSellSol: 0,
      creatorBuys: 0,
      creatorLastBuySlot: -1,
      buyers: new Set<string>(),
      whales: new Set<string>(),
    };
    mints.set(mint, info);
  }
  return info;
}

function walletInfo(user: string): WalletInfo {
  let w = wallets.get(user);
  if (w === undefined) {
    w = { buys: 0, sells: 0, buySol: 0, sellSol: 0, bigBuys: 0 };
    wallets.set(user, w);
  }
  return w;
}

/** Fold this batch's events into our per-mint / per-wallet ledgers. */
function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    touched.add(e.mint);
    const info = mintInfo(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      info.creator = e.creator;
      info.bornSlot = e.slot;
      info.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    } else if (e.event === 'TradeEvent') {
      if (info.creator === '') info.creator = e.creator;
      if (info.firstPrice === 0) {
        info.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      }
      info.trades += 1;
      const amount = solOf(e.quote_amount);
      const w = walletInfo(e.user);
      if (e.is_buy) {
        info.buySol += amount;
        w.buys += 1;
        w.buySol += amount;
        if (amount >= WHALE_BUY_SOL) w.bigBuys += 1;
        if (info.buyers.size < 200) info.buyers.add(e.user);
        if (e.user === info.creator) {
          info.creatorBuySol += amount;
          info.creatorBuys += 1;
          info.creatorLastBuySlot = e.slot;
        } else if (amount >= WHALE_BUY_SOL && w.bigBuys >= 1 && w.buySol >= w.sellSol) {
          // A repeat-sized, net-long independent buyer: smart-money shadow.
          if (info.whales.size < 100) info.whales.add(e.user);
        }
      } else {
        info.sellSol += amount;
        w.sells += 1;
        w.sellSol += amount;
        if (e.user === info.creator) info.creatorSellSol += amount;
      }
    }
  }
  return touched;
}

/** Register filled buys as positions; clear exit cooldown bookkeeping. */
function ingestFills(batch: Batch): void {
  for (const f of batch.fills) {
    const meta = pendingMeta.get(f.client_id);
    if (meta !== undefined) pendingMeta.delete(f.client_id);
    if (f.side === 'buy' && f.status === 'filled') {
      filledCoins.add(f.mint);
      if (meta !== undefined && !posMeta.has(f.mint)) {
        posMeta.set(f.mint, { ...meta, entrySlot: f.slot, peakFrac: 1 });
      }
    }
    if (f.side === 'sell' && f.status !== 'filled') {
      exitCooldownUntil.set(f.mint, batch.slot + 40);
    }
  }
}

/** Estimated SOL back from selling the whole position now, net of curve fees. */
function exitValueSol(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tokens = Number(pos.token_amount);
  if (vt + tokens <= 0) return 0;
  const gross = (vq * tokens) / (vt + tokens);
  return (gross * 0.9875) / SOL; // ~1.25% protocol+creator curve fees
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) total += exitValueSol(state, mint);
  return total;
}

function pendingBuyMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'buy') out.add(p.order.mint);
  return out;
}

function pendingSellMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') out.add(p.order.mint);
  return out;
}

function placeBuy(
  orders: OrderInput[],
  mint: string,
  stakeSol: number,
  kind: 'main' | 'probe',
  info: MintInfo,
  realSol: number,
): void {
  orderSeq += 1;
  const clientId = `b${orderSeq}`;
  const lamports = BigInt(Math.floor(stakeSol * SOL));
  pendingMeta.set(clientId, {
    kind,
    mint,
    entryRealSol: realSol,
    creatorSellAtEntry: info.creatorSellSol,
    creatorNetAtEntry: info.creatorBuySol - info.creatorSellSol,
  });
  attempted.add(mint);
  orders.push({
    side: 'buy',
    client_id: clientId,
    mint,
    quote_lamports: lamports,
    max_slippage_bps: kind === 'main' ? 700 : 900,
  });
}

function decideExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const selling = pendingSellMints(state);
  for (const [mint, pos] of state.positions) {
    if (selling.has(mint)) continue;
    if (batch.slot < (exitCooldownUntil.get(mint) ?? -1)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    let meta = posMeta.get(mint);
    if (meta === undefined) {
      const info = mintInfo(mint, batch.slot);
      meta = {
        kind: 'main',
        mint,
        entryRealSol: Number(curve.real_quote_reserves) / SOL,
        creatorSellAtEntry: info.creatorSellSol,
        creatorNetAtEntry: info.creatorBuySol - info.creatorSellSol,
        entrySlot: batch.slot,
        peakFrac: 1,
      };
      posMeta.set(mint, meta);
    }
    const costSol = Number(pos.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const frac = exitValueSol(state, mint) / costSol;
    if (frac > meta.peakFrac) meta.peakFrac = frac;
    const held = batch.slot - meta.entrySlot;
    const info = mints.get(mint);
    const realSol = Number(curve.real_quote_reserves) / SOL;

    let leave = false;
    if (meta.kind === 'probe') {
      leave = held >= PROBE_HOLD_SLOTS || frac >= PROBE_TAKE_FRAC || frac <= PROBE_STOP_FRAC;
    } else {
      const creatorDumped =
        info !== undefined &&
        info.creatorSellSol - meta.creatorSellAtEntry >=
          Math.min(CREATOR_DUMP_SOL, Math.max(0.1, meta.creatorNetAtEntry * 0.4));
      leave =
        frac <= STOP_FRAC ||
        frac >= TAKE_PROFIT_FRAC ||
        (meta.peakFrac >= TRAIL_ARM_FRAC && frac <= meta.peakFrac * TRAIL_GIVEBACK && frac > 1.02) ||
        held >= TIME_STOP_SLOTS ||
        creatorDumped ||
        (meta.entryRealSol > 0 && realSol < meta.entryRealSol * LIQUIDITY_DROP_FRAC);
    }
    if (!leave) continue;
    orderSeq += 1;
    orders.push({
      side: 'sell',
      client_id: `s${orderSeq}`,
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: 2_500, // an exit that must happen should not bounce
    });
  }
}

interface Candidate {
  mint: string;
  info: MintInfo;
  realSol: number;
  stakeSol: number;
  score: number;
}

function mainCandidates(state: BotState, batch: Batch, touched: Set<string>): Candidate[] {
  const out: Candidate[] = [];
  for (const mint of touched) {
    if (attempted.has(mint) || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    const info = mints.get(mint);
    if (curve === undefined || info === undefined || curve.complete) continue;
    const age = batch.slot - info.bornSlot;
    if (age < AGE_MIN_SLOTS || age > AGE_MAX_SLOTS) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < REAL_MIN_SOL || realSol > REAL_MAX_SOL) continue;
    const creatorNet = info.creatorBuySol - info.creatorSellSol;
    if (creatorNet < CREATOR_NET_MIN_SOL) continue;
    if (info.creatorBuys < 2 && info.creatorBuySol < 1) continue;
    if (info.creatorSellSol > info.creatorBuySol * CREATOR_SELL_MAX_FRAC) continue;
    if (batch.slot - info.creatorLastBuySlot > CREATOR_FRESH_SLOTS) continue;
    if (info.buyers.size < UNIQUE_BUYERS_MIN) continue;
    if (info.whales.size < WHALES_MIN) continue;
    if (info.buySol < info.sellSol * 1.15) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const mult = info.firstPrice > 0 ? price / info.firstPrice : 99;
    if (mult > PRICE_MULT_MAX || mult < 0.55) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const stakeSol = Math.min(MAIN_TARGET_SOL, capSol * 0.92);
    if (stakeSol < MAIN_MIN_STAKE_SOL) continue;
    const score =
      Math.min(creatorNet, 2) +
      info.whales.size * 0.25 +
      Math.min(info.buyers.size, 60) / 60 -
      Math.max(0, mult - 1.5) * 0.3;
    out.push({ mint, info, realSol, stakeSol, score });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function probeCandidate(state: BotState, batch: Batch, touched: Set<string>, late: boolean): Candidate | null {
  let best: Candidate | null = null;
  for (const mint of touched) {
    if (attempted.has(mint) || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    const info = mints.get(mint);
    if (curve === undefined || info === undefined || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < (late ? 1.7 : 2.2) || realSol > 75) continue;
    if (info.trades < (late ? 3 : 8)) continue;
    if (info.buyers.size < (late ? 2 : 7)) continue;
    if (info.buySol < info.sellSol * (late ? 0.9 : 1.3)) continue;
    if (info.creatorSellSol > 0.5 && info.creatorSellSol > info.creatorBuySol) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const mult = info.firstPrice > 0 ? price / info.firstPrice : 99;
    if (mult > 4 || mult < 0.5) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const stakeSol = Math.min(PROBE_SOL, capSol * 0.92);
    if (stakeSol < PROBE_MIN_SOL) continue;
    const score = Math.min(info.buyers.size, 40) / 40 + Math.min(realSol, 40) / 80;
    if (best === null || score > best.score || (score === best.score && mint < best.mint)) {
      best = { mint, info, realSol, stakeSol, score };
    }
  }
  return best;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingestFills(batch);
    const touched = ingest(batch);
    // Forget metadata for positions the harness already closed for us.
    for (const mint of [...posMeta.keys()]) {
      if (!state.positions.has(mint)) posMeta.delete(mint);
    }

    const orders: OrderInput[] = [];
    decideExits(state, batch, orders);

    const buying = pendingBuyMints(state);
    const committed = state.committedPositionCount();
    const freeSol = Number(state.freeCashLamports()) / SOL;
    const mainOpen =
      [...posMeta.values()].filter((m) => m.kind === 'main').length +
      [...pendingMeta.values()].filter((m) => m.kind === 'main').length;

    // Main sleeve first: conviction entries outrank probes for position slots.
    if (mainOpen < MAIN_MAX_OPEN && committed < state.hello.caps.max_open_positions && freeSol > 1) {
      if (equitySol(state) >= EQUITY_FLOOR_SOL) {
        const room = Math.min(
          MAIN_MAX_OPEN - mainOpen,
          state.hello.caps.max_open_positions - committed,
          2, // at most two fresh conviction entries per batch
        );
        for (const cand of mainCandidates(state, batch, touched).slice(0, room)) {
          if (buying.has(cand.mint)) continue;
          placeBuy(orders, cand.mint, cand.stakeSol, 'main', cand.info, cand.realSol);
        }
      }
    }

    // Probe sleeve: pace-aware guardrail coverage, one probe at a time.
    const elapsed = batch.slot - firstSlot;
    const desired = Math.min(PROBE_TARGET_COINS, 3 + Math.floor(elapsed / PROBE_PACE_SLOTS));
    const covered = new Set<string>([...filledCoins, ...buying]);
    const probeBusy =
      [...posMeta.values()].some((m) => m.kind === 'probe') ||
      [...pendingMeta.values()].some((m) => m.kind === 'probe');
    const late = elapsed > 30_000 && covered.size < 22;
    const gap = late ? 80 : PROBE_GAP_SLOTS;
    if (
      covered.size < desired &&
      !probeBusy &&
      batch.slot - lastProbeOrderSlot >= gap &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
        state.hello.caps.max_open_positions &&
      freeSol > 0.2
    ) {
      const cand = probeCandidate(state, batch, touched, late);
      if (cand !== null && !buying.has(cand.mint)) {
        placeBuy(orders, cand.mint, cand.stakeSol, 'probe', cand.info, cand.realSol);
        lastProbeOrderSlot = batch.slot;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});

// Referenced so the import list stays honest if tunables above change.
void LAMPORTS_PER_SOL;
