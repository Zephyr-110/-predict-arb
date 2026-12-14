import {
  EPOCH_START_MS,
  matchesTimestampRange,
  type TimestampRangeFilter,
} from '../config/epoch.ts';
import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import {
  computeSettlementPayout,
  computeTakerFeePerShare,
  type OrderLevel,
  type RoundOutcome,
  type Side,
} from '../math/orderbook.ts';
import type { SignalTrack } from '../storage/store.ts';

export type SlippageGroupId =
  | 'A_BASELINE'
  | 'B_KEEP_1PCT'
  | 'C_MILD_1C'
  | 'D_KEEP_15PCT';

export const SLIPPAGE_SHADOW_ABS_PRICE_CAP = 0.85;
export const SLIPPAGE_SHADOW_KEEP_1PCT_RESERVE = 0.01;
export const SLIPPAGE_SHADOW_MILD_STEP = 0.01;
export const SLIPPAGE_SHADOW_KEEP_15PCT_RESERVE = 0.015;

export interface SlippageGroupMeta {
  id: SlippageGroupId;
  label: string;
  rule: string;
}

export const SLIPPAGE_SHADOW_GROUPS: readonly SlippageGroupMeta[] = [
  { id: 'A_BASELINE', label: 'A 基线', rule: '主轨原限价 t0_ask' },
  { id: 'B_KEEP_1PCT', label: 'B 保留 1%', rule: '含费 ≤ p_final - 1%，上限 0.85' },
  { id: 'C_MILD_1C', label: 'C 温和 +1¢', rule: 'min(B 上限, t0_ask + 1¢)' },
  { id: 'D_KEEP_15PCT', label: 'D 保留 1.5%', rule: '含费 ≤ p_final - 1.5%，上限 0.85' },
] as const;

export interface SlippageShadowInputSignal {
  signalId: string;
  track: SignalTrack;
  side: Side;
  t0Ask: number;
  pFinal: number;
  feeRate: number;
  /** Optional trigger timestamp in ms (`t0_ms`), used as fallback when `roundStartsAtMs` is absent. */
  t0Ms?: number;
  /** Optional parent round start timestamp in ms (`rounds.starts_at_ms`) for P1a whole-round epoch attribution. */
  roundStartsAtMs?: number;
  /** Parsed top-N L2 ask book at t0 + 500ms. `null` => missing L2 (must be excluded!). */
  asksAtFill: readonly OrderLevel[] | null;
  markout5sMid: number | null;
  markout15sMid: number | null;
  resolved: boolean;
  outcome: RoundOutcome | null;
}

export interface SlippageIocReplayResult {
  limitPrice: number;
  fillFraction: number;
  filledShares: number;
  vwapFill: number | null;
  /** Fee-inclusive cost per share using exact per-level taker fee `f * min(p_i, 1 - p_i)`. */
  costFill: number | null;
}

export interface SlippageIncrementalSummary {
  /** Number of triggers where baseline A had unfilled/partial fill and relaxed limit filled more. */
  orderCount: number;
  /** Number of settled incremental orders (used for PnL / EV). */
  resolvedOrderCount: number;
  /** Total additional filled shares over baseline A (q=1 per trigger). */
  extraShares: number;
  /** Sum of (pnlX - pnlA) over settled incremental orders. Null if unsettled or no resolved triggers. */
  totalPnl: number | null;
  /** Incremental PnL divided by ALL settled primary triggers (`evPerTrigger(X) - evPerTrigger(A)`). */
  evPerTrigger: number | null;
  /** Average incremental PnL per settled incremental order (extra insight). */
  evPerOrder: number | null;
  /**
   * Incremental-share-weighted mean of `(markout_5s_mid - marginalCost)`,
   * where `marginalCost = (shadowTotalCost - baselineTotalCost) / extraShares`.
   */
  markout5s: number | null;
  markout5sCount: number;
  /**
   * Incremental-share-weighted mean of `(markout_15s_mid - marginalCost)`,
   * where `marginalCost = (shadowTotalCost - baselineTotalCost) / extraShares`.
   */
  markout15s: number | null;
  markout15sCount: number;
}

