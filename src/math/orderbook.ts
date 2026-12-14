import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { devigMidpoints } from './probability.ts';

export type Side = 'UP' | 'DOWN';
export type RoundOutcome = 'UP' | 'DOWN' | 'FLAT';

/** [price, shares] tuple matching Predict.fun WS orderbook format */
export type OrderLevel = readonly [number, number];

export interface RawOrderbookSnapshot {
  marketId: string;
  version: number;
  updateTimestampMs: number;
  localRecvMs: number;
  /** Priced in YES (UP) outcome coordinates */
  asks: readonly OrderLevel[];
  bids: readonly OrderLevel[];
  settlementsPending?: {
    asks: readonly OrderLevel[];
    bids: readonly OrderLevel[];
  };
}

export interface OrderbookNormalizeOptions {
  /**
   * Whether to deduct `settlementsPending` from raw `asks`/`bids`.
   * Default `false` until mainnet preflight confirms whether asks/bids already pre-deduct pending fills.
   */
  deductPendingSettlements?: boolean;
}

export interface PendingSettlementComparison {
  deducted: boolean;
  pendingAskLevels: number;
  pendingBidLevels: number;
  pendingAtBestAskAmount: number;
  pendingAtBestBidAmount: number;
  rawBestAskPrice: number | null;
  afterDeductBestAskPrice: number | null;
  rawBestBidPrice: number | null;
  afterDeductBestBidPrice: number | null;
  rawBestAskShares: number;
  afterDeductBestAskShares: number;
  rawBestBidShares: number;
  afterDeductBestBidShares: number;
}

export interface SidePendingComparisonObservation {
  deducted: boolean;
  side: Side;
  pendingAskLevels: number;
  pendingBidLevels: number;
  preDeductBestAsk: number | null;
  postDeductBestAsk: number | null;
  bestAskPriceDelta: number | null;
  preDeductBestAskShares: number;
  postDeductBestAskShares: number;
  pendingAtBestAskShares: number;
  preDeductTopAskDepthUsd: number;
  postDeductTopAskDepthUsd: number;
  topAskDepthDeltaUsd: number;
  topLevelWiped: boolean;
  raw: PendingSettlementComparison;
}

export interface SideBookMetrics {
  side: Side;
  bestBid: number | null;
  bestAsk: number | null;
  bestBidShares: number;
  bestAskShares: number;
  mid: number | null;
  spread: number | null;
  topAskDepthUsd: number;
  totalAskDepthUsd: number;
  asks: readonly OrderLevel[];
  bids: readonly OrderLevel[];
}

export interface DualSideBook {
  marketId: string;
  version: number;
  updateTimestampMs: number;
  localRecvMs: number;
  up: SideBookMetrics;
  down: SideBookMetrics;
  mUStar: number | null;
  mDStar: number | null;
  pendingComparison: PendingSettlementComparison | null;
}

export interface EntryCostEstimate {
  canFillFull: boolean;
  requestedShares: number;
  fillableShares: number;
  vwapAsk: number | null;
  feeRate: number;
  feePerShareVwap: number | null;
  feePerShareByLevel: number | null;
  cost0: number | null;
  cost0ByLevel: number | null;
}

export interface IocFillResult {
  limitPrice: number;
  requestedShares: number;
  filledShares: number;
  fillFraction: number;
  vwapFill: number | null;
  feeRate: number;
  feePerShareVwap: number | null;
  feePerShareByLevel: number | null;
  costFill: number | null;
  costFillByLevel: number | null;
}

function roundPrice(p: number): number {
  return Math.round(p * 1e6) / 1e6;
}

function cleanLevels(levels: readonly OrderLevel[], ascending: boolean): OrderLevel[] {
  const valid: OrderLevel[] = [];
  for (let i = 0; i < levels.length; i++) {
    const [price, shares] = levels[i]!;
    if (
      Number.isFinite(price) &&
      Number.isFinite(shares) &&
      price > 0 &&
      price < 1 &&
      shares > 0
    ) {
      valid.push([roundPrice(price), shares]);
    }
  }
  valid.sort((a, b) => (ascending ? a[0] - b[0] : b[0] - a[0]));
  return valid;
}

/**
 * Deduct matched-but-unsettled `settlementsPending` quantities at matching price levels.
 */
