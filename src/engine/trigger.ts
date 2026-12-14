import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import type { BasisBreakerStatus } from '../math/basis.ts';
import {
  buildSidePendingObservation,
  computeEntryCost0,
  type DualSideBook,
  type Side,
} from '../math/orderbook.ts';
import type { ProbabilityOutput } from '../math/probability.ts';
import type { SignalTrack, TradeSignalRecord } from '../storage/store.ts';
import { toUtcDay } from '../storage/store.ts';
import { rememberRound } from './recentRounds.ts';

export type OracleMode = 'LIVE_STREAM' | 'BOUNDARY';

export interface MomentumFirewallStats {
  taggedCount: number;
  untaggedCount: number;
  taggedMeanPnl: number | null;
  untaggedMeanPnl: number | null;
  diffUsd: number | null;
  shouldEnable: boolean;
}

/**
 * Check momentum firewall activation rule:
 *   n_tagged >= 50 AND (mean_untagged - mean_tagged) >= $0.01 (1¢)
 */
export function evaluateMomentumFirewallActivation(
  trades: ReadonlyArray<{
    momentumTagged: boolean;
    pnlPrimary: number | null;
    fillFraction: number | null;
  }>,
): MomentumFirewallStats {
  const cfg = STRATEGY_SPEC_V2_1.trigger;
  const taggedPnls: number[] = [];
  const untaggedPnls: number[] = [];

  for (const t of trades) {
    if (t.fillFraction === null || t.fillFraction <= 0 || t.pnlPrimary === null) continue;
    if (t.momentumTagged) taggedPnls.push(t.pnlPrimary);
    else untaggedPnls.push(t.pnlPrimary);
  }

  const taggedCount = taggedPnls.length;
  const untaggedCount = untaggedPnls.length;
  const taggedMeanPnl =
    taggedCount > 0 ? taggedPnls.reduce((a, b) => a + b, 0) / taggedCount : null;
  const untaggedMeanPnl =
    untaggedCount > 0 ? untaggedPnls.reduce((a, b) => a + b, 0) / untaggedCount : null;
  const diffUsd =
    taggedMeanPnl !== null && untaggedMeanPnl !== null
      ? untaggedMeanPnl - taggedMeanPnl
      : null;

  const shouldEnable =
    taggedCount >= cfg.momentumFirewallMinSamples &&
    untaggedCount > 0 &&
    diffUsd !== null &&
    diffUsd >= cfg.momentumFirewallMinDiffUsd;

  return {
    taggedCount,
    untaggedCount,
    taggedMeanPnl,
    untaggedMeanPnl,
    diffUsd,
    shouldEnable,
  };
}

export interface TriggerEvalInput {
  roundId: string;
  marketId: string;
  nowMs: number;
  remainingSec: number;
  book: DualSideBook;
  prob: ProbabilityOutput;
  breakers: BasisBreakerStatus;
  oracleMode?: OracleMode;
  coldStart: boolean;
  tradingOpen: boolean;
  feeRate: number;
  bumpDelayMs?: number | null;
  syncLagMs: number;
  activeSyncGateMs: number;
  sigmaEff: number;
  spotRet10s: number | null;
  spotRet30s: number | null;
  momentumFirewallEnabled: boolean;
}

export interface TriggerDecision {
  inWindow: boolean;
  candidateSide: Side | null;
  netEdgeUp: number | null;
  netEdgeDn: number | null;
  bestNetEdge: number | null;
  exclusionReasons: string[];
  boundaryBasisWarn: boolean;
  momentumTagged: boolean;
  emittedSignals: TradeSignalRecord[];
}

interface RoundLocks {
  primary: boolean;
  shadow1Pct: boolean;
  shadow3Pct: boolean;
  excludedReasons: Set<string>;
}

/**
 * Strategy v2.2-prelaunch Trigger & Exclusion-Shadow Engine:
 * - Remaining window: 90s <= tau <= 210s, evaluated every 1s.
 * - Evaluates UP & DOWN simultaneously, picks max net_edge side.
 * - First-touch lock per round for primary track (2.0%) and independent locks for 1%/3% shadows.
 * - SHADOW_EXCLUDED is deduplicated per (roundId, sorted reason signature), NOT single-locked per round.
 * - BOUNDARY oracle mode: basisDeviationTripped is logged/shadow-tagged ONLY (never locks orders).
 */