export interface SlippageShadowGroupSummary {
  id: SlippageGroupId;
  label: string;
  rule: string;
  triggerCount: number;
  resolvedTriggerCount: number;
  unsettledTriggerCount: number;
  filledCount: number;
  partialFillCount: number;
  totalFilledShares: number;
  /** Average IOC fill fraction across eligible triggers (`totalFilledShares / triggerCount`). */
  fillRate: number | null;
  /** Share-weighted average bare fill price across filled triggers. */
  avgFillPrice: number | null;
  /** Share-weighted average fee-inclusive fill cost (per-level fee) across filled triggers. */
  avgCostFill: number | null;
  /** Per-trigger EV over settled triggers (unfilled counts as 0; denominator = all settled triggers). */
  evPerTrigger: number | null;
  /** Total PnL over settled triggers (flat payout = flatPayoutPrimary). */
  totalPnl: number | null;
  incremental: SlippageIncrementalSummary;
}

export interface SlippageShadowReport {
  totalPrimaryTriggers: number;
  eligibleTriggerCount: number;
  resolvedTriggerCount: number;
  unsettledTriggerCount: number;
  excludedNoL2: number;
  flatPayoutPrimary: number;
  groups: SlippageShadowGroupSummary[];
}

function roundPrice6(p: number): number {
  return Math.round(p * 1e6) / 1e6;
}

/**
 * Exact piecewise inversion of Predict.fun fee-inclusive cost:
 *   cost(p) = p + f * min(p, 1 - p) <= maxTotalCost
 *
 * Piece 1 (p <= 0.5): cost(p) = (1 + f) * p       <= 0.5 * (1 + f)  =>  p = maxTotalCost / (1 + f)
 * Piece 2 (p >  0.5): cost(p) = (1 - f) * p + f   >  0.5 * (1 + f)  =>  p = (maxTotalCost - f) / (1 - f)
 *
 * Strictly capped at `absCap` (0.85) and floored at 0.
 */
export function invertFeeInclusiveCostToMaxAsk(
  maxTotalCost: number,
  feeRate = STRATEGY_SPEC_V2_1.trigger.defaultFeeRate,
  absCap = SLIPPAGE_SHADOW_ABS_PRICE_CAP,
): number {
  if (!Number.isFinite(maxTotalCost) || maxTotalCost <= 0) return 0;
  const f =
    Number.isFinite(feeRate) && feeRate >= 0 && feeRate < 1
      ? feeRate
      : STRATEGY_SPEC_V2_1.trigger.defaultFeeRate;
  const kinkCost = 0.5 * (1 + f);
  const rawMax =
    maxTotalCost <= kinkCost ? maxTotalCost / (1 + f) : (maxTotalCost - f) / (1 - f);
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 0;
  return Math.min(absCap, rawMax);
}

/**
 * Compute bare limit prices for all 4 offline slippage shadow groups.
 */
export function computeSlippageLimits(params: {
  t0Ask: number;
  pFinal: number;
  feeRate: number;
}): Record<SlippageGroupId, number> {
  const limitA = params.t0Ask;
  const limitB = invertFeeInclusiveCostToMaxAsk(
    params.pFinal - SLIPPAGE_SHADOW_KEEP_1PCT_RESERVE,
    params.feeRate,
    SLIPPAGE_SHADOW_ABS_PRICE_CAP,
  );
  const limitC = Math.min(limitB, roundPrice6(params.t0Ask + SLIPPAGE_SHADOW_MILD_STEP));
  const limitD = invertFeeInclusiveCostToMaxAsk(
    params.pFinal - SLIPPAGE_SHADOW_KEEP_15PCT_RESERVE,
    params.feeRate,
    SLIPPAGE_SHADOW_ABS_PRICE_CAP,
  );
  return {
    A_BASELINE: limitA,
    B_KEEP_1PCT: limitB,
    C_MILD_1C: limitC,
    D_KEEP_15PCT: limitD,
  };
}