export function deductPendingLevels(
  levels: readonly OrderLevel[],
  pending: readonly OrderLevel[],
  ascending: boolean,
): OrderLevel[] {
  if (pending.length === 0) return [...levels];
  const pendingMap = new Map<number, number>();
  for (const [p, amt] of pending) {
    if (!Number.isFinite(p) || !Number.isFinite(amt) || amt <= 0) continue;
    const rp = roundPrice(p);
    pendingMap.set(rp, (pendingMap.get(rp) ?? 0) + amt);
  }
  const out: OrderLevel[] = [];
  for (const [p, shares] of levels) {
    const rp = roundPrice(p);
    const sub = pendingMap.get(rp) ?? 0;
    const rem = shares - sub;
    if (rem > 1e-9) {
      out.push([rp, rem]);
    }
  }
  out.sort((a, b) => (ascending ? a[0] - b[0] : b[0] - a[0]));
  return out;
}

function buildSideMetrics(
  side: Side,
  asks: readonly OrderLevel[],
  bids: readonly OrderLevel[],
): SideBookMetrics {
  const bestAskLevel = asks[0];
  const bestBidLevel = bids[0];
  const bestAsk = bestAskLevel ? bestAskLevel[0] : null;
  const bestAskShares = bestAskLevel ? bestAskLevel[1] : 0;
  const bestBid = bestBidLevel ? bestBidLevel[0] : null;
  const bestBidShares = bestBidLevel ? bestBidLevel[1] : 0;

  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;
  const spread = bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null;
  const topAskDepthUsd = bestAsk !== null ? bestAsk * bestAskShares : 0;

  let totalAskDepthUsd = 0;
  for (let i = 0; i < asks.length; i++) {
    totalAskDepthUsd += asks[i]![0] * asks[i]![1];
  }

  return {
    side,
    bestBid,
    bestAsk,
    bestBidShares,
    bestAskShares,
    mid,
    spread,
    topAskDepthUsd,
    totalAskDepthUsd,
    asks,
    bids,
  };
}

/**
 * Derive both UP (Yes) and DOWN (No) orderbooks from Predict.fun's Yes-axis L2 book.
 * Supports `deductPendingSettlements` switch and emits comparison metrics whenever
 * `settlementsPending` is non-empty.
 */
export function normalizeYesOrderbook(
  raw: RawOrderbookSnapshot,
  options?: OrderbookNormalizeOptions,
): DualSideBook {
  const deduct = options?.deductPendingSettlements ?? false;
  const rawUpAsks = cleanLevels(raw.asks, true);
  const rawUpBids = cleanLevels(raw.bids, false);

  const pendingAsks = raw.settlementsPending?.asks ?? [];
  const pendingBids = raw.settlementsPending?.bids ?? [];
  const hasPending = pendingAsks.length > 0 || pendingBids.length > 0;

  let pendingComparison: PendingSettlementComparison | null = null;
  let upAsks = rawUpAsks;
  let upBids = rawUpBids;

  if (hasPending) {
    const deductedAsks = deductPendingLevels(rawUpAsks, pendingAsks, true);
    const deductedBids = deductPendingLevels(rawUpBids, pendingBids, false);

    const bestAskP = rawUpAsks[0]?.[0] ?? null;
    const bestBidP = rawUpBids[0]?.[0] ?? null;
    const pendingAtBestAsk =
      bestAskP !== null
        ? pendingAsks
            .filter(([p]) => roundPrice(p) === bestAskP)
            .reduce((acc, [, a]) => acc + a, 0)
        : 0;
    const pendingAtBestBid =
      bestBidP !== null
        ? pendingBids
            .filter(([p]) => roundPrice(p) === bestBidP)
            .reduce((acc, [, a]) => acc + a, 0)
        : 0;

    pendingComparison = {
      deducted: deduct,
      pendingAskLevels: pendingAsks.length,
      pendingBidLevels: pendingBids.length,
      pendingAtBestAskAmount: pendingAtBestAsk,
      pendingAtBestBidAmount: pendingAtBestBid,
      rawBestAskPrice: bestAskP,
      afterDeductBestAskPrice: deductedAsks[0]?.[0] ?? null,
      rawBestBidPrice: bestBidP,
      afterDeductBestBidPrice: deductedBids[0]?.[0] ?? null,
      rawBestAskShares: rawUpAsks[0]?.[1] ?? 0,
      afterDeductBestAskShares:
        bestAskP !== null
          ? (deductedAsks.find(([p]) => p === bestAskP)?.[1] ?? 0)
          : 0,
      rawBestBidShares: rawUpBids[0]?.[1] ?? 0,
      afterDeductBestBidShares:
        bestBidP !== null
          ? (deductedBids.find(([p]) => p === bestBidP)?.[1] ?? 0)
          : 0,
    };

    if (deduct) {
      upAsks = deductedAsks;
      upBids = deductedBids;
    }
  }

  const downAsks = cleanLevels(
    upBids.map(([p, q]) => [roundPrice(1 - p), q] as const),
    true,
  );
  const downBids = cleanLevels(
    upAsks.map(([p, q]) => [roundPrice(1 - p), q] as const),
    false,
  );

  const up = buildSideMetrics('UP', upAsks, upBids);
  const down = buildSideMetrics('DOWN', downAsks, downBids);

  let mUStar: number | null = null;
  let mDStar: number | null = null;
  if (up.mid !== null && down.mid !== null) {
    const devig = devigMidpoints(up.mid, down.mid);
    mUStar = devig.mUStar;
    mDStar = devig.mDStar;
  }

  return {
    marketId: raw.marketId,
    version: raw.version,
    updateTimestampMs: raw.updateTimestampMs,
    localRecvMs: raw.localRecvMs,
    up,
    down,
    mUStar,
    mDStar,
    pendingComparison,
  };
}