export class TriggerEngine {
  private readonly cfg = STRATEGY_SPEC_V2_1.trigger;
  private readonly execCfg = STRATEGY_SPEC_V2_1.execution;

  private readonly roundLocks = new Map<string, RoundLocks>();

  public resetRoundLocks(roundId: string): void {
    this.roundLocks.delete(roundId);
  }

  /**
   * Restore per-round first-touch locks & excluded-reason signatures from SQLite on startup
   * so mid-round restarts never emit duplicate or overwriting signals.
   */
  public restoreRoundLocks(
    records: ReadonlyArray<{
      roundId: string;
      track: SignalTrack;
      exclusionReasons: readonly string[];
    }>,
  ): void {
    for (const r of records) {
      let locks = this.roundLocks.get(r.roundId);
      if (!locks) {
        locks = { primary: false, shadow1Pct: false, shadow3Pct: false, excludedReasons: new Set() };
        rememberRound(this.roundLocks, r.roundId, locks);
      }
      if (
        r.track === 'PRIMARY_500MS' ||
        r.track === 'SHADOW_LAT_0MS' ||
        r.track === 'SHADOW_LAT_200MS' ||
        r.track === 'SHADOW_LAT_800MS' ||
        r.track === 'SHADOW_LAT_1500MS'
      ) {
        locks.primary = true;
      } else if (r.track === 'SHADOW_EDGE_1PCT') {
        locks.shadow1Pct = true;
      } else if (r.track === 'SHADOW_EDGE_3PCT') {
        locks.shadow3Pct = true;
      } else if (r.track === 'SHADOW_EXCLUDED') {
        const reasonKey = [...r.exclusionReasons].sort().join('|');
        locks.excludedReasons.add(reasonKey);
      }
    }
  }

