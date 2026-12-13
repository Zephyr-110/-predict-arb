import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { clip, logistic, logit, normalCdf } from './stats.ts';

export type FlatTier = 'NEAR' | 'FAR';

export interface BetaState {
  alpha: number;
  beta: number;
}

export interface TwoTierFlatState {
  near: BetaState;
  far: BetaState;
}

/**
 * Empirical flat-outcome probability with Beta(0.5, 99.5) prior (mean 0.005)
 * and two-tier updating (NEAR: |z| <= 0.5 vs FAR: |z| > 0.5).
 */
export class TwoTierFlatRateEstimator {
  private readonly zThreshold = STRATEGY_SPEC_V2_1.probability.flatTierZThreshold;
  private state: TwoTierFlatState;

  constructor(initial?: TwoTierFlatState) {
    const a0 = STRATEGY_SPEC_V2_1.probability.flatPriorAlpha;
    const b0 = STRATEGY_SPEC_V2_1.probability.flatPriorBeta;
    this.state = initial
      ? {
          near: { ...initial.near },
          far: { ...initial.far },
        }
      : {
          near: { alpha: a0, beta: b0 },
          far: { alpha: a0, beta: b0 },
        };
  }

  public classifyTier(absZ: number): FlatTier {
    return absZ <= this.zThreshold ? 'NEAR' : 'FAR';
  }

  public getRateForTier(tier: FlatTier): number {
    const b = tier === 'NEAR' ? this.state.near : this.state.far;
    return b.alpha / (b.alpha + b.beta);
  }

  public getRate(absZ: number): { tier: FlatTier; pFlat: number } {
    const tier = this.classifyTier(absZ);
    return { tier, pFlat: this.getRateForTier(tier) };
  }

  public update(tier: FlatTier, isFlat: boolean, weight = 1): void {
    const target = tier === 'NEAR' ? this.state.near : this.state.far;
    if (isFlat) {
      target.alpha += weight;
    } else {
      target.beta += weight;
    }
  }

  public cloneState(): TwoTierFlatState {
    return {
      near: { ...this.state.near },
      far: { ...this.state.far },
    };
  }
}

export interface FusionParams {
  alpha: number;
  gamma: number;
  flatState: TwoTierFlatState;
}

export function createPriorFusionParams(): FusionParams {
  const p = STRATEGY_SPEC_V2_1.probability;
  return {
    alpha: p.alphaPriorMean,
    gamma: p.gammaPriorMean,
    flatState: {
      near: { alpha: p.flatPriorAlpha, beta: p.flatPriorBeta },
      far: { alpha: p.flatPriorAlpha, beta: p.flatPriorBeta },
    },
  };
}

export interface ProbabilityOutput {
  zScoreCenter: number;
  flatTier: FlatTier;
  pFlatHat: number;
  pContUp: number;
  pContDn: number;
  pRawUp: number;
  pRawDn: number;
  mUStar: number;
  mDStar: number;
  deltaLogitUp: number;
  qUp: number;
  qDn: number;
  pFinalUp: number;
  pFinalDn: number;
  pFinalUpFlat05: number;
  pFinalDnFlat05: number;
}

/**
 * 3-point Gauss-Hermite volatility mixture with zero drift:
 *   z_i in {-sqrt(3), 0, +sqrt(3)}, w_i in {1/6, 2/3, 1/6}
 *   sigma_i = sigma_eff * exp(s_sigma * z_i)
 *   p_cont_UP = sum_i w_i * Phi(ln(S_t / S_0) / (sigma_i * sqrt(tau_min)))
 */
