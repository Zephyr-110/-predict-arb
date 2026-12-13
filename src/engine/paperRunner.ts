import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { BasisEstimator } from '../math/basis.ts';
import {
  computeEntryCost0,
  simulateIocFill,
  type DualSideBook,
  type RoundOutcome,
  type Side,
} from '../math/orderbook.ts';
import {
  computeFullProbabilities,
  createPriorFusionParams,
  type FusionParams,
} from '../math/probability.ts';
import { SpotVolatilityEngine, type SpotTick } from '../math/volatility.ts';
import {
  StrategyStore,
  toUtcDay,
  type RoundRecord,
  type TradeSignalRecord,
} from '../storage/store.ts';
import { TriggerEngine } from './trigger.ts';

export interface ActiveRoundContext {
  roundId: string;
  marketId: string;
  symbol: string;
  startsAtMs: number;
  endsAtMs: number;
  s0: number;
  feeRateBps: number;
  delayMs: number | null;
  priceFeedProvider: string;
  tradingOpen: boolean;
}

interface PendingExecution {
  signal: TradeSignalRecord;
  feeRate: number;
  fillTargetMs: number;
  fillDone: boolean;
  fillFraction: number;
  vwapFill: number | null;
  costFill: number | null;
  markout5sTargetMs: number;
  markout5sDone: boolean;
  markout15sTargetMs: number;
  markout15sDone: boolean;
}

/**
 * Rolling timestamped WS L2 orderbook history per market for exact t0 + Δt and markout reconstruction.
 */
export class OrderbookHistoryBuffer {
  private readonly retentionMs: number;
  private readonly books = new Map<string, DualSideBook[]>();

  constructor(retentionMs = 180_000) {
    this.retentionMs = retentionMs;
  }

  public push(book: DualSideBook): void {
    let arr = this.books.get(book.marketId);
    if (!arr) {
      arr = [];
      this.books.set(book.marketId, arr);
    }
    arr.push(book);
    const cutoff = book.localRecvMs - this.retentionMs;
    while (arr.length > 2 && arr[0]!.localRecvMs < cutoff) {
      arr.shift();
    }
  }

  public getLatest(marketId: string): DualSideBook | null {
    const arr = this.books.get(marketId);
    if (!arr || arr.length === 0) return null;
    return arr[arr.length - 1]!;
  }

  /**
   * Reconstruct the exact L2 book state as of `targetMs` (latest snapshot with localRecvMs <= targetMs).
   */
  public getSnapshotAt(marketId: string, targetMs: number): DualSideBook | null {
    const arr = this.books.get(marketId);
    if (!arr || arr.length === 0) return null;
    // Binary search for largest index with localRecvMs <= targetMs
    let lo = 0;
    let hi = arr.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid]!.localRecvMs <= targetMs) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best >= 0 ? arr[best]! : arr[0]!;
  }

  public clearMarket(marketId: string): void {
    this.books.delete(marketId);
  }
}

export interface PaperEngineHooks {
  onUtcDayRollover?: (newUtcDay: string, nowMs: number) => {
    fusion: FusionParams;
    syncGateMs: number;
    momentumFirewallEnabled: boolean;
  };
}

/**
 * Core deterministic Paper Trading & Shadow Calibration Engine (Strategy v2.1).
 * Shared identically between live WebSocket execution and offline synthetic replay.
 */
export class PaperTradingEngine {
  public readonly volatility = new SpotVolatilityEngine();
  public readonly basis = new BasisEstimator();
  public readonly bookBuffer = new OrderbookHistoryBuffer();
  public readonly trigger = new TriggerEngine();

  private readonly store: StrategyStore;
  private readonly flatPayoutPrimary: number;
  private readonly hooks: PaperEngineHooks;

  private activeRound: ActiveRoundContext | null = null;
  private lastPerpPrice: number | null = null;
  private lastSpotRecvMs: number | null = null;
  private lastUtcDay: string | null = null;

  private fusionParams: FusionParams = createPriorFusionParams();
  private activeSyncGateMs: number = STRATEGY_SPEC_V2_1.trigger.syncGateHardCapMs;
  private momentumFirewallEnabled = false;

  private readonly capturedCalTaus = new Set<string>();
  private readonly pendingExecutions: PendingExecution[] = [];

  constructor(
    store: StrategyStore,
    options?: { flatPayoutPrimary?: number; hooks?: PaperEngineHooks },
  ) {
    this.store = store;
    this.flatPayoutPrimary =
      options?.flatPayoutPrimary ?? STRATEGY_SPEC_V2_1.execution.flatPayoutLockedV21;
    this.hooks = options?.hooks ?? {};

    // Restore latest frozen daily params if DB already has history
    const saved = this.store.getLatestDailyParams();
    if (saved) {
      this.fusionParams = saved.fusion;
      this.activeSyncGateMs = saved.syncGateMs;
      this.momentumFirewallEnabled = saved.momentumFirewallEnabled;
      this.lastUtcDay = saved.utcDay;
    }
  }

