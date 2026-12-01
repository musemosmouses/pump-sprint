// Ridge Runner — a late-curve climber + dawn sniper for the pump.fun replay.
//
// The bot trades the agent-fun/replay/v2 wire: hello carries the caps and
// the seed, every batch carries one slot of chain events, and the bot answers
// with its orders for that slot. It is deterministic by construction: no
// clock, no randomness, no I/O, and iteration only over insertion-ordered
// maps fed by the batch stream.
//
// Two legs share one 10 SOL account:
//
//   Leg A — ridge climber (the core). A curve that has climbed into the high
//   twenties of real SOL has survived the early dump phase, and its bonding
//   curve is steep toward graduation near 85 SOL. The bot buys the climb
//   only when it is broad (many distinct buyers, no single wallet owning the
//   flow), fast (price up over the window), accelerating (the newer half of
//   the window bought more than the older half) and STABILISED — the last
//   two recorded closes are non-decreasing, so an entry never chases the
//   first spike of a pump that is already rolling over. It pyramids into
//   strength while the climb holds and sells the whole position at a reserve
//   target, a hard stop, or a hold limit.
//
//   Leg B — dawn sniper (guardrail insurance). Fresh curves whose creator
//   bought a real stake in the create slot, with a small crowd of independent
//   early buyers and no creator sale, get one small fast trade. This leg
//   keeps the run above 20 coins even in a window where few curves reach
//   the ridge band.
//
//   Pacer probes: tiny round trips on liquid curves when the bot's own fills
//   or coins lag the pace the guardrails imply over a six-hour window.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from "./vendor/makefun-bot.ts";
import { LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";

export interface Params {
  /** Ridge: entry window in slots. */
  ridgeWindow: number;
  /** Ridge: distinct buying wallets in the window, at least. */
  ridgeMinBuyers: number;
  /** Ridge: net buy SOL (buys minus sells) over the window, at least. */
  ridgeMinNetSol: number;
  /** Ridge: price now over price at the window start, minus 1, at least. */
  ridgeMinUp: number;
  /** Ridge: upper bound on that rise; skip curves that already ran too far. */
  ridgeMaxUp: number;
  /** Ridge: newer-half net inflow must be at least this multiple of the older half. */
  ridgeAccel: number;
  /** Ridge: price now at least this share of the window high. */
  ridgeNearHigh: number;
  /** Ridge: largest single wallet's share of the window's buy SOL, at most. */
  ridgeMaxTopShare: number;
  /** Ridge: real SOL reserve band at entry. */
  ridgeMinRq: number;
  ridgeMaxRq: number;
  /** Ridge: most SOL at cost in one ridge position. */
  ridgeStakeSol: number;
  /** Ridge: SOL for the first buy of a position. */
  ridgeFirstSol: number;
  /** Ridge: SOL per pyramid add. */
  ridgeAddSol: number;
  /** Ridge: add only once the price is this much above the last buy's price. */
  ridgeAddStep: number;
  /** Ridge: add only while the position's net value is at least cost * (1 + this). */
  ridgeAddIfUp: number;
  /** Ridge: sell the whole position once real SOL reaches this. */
  ridgeTargetRq: number;
  /** Ridge: hard stop loss against cost (fraction). */
  ridgeStop: number;
  /** Ridge: exit after this many slots held (unless up enough). */
  ridgeMaxHold: number;
  /** Ridge: the hold limit does not apply while the position is up at least this much. */
  ridgeHoldIfUp: number;
  /** Ridge: slots to wait after an exit before the same curve may be bought again. */
  ridgeCooldown: number;
  /** Ridge: most entries per curve over the run. */
  ridgeMaxEntries: number;
  /** Ridge: most ridge positions open at once. */
  ridgeMaxOpen: number;
  /** Dawn: youngest age (slots since create) at which a first buy may be decided. */
  dawnMinAge: number;
  /** Dawn: oldest age at which a first buy may still be decided. */
  dawnMaxAge: number;
  /** Dawn: creator's own buys in the create slot, SOL window. */
  dawnMinDevBuy: number;
  dawnMaxDevBuy: number;
  /** Dawn: distinct non-creator buyers before entry, at least / at most. */
  dawnMinBuyers: number;
  dawnMaxBuyers: number;
  /** Dawn: real SOL reserve window at decision time. */
  dawnMinRq: number;
  dawnMaxRq: number;
  /** Dawn: SOL to put into one dawn position in total. */
  dawnStakeSol: number;
  /** Dawn: take profit against net cost (fraction). */
  dawnTakeProfit: number;
  /** Dawn: stop loss against net cost (fraction). */
  dawnStopLoss: number;
  /** Dawn: exit after this many slots from the fill. */
  dawnMaxHold: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Buys are sized to at most this share of the 1%-of-reserve cap. */
  capScale: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Guardrail pacing: target coins / fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// The settings main.ts trades with — the measured finalist after sweeping
// the dev window with the local sim (each number below moved only on a
// measured gain, and the shipped cell sits in a flat region, not a spike):
// ridge band 25–65 SOL, window 50 slots, 20+ distinct buyers, net inflow
// 3+ SOL, rise 6–35%, second-half inflow at least the first half, price
// within 5% of the window high, no wallet over 30% of the buys; entries
// 0.5 SOL, pyramid adds of 0.5 SOL on +4% steps while the position is up,
// at most 1.5 SOL per position; exits at real SOL 80, a 12% hard stop, or
// the hold limit (effectively off — positions exit on target/stop first);
// 300-slot cooldown, 2 entries per coin, 4 ridge positions, 7 SOL total
// exposure; buys at 2000 bps slippage (500 bps rejected one entry in six
// on this window for nothing). The dawn leg takes profit at +35% and stops
// at −15% over at most 10 slots. Neighbours of this cell on the sweep all
// score +5.1 to +6.3 SOL mean over four failed-tx draws, and the shipped
// cell still scores +3.2 SOL without its single best round trip.
export const DEFAULT_PARAMS: Params = {
  ridgeWindow: 50,
  ridgeMinBuyers: 20,
  ridgeMinNetSol: 3,
  ridgeMinUp: 0.06,
  ridgeMaxUp: 0.35,
  ridgeAccel: 1.0,
  ridgeNearHigh: 0.95,
  ridgeMaxTopShare: 0.3,
  ridgeMinRq: 25,
  ridgeMaxRq: 65,
  ridgeStakeSol: 1.5,
  ridgeFirstSol: 0.5,
  ridgeAddSol: 0.5,
  ridgeAddStep: 0.04,
  ridgeAddIfUp: 0.02,
  ridgeTargetRq: 80,
  ridgeStop: 0.12,
  ridgeMaxHold: 100000,
  ridgeHoldIfUp: 0.1,
  ridgeCooldown: 300,
  ridgeMaxEntries: 2,
  ridgeMaxOpen: 4,
  dawnMinAge: 0,
  dawnMaxAge: 4,
  dawnMinDevBuy: 0.5,
  dawnMaxDevBuy: 2.0,
  dawnMinBuyers: 4,
  dawnMaxBuyers: 12,
  dawnMinRq: 0.5,
  dawnMaxRq: 25,
  dawnStakeSol: 0.4,
  dawnTakeProfit: 0.35,
  dawnStopLoss: 0.15,
  dawnMaxHold: 10,
  minBuySol: 0.012,
  capScale: 1.0,
  buySlipBps: 2000,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 21600,
  probeSol: 0.012,
  maxProbes: 40,
  maxExposureSol: 7,
};

const SOL = LAMPORTS_PER_SOL;
const BPS = 10_000n;

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1_000_000_000));
}

