import {
  computeSettlementPayout,
  simulateIocFill,
  type OrderLevel,
  type RoundOutcome,
  type Side,
} from '../math/orderbook.ts';
import { mean } from '../math/stats.ts';

export interface SizingShadowInputTrade {
  signalId: string;
  side: Side;
  t0Ask: number;
  t0DepthUsd: number;
  feeRate: number;
  fillFractionQ1: number | null;
  vwapFillQ1: number | null;
  costFillQ1: number | null;
  /** Optional raw L2 ask levels at t0 + Δt (enables exact multi-level VWAP & IOC fill). */
  asksAtFill: readonly OrderLevel[] | null;
  outcome: RoundOutcome;
}

export interface SizingShadowRowResult {
  signalId: string;
  notionalUsd: number;
  targetShares: number;
  source: 'EXACT_L2' | 'TOP_BOOK_ESTIMATE';
  fillFraction: number | null;
  filledShares: number | null;
  vwapFill: number | null;
  costFill: number | null;
  redeemTriggered: boolean;
  pnlUsdGas0: number | null;
  pnlUsdGas005: number | null;
  evPerShareGas0: number | null;
  evPerShareGas005: number | null;
}

export interface SizingShadowSummary {
  notionalUsd: number;
  sampleSignals: number;
  exactL2Count: number;
  topBookEstimateCount: number;
  validBookCount: number;
  filledCount: number;
  avgFillFraction: number | null;
  avgVwapFill: number | null;
  totalPnlUsdGas0: number;
  totalPnlUsdGas005: number;
  evUsdPerFilledGas0: number | null;
  evUsdPerFilledGas005: number | null;
  evPerShareGas0: number | null;
  evPerShareGas005: number | null;
  roiPctGas0: number | null;
  roiPctGas005: number | null;
  redeemCount: number;
}

export const SHADOW_NOTIONAL_SIZES_USD = [25, 50] as const;
export const REDEEM_GAS_TIERS_USD = [0, 0.05] as const;

/**
 * Offline read-only sizing shadow ($25 / $50) + redeem gas sensitivity (0 / 0.05U).
 *
 * Rules strictly enforced:
 * - NEVER deducts gas from q=1 primary track (only computed in these $25/$50 shadow columns).
 * - Redeem gas (0.05U) is ONLY charged when Y > 0 (winning trade OR 50-50 flat payout).
 *   Losing trades (Y === 0) incur ZERO redeem gas.
 * - Uses exact L2 ask book at t0 + Δt when `asksAtFill` is present; otherwise falls back to
 *   a conservative top-of-book depth bound (never fabricates deeper levels) and tags `source`.
 */
export function evaluateSizingShadowTrade(
  trade: SizingShadowInputTrade,
  notionalUsd: number,
  flatPayoutPrimary: number,
): SizingShadowRowResult {
  const targetShares = trade.t0Ask > 0 ? notionalUsd / trade.t0Ask : 0;
  const y = computeSettlementPayout(trade.outcome, trade.side, flatPayoutPrimary);
  const redeemTriggered = y > 0;

  // Missing book at fill => NULL (consistent with P1-6)
  if (trade.fillFractionQ1 === null && trade.asksAtFill === null) {
    return {
      signalId: trade.signalId,
      notionalUsd,
      targetShares,
      source: 'TOP_BOOK_ESTIMATE',
      fillFraction: null,
      filledShares: null,
      vwapFill: null,
      costFill: null,
      redeemTriggered,
      pnlUsdGas0: null,
      pnlUsdGas005: null,
      evPerShareGas0: null,
      evPerShareGas005: null,
    };
  }

  let source: 'EXACT_L2' | 'TOP_BOOK_ESTIMATE';
  let fillFraction: number;
  let filledShares: number;
  let vwapFill: number | null;
  let costFill: number | null;

  if (trade.asksAtFill !== null) {
    source = 'EXACT_L2';
    const sim = simulateIocFill(trade.asksAtFill, trade.t0Ask, targetShares, trade.feeRate);
    fillFraction = sim.fillFraction;
    filledShares = sim.filledShares;
    vwapFill = sim.vwapFill;
    costFill = sim.costFill;
  } else {
    source = 'TOP_BOOK_ESTIMATE';
    if (
      trade.fillFractionQ1 === null ||
      trade.fillFractionQ1 <= 0 ||
      trade.vwapFillQ1 === null ||
      trade.costFillQ1 === null
    ) {
      fillFraction = 0;
      filledShares = 0;
      vwapFill = null;
      costFill = null;
    } else {
      // Conservative bound from top-of-book USD depth observed at t0
      const cappedNotional = Math.min(notionalUsd, Math.max(0, trade.t0DepthUsd));
      const estShares =
        trade.t0Ask > 0 ? Math.min(targetShares, cappedNotional / trade.t0Ask) : 0;
      filledShares = estShares * trade.fillFractionQ1;
      fillFraction = targetShares > 0 ? filledShares / targetShares : 0;
      vwapFill = trade.vwapFillQ1;
      costFill = trade.costFillQ1;
    }
  }

  if (filledShares <= 1e-12 || costFill === null) {
    return {
      signalId: trade.signalId,
      notionalUsd,
      targetShares,
      source,
      fillFraction: 0,
      filledShares: 0,
      vwapFill: null,
      costFill: null,
      redeemTriggered,
      pnlUsdGas0: 0,
      pnlUsdGas005: 0,
      evPerShareGas0: 0,
      evPerShareGas005: 0,
    };
  }

  const pnlGas0 = filledShares * (y - costFill);
  const gasCost = redeemTriggered ? REDEEM_GAS_TIERS_USD[1] : 0;
  const pnlGas005 = pnlGas0 - gasCost;

  return {
    signalId: trade.signalId,
    notionalUsd,
    targetShares,
    source,
    fillFraction,
    filledShares,
    vwapFill,
    costFill,
    redeemTriggered,
    pnlUsdGas0: pnlGas0,
    pnlUsdGas005: pnlGas005,
    evPerShareGas0: pnlGas0 / filledShares,
    evPerShareGas005: pnlGas005 / filledShares,
  };
}