  public setFrozenParams(params: {
    fusion: FusionParams;
    syncGateMs: number;
    momentumFirewallEnabled: boolean;
  }): void {
    this.fusionParams = params.fusion;
    this.activeSyncGateMs = Math.min(
      params.syncGateMs,
      STRATEGY_SPEC_V2_1.trigger.syncGateHardCapMs,
    );
    this.momentumFirewallEnabled = params.momentumFirewallEnabled;
  }

  public getFrozenParams(): {
    fusion: FusionParams;
    syncGateMs: number;
    momentumFirewallEnabled: boolean;
  } {
    return {
      fusion: this.fusionParams,
      syncGateMs: this.activeSyncGateMs,
      momentumFirewallEnabled: this.momentumFirewallEnabled,
    };
  }

  public setActiveRound(round: ActiveRoundContext): void {
    this.activeRound = round;
    const rec: RoundRecord = {
      roundId: round.roundId,
      marketId: round.marketId,
      symbol: round.symbol,
      startsAtMs: round.startsAtMs,
      endsAtMs: round.endsAtMs,
      s0: round.s0,
      feeRateBps: round.feeRateBps,
      delayMs: round.delayMs,
      priceFeedProvider: round.priceFeedProvider,
      utcDay: toUtcDay(round.startsAtMs),
    };
    this.store.upsertRound(rec);
  }

  public onSpotTick(tick: SpotTick, localRecvMs = tick.tsMs): boolean {
    this.lastSpotRecvMs = localRecvMs;
    return this.volatility.onSpotTick(tick);
  }

  public onPerpPrice(price: number): void {
    if (Number.isFinite(price) && price > 0) {
      this.lastPerpPrice = price;
    }
  }

  public onOraclePrint(oraclePrice: number, oracleTsMs: number): boolean {
    const spot = this.volatility.getSnapshot().lastSpotPrice;
    if (spot === null) return false;
    return this.basis.onOraclePrint(oraclePrice, oracleTsMs, spot);
  }

  public onOrderbook(book: DualSideBook): void {
    this.bookBuffer.push(book);
  }