  public evaluate(input: TriggerEvalInput): TriggerDecision {
    const roundCfg = STRATEGY_SPEC_V2_1.round;
    const oracleMode: OracleMode = input.oracleMode ?? 'LIVE_STREAM';
    const inWindow =
      input.remainingSec >= roundCfg.evalWindowMinRemainingSec &&
      input.remainingSec <= roundCfg.evalWindowMaxRemainingSec;

    const q = this.cfg.orderSizeShares;
    const upCostEst = computeEntryCost0(input.book.up.asks, q, input.feeRate);
    const dnCostEst = computeEntryCost0(input.book.down.asks, q, input.feeRate);

    const netEdgeUp =
      upCostEst.cost0 !== null ? input.prob.pFinalUp - upCostEst.cost0 : null;
    const netEdgeDn =
      dnCostEst.cost0 !== null ? input.prob.pFinalDn - dnCostEst.cost0 : null;

    if (!inWindow || (netEdgeUp === null && netEdgeDn === null)) {
      return {
        inWindow,
        candidateSide: null,
        netEdgeUp,
        netEdgeDn,
        bestNetEdge: null,
        exclusionReasons: [],
        boundaryBasisWarn: false,
        momentumTagged: false,
        emittedSignals: [],
      };
    }

    // Pick side with maximum net_edge
    let candidateSide: Side;
    let bestNetEdge: number;
    if (netEdgeUp !== null && (netEdgeDn === null || netEdgeUp >= netEdgeDn)) {
      candidateSide = 'UP';
      bestNetEdge = netEdgeUp;
    } else {
      candidateSide = 'DOWN';
      bestNetEdge = netEdgeDn!;
    }

    const sideBook = candidateSide === 'UP' ? input.book.up : input.book.down;
    const sideCostEst = candidateSide === 'UP' ? upCostEst : dnCostEst;
    const pFinal = candidateSide === 'UP' ? input.prob.pFinalUp : input.prob.pFinalDn;
    const mStar = candidateSide === 'UP' ? input.prob.mUStar : input.prob.mDStar;
    const deltaLogit =
      candidateSide === 'UP' ? input.prob.deltaLogitUp : -input.prob.deltaLogitUp;

    // Momentum firewall tagging: adverse 30s spot move opposing trade direction
    const sideSign = candidateSide === 'UP' ? 1 : -1;
    const sigma30s = input.sigmaEff * Math.sqrt(this.cfg.momentumLookbackSec / 60);
    const momentumTagged =
      input.spotRet30s !== null &&
      sigma30s > 0 &&
      sideSign * input.spotRet30s < -this.cfg.momentumAdverseZThreshold * sigma30s;

    // Collect ALL exclusion reasons (never short-circuit)
    const exclusionReasons: string[] = [];
    const boundaryBasisWarn =
      oracleMode === 'BOUNDARY' && input.breakers.basisDeviationTripped;

    if (input.coldStart) exclusionReasons.push('COLD_START');
    if (!input.tradingOpen) exclusionReasons.push('TRADING_STATUS_NOT_OPEN');
    // P0-1 revision: BOUNDARY mode logs/tags basis deviation ONLY, never locks orders
    if (oracleMode === 'LIVE_STREAM' && input.breakers.basisDeviationTripped) {
      exclusionReasons.push('BASIS_DEVIATION_BREAKER');
    }
    if (input.breakers.perpSpotTripped) exclusionReasons.push('PERP_SPOT_SPREAD_BREAKER');

    if (
      sideBook.bestBid === null ||
      sideBook.bestAsk === null ||
      sideBook.mid === null ||
      sideBook.spread === null ||
      sideCostEst.vwapAsk === null ||
      sideCostEst.cost0 === null
    ) {
      exclusionReasons.push('BOOK_INCOMPLETE');
    } else {
      if (Math.abs(deltaLogit) > this.cfg.maxAbsDeltaLogit) {
        exclusionReasons.push('DELTA_LOGIT_EXCEEDED');
      }
      if (sideBook.bestAsk < this.cfg.askMin || sideBook.bestAsk > this.cfg.askMax) {
        exclusionReasons.push('ASK_OUT_OF_RANGE');
      }
      if (sideBook.spread > this.cfg.maxSpread + 1e-12) {
        exclusionReasons.push('SPREAD_TOO_WIDE');
      }
      const requiredDepthUsd = Math.max(
        this.cfg.depthOrderMultiplier * q * sideBook.bestAsk,
        this.cfg.depthMinUsd,
      );
      if (!sideCostEst.canFillFull || sideBook.topAskDepthUsd < requiredDepthUsd - 1e-9) {
        exclusionReasons.push('INSUFFICIENT_DEPTH');
      }
    }

    const effectiveSyncLimit = Math.min(input.activeSyncGateMs, this.cfg.syncGateHardCapMs);
    if (input.syncLagMs > effectiveSyncLimit) {
      exclusionReasons.push('SYNC_GATE_EXCEEDED');
    }

    const momentumBlocked = momentumTagged && input.momentumFirewallEnabled;
    if (momentumBlocked) {
      exclusionReasons.push('MOMENTUM_FIREWALL_BLOCK');
    }

    const emittedSignals: TradeSignalRecord[] = [];
    const utcDay = toUtcDay(input.nowMs);
    const bumpDelayMs = input.bumpDelayMs ?? 0;
    const t0PendingObs = buildSidePendingObservation(candidateSide, input.book.pendingComparison);
    const t0PendingComparisonJson = t0PendingObs ? JSON.stringify(t0PendingObs) : null;

    const makeSignal = (opts: {
      track: SignalTrack;
      isPrimary: boolean;
      excluded: boolean;
      edgeThreshold: number;
      latencyMs: number;
      reasonKey?: string;
    }): TradeSignalRecord => ({
      signalId:
        opts.track === 'SHADOW_EXCLUDED' && opts.reasonKey !== undefined
          ? `${input.roundId}_${opts.track}_${opts.reasonKey}`
          : `${input.roundId}_${opts.track}`,
      roundId: input.roundId,
      marketId: input.marketId,
      utcDay,
      track: opts.track,
      isPrimary: opts.isPrimary,
      excluded: opts.excluded,
      exclusionReasons: [...exclusionReasons],
      boundaryBasisWarn,
      momentumTagged,
      momentumBlocked,
      spotRet10s: input.spotRet10s,
      spotRet30s: input.spotRet30s,
      edgeThreshold: opts.edgeThreshold,
      latencyMs: opts.latencyMs,
      bumpDelayMs,
      t0Ms: input.nowMs,
      remainingSec: input.remainingSec,
      side: candidateSide,
      qShares: q,
      t0Bid: sideBook.bestBid ?? 0,
      t0Ask: sideBook.bestAsk ?? 0,
      t0Mid: sideBook.mid ?? 0,
      t0MStar: mStar,
      t0Spread: sideBook.spread ?? 1,
      t0DepthUsd: sideBook.topAskDepthUsd,
      t0VwapAsk: sideCostEst.vwapAsk ?? sideBook.bestAsk ?? 0,
      t0Cost0: sideCostEst.cost0 ?? 0,
      pFinal,
      netEdge: bestNetEdge,
      deltaLogit,
      syncLagMs: input.syncLagMs,
      t0PendingComparisonJson,
    });

    const canRecordOrder =
      sideBook.bestAsk !== null && sideCostEst.vwapAsk !== null && sideCostEst.cost0 !== null;

    if (canRecordOrder) {
      const passesAllGates = exclusionReasons.length === 0;
      let locks = this.roundLocks.get(input.roundId);
      if (!locks) {
        locks = { primary: false, shadow1Pct: false, shadow3Pct: false, excludedReasons: new Set() };
        rememberRound(this.roundLocks, input.roundId, locks);
      }

      // 1) Primary track: net_edge >= 2.0%, Δt = 500ms, first-touch lock per round
      if (bestNetEdge >= this.cfg.primaryNetEdgeMin) {
        if (passesAllGates && !locks.primary) {
          locks.primary = true;
          emittedSignals.push(
            makeSignal({
              track: 'PRIMARY_500MS',
              isPrimary: true,
              excluded: false,
              edgeThreshold: this.cfg.primaryNetEdgeMin,
              latencyMs: this.execCfg.primaryLatencyMs,
            }),
          );
          // Paired latency shadow tracks at the exact same t0
          const latTrackMap: ReadonlyArray<readonly [number, SignalTrack]> = [
            [0, 'SHADOW_LAT_0MS'],
            [200, 'SHADOW_LAT_200MS'],
            [800, 'SHADOW_LAT_800MS'],
            [1500, 'SHADOW_LAT_1500MS'],
          ];
          for (const [latMs, track] of latTrackMap) {
            emittedSignals.push(
              makeSignal({
                track,
                isPrimary: false,
                excluded: false,
                edgeThreshold: this.cfg.primaryNetEdgeMin,
                latencyMs: latMs,
              }),
            );
          }
        } else if (!passesAllGates && !locks.primary) {
          // P2-2: Deduplicate SHADOW_EXCLUDED by sorted exclusion reason signature (not whole-round single lock)
          const reasonKey = [...exclusionReasons].sort().join('|');
          if (!locks.excludedReasons.has(reasonKey)) {
            locks.excludedReasons.add(reasonKey);
            emittedSignals.push(
              makeSignal({
                track: 'SHADOW_EXCLUDED',
                isPrimary: false,
                excluded: true,
                edgeThreshold: this.cfg.primaryNetEdgeMin,
                latencyMs: this.execCfg.primaryLatencyMs,
                reasonKey,
              }),
            );
          }
        }
      }

      // 2) Shadow threshold 1% track (independent first-touch lock)
      if (
        passesAllGates &&
        bestNetEdge >= this.cfg.shadowNetEdgeThresholds[0] &&
        !locks.shadow1Pct
      ) {
        locks.shadow1Pct = true;
        emittedSignals.push(
          makeSignal({
            track: 'SHADOW_EDGE_1PCT',
            isPrimary: false,
            excluded: false,
            edgeThreshold: this.cfg.shadowNetEdgeThresholds[0],
            latencyMs: this.execCfg.primaryLatencyMs,
          }),
        );
      }

      // 3) Shadow threshold 3% track (independent first-touch lock)
      if (
        passesAllGates &&
        bestNetEdge >= this.cfg.shadowNetEdgeThresholds[1] &&
        !locks.shadow3Pct
      ) {
        locks.shadow3Pct = true;
        emittedSignals.push(
          makeSignal({
            track: 'SHADOW_EDGE_3PCT',
            isPrimary: false,
            excluded: false,
            edgeThreshold: this.cfg.shadowNetEdgeThresholds[1],
            latencyMs: this.execCfg.primaryLatencyMs,
          }),
        );
      }
    }

    return {
      inWindow,
      candidateSide,
      netEdgeUp,
      netEdgeDn,
      bestNetEdge,
      exclusionReasons,
      boundaryBasisWarn,
      momentumTagged,
      emittedSignals,
    };
  }
}