export function summarizeSizingShadow(
  trades: readonly SizingShadowInputTrade[],
  notionalUsd: number,
  flatPayoutPrimary: number,
): SizingShadowSummary {
  const rows = trades.map((t) => evaluateSizingShadowTrade(t, notionalUsd, flatPayoutPrimary));
  const validRows = rows.filter((r) => r.fillFraction !== null);
  const filledRows = validRows.filter((r) => (r.filledShares ?? 0) > 0 && r.pnlUsdGas0 !== null);

  const exactL2Count = rows.filter((r) => r.source === 'EXACT_L2').length;
  const topBookEstimateCount = rows.length - exactL2Count;

  const totalPnlUsdGas0 = filledRows.reduce((acc, r) => acc + (r.pnlUsdGas0 ?? 0), 0);
  const totalPnlUsdGas005 = filledRows.reduce((acc, r) => acc + (r.pnlUsdGas005 ?? 0), 0);
  const totalCostDeployed = filledRows.reduce(
    (acc, r) => acc + (r.filledShares ?? 0) * (r.costFill ?? 0),
    0,
  );
  const redeemCount = filledRows.filter((r) => r.redeemTriggered).length;

  const vwaps = filledRows.map((r) => r.vwapFill).filter((v): v is number => v !== null);
  const evPerShare0 = filledRows
    .map((r) => r.evPerShareGas0)
    .filter((v): v is number => v !== null);
  const evPerShare005 = filledRows
    .map((r) => r.evPerShareGas005)
    .filter((v): v is number => v !== null);

  return {
    notionalUsd,
    sampleSignals: rows.length,
    exactL2Count,
    topBookEstimateCount,
    validBookCount: validRows.length,
    filledCount: filledRows.length,
    avgFillFraction:
      validRows.length > 0 ? mean(validRows.map((r) => r.fillFraction!)) : null,
    avgVwapFill: vwaps.length > 0 ? mean(vwaps) : null,
    totalPnlUsdGas0,
    totalPnlUsdGas005,
    evUsdPerFilledGas0: filledRows.length > 0 ? totalPnlUsdGas0 / filledRows.length : null,
    evUsdPerFilledGas005: filledRows.length > 0 ? totalPnlUsdGas005 / filledRows.length : null,
    evPerShareGas0: evPerShare0.length > 0 ? mean(evPerShare0) : null,
    evPerShareGas005: evPerShare005.length > 0 ? mean(evPerShare005) : null,
    roiPctGas0: totalCostDeployed > 0 ? totalPnlUsdGas0 / totalCostDeployed : null,
    roiPctGas005: totalCostDeployed > 0 ? totalPnlUsdGas005 / totalCostDeployed : null,
    redeemCount,
  };
}
