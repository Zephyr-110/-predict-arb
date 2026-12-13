import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { brierScore, createRng, logLoss, mean, quantile } from '../math/stats.ts';
import type { ResolvedCalibrationRow } from '../storage/store.ts';

export interface BootstrapInterval {
  estimate: number;
  ciLow: number;
  ciHigh: number;
  probNegative: number;
  probPositive: number;
}

export interface CalibrationTauBreakdown {
  targetTauSec: number;
  snapshotCount: number;
  modelLogLoss: number;
  marketLogLoss: number;
  deltaLogLoss: number;
  modelBrier: number;
  marketBrier: number;
  deltaBrier: number;
}

export interface CalibrationReport {
  roundCount: number;
  snapshotCount: number;
  bootstrapReplicates: number;
  modelLogLoss: number;
  marketLogLoss: number;
  deltaLogLoss: BootstrapInterval;
  modelBrier: number;
  marketBrier: number;
  deltaBrier: BootstrapInterval;
  byTau: CalibrationTauBreakdown[];
}

interface RoundClusterMetric {
  roundId: string;
  modelLL: number;
  marketLL: number;
  modelBrier: number;
  marketBrier: number;
}

/**
 * Round-clustered bootstrap evaluation of LogLoss & Brier Score vs Market Baseline (m_U*).
 *
 * Resamples whole rounds with replacement so all 5 snapshots {240, 180, 120, 60, 30}s
 * within a round move together as one cluster.
 * Negative deltaLogLoss / deltaBrier means the model outperforms the market baseline.
 */