export function computeGaussHermiteUpProb(
  st: number,
  s0: number,
  sigmaEff: number,
  sSigma: number,
  remainingSec: number,
): { pContUp: number; zScoreCenter: number } {
  const eps = STRATEGY_SPEC_V2_1.probability.logitClampEps;
  const logMoneyness = Math.log(st / s0);

  if (remainingSec <= 0) {
    const p = logMoneyness > 0 ? 1 - eps : logMoneyness < 0 ? eps : 0.5;
    return { pContUp: p, zScoreCenter: logMoneyness === 0 ? 0 : Math.sign(logMoneyness) * 1e6 };
  }

  const sqrtTauMin = Math.sqrt(remainingSec / 60);
  const zScoreCenter = logMoneyness / (sigmaEff * sqrtTauMin);
  const nodes = STRATEGY_SPEC_V2_1.probability.ghNodes;
  const weights = STRATEGY_SPEC_V2_1.probability.ghWeights;

  let prob = 0;
  for (let i = 0; i < nodes.length; i++) {
    const sigmaI = sigmaEff * Math.exp(sSigma * nodes[i]!);
    const zI = logMoneyness / (sigmaI * sqrtTauMin);
    prob += weights[i]! * normalCdf(zI);
  }

  return {
    pContUp: clip(prob, eps, 1 - eps),
    zScoreCenter,
  };
}

/**
 * Orderbook de-vigging: m_U* = 0.5 + (m_U - m_D) / 2
 */
export function devigMidpoints(mU: number, mD: number): { mUStar: number; mDStar: number } {
  const eps = STRATEGY_SPEC_V2_1.probability.logitClampEps;
  const mUStar = clip(0.5 + (mU - mD) / 2, eps, 1 - eps);
  return { mUStar, mDStar: 1 - mUStar };
}

/**
 * Full v2.1 probability pipeline:
 * 1) 3-point GH volatility mixture (drift=0)
 * 2) Two-tier Beta(0.5, 99.5) empirical flat rate
 * 3) Market de-vigging m_U* = 0.5 + (m_U - m_D) / 2
 * 4) Logit-space market fusion: q_UP = logistic(alpha + logit(m_U*) + gamma * (logit(p_raw) - logit(m_U*)))
 * 5) Flat payout adjustment (locked v2.1 Y_flat=0, plus shadow Y_flat=0.5)
 */
export function computeFullProbabilities(params: {
  st: number;
  s0: number;
  sigmaEff: number;
  sSigma: number;
  remainingSec: number;
  mU: number;
  mD: number;
  fusion: FusionParams;
  flatPayoutPrimary?: number;
}): ProbabilityOutput {
  const eps = STRATEGY_SPEC_V2_1.probability.logitClampEps;
  const flatPayoutPrimary =
    params.flatPayoutPrimary ?? STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault;

  const { pContUp, zScoreCenter } = computeGaussHermiteUpProb(
    params.st,
    params.s0,
    params.sigmaEff,
    params.sSigma,
    params.remainingSec,
  );
  const pContDn = 1 - pContUp;

  const flatEstimator = new TwoTierFlatRateEstimator(params.fusion.flatState);
  const { tier: flatTier, pFlat: pFlatHat } = flatEstimator.getRate(Math.abs(zScoreCenter));

  const pRawUp = (1 - pFlatHat) * pContUp;
  const pRawDn = (1 - pFlatHat) * pContDn;

  const { mUStar, mDStar } = devigMidpoints(params.mU, params.mD);

  // Directional logit fusion preserves exact UP/DOWN symmetry before applying flat haircut
  const logitMarket = logit(mUStar, eps);
  const logitModel = logit(pContUp, eps);
  const deltaLogitUp = logitModel - logitMarket;

  const qUp = clip(
    logistic(params.fusion.alpha + logitMarket + params.fusion.gamma * deltaLogitUp),
    eps,
    1 - eps,
  );
  const qDn = 1 - qUp;

  const pFinalUp = (1 - pFlatHat) * qUp + flatPayoutPrimary * pFlatHat;
  const pFinalDn = (1 - pFlatHat) * qDn + flatPayoutPrimary * pFlatHat;

  const pFinalUpFlat05 = (1 - pFlatHat) * qUp + 0.5 * pFlatHat;
  const pFinalDnFlat05 = (1 - pFlatHat) * qDn + 0.5 * pFlatHat;

  return {
    zScoreCenter,
    flatTier,
    pFlatHat,
    pContUp,
    pContDn,
    pRawUp,
    pRawDn,
    mUStar,
    mDStar,
    deltaLogitUp,
    qUp,
    qDn,
    pFinalUp,
    pFinalDn,
    pFinalUpFlat05,
    pFinalDnFlat05,
  };
}
