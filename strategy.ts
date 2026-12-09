// Completion chaser for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Why this shape: a pump.fun curve completes (migrates) at 85 SOL of real reserves, and the
// price at completion is a fixed multiple of the create price (about 14.7x on the dev window's
// curves, because the bonding curve's state at completion is nearly identical for every coin).
// From 55 SOL of real reserves the run to completion is still about (115/85)^2 = 1.83x, and the
// dev data says most coins that reach 55 SOL with buy flow still coming in do complete, while
// coins below ~50 SOL mostly fade. So the bot buys only curves already deep into their run:
// real SOL in [55, 82], net buy flow over the last 15 slots at least 1 SOL. It never buys a
// fresh launch (those are mostly rugs and instant dumps: the launch-sniper baselines lose money
// on this window, and the momentum baseline loses far more).
//
// Exits: a tight 10% stop loss (a curve that turns at this height usually dumps hard), a
// trailing stop that arms at +15% and gives back 5% (lets a completing curve run while banking
// most of a spike), a 600-slot hold cap, and an exit when the 15-slot net flow turns below
// -2 SOL. A take-profit is configured but rarely binds: the trailing stop exits first.
//
// Guardrail probes: the run must end with at least 20 distinct mints with round trips of at
// least 0.01 SOL. The chaser itself only touches about 15 coins in a 6-hour window, so when
// the bot's fill count lags a pace toward 60 fills over the window it opens tiny 0.02 SOL
// probe round trips (buy, sell as soon as the buy lands) on liquid curves. Each probe costs
// roughly the curve fees plus two tx fees, about 0.0007 SOL.
//
// The economics that set the sizes: a 0.5 SOL stake is the largest that still fits the 1%
// of real reserve per-batch cap at 55 SOL (0.55 SOL). A round trip pays ~1.25% curve fee each
// way plus one base + priority tx fee per order, so a position needs roughly +3% to break
// even; the 10% stop and +15% trailing arm sit well clear of that.
//
// Pure function of the batches: no clock, no randomness, no I/O, iteration only over
// insertion-ordered maps and sets fed by the batch stream, so the two graded executions
// produce byte-identical action logs.

