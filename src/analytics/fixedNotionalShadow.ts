import {
  EPOCH_START_MS,
  matchesTimestampRange,
  type TimestampRangeFilter,
} from '../config/epoch.ts';
import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import {
  computeSettlementPayout,
  computeTakerFeePerShare,
  computeTradePnl,
  simulateIocFill,
  type OrderLevel,
  type RoundOutcome,
  type Side,
} from '../math/orderbook.ts';
import type { SignalTrack } from '../storage/store.ts';

export const FIXED_NOTIONAL_TARGET_USD = 1.0;
export const FIXED_NOTIONAL_GAS_PER_FILL_USD = 0.01;

export interface FixedNotionalInputSignal {
  signalId: string;
  track: SignalTrack;
  side: Side;
  t0Ask: number;
  feeRate: number;
  /** Optional trigger timestamp in ms (`t0_ms`), used as fallback when `roundStartsAtMs` is absent. */
  t0Ms?: number;
  /** Optional parent round start timestamp in ms (`rounds.starts_at_ms`) for P1a whole-round epoch attribution. */
  roundStartsAtMs?: number;
  /** Parsed L2 asks at fill time (`null` => missing/invalid L2, excluded and counted in `excludedNoL2`). */
  asksAtFill: readonly OrderLevel[] | null;
  resolved: boolean;
  outcome: RoundOutcome | null;
  /** Stored primary-track (q=1) fill fraction & PnL for exact same-sample baseline comparison. */
  primaryFillFraction?: number | null;
  primaryPnl?: number | null;
}

export interface FixedNotionalTradeReplay {
  signalId: string;
  targetNotionalUsd: number;
  limitPrice: number;
  filled: boolean;
  /** True when 0 < notionalSpent < targetNotionalUsd (depth below limit couldn't fill full 1U). */
  underfilled: boolean;
  filledShares: number;
  /** Face notional spent = sum(takeShares_i * price_i), capped at targetNotionalUsd (1U). */
  notionalSpent: number;
  /** Sum of per-level taker fees: sum(takeShares_i * feeRate * min(price_i, 1 - price_i)). */
  totalFee: number;
  /** Total cost = notionalSpent + totalFee (fee sits outside the 1U face notional). */
  totalCost: number;
  /** Settlement payout = filledShares * Y (win=1, flat=0.5, loss=0). */
  payout: number;
  /** Trade PnL = payout - totalCost (0 if unfilled). */
  pnl: number;
  /** Trade PnL after deducting 0.01U gas per filled order (0 if unfilled; no gas on unfilled). */
  pnlAfterGas: number;
}

export interface FixedNotionalPrimaryComparison {
  filledCount: number;
  totalPnl: number | null;
  evPerTrigger: number | null;
}

export interface FixedNotionalShadowReport {
  targetNotionalUsd: number;
  gasPerFilledUsd: number;
  flatPayoutPrimary: number;
  /** Total settled PRIMARY_500MS triggers considered (eligibleCount + excludedNoL2). */
  settledPrimaryTriggers: number;
  /** Settled PRIMARY_500MS triggers with valid fill_l2_asks_json. */
  eligibleCount: number;
  /** Settled PRIMARY_500MS triggers excluded due to missing/invalid fill_l2_asks_json. */
  excludedNoL2: number;
  /** Number of eligible triggers that filled (>0 shares) under fixed-1U zero-slippage limit. */
  filledCount: number;
  /** Number of filled trades whose face notional was strictly < 1U due to insufficient depth <= limit. */
  underfilledCount: number;
  /** Total shares bought across all filled fixed-1U trades. */
  totalSharesBought: number;
  /** Total face notional spent across all filled fixed-1U trades. */
  totalNotionalSpent: number;
  /** Total taker fees paid across all filled fixed-1U trades. */
  totalFeesPaid: number;
  /** Average shares bought per filled trade (`null` if 0 fills). */
  avgSharesPerFill: number | null;
  /** Average face notional spent per filled trade (`null` if 0 fills). */
  avgNotionalPerFill: number | null;
  /** Total PnL across eligible sample (`null` if eligibleCount === 0). */
  totalPnl: number | null;
  /** Per-trigger EV across eligible sample (unfilled counts as 0; denominator = eligibleCount). */
  evPerTrigger: number | null;
  /** Total PnL after deducting 0.01U gas per filled trade (`null` if eligibleCount === 0). */
  totalPnlAfterGas: number | null;
  /** Per-trigger EV after gas (`null` if eligibleCount === 0). */
  evPerTriggerAfterGas: number | null;
  /** Same-sample primary track (fixed 1 share) comparison. */
  primaryBaseline: FixedNotionalPrimaryComparison;
}

