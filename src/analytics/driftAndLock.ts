import { mean, quantile } from '../math/stats.ts';
import type { ResolvedCalibrationRow } from '../storage/store.ts';
import { evaluateClusteredCalibration } from './calibration.ts';
import { fitBayesianMarketFusion } from './walkForward.ts';

export interface RoundVolInput {
  roundId: string;
  utcDay: string;
  s0: number;
  endPrice: number;
  meanSigmaEff: number;
}

export interface RollingDriftWindow {
  windowDays: number;
  daysCovered: number;
  roundCount: number;
  deltaLogLoss: number | null;
  deltaLogLossCiLow: number | null;
  deltaLogLossCiHigh: number | null;
  gamma: number | null;
  gammaSe: number | null;
  gammaProbGt010: number | null;
  /** Realized 5m squared return / (sigma_eff^2 * 5). Ideal = 1.0. */
  volCalibrationRatio: number | null;
  volRoundsCount: number;
}

export interface CapitalLockInterval {
  fillAtMs: number;
  releaseAtMs: number;
  capitalUsd: number;
  resolved: boolean;
}

export interface CapitalOccupancyStats {
  filledTrades: number;
  resolvedLockSamples: number;
  meanLockSec: number | null;
  p95LockSec: number | null;
  peakConcurrentPositions: number;
  peakConcurrentUsdQ1: number;
  peakConcurrentUsdAt25: number;
  peakConcurrentUsdAt50: number;
  /** Theoretical max daily capital turnover = 86400 / meanLockSec */
  theoreticalMaxDailyTurnover: number | null;
  /** Observed filled trades per elapsed day */
  observedDailyFills: number | null;
}

/**
 * Filter UTC day strings falling within the last `windowDays` calendar days
 * ending at `anchorUtcDay` (inclusive).
 */
export function isWithinTrailingUtcDays(
  utcDay: string,
  anchorUtcDay: string,
  windowDays: number,
): boolean {
  const aMs = Date.parse(`${anchorUtcDay}T00:00:00Z`);
  const dMs = Date.parse(`${utcDay}T00:00:00Z`);
  if (!Number.isFinite(aMs) || !Number.isFinite(dMs)) return false;
  const diffDays = (aMs - dMs) / 86_400_000;
  return diffDays >= 0 && diffDays < windowDays;
}

/**
 * Compute realized-to-predicted 5-minute variance ratio:
 *   ratio_r = (ln(endPrice / s0))^2 / (sigma_eff^2 * 5)
 * Ideal value = 1.0 (since sigma_eff is per-minute volatility).
 */
export function computeVolatilityCalibrationRatio(rounds: readonly RoundVolInput[]): {
  ratio: number | null;
  count: number;
} {
  const ratios: number[] = [];
  for (const r of rounds) {
    if (
      !Number.isFinite(r.s0) ||
      !Number.isFinite(r.endPrice) ||
      !Number.isFinite(r.meanSigmaEff) ||
      r.s0 <= 0 ||
      r.endPrice <= 0 ||
      r.meanSigmaEff <= 0
    ) {
      continue;
    }
    const ret5m = Math.log(r.endPrice / r.s0);
    const predVar5m = r.meanSigmaEff * r.meanSigmaEff * 5;
    if (predVar5m > 0) {
      ratios.push((ret5m * ret5m) / predVar5m);
    }
  }
  return {
    ratio: ratios.length > 0 ? mean(ratios) : null,
    count: ratios.length,
  };
}

/**
 * Compute 3-day / 7-day rolling drift metrics: ΔLL, γ, and volatility calibration ratio.
 */