/**
 * Replay pure Taker IOC execution for q = 1 share on the fill-time L2 ask book
 * with exact per-level taker fee `feeRate * min(p_i, 1 - p_i)`.
 */
export function replaySlippageIocQ1(
  asksAtFill: readonly OrderLevel[],
  limitPrice: number,
  feeRate = STRATEGY_SPEC_V2_1.trigger.defaultFeeRate,
): SlippageIocReplayResult {
  if (!Number.isFinite(limitPrice) || limitPrice <= 0 || asksAtFill.length === 0) {
    return {
      limitPrice: Math.max(0, Number.isFinite(limitPrice) ? limitPrice : 0),
      fillFraction: 0,
      filledShares: 0,
      vwapFill: null,
      costFill: null,
    };
  }

  const sorted: OrderLevel[] = [];
  for (let i = 0; i < asksAtFill.length; i++) {
    const lvl = asksAtFill[i]!;
    const p = lvl[0];
    const s = lvl[1];
    if (Number.isFinite(p) && Number.isFinite(s) && p > 0 && p < 1 && s > 0) {
      sorted.push([p, s]);
    }
  }
  sorted.sort((a, b) => a[0] - b[0]);

  const q = 1;
  let remaining = q;
  let notional = 0;
  let feeTotal = 0;
  let filled = 0;

  for (let i = 0; i < sorted.length && remaining > 1e-12; i++) {
    const [price, shares] = sorted[i]!;
    if (price > limitPrice + 1e-12) {
      break;
    }
    const take = Math.min(remaining, shares);
    notional += take * price;
    feeTotal += take * computeTakerFeePerShare(price, feeRate);
    filled += take;
    remaining -= take;
  }

  if (filled <= 1e-12) {
    return {
      limitPrice,
      fillFraction: 0,
      filledShares: 0,
      vwapFill: null,
      costFill: null,
    };
  }

  const vwapFill = notional / filled;
  const costFill = (notional + feeTotal) / filled;

  return {
    limitPrice,
    fillFraction: filled / q,
    filledShares: filled,
    vwapFill,
    costFill,
  };
}

/**
 * Offline read-only slippage shadow evaluation (strictly PRIMARY_500MS only).
 *
 * Strict invariants:
 * - Excludes any row with `asksAtFill === null` and counts it in `excludedNoL2` (NEVER falls back
 *   to top-of-book `t0Ask`, `fillAsk`, or `bumpAsk`).
 * - Exact q=1 IOC replay with per-level fee and partial fills.
 * - Settlement PnL matches primary flat payout rule (`flatPayoutPrimary`, default 0.5).
 * - Unsettled rows are counted in `triggerCount` / `unsettledTriggerCount` ONLY and NEVER enter
 *   `evPerTrigger` or `totalPnl`.
 * - Per-trigger EV counts unfilled settled rows as 0 in numerator and includes ALL settled
 *   eligible triggers in the denominator.
 * - Incremental subset strictly isolates triggers where baseline A had unfilled or partial fill
 *   and relaxed group filled strictly more (`fillFractionX - fillFractionA > 1e-9`).
 */
export interface SegmentedSlippageShadowReport {
  epochStartMs: number;
  clean: SlippageShadowReport;
  reference: SlippageShadowReport;
}