/**
 * Replay a single fixed-notional (1U face spend) zero-slippage IOC buy on fill-time L2 asks.
 *
 * Rules:
 * - Limit price = `t0Ask` (zero slippage tolerance; asks strictly above `t0Ask` are never touched).
 * - Walks sorted valid ask levels ascending until cumulative face spend `sum(q_i * p_i)` reaches `targetNotionalUsd` (1U).
 * - Final level may be partially consumed; insufficient depth <= limit fills what is available and flags `underfilled = true`.
 * - Per-level taker fee `feeRate * min(p_i, 1 - p_i)` is added OUTSIDE the 1U face spend (`totalCost = notionalSpent + totalFee`).
 * - Payout: win = 1U/share, flat = `flatPayoutPrimary` (0.5U/share), loss = 0.
 * - Gas sensitivity: deducts `gasPerFilledUsd` (0.01U) per filled trade; unfilled trades pay 0 gas and have 0 PnL.
 */
export function replayFixedNotionalTrade(params: {
  signalId: string;
  side: Side;
  t0Ask: number;
  feeRate: number;
  asksAtFill: readonly OrderLevel[];
  outcome: RoundOutcome;
  flatPayoutPrimary?: number;
  targetNotionalUsd?: number;
  gasPerFilledUsd?: number;
}): FixedNotionalTradeReplay {
  const targetNotionalUsd = params.targetNotionalUsd ?? FIXED_NOTIONAL_TARGET_USD;
  const gasPerFilledUsd = params.gasPerFilledUsd ?? FIXED_NOTIONAL_GAS_PER_FILL_USD;
  const flatPayoutPrimary =
    params.flatPayoutPrimary ?? STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault;
  const limitPrice = params.t0Ask;

  if (
    !Number.isFinite(limitPrice) ||
    limitPrice <= 0 ||
    limitPrice >= 1 ||
    !Number.isFinite(targetNotionalUsd) ||
    targetNotionalUsd <= 0 ||
    params.asksAtFill.length === 0
  ) {
    return {
      signalId: params.signalId,
      targetNotionalUsd,
      limitPrice,
      filled: false,
      underfilled: false,
      filledShares: 0,
      notionalSpent: 0,
      totalFee: 0,
      totalCost: 0,
      payout: 0,
      pnl: 0,
      pnlAfterGas: 0,
    };
  }

  const sorted: OrderLevel[] = [];
  for (let i = 0; i < params.asksAtFill.length; i++) {
    const [p, q] = params.asksAtFill[i]!;
    if (Number.isFinite(p) && Number.isFinite(q) && p > 0 && p < 1 && q > 0) {
      sorted.push([p, q]);
    }
  }
  sorted.sort((a, b) => a[0] - b[0]);

  let filledShares = 0;
  let notionalSpent = 0;
  let totalFee = 0;

  for (let i = 0; i < sorted.length; i++) {
    const remainingNotional = targetNotionalUsd - notionalSpent;
    if (remainingNotional <= 1e-12) break;

    const [price, availShares] = sorted[i]!;
    if (price > limitPrice + 1e-12) {
      break;
    }

    const neededShares = remainingNotional / price;
    const takeShares = Math.min(availShares, neededShares);
    const takeNotional = takeShares * price;
    const takeFee = takeShares * computeTakerFeePerShare(price, params.feeRate);

    filledShares += takeShares;
    notionalSpent += takeNotional;
    totalFee += takeFee;
  }

  if (filledShares <= 1e-12) {
    return {
      signalId: params.signalId,
      targetNotionalUsd,
      limitPrice,
      filled: false,
      underfilled: false,
      filledShares: 0,
      notionalSpent: 0,
      totalFee: 0,
      totalCost: 0,
      payout: 0,
      pnl: 0,
      pnlAfterGas: 0,
    };
  }

  const underfilled = notionalSpent < targetNotionalUsd - 1e-9;
  const totalCost = notionalSpent + totalFee;
  const payoutPerShare = computeSettlementPayout(params.outcome, params.side, flatPayoutPrimary);
  const payout = filledShares * payoutPerShare;
  const pnl = payout - totalCost;
  const pnlAfterGas = pnl - gasPerFilledUsd;

  return {
    signalId: params.signalId,
    targetNotionalUsd,
    limitPrice,
    filled: true,
    underfilled,
    filledShares,
    notionalSpent,
    totalFee,
    totalCost,
    payout,
    pnl,
    pnlAfterGas,
  };
}

export interface FixedNotionalEvaluateOptions extends TimestampRangeFilter {
  targetNotionalUsd?: number;
  gasPerFilledUsd?: number;
}

export interface SegmentedFixedNotionalShadowReport {
  epochStartMs: number;
  clean: FixedNotionalShadowReport;
  reference: FixedNotionalShadowReport;
}

/**
 * Offline read-only fixed-1U shadow ledger (strictly settled PRIMARY_500MS rows with valid L2).
 *
 * Also computes the exact same-sample primary track (fixed 1 share) comparison side-by-side.
 * Supports optional `[minTsMs, maxTsMsExclusive)` epoch filtering on `t0Ms`.
 */