export function computeRollingDriftWindow(params: {
  windowDays: number;
  anchorUtcDay: string | null;
  calRows: readonly ResolvedCalibrationRow[];
  volRounds: readonly RoundVolInput[];
  useFlat05Target: boolean;
  bootstrapReplicates?: number;
}): RollingDriftWindow {
  if (!params.anchorUtcDay) {
    return {
      windowDays: params.windowDays,
      daysCovered: 0,
      roundCount: 0,
      deltaLogLoss: null,
      deltaLogLossCiLow: null,
      deltaLogLossCiHigh: null,
      gamma: null,
      gammaSe: null,
      gammaProbGt010: null,
      volCalibrationRatio: null,
      volRoundsCount: 0,
    };
  }

  const winCal = params.calRows.filter((r) =>
    isWithinTrailingUtcDays(r.utcDay, params.anchorUtcDay!, params.windowDays),
  );
  const winVol = params.volRounds.filter((r) =>
    isWithinTrailingUtcDays(r.utcDay, params.anchorUtcDay!, params.windowDays),
  );
  const distinctDays = new Set<string>();
  for (const r of winCal) distinctDays.add(r.utcDay);
  for (const r of winVol) distinctDays.add(r.utcDay);

  const calEval = evaluateClusteredCalibration(winCal, {
    replicates: params.bootstrapReplicates ?? 300,
    seed: 20261213 + params.windowDays,
    useFlat05Target: params.useFlat05Target,
  });
  const gFit = fitBayesianMarketFusion(winCal);
  const volCal = computeVolatilityCalibrationRatio(winVol);

  return {
    windowDays: params.windowDays,
    daysCovered: distinctDays.size,
    roundCount: calEval.roundCount,
    deltaLogLoss: Number.isFinite(calEval.deltaLogLoss.estimate)
      ? calEval.deltaLogLoss.estimate
      : null,
    deltaLogLossCiLow: Number.isFinite(calEval.deltaLogLoss.ciLow)
      ? calEval.deltaLogLoss.ciLow
      : null,
    deltaLogLossCiHigh: Number.isFinite(calEval.deltaLogLoss.ciHigh)
      ? calEval.deltaLogLoss.ciHigh
      : null,
    gamma: gFit.trainRounds > 0 ? gFit.gammaHatUnconstrained : null,
    gammaSe: gFit.trainRounds > 0 ? gFit.gammaSe : null,
    gammaProbGt010: gFit.trainRounds > 0 ? gFit.gammaProbGt010 : null,
    volCalibrationRatio: volCal.ratio,
    volRoundsCount: volCal.count,
  };
}

/**
 * Compute capital occupancy statistics via exact sweep-line peak concurrency:
 * - Lock duration (resolvedAtMs - fillAtMs) mean & P95
 * - Peak concurrent positions & capital (q=1, $25, $50 notional)
 * - Theoretical max daily turnover = 86400 / meanLockSec
 */
export function computeCapitalOccupancy(
  intervals: readonly CapitalLockInterval[],
  elapsedDays: number,
): CapitalOccupancyStats {
  if (intervals.length === 0) {
    return {
      filledTrades: 0,
      resolvedLockSamples: 0,
      meanLockSec: null,
      p95LockSec: null,
      peakConcurrentPositions: 0,
      peakConcurrentUsdQ1: 0,
      peakConcurrentUsdAt25: 0,
      peakConcurrentUsdAt50: 0,
      theoreticalMaxDailyTurnover: null,
      observedDailyFills: null,
    };
  }

  const lockSecs: number[] = [];
  interface SweepEvent {
    ts: number;
    deltaPos: number;
    deltaUsd: number;
  }
  const events: SweepEvent[] = [];

  for (const iv of intervals) {
    if (!Number.isFinite(iv.fillAtMs) || !Number.isFinite(iv.releaseAtMs)) continue;
    const endMs = Math.max(iv.fillAtMs, iv.releaseAtMs);
    if (iv.resolved) {
      lockSecs.push((endMs - iv.fillAtMs) / 1000);
    }
    events.push({ ts: iv.fillAtMs, deltaPos: 1, deltaUsd: iv.capitalUsd });
    events.push({ ts: endMs, deltaPos: -1, deltaUsd: -iv.capitalUsd });
  }

  // Process release (-1) before new open (+1) on identical timestamps
  events.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.deltaPos - b.deltaPos));

  let curPos = 0;
  let curUsd = 0;
  let peakPos = 0;
  let peakUsd = 0;
  for (const ev of events) {
    curPos += ev.deltaPos;
    curUsd += ev.deltaUsd;
    if (curPos > peakPos) peakPos = curPos;
    if (curUsd > peakUsd) peakUsd = curUsd;
  }

  const meanLockSec = lockSecs.length > 0 ? mean(lockSecs) : null;
  const p95LockSec = lockSecs.length > 0 ? quantile(lockSecs, 0.95) : null;
  const theoreticalMaxDailyTurnover =
    meanLockSec !== null && meanLockSec > 0 ? 86400 / meanLockSec : null;
  const observedDailyFills = elapsedDays > 0 ? intervals.length / elapsedDays : null;

  return {
    filledTrades: intervals.length,
    resolvedLockSamples: lockSecs.length,
    meanLockSec,
    p95LockSec,
    peakConcurrentPositions: peakPos,
    peakConcurrentUsdQ1: Math.max(0, peakUsd),
    peakConcurrentUsdAt25: peakPos * 25,
    peakConcurrentUsdAt50: peakPos * 50,
    theoreticalMaxDailyTurnover,
    observedDailyFills,
  };
}