export function evaluateClusteredCalibration(
  rows: readonly ResolvedCalibrationRow[],
  options?: {
    replicates?: number;
    seed?: number;
    useFlat05Target?: boolean;
  },
): CalibrationReport {
  const replicates = options?.replicates ?? STRATEGY_SPEC_V2_1.decisionGates.bootstrapReplicates;
  const seed = options?.seed ?? STRATEGY_SPEC_V2_1.decisionGates.bootstrapSeed;
  const eps = STRATEGY_SPEC_V2_1.probability.logitClampEps;
  const useFlat05 = options?.useFlat05Target ?? false;

  const byRound = new Map<string, ResolvedCalibrationRow[]>();
  for (const r of rows) {
    let arr = byRound.get(r.roundId);
    if (!arr) {
      arr = [];
      byRound.set(r.roundId, arr);
    }
    arr.push(r);
  }

  const clusters: RoundClusterMetric[] = [];
  for (const [roundId, list] of byRound.entries()) {
    let mLL = 0;
    let bLL = 0;
    let mBr = 0;
    let bBr = 0;
    for (const r of list) {
      const y = useFlat05 ? r.yUpFlat05 : r.yUp;
      const pModel = useFlat05 ? (1 - r.pFlatHat) * r.qUp + 0.5 * r.pFlatHat : r.pFinalUp;
      const pMarket = r.mUStar;
      mLL += logLoss(y, pModel, eps);
      bLL += logLoss(y, pMarket, eps);
      mBr += brierScore(y, pModel);
      bBr += brierScore(y, pMarket);
    }
    const n = list.length;
    clusters.push({
      roundId,
      modelLL: mLL / n,
      marketLL: bLL / n,
      modelBrier: mBr / n,
      marketBrier: bBr / n,
    });
  }

  // Per-tau breakdown
  const byTau: CalibrationTauBreakdown[] = [];
  for (const tau of STRATEGY_SPEC_V2_1.round.calibrationTargetTauSec) {
    const sub = rows.filter((r) => r.targetTauSec === tau);
    if (sub.length === 0) continue;
    const mLL = mean(
      sub.map((r) => {
        const y = useFlat05 ? r.yUpFlat05 : r.yUp;
        const pModel = useFlat05 ? (1 - r.pFlatHat) * r.qUp + 0.5 * r.pFlatHat : r.pFinalUp;
        return logLoss(y, pModel, eps);
      }),
    );
    const bLL = mean(sub.map((r) => logLoss(useFlat05 ? r.yUpFlat05 : r.yUp, r.mUStar, eps)));
    const mBr = mean(
      sub.map((r) => {
        const y = useFlat05 ? r.yUpFlat05 : r.yUp;
        const pModel = useFlat05 ? (1 - r.pFlatHat) * r.qUp + 0.5 * r.pFlatHat : r.pFinalUp;
        return brierScore(y, pModel);
      }),
    );
    const bBr = mean(sub.map((r) => brierScore(useFlat05 ? r.yUpFlat05 : r.yUp, r.mUStar)));
    byTau.push({
      targetTauSec: tau,
      snapshotCount: sub.length,
      modelLogLoss: mLL,
      marketLogLoss: bLL,
      deltaLogLoss: mLL - bLL,
      modelBrier: mBr,
      marketBrier: bBr,
      deltaBrier: mBr - bBr,
    });
  }

  if (clusters.length === 0) {
    const empty: BootstrapInterval = {
      estimate: Number.NaN,
      ciLow: Number.NaN,
      ciHigh: Number.NaN,
      probNegative: Number.NaN,
      probPositive: Number.NaN,
    };
    return {
      roundCount: 0,
      snapshotCount: 0,
      bootstrapReplicates: replicates,
      modelLogLoss: Number.NaN,
      marketLogLoss: Number.NaN,
      deltaLogLoss: empty,
      modelBrier: Number.NaN,
      marketBrier: Number.NaN,
      deltaBrier: empty,
      byTau,
    };
  }

  const modelLogLoss = mean(clusters.map((c) => c.modelLL));
  const marketLogLoss = mean(clusters.map((c) => c.marketLL));
  const modelBrier = mean(clusters.map((c) => c.modelBrier));
  const marketBrier = mean(clusters.map((c) => c.marketBrier));

  const deltaLLPoint = modelLogLoss - marketLogLoss;
  const deltaBrierPoint = modelBrier - marketBrier;

  const rng = createRng(seed);
  const bootDeltaLL: number[] = new Array(replicates);
  const bootDeltaBrier: number[] = new Array(replicates);
  const n = clusters.length;

  let llNegCount = 0;
  let llPosCount = 0;
  let brNegCount = 0;
  let brPosCount = 0;

  for (let b = 0; b < replicates; b++) {
    let sumDLL = 0;
    let sumDBr = 0;
    for (let i = 0; i < n; i++) {
      const c = clusters[rng.nextInt(n)]!;
      sumDLL += c.modelLL - c.marketLL;
      sumDBr += c.modelBrier - c.marketBrier;
    }
    const dLL = sumDLL / n;
    const dBr = sumDBr / n;
    bootDeltaLL[b] = dLL;
    bootDeltaBrier[b] = dBr;
    if (dLL < 0) llNegCount++;
    if (dLL > 0) llPosCount++;
    if (dBr < 0) brNegCount++;
    if (dBr > 0) brPosCount++;
  }

  return {
    roundCount: clusters.length,
    snapshotCount: rows.length,
    bootstrapReplicates: replicates,
    modelLogLoss,
    marketLogLoss,
    deltaLogLoss: {
      estimate: deltaLLPoint,
      ciLow: quantile(bootDeltaLL, 0.025),
      ciHigh: quantile(bootDeltaLL, 0.975),
      probNegative: llNegCount / replicates,
      probPositive: llPosCount / replicates,
    },
    modelBrier,
    marketBrier,
    deltaBrier: {
      estimate: deltaBrierPoint,
      ciLow: quantile(bootDeltaBrier, 0.025),
      ciHigh: quantile(bootDeltaBrier, 0.975),
      probNegative: brNegCount / replicates,
      probPositive: brPosCount / replicates,
    },
    byTau,
  };
}

/**
 * Generic bootstrap confidence interval for a vector of scalar per-round/per-trade values.
 */
export function bootstrapMean(
  values: readonly number[],
  replicates = STRATEGY_SPEC_V2_1.decisionGates.bootstrapReplicates,
  seed = STRATEGY_SPEC_V2_1.decisionGates.bootstrapSeed + 17,
): BootstrapInterval {
  if (values.length === 0) {
    return {
      estimate: Number.NaN,
      ciLow: Number.NaN,
      ciHigh: Number.NaN,
      probNegative: Number.NaN,
      probPositive: Number.NaN,
    };
  }
  const est = mean(values);
  const rng = createRng(seed);
  const samples: number[] = new Array(replicates);
  const n = values.length;
  let pos = 0;
  let neg = 0;

  for (let b = 0; b < replicates; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += values[rng.nextInt(n)]!;
    }
    const m = s / n;
    samples[b] = m;
    if (m > 0) pos++;
    if (m < 0) neg++;
  }

  return {
    estimate: est,
    ciLow: quantile(samples, 0.025),
    ciHigh: quantile(samples, 0.975),
    probNegative: neg / replicates,
    probPositive: pos / replicates,
  };
}