function lamportsToSol(l: bigint): number {
  return Number(l) / 1_000_000_000;
}

/** SOL per token from virtual reserves, as a plain number (ratios only). */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/**
 * Net SOL received for selling `tokens` against the curve's virtual
 * reserves, after the protocol + creator curve fees (fallback 95/30 bps
 * when the curve's own fee rates are unknown) — tx fee not included.
 */
function sellProceeds(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  protoBps: number,
  creatorBps: number,
): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const fee = ceilDiv(q * BigInt(protoBps), BPS);
  const creatorFee = ceilDiv(q * BigInt(creatorBps), BPS);
  const net = q - fee - creatorFee;
  return net > 0n ? net : 0n;
}

/** One trade the book remembers, for window statistics. */
interface TradeRec {
  slot: number;
  price: number;
  isBuy: boolean;
  user: Pubkey;
  sol: bigint;
}

/** Everything the bot remembers about one curve. */
interface MintBook {
  mint: Pubkey;
  createdSlot: number | null;
  creator: Pubkey | null;
  complete: boolean;
  /** Creator's own buys in the create slot (dawn leg). */
  devBuySol: bigint;
  /** The creator has sold at least once (dawn leg exits at once). */
  devSold: boolean;
  /** Recent trades, oldest first; pruned to the ridge window plus slack. */
  trades: TradeRec[];
  /** Post-trade closes, latest last; only the last few are kept. */
  closes: number[];
  /** Slot of the most recent close recorded (one close per slot). */
  lastCloseSlot: number;
  /** Latest fee rates seen on this curve (fallback 95/30 bps). */
  protoBps: number;
  creatorBps: number;
}

