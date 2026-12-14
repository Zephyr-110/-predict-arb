import {
  computeCleanElapsedDays,
  EPOCH_START_MS,
  type TimestampRangeFilter,
} from '../config/epoch.ts';
import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { evaluateMomentumFirewallActivation } from '../engine/trigger.ts';
import {
  createPriorFusionParams,
  TwoTierFlatRateEstimator,
  type FusionParams,
} from '../math/probability.ts';
import { clip, logistic, logit, normalCdf, quantile } from '../math/stats.ts';
import type {
  DailyParamsRecord,
  ResolvedCalibrationRow,
  StrategyStore,
} from '../storage/store.ts';

export interface GammaFitResult {
  alphaHat: number;
  gammaHatUnconstrained: number;
  gammaFrozen: number;
  alphaSe: number;
  gammaSeLaplace: number;
  gammaSeCluster: number;
  gammaSe: number;
  /** Posterior P(gamma > 0.10) under conservative max(Laplace, Cluster) SE */
  gammaProbGt010: number;
  trainRounds: number;
  trainSnapshots: number;
  converged: boolean;
}

/**
 * P2-2: Unified per-snapshot weight shared by BOTH Bayesian (alpha, gamma) fusion
 * AND two-tier Beta(0.5, 99.5) flat-rate updates.
 * Each of the 5 standard snapshots gets weight 1/5 (=0.2); incomplete rounds never
 * overweight individual snapshots (>0.2) and over-captured rounds never exceed round weight 1.0.
 */
export function computeRoundSnapshotWeight(roundSnapshotCount: number): number {
  const n = Math.max(1, roundSnapshotCount);
  return Math.min(STRATEGY_SPEC_V2_1.round.calibrationSnapshotWeight, 1 / n);
}

/**
 * Fit Bayesian logistic fusion parameters (alpha, gamma) via Newton-Raphson MAP:
 *   q_UP = logistic(alpha + logit(m_U*) + gamma * (logit(p_cont_UP) - logit(m_U*)))
 *   Priors: alpha ~ N(0, 0.10^2), gamma ~ N(0.30, 0.50^2) (weakly informative around prior mean 0.30)
 *   Weight: computeRoundSnapshotWeight(roundSnapshots) (1/5 for standard 5-snapshot rounds)
 *
 * Computes both Laplace inverse-Hessian SE and round-clustered sandwich SE so within-round
 * correlation across the 5 snapshots never inflates posterior confidence on gamma.
 */