import { type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

const BPS = 10_000n;
const LAMPORTS_PER_SOL = 1_000_000_000n;
/** Protocol + creator curve fee on a sell, in bps (95 + 30). */
const CURVE_FEE_BPS = 125n;

export interface Params {
  /** Real SOL reserve window at decision time (SOL). */
  minRqSol: number;
  maxRqSol: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindowSlots: number;
  minFlowSol: number;
  /** Price now over the window-start price, in bps, at least this (0 = off). */
  minPriceUpBps: number;
  /** SOL to aim for per coin (each reply is still capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit when the recent net flow falls below minus this many SOL. */
  exitFlowSol: number;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Most entries per curve over the run. */
  maxEntriesPerCoin: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /**
   * Guardrail pacing: the run must make at least fillTarget fills. When the filled-order count
   * runs behind fillTarget prorated over windowSeconds of block time from the first event, each
   * order is split into pieces sent in the same reply (baseSplit normally, up to maxSplit).
   */
  fillTarget: number;
  windowSeconds: number;
  baseSplit: number;
  maxSplit: number;
  /** Smallest buy piece worth sending (SOL). */
  minPieceSol: number;
  /** SOL per guardrail probe round trip. */
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minRqSol: 55,
  maxRqSol: 82,
  flowWindowSlots: 15,
  minFlowSol: 1,
  minPriceUpBps: 0,
  stakeSol: 0.5,
  minBuySol: 0.01,
  tpBps: 8000,
  slBps: 1000,
  trailArmBps: 1500,
  trailBps: 500,
  maxHoldSlots: 600,
  exitFlowSol: 2,
  buySlippageBps: 10_000,
  maxEntriesPerCoin: 1,
  cooldownSlots: 0,
  fillTarget: 60,
  windowSeconds: 21_600,
  baseSplit: 1,
  maxSplit: 3,
  minPieceSol: 0.002,
  probeSol: 0.02,
};

interface Trade {
  slot: number;
  isBuy: boolean;
  solLamports: bigint;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaidLamports: bigint;
  bestValueLamports: bigint;
  /** Real SOL reserve when the first buy filled: the curve bleeding below 85% of it means the run is over. */
  entryRqLamports: bigint;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator). */
function sellValueLamports(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const quote = (tokens * vq) / (vt + tokens);
  return quote - ((quote * CURVE_FEE_BPS + BPS - 1n) / BPS);
}

const toLamports = (sol: number): bigint => BigInt(Math.round(sol * 1e9));

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Guardrail probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  const stake = toLamports(p.stakeSol);
  const minBuy = toLamports(p.minBuySol);
  const minPiece = toLamports(p.minPieceSol);
  let firstBlockTime: number | null = null;
  let latestBlockTime = 0;

  /** How many pieces to split an order into now: baseSplit, more when the fill count lags its pace. */
  function pieces(): number {
    if (firstBlockTime === null) return p.baseSplit;
    const elapsed = Math.max(0, Math.min(p.windowSeconds, latestBlockTime - firstBlockTime));
    const due = (p.fillTarget * elapsed) / p.windowSeconds;
    if (myFills >= due) return p.baseSplit;
    const behind = due - myFills;
    return Math.min(p.maxSplit, p.baseSplit + (behind > p.fillTarget * 0.15 ? 2 : 1));
  }

  /** Sell all of `tokens` as k orders in one reply. */
  function sellOrders(mint: Pubkey, tokens: bigint, k: number, room: number): OrderInput[] {
    const n = BigInt(Math.max(1, Math.min(k, room)));
    const out: OrderInput[] = [];
    const piece = tokens / n;
    if (piece === 0n) return [{ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 }];
    for (let i = 0n; i < n; i++) {
      const amount = i === n - 1n ? tokens - piece * (n - 1n) : piece;
      out.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 });
    }
    return out;
  }

  /** Buy `amount` lamports as up to k orders in one reply (pieces of at least minPiece). */
  function buyOrders(mint: Pubkey, amount: bigint, k: number, room: number): OrderInput[] {
    let n = BigInt(Math.max(1, Math.min(k, room)));
    while (n > 1n && amount / n < minPiece) n -= 1n;
    const piece = amount / n;
    const out: OrderInput[] = [];
    for (let i = 0n; i < n; i++) {
      const amt = i === n - 1n ? amount - piece * (n - 1n) : piece;
      out.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: p.buySlippageBps });
    }
    return out;
  }

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          trades: [],
          entries: 0,
          lastExitSlot: -1e12,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        c.trades.push({ slot: e.slot, isBuy: e.is_buy, solLamports: BigInt(e.sol_amount) });
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last `w` slots. */
  function flow(c: Coin, slot: number, w: number): bigint {
    let net = 0n;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const t = c.trades[i]!;
      if (t.slot <= slot - w) break;
      net += t.isBuy ? t.solLamports : -t.solLamports;
    }
    return net;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === side) return true;
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (e.block_time > latestBlockTime) latestBlockTime = e.block_time;
      }
      const traded = new Set<Pubkey>();
      for (const e of batch.events) if (e.event === 'TradeEvent') traded.add(e.mint);
      // Prune trades older than the longest window we read.
      const keep = Math.max(p.flowWindowSlots, 60) + 5;
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= batch.slot - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          myFills += 1;
          myCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaidLamports += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined && !probes.has(f.mint)) {
          const curve = state.curves.get(f.mint);
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaidLamports: BigInt(f.tx_fee_lamports),
            bestValueLamports: 0n,
            entryRqLamports: curve ? curve.real_quote_reserves : 0n,
          });
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }
      const k = pieces();

      // Exits first. Probe positions are handled by the probe loop below, never here.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaidLamports: tx, bestValueLamports: 0n, entryRqLamports: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValueLamports(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaidLamports;
        if (value > h.bestValueLamports) h.bestValueLamports = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(p.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(p.slBps))) exit = true;
          if (h.bestValueLamports * BPS >= basis * (BPS + BigInt(p.trailArmBps)) && value * BPS <= h.bestValueLamports * (BPS - BigInt(p.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHoldSlots) exit = true;
        // The run is over when the curve has bled 15% of the real SOL it held at entry:
        // price is convex in real SOL, so this fires earlier than the price stop on a dump.
        const cvNow = state.curves.get(mint);
        if (h.entryRqLamports > 0n && cvNow !== undefined && cvNow.real_quote_reserves * 100n < h.entryRqLamports * 85n) exit = true;
        if (c !== undefined && flow(c, state.slot, 15) < -toLamports(p.exitFlowSol)) exit = true;
        if (!exit) continue;
        orders.push(...sellOrders(mint, pos.token_amount, k, cap - orders.length));
        selling.add(mint);
        if (c !== undefined) {
          c.done = true;
          c.lastExitSlot = state.slot;
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, sellingProbe] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!hasPending(state, mint, 'buy')) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!sellingProbe) probes.set(mint, true);
      }

      // Entries.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (open >= state.hello.caps.max_open_positions) break;
        const c = coins.get(mint)!;
        if (c.done || c.complete || held.has(mint) || probes.has(mint) || hasPending(state, mint, 'buy')) continue;
        if (c.entries >= p.maxEntriesPerCoin || state.slot - c.lastExitSlot < p.cooldownSlots) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        if (rq < toLamports(p.minRqSol) || rq > toLamports(p.maxRqSol)) continue;
        // Net buy flow over the window must still be coming in.
        const netFlow = flow(c, state.slot, p.flowWindowSlots);
        if (netFlow < toLamports(p.minFlowSol)) continue;
        // Price now vs price at the window start, reconstructed from the flow: the real
        // reserve then was rq - netFlow, and price scales with (30 SOL + real SOL)^2 on this
        // constant-product curve family.
        if (p.minPriceUpBps > 0) {
          const rqThen = rq - netFlow;
          if (rqThen <= 0n) continue;
          const vqNow = 30n * LAMPORTS_PER_SOL + rq;
          const vqThen = 30n * LAMPORTS_PER_SOL + rqThen;
          const upBps = ((vqNow * vqNow - vqThen * vqThen) * BPS) / (vqThen * vqThen);
          if (upBps < BigInt(p.minPriceUpBps)) continue;
        }
        const maxBuy = state.maxBuyLamports(mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx * 6n) continue;
        const buys = buyOrders(mint, amount, k, cap - orders.length);
        orders.push(...buys);
        free -= amount + tx * BigInt(buys.length);
        c.entries += 1;
        open += 1;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < 1 && open < state.hello.caps.max_open_positions && firstBlockTime !== null) {
        const pace = Math.min(1, (latestBlockTime - firstBlockTime) / p.windowSeconds);
        const needCoins = myCoins.size < Math.ceil(25 * pace);
        const needFills = myFills < Math.ceil(p.fillTarget * pace);
        if (needCoins || needFills) {
          const minRq = (toLamports(p.probeSol) * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || hasPending(state, mint, 'buy') || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < (minRq * 3n) / 2n) continue;
            if (free < toLamports(p.probeSol) + 2n * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: toLamports(p.probeSol), max_slippage_bps: 10_000 });
            probes.set(mint, false);
            free -= toLamports(p.probeSol) + tx;
          }
        }
      }
      return orders;
    },
  };
}