export function evaluateSlippageShadow(
  signals: readonly SlippageShadowInputSignal[],
  flatPayoutPrimary: number = STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault,
  filter?: TimestampRangeFilter,
): SlippageShadowReport {
  const primaryOnly = signals.filter(
    (s) => s.track === 'PRIMARY_500MS' && matchesTimestampRange(s.roundStartsAtMs ?? s.t0Ms, filter),
  );
  let excludedNoL2 = 0;
  const eligible: Array<SlippageShadowInputSignal & { asksAtFill: readonly OrderLevel[] }> = [];

  for (const s of primaryOnly) {
    if (s.asksAtFill === null) {
      excludedNoL2++;
      continue;
    }
    eligible.push({ ...s, asksAtFill: s.asksAtFill });
  }

  const resolvedEligible = eligible.filter((s) => s.resolved && s.outcome !== null);
  const resolvedTriggerCount = resolvedEligible.length;
  const unsettledTriggerCount = eligible.length - resolvedTriggerCount;

  interface Accumulator {
    filledCount: number;
    partialFillCount: number;
    totalFilledShares: number;
    weightedBareSum: number;
    weightedCostSum: number;
    settledPnlSum: number;
    incOrderCount: number;
    incResolvedOrderCount: number;
    incExtraShares: number;
    incSettledPnlSum: number;
    incM5WeightedSum: number;
    incM5WeightShares: number;
    incM5Count: number;
    incM15WeightedSum: number;
    incM15WeightShares: number;
    incM15Count: number;
  }

  const accByGroup = new Map<SlippageGroupId, Accumulator>();
  for (const meta of SLIPPAGE_SHADOW_GROUPS) {
    accByGroup.set(meta.id, {
      filledCount: 0,
      partialFillCount: 0,
      totalFilledShares: 0,
      weightedBareSum: 0,
      weightedCostSum: 0,
      settledPnlSum: 0,
      incOrderCount: 0,
      incResolvedOrderCount: 0,
      incExtraShares: 0,
      incSettledPnlSum: 0,
      incM5WeightedSum: 0,
      incM5WeightShares: 0,
      incM5Count: 0,
      incM15WeightedSum: 0,
      incM15WeightShares: 0,
      incM15Count: 0,
    });
  }

  for (const sig of eligible) {
    const limits = computeSlippageLimits({
      t0Ask: sig.t0Ask,
      pFinal: sig.pFinal,
      feeRate: sig.feeRate,
    });
    const isResolved = sig.resolved && sig.outcome !== null;
    const payoutY = isResolved
      ? computeSettlementPayout(sig.outcome!, sig.side, flatPayoutPrimary)
      : null;

    const replayA = replaySlippageIocQ1(sig.asksAtFill, limits.A_BASELINE, sig.feeRate);
    const totalCostA =
      replayA.filledShares > 1e-12 && replayA.costFill !== null
        ? replayA.filledShares * replayA.costFill
        : 0;
    const pnlA =
      payoutY !== null
        ? replayA.fillFraction > 0 && replayA.costFill !== null
          ? replayA.fillFraction * (payoutY - replayA.costFill)
          : 0
        : null;

    for (const meta of SLIPPAGE_SHADOW_GROUPS) {
      const acc = accByGroup.get(meta.id)!;
      const replay =
        meta.id === 'A_BASELINE'
          ? replayA
          : replaySlippageIocQ1(sig.asksAtFill, limits[meta.id], sig.feeRate);

      if (replay.filledShares > 1e-9 && replay.vwapFill !== null && replay.costFill !== null) {
        acc.filledCount++;
        if (replay.fillFraction < 1 - 1e-9) {
          acc.partialFillCount++;
        }
        acc.totalFilledShares += replay.filledShares;
        acc.weightedBareSum += replay.filledShares * replay.vwapFill;
        acc.weightedCostSum += replay.filledShares * replay.costFill;
      }

      const pnl =
        payoutY !== null
          ? replay.fillFraction > 0 && replay.costFill !== null
            ? replay.fillFraction * (payoutY - replay.costFill)
            : 0
          : null;

      if (pnl !== null) {
        acc.settledPnlSum += pnl;
      }

      // Incremental subset: baseline A was unfilled or partial AND relaxed group filled strictly more
      const extraShares = replay.filledShares - replayA.filledShares;
      if (meta.id !== 'A_BASELINE' && extraShares > 1e-9) {
        acc.incOrderCount++;
        acc.incExtraShares += extraShares;
        if (pnl !== null && pnlA !== null) {
          acc.incResolvedOrderCount++;
          acc.incSettledPnlSum += pnl - pnlA;
        }
        if (replay.costFill !== null) {
          const totalCostX = replay.filledShares * replay.costFill;
          const marginalCost = (totalCostX - totalCostA) / extraShares;
          if (sig.markout5sMid !== null) {
            acc.incM5WeightedSum += extraShares * (sig.markout5sMid - marginalCost);
            acc.incM5WeightShares += extraShares;
            acc.incM5Count++;
          }
          if (sig.markout15sMid !== null) {
            acc.incM15WeightedSum += extraShares * (sig.markout15sMid - marginalCost);
            acc.incM15WeightShares += extraShares;
            acc.incM15Count++;
          }
        }
      }
    }
  }

  const groups: SlippageShadowGroupSummary[] = SLIPPAGE_SHADOW_GROUPS.map((meta) => {
    const acc = accByGroup.get(meta.id)!;
    const triggerCount = eligible.length;
    const hasSettled = resolvedTriggerCount > 0;

    let incTotalPnl: number | null = null;
    let incEvPerTrigger: number | null = null;
    let incEvPerOrder: number | null = null;

    if (acc.incResolvedOrderCount > 0 && hasSettled) {
      incTotalPnl = acc.incSettledPnlSum;
      incEvPerTrigger = acc.incSettledPnlSum / resolvedTriggerCount;
      incEvPerOrder = acc.incSettledPnlSum / acc.incResolvedOrderCount;
    } else if (acc.incOrderCount === 0 && hasSettled) {
      incTotalPnl = 0;
      incEvPerTrigger = 0;
      incEvPerOrder = null;
    }

    return {
      id: meta.id,
      label: meta.label,
      rule: meta.rule,
      triggerCount,
      resolvedTriggerCount,
      unsettledTriggerCount,
      filledCount: acc.filledCount,
      partialFillCount: acc.partialFillCount,
      totalFilledShares: acc.totalFilledShares,
      fillRate: triggerCount > 0 ? acc.totalFilledShares / triggerCount : null,
      avgFillPrice:
        acc.totalFilledShares > 1e-12 ? acc.weightedBareSum / acc.totalFilledShares : null,
      avgCostFill:
        acc.totalFilledShares > 1e-12 ? acc.weightedCostSum / acc.totalFilledShares : null,
      evPerTrigger: hasSettled ? acc.settledPnlSum / resolvedTriggerCount : null,
      totalPnl: hasSettled ? acc.settledPnlSum : null,
      incremental: {
        orderCount: acc.incOrderCount,
        resolvedOrderCount: acc.incResolvedOrderCount,
        extraShares: acc.incExtraShares,
        totalPnl: incTotalPnl,
        evPerTrigger: incEvPerTrigger,
        evPerOrder: incEvPerOrder,
        markout5s:
          acc.incM5WeightShares > 1e-12 ? acc.incM5WeightedSum / acc.incM5WeightShares : null,
        markout5sCount: acc.incM5Count,
        markout15s:
          acc.incM15WeightShares > 1e-12 ? acc.incM15WeightedSum / acc.incM15WeightShares : null,
        markout15sCount: acc.incM15Count,
      },
    };
  });

  return {
    totalPrimaryTriggers: primaryOnly.length,
    eligibleTriggerCount: eligible.length,
    resolvedTriggerCount,
    unsettledTriggerCount,
    excludedNoL2,
    flatPayoutPrimary,
    groups,
  };
}

/**
 * Segment L2 slippage shadow strictly by epoch boundary:
 * - `clean`: `t0Ms >= epochStartMs`
 * - `reference`: `t0Ms < epochStartMs`
 */
export function evaluateSegmentedSlippageShadow(
  signals: readonly SlippageShadowInputSignal[],
  flatPayoutPrimary: number = STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault,
  epochStartMs: number = EPOCH_START_MS,
): SegmentedSlippageShadowReport {
  return {
    epochStartMs,
    clean: evaluateSlippageShadow(signals, flatPayoutPrimary, { minTsMs: epochStartMs }),
    reference: evaluateSlippageShadow(signals, flatPayoutPrimary, {
      maxTsMsExclusive: epochStartMs,
    }),
  };
}