export function fitBayesianMarketFusion(
  rows: readonly ResolvedCalibrationRow[],
): GammaFitResult {
  const pCfg = STRATEGY_SPEC_V2_1.probability;
  const eps = pCfg.logitClampEps;
  const muA = pCfg.alphaPriorMean;
  const precA = 1 / (pCfg.alphaPriorStd * pCfg.alphaPriorStd);
  const muG = pCfg.gammaPriorMean;
  const precG = 1 / (pCfg.gammaPriorStd * pCfg.gammaPriorStd);

  const directional = rows.filter((r) => r.outcome === 'UP' || r.outcome === 'DOWN');
  const byRound = new Map<string, ResolvedCalibrationRow[]>();
  for (const r of directional) {
    let arr = byRound.get(r.roundId);
    if (!arr) {
      arr = [];
      byRound.set(r.roundId, arr);
    }
    arr.push(r);
  }

  if (byRound.size === 0) {
    const priorSe = pCfg.gammaPriorStd;
    const probGt010 = 1 - normalCdf((0.1 - muG) / priorSe);
    return {
      alphaHat: muA,
      gammaHatUnconstrained: muG,
      gammaFrozen: clip(muG, pCfg.gammaMin, pCfg.gammaMax),
      alphaSe: pCfg.alphaPriorStd,
      gammaSeLaplace: priorSe,
      gammaSeCluster: priorSe,
      gammaSe: priorSe,
      gammaProbGt010: probGt010,
      trainRounds: 0,
      trainSnapshots: 0,
      converged: true,
    };
  }

  interface Sample {
    roundId: string;
    x0: number;
    d: number;
    y: number;
    w: number;
  }

  const samples: Sample[] = [];
  for (const [roundId, list] of byRound.entries()) {
    const w = computeRoundSnapshotWeight(list.length);
    for (const r of list) {
      const lm = logit(r.mUStar, eps);
      const lp = logit(r.pContUp, eps);
      samples.push({
        roundId,
        x0: lm,
        d: lp - lm,
        y: r.outcome === 'UP' ? 1 : 0,
        w,
      });
    }
  }

  const logPosterior = (a: number, g: number): number => {
    let lp = -0.5 * precA * (a - muA) * (a - muA) - 0.5 * precG * (g - muG) * (g - muG);
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]!;
      const eta = a + s.x0 + g * s.d;
      const log1pExp = eta > 0 ? eta + Math.log1p(Math.exp(-eta)) : Math.log1p(Math.exp(eta));
      lp += s.w * (s.y * eta - log1pExp);
    }
    return lp;
  };

  let a = muA;
  let g = muG;
  let converged = false;
  let hAA = precA;
  let hAG = 0;
  let hGG = precG;

  for (let iter = 0; iter < 50; iter++) {
    let gradA = -precA * (a - muA);
    let gradG = -precG * (g - muG);
    hAA = precA;
    hAG = 0;
    hGG = precG;

    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]!;
      const q = logistic(a + s.x0 + g * s.d);
      const resid = s.y - q;
      const v = s.w * q * (1 - q);
      gradA += s.w * resid;
      gradG += s.w * resid * s.d;
      hAA += v;
      hAG += v * s.d;
      hGG += v * s.d * s.d;
    }

    const det = hAA * hGG - hAG * hAG;
    if (det <= 1e-18) break;

    const stepA = (hGG * gradA - hAG * gradG) / det;
    const stepG = (-hAG * gradA + hAA * gradG) / det;

    const currentObj = logPosterior(a, g);
    let scale = 1.0;
    while (scale > 1e-6) {
      const na = a + scale * stepA;
      const ng = g + scale * stepG;
      if (logPosterior(na, ng) >= currentObj - 1e-12) {
        a = na;
        g = ng;
        break;
      }
      scale *= 0.5;
    }

    if (Math.hypot(scale * stepA, scale * stepG) < 1e-10) {
      converged = true;
      break;
    }
  }

  hAA = precA;
  hAG = 0;
  hGG = precG;
  const roundScores = new Map<string, [number, number]>();

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const q = logistic(a + s.x0 + g * s.d);
    const resid = s.y - q;
    const v = s.w * q * (1 - q);
    hAA += v;
    hAG += v * s.d;
    hGG += v * s.d * s.d;

    let sc = roundScores.get(s.roundId);
    if (!sc) {
      sc = [0, 0];
      roundScores.set(s.roundId, sc);
    }
    sc[0] += s.w * resid;
    sc[1] += s.w * resid * s.d;
  }

  const det = Math.max(hAA * hGG - hAG * hAG, 1e-18);
  const invAA = hGG / det;
  const invAG = -hAG / det;
  const invGG = hAA / det;

  const alphaSe = Math.sqrt(Math.max(invAA, 1e-12));
  const gammaSeLaplace = Math.sqrt(Math.max(invGG, 1e-12));

  let mAA = precA;
  let mAG = 0;
  let mGG = precG;
  for (const [uA, uG] of roundScores.values()) {
    mAA += uA * uA;
    mAG += uA * uG;
    mGG += uG * uG;
  }
  const gammaVarCluster =
    invAG * invAG * mAA + 2 * invAG * invGG * mAG + invGG * invGG * mGG;
  const gammaSeCluster = Math.sqrt(Math.max(gammaVarCluster, 1e-12));

  const gammaSe = Math.max(gammaSeLaplace, gammaSeCluster);
  const gammaProbGt010 =
    1 - normalCdf((STRATEGY_SPEC_V2_1.decisionGates.kill.gammaThreshold - g) / gammaSe);

  return {
    alphaHat: a,
    gammaHatUnconstrained: g,
    gammaFrozen: clip(g, pCfg.gammaMin, pCfg.gammaMax),
    alphaSe,
    gammaSeLaplace,
    gammaSeCluster,
    gammaSe,
    gammaProbGt010,
    trainRounds: byRound.size,
    trainSnapshots: samples.length,
    converged,
  };
}

/**
 * Daily walk-forward parameter freeze for `targetUtcDay`.
 * Uses STRICTLY clean post-epoch (`starts_at_ms >= epochStartMs`) data and prior clean daily params
 * with `utc_day < targetUtcDay` (zero lookahead AND zero pre-epoch contamination).
 * If clean samples are empty or insufficient, falls back cleanly to pre-registered prior defaults.
 */