/**
 * Build a side-aligned pre/post-deduction pending-settlement observation for `trade_signals`
 * persistence at trigger/fill time (Plan B observability: quantifies contamination rate without
 * changing `DEDUCT_PENDING_SETTLEMENTS` default).
 */
export function buildSidePendingObservation(
  side: Side,
  pc: PendingSettlementComparison | null,
): SidePendingComparisonObservation | null {
  if (!pc) return null;
  const preDeductBestAsk =
    side === 'UP'
      ? pc.rawBestAskPrice
      : pc.rawBestBidPrice !== null
        ? roundPrice(1 - pc.rawBestBidPrice)
        : null;
  const postDeductBestAsk =
    side === 'UP'
      ? pc.afterDeductBestAskPrice
      : pc.afterDeductBestBidPrice !== null
        ? roundPrice(1 - pc.afterDeductBestBidPrice)
        : null;
  const preDeductBestAskShares = side === 'UP' ? pc.rawBestAskShares : pc.rawBestBidShares;
  const postDeductBestAskShares =
    side === 'UP' ? pc.afterDeductBestAskShares : pc.afterDeductBestBidShares;
  const pendingAtBestAskShares =
    side === 'UP' ? pc.pendingAtBestAskAmount : pc.pendingAtBestBidAmount;

  const preDeductTopAskDepthUsd =
    preDeductBestAsk !== null ? preDeductBestAsk * preDeductBestAskShares : 0;
  const postDeductTopAskDepthUsd =
    preDeductBestAsk !== null ? preDeductBestAsk * postDeductBestAskShares : 0;
  const topAskDepthDeltaUsd = postDeductTopAskDepthUsd - preDeductTopAskDepthUsd;
  const bestAskPriceDelta =
    preDeductBestAsk !== null && postDeductBestAsk !== null
      ? roundPrice(postDeductBestAsk - preDeductBestAsk)
      : null;

  return {
    deducted: pc.deducted,
    side,
    pendingAskLevels: pc.pendingAskLevels,
    pendingBidLevels: pc.pendingBidLevels,
    preDeductBestAsk,
    postDeductBestAsk,
    bestAskPriceDelta,
    preDeductBestAskShares,
    postDeductBestAskShares,
    pendingAtBestAskShares,
    preDeductTopAskDepthUsd,
    postDeductTopAskDepthUsd,
    topAskDepthDeltaUsd,
    topLevelWiped: preDeductBestAskShares > 0 && postDeductBestAskShares <= 1e-9,
    raw: pc,
  };
}

/**
 * Build a DualSideBook when UP and DOWN have separate raw books (for testing de-vig with vig).
 */
export function normalizeSeparateOrderbooks(params: {
  marketId: string;
  version: number;
  updateTimestampMs: number;
  localRecvMs: number;
  upAsks: readonly OrderLevel[];
  upBids: readonly OrderLevel[];
  downAsks: readonly OrderLevel[];
  downBids: readonly OrderLevel[];
}): DualSideBook {
  const up = buildSideMetrics(
    'UP',
    cleanLevels(params.upAsks, true),
    cleanLevels(params.upBids, false),
  );
  const down = buildSideMetrics(
    'DOWN',
    cleanLevels(params.downAsks, true),
    cleanLevels(params.downBids, false),
  );
  let mUStar: number | null = null;
  let mDStar: number | null = null;
  if (up.mid !== null && down.mid !== null) {
    const devig = devigMidpoints(up.mid, down.mid);
    mUStar = devig.mUStar;
    mDStar = devig.mDStar;
  }
  return {
    marketId: params.marketId,
    version: params.version,
    updateTimestampMs: params.updateTimestampMs,
    localRecvMs: params.localRecvMs,
    up,
    down,
    mUStar,
    mDStar,
    pendingComparison: null,
  };
}