  /**
   * 1-second strategy heartbeat. Evaluates calibration snapshots, triggers, IOC fills, and markouts.
   */
  public onTick(nowMs: number): void {
    // 1. Check UTC day rollover -> daily walk-forward parameter freeze
    const currentDay = toUtcDay(nowMs);
    if (this.lastUtcDay !== null && currentDay > this.lastUtcDay && this.hooks.onUtcDayRollover) {
      const updated = this.hooks.onUtcDayRollover(currentDay, nowMs);
      this.setFrozenParams(updated);
    }
    this.lastUtcDay = currentDay;

    // 2. Process pending IOC fills & 5s/15s markouts
    this.processPendingExecutions(nowMs);

    const round = this.activeRound;
    if (!round) return;

    const book = this.bookBuffer.getLatest(round.marketId);
    const vol = this.volatility.getSnapshot();
    if (!book || vol.lastSpotPrice === null || this.lastSpotRecvMs === null) return;
    if (
      book.up.bestBid === null ||
      book.up.bestAsk === null ||
      book.up.mid === null ||
      book.up.spread === null ||
      book.down.bestBid === null ||
      book.down.bestAsk === null ||
      book.down.mid === null ||
      book.down.spread === null ||
      book.mUStar === null ||
      book.mDStar === null
    ) {
      return;
    }

    const remainingSec = (round.endsAtMs - nowMs) / 1000;
    if (remainingSec <= 0 || remainingSec > STRATEGY_SPEC_V2_1.round.durationSec + 5) return;

    const st = this.basis.estimateSt(vol.lastSpotPrice);
    const basisState = this.basis.getState();
    const breakers = this.basis.evaluateBreakers(vol.lastSpotPrice, this.lastPerpPrice);
    const feeRate = round.feeRateBps / 10000;

    const binanceTickAgeMs = Math.max(0, nowMs - this.lastSpotRecvMs);
    const predictBookAgeMs = Math.max(0, nowMs - book.updateTimestampMs);
    const predictTransitLagMs = Math.max(0, book.localRecvMs - book.updateTimestampMs);
    const crossFeedSkewMs = Math.abs(this.lastSpotRecvMs - book.localRecvMs);
    const syncLagMs = Math.max(binanceTickAgeMs, predictTransitLagMs, crossFeedSkewMs);

    this.store.recordSyncTelemetry({
      tsMs: nowMs,
      utcDay: currentDay,
      roundId: round.roundId,
      binanceTickAgeMs,
      predictBookAgeMs,
      crossFeedSkewMs,
      syncLagMs,
    });

    const prob = computeFullProbabilities({
      st,
      s0: round.s0,
      sigmaEff: vol.sigmaEff,
      sSigma: vol.sSigma,
      remainingSec,
      mU: book.up.mid,
      mD: book.down.mid,
      fusion: this.fusionParams,
      flatPayoutPrimary: this.flatPayoutPrimary,
    });

    const q = STRATEGY_SPEC_V2_1.trigger.orderSizeShares;
    const upCost = computeEntryCost0(book.up.asks, q, feeRate);
    const dnCost = computeEntryCost0(book.down.asks, q, feeRate);
    const netEdgeUp = upCost.cost0 !== null ? prob.pFinalUp - upCost.cost0 : null;
    const netEdgeDn = dnCost.cost0 !== null ? prob.pFinalDn - dnCost.cost0 : null;

    // 3. Unconditional 5 calibration snapshots at {240, 180, 120, 60, 30}s
    for (const targetTau of STRATEGY_SPEC_V2_1.round.calibrationTargetTauSec) {
      const key = `${round.roundId}:${targetTau}`;
      if (this.capturedCalTaus.has(key)) continue;
      if (Math.abs(remainingSec - targetTau) <= 0.6) {
        this.capturedCalTaus.add(key);
        const breakerFlags: string[] = [];
        if (breakers.basisDeviationTripped) breakerFlags.push('BASIS_DEVIATION_BREAKER');
        if (breakers.perpSpotTripped) breakerFlags.push('PERP_SPOT_SPREAD_BREAKER');
        if (vol.coldStart) breakerFlags.push('COLD_START');

        this.store.insertCalibrationSnapshot({
          roundId: round.roundId,
          marketId: round.marketId,
          utcDay: toUtcDay(round.startsAtMs),
          targetTauSec: targetTau,
          actualTauSec: remainingSec,
          capturedAtMs: nowMs,
          s0: round.s0,
          spotPrice: vol.lastSpotPrice,
          perpPrice: this.lastPerpPrice,
          oraclePrice: basisState.lastOraclePrice,
          oracleTsMs: basisState.lastOracleTsMs,
          basisEwma: basisState.basisEwma,
          basisDevBps: basisState.basisDevBps,
          basisInnovationBps: basisState.basisInnovationBps,
          perpSpotSpreadBps: breakers.perpSpotSpreadBps,
          st,
          sigmaFast: vol.sigmaFast,
          sigmaSlow: vol.sigmaSlow,
          sigmaEff: vol.sigmaEff,
          sSigma: vol.sSigma,
          coldStart: vol.coldStart,
          zScoreCenter: prob.zScoreCenter,
          flatTier: prob.flatTier,
          pFlatHat: prob.pFlatHat,
          pContUp: prob.pContUp,
          pRawUp: prob.pRawUp,
          pRawDn: prob.pRawDn,
          upBid: book.up.bestBid,
          upAsk: book.up.bestAsk,
          upMid: book.up.mid,
          upSpread: book.up.spread,
          upDepthUsd: book.up.topAskDepthUsd,
          upVwapAsk: upCost.vwapAsk,
          upCost0: upCost.cost0,
          dnBid: book.down.bestBid,
          dnAsk: book.down.bestAsk,
          dnMid: book.down.mid,
          dnSpread: book.down.spread,
          dnDepthUsd: book.down.topAskDepthUsd,
          dnVwapAsk: dnCost.vwapAsk,
          dnCost0: dnCost.cost0,
          mUStar: prob.mUStar,
          mDStar: prob.mDStar,
          deltaLogitUp: prob.deltaLogitUp,
          alphaFrozen: this.fusionParams.alpha,
          gammaFrozen: this.fusionParams.gamma,
          qUp: prob.qUp,
          qDn: prob.qDn,
          pFinalUp: prob.pFinalUp,
          pFinalDn: prob.pFinalDn,
          netEdgeUp,
          netEdgeDn,
          syncLagMs,
          predictBookAgeMs,
          binanceTickAgeMs,
          breakerFlags,
        });
      }
    }

    // 4. Trigger evaluation in remaining [90s, 210s]
    const decision = this.trigger.evaluate({
      roundId: round.roundId,
      marketId: round.marketId,
      nowMs,
      remainingSec,
      book,
      prob,
      breakers,
      coldStart: vol.coldStart,
      tradingOpen: round.tradingOpen,
      feeRate,
      syncLagMs,
      activeSyncGateMs: this.activeSyncGateMs,
      sigmaEff: vol.sigmaEff,
      spotRet10s: this.volatility.getRecentLogReturn(10),
      spotRet30s: this.volatility.getRecentLogReturn(30),
      momentumFirewallEnabled: this.momentumFirewallEnabled,
    });

    for (const sig of decision.emittedSignals) {
      this.store.insertTradeSignal(sig);
      const fillTargetMs = sig.t0Ms + sig.latencyMs;
      this.pendingExecutions.push({
        signal: sig,
        feeRate,
        fillTargetMs,
        fillDone: false,
        fillFraction: 0,
        vwapFill: null,
        costFill: null,
        markout5sTargetMs: fillTargetMs + STRATEGY_SPEC_V2_1.execution.markoutHorizonsMs[0],
        markout5sDone: false,
        markout15sTargetMs: fillTargetMs + STRATEGY_SPEC_V2_1.execution.markoutHorizonsMs[1],
        markout15sDone: false,
      });
    }

    // Immediate execution pass for 0ms shadow track
    if (decision.emittedSignals.length > 0) {
      this.processPendingExecutions(nowMs);
    }
  }

