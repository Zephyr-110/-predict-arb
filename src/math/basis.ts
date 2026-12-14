import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';

export interface BasisState {
  initialized: boolean;
  updateCount: number;
  basisEwma: number;
  lastBasisObs: number;
  lastBasisInnovation: number;
  lastOraclePrice: number | null;
  lastOracleTsMs: number | null;
  basisDevBps: number;
  basisInnovationBps: number;
}

export interface BasisBreakerStatus {
  basisDeviationTripped: boolean;
  perpSpotTripped: boolean;
  anyTripped: boolean;
  basisDevBps: number;
  basisInnovationBps: number;
  perpSpotSpreadBps: number | null;
}

export interface BasisCheckpointState {
  basisEwma: number;
  lastBasisObs: number;
  lastBasisInnovation: number;
  lastOraclePrice: number | null;
  lastOracleTsMs: number | null;
  updateCount: number;
}

/**
 * Oracle-to-Binance-Spot Basis EWMA & Circuit Breakers (Strategy v2.1).
 *
 * Rules enforced:
 * - S_t = P_spot(t) * exp(basis_ewma)
 * - Half-life = 60s, updated ONLY when a strictly new oracle print arrives.
 * - Circuit breakers (禁单只影子):
 *   1) |basis - ewma| > 5 bps
 *   2) |ln(perp / spot)| > 10 bps
 * - Uses Spot ONLY for S_t (Perp is strictly restricted to breaker #2).
 */
export class BasisEstimator {
  private readonly halfLifeSec = STRATEGY_SPEC_V2_1.basis.halfLifeSec;
  private readonly basisBreakerBps = STRATEGY_SPEC_V2_1.basis.basisDeviationBreakerBps;
  private readonly perpSpotBreakerBps = STRATEGY_SPEC_V2_1.basis.perpSpotSpreadBreakerBps;

  private basisEwma = 0;
  private lastBasisObs = 0;
  private lastBasisInnovation = 0;
  private lastOraclePrice: number | null = null;
  private lastOracleTsMs: number | null = null;
  private updateCount = 0;

  /**
   * Update basis EWMA ONLY when a strictly newer oracle print timestamp arrives.
   * Returns true if the EWMA was updated; false if duplicate/stale oracle print.
   */
  public onOraclePrint(
    oraclePrice: number,
    oracleTsMs: number,
    spotPriceAtPrint: number,
  ): boolean {
    if (
      !Number.isFinite(oraclePrice) ||
      oraclePrice <= 0 ||
      !Number.isFinite(spotPriceAtPrint) ||
      spotPriceAtPrint <= 0 ||
      !Number.isFinite(oracleTsMs)
    ) {
      return false;
    }

    // Strict guard: 仅预言机新打印时更新
    if (this.lastOracleTsMs !== null && oracleTsMs <= this.lastOracleTsMs) {
      return false;
    }

    const bObs = Math.log(oraclePrice / spotPriceAtPrint);

    if (this.lastOracleTsMs === null) {
      this.basisEwma = bObs;
      this.lastBasisObs = bObs;
      this.lastBasisInnovation = 0;
    } else {
      const dtSec = Math.max(0, (oracleTsMs - this.lastOracleTsMs) / 1000);
      const decay = Math.pow(2, -dtSec / this.halfLifeSec);
      const ewmaBefore = this.basisEwma;
      this.lastBasisInnovation = bObs - ewmaBefore;
      this.basisEwma = decay * ewmaBefore + (1 - decay) * bObs;
      this.lastBasisObs = bObs;
    }

    this.lastOraclePrice = oraclePrice;
    this.lastOracleTsMs = oracleTsMs;
    this.updateCount++;
    return true;
  }

  public estimateSt(spotPrice: number): number {
    return spotPrice * Math.exp(this.basisEwma);
  }

  public exportCheckpoint(): BasisCheckpointState {
    return {
      basisEwma: this.basisEwma,
      lastBasisObs: this.lastBasisObs,
      lastBasisInnovation: this.lastBasisInnovation,
      lastOraclePrice: this.lastOraclePrice,
      lastOracleTsMs: this.lastOracleTsMs,
      updateCount: this.updateCount,
    };
  }

  public restoreCheckpoint(state: BasisCheckpointState): boolean {
    if (
      !state ||
      !Number.isFinite(state.basisEwma) ||
      !Number.isFinite(state.lastBasisObs) ||
      !Number.isFinite(state.lastBasisInnovation) ||
      !Number.isInteger(state.updateCount) ||
      state.updateCount < 0
    ) {
      return false;
    }
    if (
      state.lastOraclePrice !== null &&
      (!Number.isFinite(state.lastOraclePrice) || state.lastOraclePrice <= 0)
    ) {
      return false;
    }
    if (state.lastOracleTsMs !== null && !Number.isFinite(state.lastOracleTsMs)) {
      return false;
    }
    this.basisEwma = state.basisEwma;
    this.lastBasisObs = state.lastBasisObs;
    this.lastBasisInnovation = state.lastBasisInnovation;
    this.lastOraclePrice = state.lastOraclePrice;
    this.lastOracleTsMs = state.lastOracleTsMs;
    this.updateCount = state.updateCount;
    return true;
  }

  public getState(): BasisState {
    const basisDevBps = Math.abs(this.lastBasisObs - this.basisEwma) * 1e4;
    const basisInnovationBps = Math.abs(this.lastBasisInnovation) * 1e4;
    return {
      initialized: this.updateCount > 0,
      updateCount: this.updateCount,
      basisEwma: this.basisEwma,
      lastBasisObs: this.lastBasisObs,
      lastBasisInnovation: this.lastBasisInnovation,
      lastOraclePrice: this.lastOraclePrice,
      lastOracleTsMs: this.lastOracleTsMs,
      basisDevBps,
      basisInnovationBps,
    };
  }

  public evaluateBreakers(spotPrice: number, perpPrice: number | null): BasisBreakerStatus {
    const basisDevBps = Math.abs(this.lastBasisObs - this.basisEwma) * 1e4;
    const basisInnovationBps = Math.abs(this.lastBasisInnovation) * 1e4;
    const basisDeviationTripped =
      this.updateCount > 0 &&
      (basisDevBps > this.basisBreakerBps || basisInnovationBps > this.basisBreakerBps);

    let perpSpotSpreadBps: number | null = null;
    let perpSpotTripped = false;
    if (perpPrice !== null && Number.isFinite(perpPrice) && perpPrice > 0 && spotPrice > 0) {
      perpSpotSpreadBps = Math.log(perpPrice / spotPrice) * 1e4;
      perpSpotTripped = Math.abs(perpSpotSpreadBps) > this.perpSpotBreakerBps;
    }

    return {
      basisDeviationTripped,
      perpSpotTripped,
      anyTripped: basisDeviationTripped || perpSpotTripped,
      basisDevBps,
      basisInnovationBps,
      perpSpotSpreadBps,
    };
  }
}