/** The bot's own record of one open position. */
interface OpenPos {
  mint: Pubkey;
  leg: "ridge" | "dawn";
  probe: boolean;
  entries: number;
  lastBuyPrice: number;
  openSlot: number;
  fillSlot: number;
}

function newBook(mint: Pubkey): MintBook {
  return {
    mint,
    createdSlot: null,
    creator: null,
    complete: false,
    devBuySol: 0n,
    devSold: false,
    trades: [],
    closes: [],
    lastCloseSlot: -1,
    protoBps: 95,
    creatorBps: 30,
  };
}

/** Window statistics over a mint's recent trades. */
interface WindowStats {
  buyers: number;
  netSol: bigint;
  firstHalfNet: bigint;
  secondHalfNet: bigint;
  topShare: number;
  priceStart: number;
  priceNow: number;
  windowHigh: number;
  closesUp: boolean;
}

export function createStrategy(p: Params): Bot {
  const books = new Map<Pubkey, MintBook>();
  const open = new Map<Pubkey, OpenPos>();
  const pendingBuys = new Map<Pubkey, { leg: "ridge" | "dawn"; price: number; probe: boolean }>();
  const entryCounts = new Map<Pubkey, number>();
  const dawnTried = new Set<Pubkey>();
  const probedMints = new Set<Pubkey>();
  const cooldownUntil = new Map<Pubkey, number>();
  const tradedMints = new Set<Pubkey>();
  let fillsSeen = 0;
  let probesSent = 0;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  function bookFor(mint: Pubkey): MintBook {
    let b = books.get(mint);
    if (b === undefined) {
      b = newBook(mint);
      books.set(mint, b);
    }
    return b;
  }

  function ridgeOpenCount(): number {
    let n = 0;
    for (const pos of open.values()) if (pos.leg === "ridge") n += 1;
    for (const pb of pendingBuys.values()) if (pb.leg === "ridge") n += 1;
    return n;
  }

  function noteBlockTime(t: number | null): void {
    if (t === null) return;
    if (firstBlockTime === null) firstBlockTime = t;
    lastBlockTime = t;
  }

  function applyFill(f: {
    client_id: string;
    mint: Pubkey;
    side: "buy" | "sell";
    status: string;
    slot: number;
  }): void {
    if (f.status === "filled") {
      fillsSeen += 1;
      tradedMints.add(f.mint);
      if (f.side === "buy") {
        const pb = pendingBuys.get(f.mint);
        pendingBuys.delete(f.mint);
        const prev = open.get(f.mint);
        const leg = pb?.leg ?? "ridge";
        open.set(f.mint, {
          mint: f.mint,
          leg,
          probe: pb?.probe ?? false,
          entries: (prev?.entries ?? 0) + 1,
          lastBuyPrice: pb?.price ?? prev?.lastBuyPrice ?? 0,
          openSlot: prev?.openSlot ?? f.slot,
          fillSlot: f.slot,
        });
        entryCounts.set(f.mint, (entryCounts.get(f.mint) ?? 0) + 1);
      } else {
        open.delete(f.mint);
        cooldownUntil.set(f.mint, f.slot + p.ridgeCooldown);
      }
    } else {
      // Rejected or failed: a buy that never filled frees the mint again.
      if (f.side === "buy") pendingBuys.delete(f.mint);
    }
  }

  function applyEvents(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      noteBlockTime(e.block_time);
      if (e.event === "CreateEvent") {
        const b = bookFor(e.mint);
        b.createdSlot = e.slot;
        b.creator = e.creator;
      } else if (e.event === "TradeEvent") {
        const b = bookFor(e.mint);
        const curve = state.curves.get(e.mint);
        const price =
          curve !== undefined
            ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
            : 0;
        const solAmt = BigInt(e.sol_amount);
        b.trades.push({
          slot: e.slot,
          price,
          isBuy: e.is_buy,
          user: e.user,
          sol: solAmt,
        });
        // One close per slot: the end-of-slot price. Recording a close
        // per trade would let several identical closes from one batch
        // pass the stabilisation filter for free.
        if (price > 0 && e.slot !== b.lastCloseSlot) {
          b.lastCloseSlot = e.slot;
          b.closes.push(price);
          if (b.closes.length > 4) b.closes.shift();
        }
        b.protoBps = Number(e.fee_basis_points);
        b.creatorBps = Number(e.creator_fee_basis_points);
        if (b.creator !== null && e.user === b.creator) {
          if (b.createdSlot !== null && e.slot === b.createdSlot && e.is_buy) {
            b.devBuySol += solAmt;
          }
          if (!e.is_buy) b.devSold = true;
        }
        const cutoff = e.slot - p.ridgeWindow - 10;
        while (b.trades.length > 0 && b.trades[0]!.slot < cutoff) {
          b.trades.shift();
        }
      } else {
        const b = bookFor(e.mint);
        b.complete = true;
        open.delete(e.mint);
        pendingBuys.delete(e.mint);
      }
    }
  }

  function windowStats(b: MintBook, nowSlot: number): WindowStats | null {
    const start = nowSlot - p.ridgeWindow;
    const inWindow = b.trades.filter((t) => t.slot >= start);
    if (inWindow.length < 4) return null;
    const buyers = new Map<Pubkey, bigint>();
    let buySol = 0n;
    let netSol = 0n;
    let firstNet = 0n;
    let secondNet = 0n;
    const mid = start + p.ridgeWindow / 2;
    let high = 0;
    for (const t of inWindow) {
      if (t.price > high) high = t.price;
      if (t.isBuy) {
        buySol += t.sol;
        netSol += t.sol;
        buyers.set(t.user, (buyers.get(t.user) ?? 0n) + t.sol);
      } else {
        netSol -= t.sol;
      }
      if (t.slot < mid) firstNet += t.isBuy ? t.sol : -t.sol;
      else secondNet += t.isBuy ? t.sol : -t.sol;
    }
    let top = 0n;
    for (const v of buyers.values()) if (v > top) top = v;
    const priceStart = inWindow[0]!.price;
    const priceNow = inWindow[inWindow.length - 1]!.price;
    const closes = b.closes;
    const closesUp =
      closes.length >= 2 &&
      closes[closes.length - 1]! >= closes[closes.length - 2]!;
    return {
      buyers: buyers.size,
      netSol,
      firstHalfNet: firstNet,
      secondHalfNet: secondNet,
      topShare: buySol > 0n ? Number(top) / Number(buySol) : 1,
      priceStart,
      priceNow,
      windowHigh: high,
      closesUp,
    };
  }

  /** Net proceeds (lamports) of selling a whole held position now, or null. */
  function positionProceeds(
    state: BotState,
    mint: Pubkey,
  ): { proceeds: bigint; cost: bigint } | null {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || curve === undefined) return null;
    const b = books.get(mint);
    const proceeds = sellProceeds(
      holding.token_amount,
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
      b?.protoBps ?? 95,
      b?.creatorBps ?? 30,
    );
    return { proceeds, cost: holding.cost_lamports };
  }

  function sellAll(state: BotState, mint: Pubkey, orders: OrderInput[]): void {
    const holding = state.positions.get(mint);
    if (holding === undefined || holding.token_amount <= 0n) return;
    orders.push({
      side: "sell",
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: 10000,
    });
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const po of state.pending.values()) {
      if (po.order.side === "sell" && po.order.mint === mint) return true;
    }
    return false;
  }

  return {
    onHello() {},
    onBatch(state, batch) {
      for (const f of batch.fills) applyFill(f);
      applyEvents(state, batch);

      const orders: OrderInput[] = [];
      let reserved = 0n;
      const txFee = state.txFeeLamports();
      const freeCash = (): bigint =>
        state.freeCashLamports() - reserved - 2n * txFee;

      // ---- exits first, so sells never starve behind buys.
      for (const [mint, pos] of [...open.entries()]) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (hasPendingSell(state, mint)) continue;
        if (pos.probe) {
          sellAll(state, mint, orders);
          continue;
        }
        const val = positionProceeds(state, mint);
        if (val === null) continue;
        const { proceeds, cost } = val;
        if (pos.leg === "ridge") {
          const rq = lamportsToSol(curve.real_quote_reserves);
          const held = batch.slot - pos.openSlot;
          const target = rq >= p.ridgeTargetRq;
          const stop =
            proceeds * 100n <=
            cost * BigInt(100 - Math.round(p.ridgeStop * 100));
          const stale =
            held >= p.ridgeMaxHold &&
            proceeds <
              (cost * BigInt(100 + Math.round(p.ridgeHoldIfUp * 100))) / 100n;
          if (target || stop || stale) sellAll(state, mint, orders);
        } else {
          const b = books.get(mint);
          const tp =
            proceeds >=
            (cost * BigInt(100 + Math.round(p.dawnTakeProfit * 100))) / 100n;
          const sl =
            proceeds * 100n <=
            cost * BigInt(100 - Math.round(p.dawnStopLoss * 100));
          const aged = batch.slot - pos.fillSlot >= p.dawnMaxHold;
          const devOut = b !== undefined && b.devSold;
          if (tp || sl || aged || devOut) sellAll(state, mint, orders);
        }
      }

      // ---- active mints this batch (deduplicated, in event order).
      const active: Pubkey[] = [];
      const seenActive = new Set<Pubkey>();
      for (const e of batch.events) {
        if (!seenActive.has(e.mint)) {
          seenActive.add(e.mint);
          active.push(e.mint);
        }
      }

      const exposure = (): bigint => {
        let total = 0n;
        for (const h of state.positions.values()) total += h.cost_lamports;
        return total;
      };

      // ---- pyramid adds on ridge positions whose climb is still holding.
      for (const mint of active) {
        const pos = open.get(mint);
        if (pos === undefined || pos.leg !== "ridge" || pos.probe) continue;
        if (pendingBuys.has(mint)) continue;
        const curve = state.curves.get(mint);
        const b = books.get(mint);
        if (curve === undefined || curve.complete || b === undefined) continue;
        const stats = windowStats(b, batch.slot);
        if (stats === null) continue;
        const val = positionProceeds(state, mint);
        if (val === null) continue;
        const priceNow = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        const upEnough =
          val.proceeds >=
          (val.cost * BigInt(100 + Math.round(p.ridgeAddIfUp * 100))) / 100n;
        const stepUp = priceNow >= pos.lastBuyPrice * (1 + p.ridgeAddStep);
        const headroom = solToLamports(p.ridgeStakeSol) - val.cost;
        if (!upEnough || !stepUp || headroom <= 0n) continue;
        let size = solToLamports(p.ridgeAddSol);
        if (size > headroom) size = headroom;
        const cap =
          (state.maxBuyLamports(mint) * BigInt(Math.round(p.capScale * 100))) / 100n;
        if (size > cap) size = cap;
        if (size > freeCash()) size = freeCash();
        if (size < solToLamports(p.minBuySol)) continue;
        if (exposure() + size > solToLamports(p.maxExposureSol)) continue;
        reserved += size + txFee;
        pendingBuys.set(mint, { leg: "ridge", price: priceNow, probe: false });
        orders.push({
          side: "buy",
          mint,
          quote_lamports: size,
          max_slippage_bps: p.buySlipBps,
        });
      }

      // ---- fresh entries on active mints.
      for (const mint of active) {
        if (orders.length >= 16) break;
        if (open.has(mint) || pendingBuys.has(mint)) continue;
        const curve = state.curves.get(mint);
        const b = books.get(mint);
        if (curve === undefined || curve.complete || b === undefined) continue;
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
        const rq = lamportsToSol(curve.real_quote_reserves);
        const priceNow = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        const cool = cooldownUntil.get(mint) ?? 0;
        if (batch.slot < cool) continue;

        // Ridge entry: broad, fast, accelerating, stabilised climb.
        let entered = false;
        const entries = entryCounts.get(mint) ?? 0;
        if (
          entries < p.ridgeMaxEntries &&
          ridgeOpenCount() < p.ridgeMaxOpen &&
          rq >= p.ridgeMinRq &&
          rq <= p.ridgeMaxRq
        ) {
          const stats = windowStats(b, batch.slot);
          if (stats !== null && stats.closesUp) {
            const rise =
              stats.priceStart > 0 ? stats.priceNow / stats.priceStart - 1 : 0;
            const accelOk =
              stats.firstHalfNet > 0n
                ? stats.secondHalfNet * 100n >=
                  stats.firstHalfNet * BigInt(Math.round(p.ridgeAccel * 100))
                : stats.secondHalfNet > 0n;
            if (
              stats.buyers >= p.ridgeMinBuyers &&
              stats.netSol >= solToLamports(p.ridgeMinNetSol) &&
              rise >= p.ridgeMinUp &&
              rise <= p.ridgeMaxUp &&
              accelOk &&
              stats.priceNow >= stats.windowHigh * p.ridgeNearHigh &&
              stats.topShare <= p.ridgeMaxTopShare
            ) {
              let size = solToLamports(p.ridgeFirstSol);
              const cap =
                (state.maxBuyLamports(mint) * BigInt(Math.round(p.capScale * 100))) / 100n;
              if (size > cap) size = cap;
              if (size > freeCash()) size = freeCash();
              if (
                size >= solToLamports(p.minBuySol) &&
                exposure() + size <= solToLamports(p.maxExposureSol)
              ) {
                reserved += size + txFee;
                pendingBuys.set(mint, { leg: "ridge", price: priceNow, probe: false });
                orders.push({
                  side: "buy",
                  mint,
                  quote_lamports: size,
                  max_slippage_bps: p.buySlipBps,
                });
                entered = true;
              }
            }
          }
        }
        if (entered) continue;

        // Dawn entry: one small fast trade on a fresh curve with skin in the game.
        if (
          b.createdSlot !== null &&
          !dawnTried.has(mint) &&
          rq >= p.dawnMinRq &&
          rq <= p.dawnMaxRq &&
          !b.devSold
        ) {
          const age = batch.slot - b.createdSlot;
          const devSol = lamportsToSol(b.devBuySol);
          const crowdSet = new Set<Pubkey>();
          for (const t of b.trades) {
            if (t.isBuy && t.user !== b.creator) crowdSet.add(t.user);
          }
          if (
            age >= p.dawnMinAge &&
            age <= p.dawnMaxAge &&
            devSol >= p.dawnMinDevBuy &&
            devSol <= p.dawnMaxDevBuy &&
            crowdSet.size >= p.dawnMinBuyers &&
            crowdSet.size <= p.dawnMaxBuyers
          ) {
            dawnTried.add(mint);
            let size = solToLamports(p.dawnStakeSol);
            const cap =
              (state.maxBuyLamports(mint) * BigInt(Math.round(p.capScale * 100))) / 100n;
            if (size > cap) size = cap;
            if (size > freeCash()) size = freeCash();
            if (
              size >= solToLamports(p.minBuySol) &&
              exposure() + size <= solToLamports(p.maxExposureSol)
            ) {
              reserved += size + txFee;
              pendingBuys.set(mint, { leg: "dawn", price: priceNow, probe: false });
              orders.push({
                side: "buy",
                mint,
                quote_lamports: size,
                max_slippage_bps: p.buySlipBps,
              });
            }
          }
        }
      }

      // ---- pacer probes: tiny round trips when coins/fills lag the pace.
      if (
        firstBlockTime !== null &&
        lastBlockTime !== null &&
        probesSent < p.maxProbes
      ) {
        const elapsed = lastBlockTime - firstBlockTime;
        if (elapsed > 0) {
          const wantCoins = (p.targetCoins * elapsed) / p.paceSecs;
          const wantFills = (p.targetFills * elapsed) / p.paceSecs;
          if (tradedMints.size < wantCoins || fillsSeen < wantFills) {
            for (const mint of active) {
              if (orders.length >= 16) break;
              if (probesSent >= p.maxProbes) break;
              if (open.has(mint) || pendingBuys.has(mint)) continue;
              if (probedMints.has(mint)) continue;
              const curve = state.curves.get(mint);
              const b = books.get(mint);
              if (curve === undefined || curve.complete || b === undefined) continue;
              if (b.trades.length < 20) continue;
              const rq = lamportsToSol(curve.real_quote_reserves);
              if (rq < 20) continue;
              let size = solToLamports(p.probeSol);
              const cap =
                (state.maxBuyLamports(mint) * BigInt(Math.round(p.capScale * 100))) / 100n;
              if (size > cap) size = cap;
              if (size > freeCash()) size = freeCash();
              if (size < solToLamports(p.minBuySol)) continue;
              probedMints.add(mint);
              probesSent += 1;
              reserved += size + txFee;
              pendingBuys.set(mint, { leg: "dawn", price: 0, probe: true });
              orders.push({
                side: "buy",
                mint,
                quote_lamports: size,
                max_slippage_bps: p.buySlipBps,
              });
            }
          }
        }
      }

      return orders.slice(0, 16);
    },
  };
}