export function evaluateFixedNotionalShadow(
  signals: readonly FixedNotionalInputSignal[],
  flatPayoutPrimary: number = STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault,
  options?: FixedNotionalEvaluateOptions,
): FixedNotionalShadowReport {
  const targetNotionalUsd = options?.targetNotionalUsd ?? FIXED_NOTIONAL_TARGET_USD;
  const gasPerFilledUsd = options?.gasPerFilledUsd ?? FIXED_NOTIONAL_GAS_PER_FILL_USD;

  // Strictly settled PRIMARY_500MS rows only (plus optional epoch range filter)
  const settledPrimary = signals.filter(
    (s) =>
      s.track === 'PRIMARY_500MS' &&
      s.resolved &&
      s.outcome !== null &&
      matchesTimestampRange(s.roundStartsAtMs ?? s.t0Ms, options),
  );

  let excludedNoL2 = 0;
  let eligibleCount = 0;
  let filledCount = 0;
  let underfilledCount = 0;
  let totalSharesBought = 0;
  let totalNotionalSpent = 0;
  let totalFeesPaid = 0;
  let totalPnlSum = 0;
  let totalPnlAfterGasSum = 0;

  let primaryFilledCount = 0;
  let primaryTotalPnlSum = 0;

  for (const s of settledPrimary) {
    if (s.asksAtFill === null) {
      excludedNoL2++;
      continue;
    }

    eligibleCount++;
    const outcome = s.outcome!;

    const replay = replayFixedNotionalTrade({
      signalId: s.signalId,
      side: s.side,
      t0Ask: s.t0Ask,
      feeRate: s.feeRate,
      asksAtFill: s.asksAtFill,
      outcome,
      flatPayoutPrimary,
      targetNotionalUsd,
      gasPerFilledUsd,
    });

    if (replay.filled) {
      filledCount++;
      if (replay.underfilled) underfilledCount++;
      totalSharesBought += replay.filledShares;
      totalNotionalSpent += replay.notionalSpent;
      totalFeesPaid += replay.totalFee;
    }
    totalPnlSum += replay.pnl;
    totalPnlAfterGasSum += replay.pnlAfterGas;

    // Same-sample primary baseline (fixed 1 share): prefer exact persisted primary PnL when present
    if (
      s.primaryFillFraction !== undefined &&
      s.primaryFillFraction !== null &&
      s.primaryPnl !== undefined &&
      s.primaryPnl !== null
    ) {
      if (s.primaryFillFraction > 1e-12) primaryFilledCount++;
      primaryTotalPnlSum += s.primaryPnl;
    } else {
      const simPrimary = simulateIocFill(s.asksAtFill, s.t0Ask, 1, s.feeRate);
      if (simPrimary.fillFraction > 1e-12) primaryFilledCount++;
      const pPnl =
        computeTradePnl(
          simPrimary.fillFraction,
          simPrimary.costFill,
          outcome,
          s.side,
          flatPayoutPrimary,
        ) ?? 0;
      primaryTotalPnlSum += pPnl;
    }
  }

  const hasEligible = eligibleCount > 0;

  return {
    targetNotionalUsd,
    gasPerFilledUsd,
    flatPayoutPrimary,
    settledPrimaryTriggers: settledPrimary.length,
    eligibleCount,
    excludedNoL2,
    filledCount,
    underfilledCount,
    totalSharesBought,
    totalNotionalSpent,
    totalFeesPaid,
    avgSharesPerFill: filledCount > 0 ? totalSharesBought / filledCount : null,
    avgNotionalPerFill: filledCount > 0 ? totalNotionalSpent / filledCount : null,
    totalPnl: hasEligible ? totalPnlSum : null,
    evPerTrigger: hasEligible ? totalPnlSum / eligibleCount : null,
    totalPnlAfterGas: hasEligible ? totalPnlAfterGasSum : null,
    evPerTriggerAfterGas: hasEligible ? totalPnlAfterGasSum / eligibleCount : null,
    primaryBaseline: {
      filledCount: primaryFilledCount,
      totalPnl: hasEligible ? primaryTotalPnlSum : null,
      evPerTrigger: hasEligible ? primaryTotalPnlSum / eligibleCount : null,
    },
  };
}

/**
 * Segment Fixed-1U shadow ledger strictly by epoch boundary:
 * - `clean`: `t0Ms >= epochStartMs`
 * - `reference`: `t0Ms < epochStartMs`
 */
export function evaluateSegmentedFixedNotionalShadow(
  signals: readonly FixedNotionalInputSignal[],
  flatPayoutPrimary: number = STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault,
  epochStartMs: number = EPOCH_START_MS,
  options?: { targetNotionalUsd?: number; gasPerFilledUsd?: number },
): SegmentedFixedNotionalShadowReport {
  return {
    epochStartMs,
    clean: evaluateFixedNotionalShadow(signals, flatPayoutPrimary, {
      ...options,
      minTsMs: epochStartMs,
    }),
    reference: evaluateFixedNotionalShadow(signals, flatPayoutPrimary, {
      ...options,
      maxTsMsExclusive: epochStartMs,
    }),
  };
}