export function runDailyWalkForwardFreeze(
  store: StrategyStore,
  targetUtcDay: string,
  frozenAtMs: number,
  options?: { epochStartMs?: number; minRoundsPerValidDay?: number },
): {
  record: DailyParamsRecord;
  fusion: FusionParams;
  fit: GammaFitResult;
} {
  const epochStartMs = options?.epochStartMs ?? EPOCH_START_MS;
  const cleanFilter: TimestampRangeFilter = { minTsMs: epochStartMs };

  const priorCalRows = store.getResolvedCalibrationRows(targetUtcDay, cleanFilter);
  const fit = fitBayesianMarketFusion(priorCalRows);

  // Two-tier Beta(0.5, 99.5) empirical flat rate update with UNIFIED round snapshot weighting
  const flatEst = new TwoTierFlatRateEstimator(createPriorFusionParams().flatState);
  const calByRound = new Map<string, ResolvedCalibrationRow[]>();
  for (const row of priorCalRows) {
    let arr = calByRound.get(row.roundId);
    if (!arr) {
      arr = [];
      calByRound.set(row.roundId, arr);
    }
    arr.push(row);
  }
  for (const list of calByRound.values()) {
    const w = computeRoundSnapshotWeight(list.length);
    for (const row of list) {
      flatEst.update(row.flatTier, row.outcome === 'FLAT', w);
    }
  }
  const flatState = flatEst.cloneState();

  // P2-2 + P0: Strictly query prior CLEAN-epoch daily_params (`utc_day < targetUtcDay` & `epoch_start_ms >= epochStartMs`)
  const priorParams = store.getLatestDailyParams(targetUtcDay, cleanFilter);
  const targetDayStartMs = Date.parse(`${targetUtcDay}T00:00:00.000Z`);
  const elapsedEvalNowMs = Number.isFinite(targetDayStartMs)
    ? Math.min(frozenAtMs, targetDayStartMs)
    : frozenAtMs;
  const priorCleanRoundStartsAtMs = store.getRoundStartsAtMs({
    minTsMs: epochStartMs,
    maxTsMsExclusive: elapsedEvalNowMs,
  });
  const { elapsedDays: cleanElapsedDays } = computeCleanElapsedDays(priorCleanRoundStartsAtMs, {
    nowMs: elapsedEvalNowMs,
    epochStartMs,
    minRoundsPerValidDay: options?.minRoundsPerValidDay,
  });
  let syncGateMs: number = STRATEGY_SPEC_V2_1.trigger.syncGateHardCapMs;
  let syncGateFrozen = false;

  if (priorParams?.syncGateFrozen) {
    syncGateMs = priorParams.syncGateMs;
    syncGateFrozen = true;
  } else if (cleanElapsedDays >= STRATEGY_SPEC_V2_1.trigger.syncGateMeasureDays) {
    const lagSamples = store.getSyncLagSamples(targetUtcDay, cleanFilter);
    if (lagSamples.length >= 50) {
      const p95 = quantile(lagSamples, 0.95);
      syncGateMs = Math.min(
        STRATEGY_SPEC_V2_1.trigger.syncGateHardCapMs,
        Math.max(250, Math.ceil(p95 * 1.25)),
      );
      syncGateFrozen = true;
    }
  }

  const priorPrimaryTrades = store.getResolvedTrades('PRIMARY_500MS', targetUtcDay, cleanFilter);
  const momentumStats = evaluateMomentumFirewallActivation(priorPrimaryTrades);
  const momentumFirewallEnabled =
    Boolean(priorParams?.momentumFirewallEnabled) || momentumStats.shouldEnable;

  const fusion: FusionParams = {
    alpha: fit.alphaHat,
    gamma: fit.gammaFrozen,
    flatState,
  };

  const record: DailyParamsRecord = {
    utcDay: targetUtcDay,
    frozenAtMs,
    alpha: fusion.alpha,
    gamma: fusion.gamma,
    gammaSe: fit.gammaSe,
    gammaProbGt010: fit.gammaProbGt010,
    flatNearAlpha: flatState.near.alpha,
    flatNearBeta: flatState.near.beta,
    flatFarAlpha: flatState.far.alpha,
    flatFarBeta: flatState.far.beta,
    syncGateMs,
    syncGateFrozen,
    momentumFirewallEnabled,
    momentumTaggedN: momentumStats.taggedCount,
    momentumDiffUsd: momentumStats.diffUsd,
    trainRounds: fit.trainRounds,
    epochStartMs,
  };

  store.saveDailyParams(record);
  return { record, fusion, fit };
}

/**
 * Startup daily-params loader: if `targetUtcDay` already has a valid clean-segment `daily_params`
 * row (`epoch_start_ms >= epochStartMs` and `frozen_at_ms >= epochStartMs`), load and return it
 * WITHOUT recomputing or overwriting. Otherwise run `runDailyWalkForwardFreeze` to create today's row.
 */
export function loadOrFreezeDailyParams(
  store: StrategyStore,
  targetUtcDay: string,
  nowMs: number,
  options?: { epochStartMs?: number; minRoundsPerValidDay?: number },
): {
  record: DailyParamsRecord;
  fusion: FusionParams;
  loadedExisting: boolean;
} {
  const epochStartMs = options?.epochStartMs ?? EPOCH_START_MS;
  const existing = store.getDailyParamsForDay(targetUtcDay, { minTsMs: epochStartMs });
  if (existing) {
    const { fusion, ...record } = existing;
    return { record, fusion, loadedExisting: true };
  }
  const frozen = runDailyWalkForwardFreeze(store, targetUtcDay, nowMs, options);
  return { record: frozen.record, fusion: frozen.fusion, loadedExisting: false };
}