  public processPendingExecutions(nowMs: number): void {
    for (let i = this.pendingExecutions.length - 1; i >= 0; i--) {
      const p = this.pendingExecutions[i]!;

      if (!p.fillDone && nowMs >= p.fillTargetMs) {
        const bookAtFill = this.bookBuffer.getSnapshotAt(p.signal.marketId, p.fillTargetMs);
        const asks = bookAtFill
          ? p.signal.side === 'UP'
            ? bookAtFill.up.asks
            : bookAtFill.down.asks
          : [];
        const fillRes = simulateIocFill(asks, p.signal.t0Ask, p.signal.qShares, p.feeRate);
        p.fillDone = true;
        p.fillFraction = fillRes.fillFraction;
        p.vwapFill = fillRes.vwapFill;
        p.costFill = fillRes.costFill;

        this.store.updateTradeFill({
          signalId: p.signal.signalId,
          fillAtMs: p.fillTargetMs,
          fillFraction: fillRes.fillFraction,
          filledShares: fillRes.filledShares,
          vwapFill: fillRes.vwapFill,
          costFill: fillRes.costFill,
          costFillByLevel: fillRes.costFillByLevel,
        });
      }

      if (p.fillDone && !p.markout5sDone && nowMs >= p.markout5sTargetMs) {
        this.captureMarkout(p, 5, p.markout5sTargetMs);
        p.markout5sDone = true;
      }

      if (p.fillDone && !p.markout15sDone && nowMs >= p.markout15sTargetMs) {
        this.captureMarkout(p, 15, p.markout15sTargetMs);
        p.markout15sDone = true;
      }

      if (p.fillDone && p.markout5sDone && p.markout15sDone) {
        this.pendingExecutions.splice(i, 1);
      }
    }
  }

  private captureMarkout(p: PendingExecution, horizonSec: 5 | 15, targetMs: number): void {
    const book = this.bookBuffer.getSnapshotAt(p.signal.marketId, targetMs);
    if (!book) return;
    const mid = this.getSideMid(book, p.signal.side);
    if (mid === null) return;

    const gross =
      p.fillFraction > 0 && p.vwapFill !== null ? p.fillFraction * (mid - p.vwapFill) : 0;
    const net =
      p.fillFraction > 0 && p.costFill !== null ? p.fillFraction * (mid - p.costFill) : 0;

    this.store.updateTradeMarkout({
      signalId: p.signal.signalId,
      horizonSec,
      markoutMid: mid,
      markoutGross: gross,
      markoutNet: net,
    });
  }

  private getSideMid(book: DualSideBook, side: Side): number | null {
    if (side === 'UP') return book.mUStar ?? book.up.mid;
    return book.mDStar ?? book.down.mid;
  }

  public resolveRound(
    roundId: string,
    endPrice: number,
    s0: number,
    resolvedAtMs: number,
  ): RoundOutcome {
    // Flush any pending executions/markouts before final settlement
    this.processPendingExecutions(resolvedAtMs);
    const outcome: RoundOutcome =
      endPrice > s0 ? 'UP' : endPrice < s0 ? 'DOWN' : 'FLAT';
    this.store.resolveRound(roundId, endPrice, outcome, resolvedAtMs);
    this.trigger.resetRoundLocks(roundId);
    for (const tau of STRATEGY_SPEC_V2_1.round.calibrationTargetTauSec) {
      this.capturedCalTaus.delete(`${roundId}:${tau}`);
    }
    return outcome;
  }
}