/**
 * Predict.fun taker fee per share: feeRate * min(p, 1 - p)
 */
export function computeTakerFeePerShare(
  price: number,
  feeRate = STRATEGY_SPEC_V2_1.trigger.defaultFeeRate,
): number {
  return feeRate * Math.min(price, 1 - price);
}

/**
 * Compute entry cost0 = VWAP_ask + feeRate * min(VWAP_ask, 1 - VWAP_ask)
 * by walking the ask book for q shares (no price cap, used for signal evaluation at t0).
 */
export function computeEntryCost0(
  asks: readonly OrderLevel[],
  q: number,
  feeRate = STRATEGY_SPEC_V2_1.trigger.defaultFeeRate,
): EntryCostEstimate {
  let remaining = q;
  let notional = 0;
  let levelFeeTotal = 0;
  let filled = 0;

  for (let i = 0; i < asks.length && remaining > 1e-12; i++) {
    const [price, shares] = asks[i]!;
    const take = Math.min(remaining, shares);
    notional += take * price;
    levelFeeTotal += take * computeTakerFeePerShare(price, feeRate);
    filled += take;
    remaining -= take;
  }

  if (filled <= 1e-12) {
    return {
      canFillFull: false,
      requestedShares: q,
      fillableShares: 0,
      vwapAsk: null,
      feeRate,
      feePerShareVwap: null,
      feePerShareByLevel: null,
      cost0: null,
      cost0ByLevel: null,
    };
  }

  const vwapAsk = notional / filled;
  const feePerShareVwap = computeTakerFeePerShare(vwapAsk, feeRate);
  const feePerShareByLevel = levelFeeTotal / filled;

  return {
    canFillFull: filled >= q - 1e-12,
    requestedShares: q,
    fillableShares: filled,
    vwapAsk,
    feeRate,
    feePerShareVwap,
    feePerShareByLevel,
    cost0: vwapAsk + feePerShareVwap,
    cost0ByLevel: vwapAsk + feePerShareByLevel,
  };
}

/**
 * Pure Taker IOC simulation on reconstructed WS L2 book at t0 + Δt with limit = t0_ask.
 */
export function simulateIocFill(
  asksAtFill: readonly OrderLevel[],
  limitPrice: number,
  q: number,
  feeRate = STRATEGY_SPEC_V2_1.trigger.defaultFeeRate,
): IocFillResult {
  let remaining = q;
  let notional = 0;
  let levelFeeTotal = 0;
  let filled = 0;

  for (let i = 0; i < asksAtFill.length && remaining > 1e-12; i++) {
    const [price, shares] = asksAtFill[i]!;
    if (price > limitPrice + 1e-12) {
      break;
    }
    const take = Math.min(remaining, shares);
    notional += take * price;
    levelFeeTotal += take * computeTakerFeePerShare(price, feeRate);
    filled += take;
    remaining -= take;
  }

  const fillFraction = q > 0 ? filled / q : 0;
  if (filled <= 1e-12) {
    return {
      limitPrice,
      requestedShares: q,
      filledShares: 0,
      fillFraction: 0,
      vwapFill: null,
      feeRate,
      feePerShareVwap: null,
      feePerShareByLevel: null,
      costFill: null,
      costFillByLevel: null,
    };
  }

  const vwapFill = notional / filled;
  const feePerShareVwap = computeTakerFeePerShare(vwapFill, feeRate);
  const feePerShareByLevel = levelFeeTotal / filled;

  return {
    limitPrice,
    requestedShares: q,
    filledShares: filled,
    fillFraction,
    vwapFill,
    feeRate,
    feePerShareVwap,
    feePerShareByLevel,
    costFill: vwapFill + feePerShareVwap,
    costFillByLevel: vwapFill + feePerShareByLevel,
  };
}

/**
 * Settlement payout Y and per-share PnL = fill_fraction * (Y - cost_fill).
 * v2.2-prelaunch defaults to flatPayout = 0.5 (live 50-50 rule).
 */
export function computeSettlementPayout(
  outcome: RoundOutcome,
  side: Side,
  flatPayout = STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault,
): number {
  if (outcome === 'FLAT') return flatPayout;
  return outcome === side ? 1 : 0;
}

export function computeTradePnl(
  fillFraction: number | null,
  costFill: number | null,
  outcome: RoundOutcome,
  side: Side,
  flatPayout = STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault,
): number | null {
  if (fillFraction === null) return null;
  if (fillFraction <= 0 || costFill === null) return 0;
  const y = computeSettlementPayout(outcome, side, flatPayout);
  return fillFraction * (y - costFill);
}
