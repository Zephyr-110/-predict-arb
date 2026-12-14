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
import { rememberRound } from './recentRounds.ts';
import { TriggerEngine, type OracleMode } from './trigger.ts';

export interface ActiveRoundContext {
  roundId: string;
  marketId: string;
  symbol: string;
  startsAtMs: number;
  endsAtMs: number;
  s0: number;
  feeRateBps: number;
  delayMs: number | null;
  isRemovalLocked?: boolean | null;
  priceFeedProvider: string;
  tradingOpen: boolean;
}

interface PendingExecution {
  signal: TradeSignalRecord;
  feeRate: number;
  bumpTargetMs: number;
  bumpDone: boolean;
  bumpMid: number | null;
  bumpAsk: number | null;
  bumpSpread: number | null;
  bumpAskDepthUsd: number | null;
  fillTargetMs: number;
  fillDone: boolean;
  fillFraction: number | null;
  vwapFill: number | null;
  costFill: number | null;
  markout5sTargetMs: number;
  markout5sDone: boolean;
  markout15sTargetMs: number;
  markout15sDone: boolean;
}

const PAPER_BOOK_LOOKBACK_MS = 30_000;

/**
 * Rolling timestamped WS L2 orderbook history per market for exact t0 + delayMs,
 * t0 + Δt, and markout reconstruction.
 *
 * P1-6 invariant: NEVER leaks future state! Returns `null` if no snapshot exists with
 * `localRecvMs <= targetMs` (NEVER falls back to `arr[0]`).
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
   * Reconstruct exact L2 book state as of `targetMs` (latest snapshot with localRecvMs <= targetMs).
   * Returns `null` if no snapshot <= targetMs exists (zero future leakage!).
   */
  public getSnapshotAt(marketId: string, targetMs: number): DualSideBook | null {
    const arr = this.books.get(marketId);
    if (!arr || arr.length === 0) return null;
    const best = this.findSnapshotIndex(arr, targetMs);
    return best >= 0 ? arr[best]! : null;
  }

  private findSnapshotIndex(arr: DualSideBook[], targetMs: number): number {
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
    return best;
  }

  public clearMarket(marketId: string): void {
    this.books.delete(marketId);
  }

  public retainMarkets(activeMarketId: string | null, pendingMarketIds: ReadonlySet<string>): void {
    for (const marketId of this.books.keys()) {
      if (marketId !== activeMarketId && !pendingMarketIds.has(marketId)) {
        this.clearMarket(marketId);
      }
    }
  }

  public trimBefore(marketId: string, cutoffMs: number): void {
    const frames = this.books.get(marketId);
    if (!frames) return;
    // Keep the as-of snapshot at the cutoff even when the stream was quiet.
    const keepFrom = this.findSnapshotIndex(frames, cutoffMs);
    if (keepFrom > 0) frames.splice(0, keepFrom);
  }

  public getStats(): { marketCount: number; frameCount: number } {
    let frameCount = 0;
    for (const frames of this.books.values()) frameCount += frames.length;
    return { marketCount: this.books.size, frameCount };
  }
}

/**
 * Rolling millisecond-precision Binance spot tick buffer for exact `t0 + Δt` fill-time
 * spot lookup (`fill_spot_price`).
 *
 * Invariants:
 * - Zero future leakage: only considers ticks with `localRecvMs <= targetMs`.
 * - Never impersonates with trigger-time price: strictly requires `localRecvMs > afterMsExclusive`.
 * - Bounded memory via rolling retention pruning.
 */
export class SpotHistoryBuffer {
  private readonly retentionMs: number;
  private readonly ticks: Array<{ localRecvMs: number; price: number }> = [];

  constructor(retentionMs = 60_000) {
    this.retentionMs = retentionMs;
  }

  public push(localRecvMs: number, price: number): void {
    if (!Number.isFinite(localRecvMs) || !Number.isFinite(price) || price <= 0) return;
    if (this.ticks.length === 0 || localRecvMs >= this.ticks[this.ticks.length - 1]!.localRecvMs) {
      this.ticks.push({ localRecvMs, price });
    } else {
      let idx = this.ticks.length - 1;
      while (idx > 0 && this.ticks[idx - 1]!.localRecvMs > localRecvMs) idx--;
      this.ticks.splice(idx, 0, { localRecvMs, price });
    }
    const cutoff = this.ticks[this.ticks.length - 1]!.localRecvMs - this.retentionMs;
    while (this.ticks.length > 2 && this.ticks[0]!.localRecvMs < cutoff) {
      this.ticks.shift();
    }
  }

  /**
   * Latest accepted spot price strictly after `afterMsExclusive` and at or before `upToMsInclusive`.
   * Returns `null` if no fresh post-trigger tick exists (NEVER falls back to trigger-time spot price).
   */
  public getLatestInRange(afterMsExclusive: number, upToMsInclusive: number): number | null {
    if (this.ticks.length === 0 || upToMsInclusive <= afterMsExclusive) return null;
    let lo = 0;
    let hi = this.ticks.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ticks[mid]!.localRecvMs <= upToMsInclusive) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best < 0) return null;
    const hit = this.ticks[best]!;
    return hit.localRecvMs > afterMsExclusive ? hit.price : null;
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
 * Core deterministic Paper Trading & Shadow Calibration Engine (Strategy v2.2-prelaunch).
 * Shared identically between live WebSocket execution and offline synthetic replay.
 */
export class PaperTradingEngine {
  public readonly volatility = new SpotVolatilityEngine();
  public readonly basis = new BasisEstimator();
  public readonly bookBuffer = new OrderbookHistoryBuffer();
  public readonly spotBuffer = new SpotHistoryBuffer();
  public readonly trigger = new TriggerEngine();

  private readonly store: StrategyStore;
  private readonly flatPayoutPrimary: number;
  private readonly persistLiveState: boolean;
  private readonly processStartedAtMs: number;
  private readonly hooks: PaperEngineHooks;

  private activeRound: ActiveRoundContext | null = null;
  private oracleMode: OracleMode = 'LIVE_STREAM';
  private lastPerpPrice: number | null = null;
  private lastSpotRecvMs: number | null = null;
  private binanceClockOffsetMs: number | null = null;
  private predictClockOffsetMs: number | null = null;
  private predictWsReconnects = 0;
  private binanceWsReconnects = 0;
  private lastUtcDay: string | null = null;

  private fusionParams: FusionParams = createPriorFusionParams();
  private activeSyncGateMs: number = STRATEGY_SPEC_V2_1.trigger.syncGateHardCapMs;
  private momentumFirewallEnabled = false;

  private readonly capturedCalTaus = new Map<string, Set<number>>();
  private readonly pendingExecutions: PendingExecution[] = [];

  constructor(
    store: StrategyStore,
    options?: {
      flatPayoutPrimary?: number;
      oracleMode?: OracleMode;
      persistLiveState?: boolean;
      processStartedAtMs?: number;
      hooks?: PaperEngineHooks;
    },
  ) {
    this.store = store;
    this.flatPayoutPrimary = options?.flatPayoutPrimary ?? store.flatPayoutPrimary;
    this.oracleMode = options?.oracleMode ?? 'LIVE_STREAM';
    this.persistLiveState = options?.persistLiveState ?? true;
    this.processStartedAtMs = options?.processStartedAtMs ?? Date.now();
    this.hooks = options?.hooks ?? {};

    const saved = this.store.getLatestDailyParams();
    if (saved) {
      this.fusionParams = saved.fusion;
      this.activeSyncGateMs = saved.syncGateMs;
      this.momentumFirewallEnabled = saved.momentumFirewallEnabled;
      this.lastUtcDay = saved.utcDay;
    }
  }

  public setOracleMode(mode: OracleMode): void {
    this.oracleMode = mode;
  }

  public getOracleMode(): OracleMode {
    return this.oracleMode;
  }

  public setBinanceClockOffsetMs(offsetMs: number | null): void {
    this.binanceClockOffsetMs = offsetMs;
  }

  public setPredictClockOffsetMs(offsetMs: number | null): void {
    this.predictClockOffsetMs = offsetMs;
  }

  public getBinanceClockOffsetMs(): number | null {
    return this.binanceClockOffsetMs;
  }

  public recordWsReconnect(source: 'predict' | 'binance'): void {
    if (source === 'predict') this.predictWsReconnects++;
    else this.binanceWsReconnects++;
  }

  public writeLiveStateSnapshot(nowMs: number): void {
    const round = this.activeRound;
    const book = round ? this.bookBuffer.getLatest(round.marketId) : null;
    const vol = this.volatility.getSnapshot();
    const basisState = this.basis.getState();
    const spotPrice = vol.lastSpotPrice;
    const st = spotPrice !== null ? this.basis.estimateSt(spotPrice) : null;
    const breakers =
      spotPrice !== null
        ? this.basis.evaluateBreakers(spotPrice, this.lastPerpPrice)
        : null;

    const breakerFlags: string[] = [];
    if (breakers?.basisDeviationTripped) {
      breakerFlags.push(
        this.oracleMode === 'BOUNDARY'
          ? 'BASIS_DEVIATION_BOUNDARY_WARN'
          : 'BASIS_DEVIATION_BREAKER',
      );
    }
    if (breakers?.perpSpotTripped) breakerFlags.push('PERP_SPOT_SPREAD_BREAKER');
    if (vol.coldStart) breakerFlags.push('COLD_START');

    const remainingSec = round ? Math.max(0, (round.endsAtMs - nowMs) / 1000) : null;
    const distanceBps =
      round && st !== null && round.s0 > 0 ? Math.log(st / round.s0) * 1e4 : null;

    this.store.upsertLiveState({
      updatedAtMs: nowMs,
      processStartedAtMs: this.processStartedAtMs,
      roundId: round?.roundId ?? null,
      marketId: round?.marketId ?? null,
      symbol: round?.symbol ?? null,
      startsAtMs: round?.startsAtMs ?? null,
      endsAtMs: round?.endsAtMs ?? null,
      remainingSec,
      s0: round?.s0 ?? null,
      spotPrice,
      st,
      distanceBps,
      upAsk: book?.up.bestAsk ?? null,
      dnAsk: book?.down.bestAsk ?? null,
      upBid: book?.up.bestBid ?? null,
      dnBid: book?.down.bestBid ?? null,
      spread: book?.up.spread ?? null,
      sigmaFast: vol.fastReturnCount > 0 ? vol.sigmaFast : null,
      sigmaSlow: vol.slowReturnCount > 0 ? vol.sigmaSlow : null,
      sigmaEff: vol.sigmaEff,
      basisEwmaBps: basisState.initialized ? basisState.basisEwma * 1e4 : null,
      basisDevBps: basisState.initialized ? basisState.basisDevBps : null,
      perpSpotSpreadBps: breakers?.perpSpotSpreadBps ?? null,
      coldStart: vol.coldStart,
      coldStartMinutes: vol.slowReturnCount,
      breakerFlags,
      wsReconnectCount: this.predictWsReconnects + this.binanceWsReconnects,
      predictWsReconnects: this.predictWsReconnects,
      binanceWsReconnects: this.binanceWsReconnects,
      oracleMode: this.oracleMode,
    });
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
      isRemovalLocked: round.isRemovalLocked ?? null,
      priceFeedProvider: round.priceFeedProvider,
      utcDay: toUtcDay(round.startsAtMs),
    };
    this.store.upsertRound(rec);
  }

  /**
   * P2-2: Keep SQLite `rounds.s0` synchronized when `marketChanged` updates S0.
   */
  public updateActiveRoundS0(marketId: string, s0: number): boolean {
    if (!this.activeRound || this.activeRound.marketId !== marketId) return false;
    if (!Number.isFinite(s0) || s0 <= 0) return false;
    this.activeRound.s0 = s0;
    this.store.updateRoundS0(this.activeRound.roundId, s0);
    return true;
  }

  public onSpotTick(tick: SpotTick, localRecvMs = tick.tsMs): boolean {
    this.lastSpotRecvMs = localRecvMs;
    const accepted = this.volatility.onSpotTick(tick);
    if (accepted) {
      this.spotBuffer.push(localRecvMs, tick.price);
    }
    return accepted;
  }

  public onPerpPrice(price: number): void {
    if (Number.isFinite(price) && price > 0) {
      this.lastPerpPrice = price;
    }
  }

  /**
   * P0-1: Always align oracle print against historical 1-second spot price at `oracleTsMs` (±1s).
   * If historical bar is missing (`null`), STRICTLY SKIP without updating basis or falling back
   * to `lastSpotPrice` (prevents false 5bps basis breaker on late prints or round 1).
   */
  public onOraclePrint(oraclePrice: number, oracleTsMs: number): boolean {
    const histSpot = this.volatility.getPriceAtMs(
      oracleTsMs,
      STRATEGY_SPEC_V2_1.basis.historicalSpotToleranceSec,
    );
    if (histSpot === null) return false;
    return this.basis.onOraclePrint(oraclePrice, oracleTsMs, histSpot);
  }

  public onOrderbook(book: DualSideBook): void {
    this.bookBuffer.push(book);
  }

  /**
   * REST orderbook backfill after WS reconnect: compare version first and discard
   * if WS has already pushed a newer (or equal/fresher) snapshot.
   */
  public onRestOrderbook(book: DualSideBook): boolean {
    const latest = this.bookBuffer.getLatest(book.marketId);
    if (
      latest &&
      (book.version < latest.version ||
        (book.version === latest.version && book.updateTimestampMs <= latest.updateTimestampMs))
    ) {
      return false;
    }
    this.bookBuffer.push(book);
    return true;
  }

  /**
   * Compute P0-2 compliant sync metrics:
   * - `crossFeedSkewMs` is recorded for observability ONLY (never enters `syncLagMs`).
   * - `predictTransitLagMs` enters `syncLagMs` ONLY when server clock offset is calibrated;
   *   otherwise persisted for logging only.
   */
  public computeSyncMetrics(
    nowMs: number,
    book: DualSideBook,
  ): {
    binanceTickAgeMs: number;
    predictBookAgeMs: number;
    predictTransitLagMs: number | null;
    predictClockCalibrated: boolean;
    crossFeedSkewMs: number;
    syncLagMs: number;
  } {
    const binanceTickAgeMs =
      this.lastSpotRecvMs !== null ? Math.max(0, nowMs - this.lastSpotRecvMs) : 0;
    const hasValidBookTs = book.updateTimestampMs > 1_000_000_000_000;
    const predictBookAgeMs = hasValidBookTs ? Math.max(0, nowMs - book.updateTimestampMs) : 0;
    const crossFeedSkewMs =
      this.lastSpotRecvMs !== null ? Math.abs(this.lastSpotRecvMs - book.localRecvMs) : 0;

    const rawPredictTransitLagMs = hasValidBookTs
      ? Math.max(0, book.localRecvMs - book.updateTimestampMs)
      : null;
    const predictClockCalibrated = hasValidBookTs && this.predictClockOffsetMs !== null;
    const calibratedPredictTransitLagMs = predictClockCalibrated
      ? Math.max(0, book.localRecvMs + this.predictClockOffsetMs! - book.updateTimestampMs)
      : null;

    const syncLagMs =
      calibratedPredictTransitLagMs !== null
        ? Math.max(binanceTickAgeMs, calibratedPredictTransitLagMs)
        : binanceTickAgeMs;

    return {
      binanceTickAgeMs,
      predictBookAgeMs,
      predictTransitLagMs: calibratedPredictTransitLagMs ?? rawPredictTransitLagMs,
      predictClockCalibrated,
      crossFeedSkewMs,
      syncLagMs,
    };
  }

  /**
   * 1-second strategy heartbeat. Evaluates calibration snapshots, triggers, bump snapshots,
   * IOC fills, and 5s/15s markouts.
   */
  public onTick(nowMs: number): void {
    const currentDay = toUtcDay(nowMs);
    if (this.lastUtcDay !== null && currentDay > this.lastUtcDay && this.hooks.onUtcDayRollover) {
      const updated = this.hooks.onUtcDayRollover(currentDay, nowMs);
      this.setFrozenParams(updated);
    }
    this.lastUtcDay = currentDay;

    this.processPendingExecutions(nowMs);

    const round = this.activeRound;
    // Keep an ended market briefly for live state; a replacement can release it sooner.
    const activeMarketId = round && nowMs <= round.endsAtMs + 60_000 ? round.marketId : null;
    const pendingMarketIds = new Set(this.pendingExecutions.map((p) => p.signal.marketId));
    this.bookBuffer.retainMarkets(activeMarketId, pendingMarketIds);
    // Due targets were processed above. Future targets can still see the exact cutoff predecessor.
    if (activeMarketId !== null) {
      this.bookBuffer.trimBefore(activeMarketId, nowMs - PAPER_BOOK_LOOKBACK_MS);
    }

    if (this.persistLiveState) {
      this.writeLiveStateSnapshot(nowMs);
    }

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

    const sync = this.computeSyncMetrics(nowMs, book);
    this.store.recordSyncTelemetry({
      tsMs: nowMs,
      utcDay: currentDay,
      roundId: round.roundId,
      binanceTickAgeMs: sync.binanceTickAgeMs,
      predictBookAgeMs: sync.predictBookAgeMs,
      predictTransitLagMs: sync.predictTransitLagMs,
      predictClockCalibrated: sync.predictClockCalibrated,
      crossFeedSkewMs: sync.crossFeedSkewMs,
      syncLagMs: sync.syncLagMs,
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
    let capturedTaus = this.capturedCalTaus.get(round.roundId);
    for (const targetTau of STRATEGY_SPEC_V2_1.round.calibrationTargetTauSec) {
      if (capturedTaus?.has(targetTau)) continue;
      if (Math.abs(remainingSec - targetTau) <= 0.6) {
        if (!capturedTaus) {
          capturedTaus = new Set();
          rememberRound(this.capturedCalTaus, round.roundId, capturedTaus);
        }
        capturedTaus.add(targetTau);
        const breakerFlags: string[] = [];
        if (breakers.basisDeviationTripped) {
          breakerFlags.push(
            this.oracleMode === 'BOUNDARY'
              ? 'BASIS_DEVIATION_BOUNDARY_WARN'
              : 'BASIS_DEVIATION_BREAKER',
          );
        }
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
          syncLagMs: sync.syncLagMs,
          predictBookAgeMs: sync.predictBookAgeMs,
          binanceTickAgeMs: sync.binanceTickAgeMs,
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
      oracleMode: this.oracleMode,
      coldStart: vol.coldStart,
      tradingOpen: round.tradingOpen,
      feeRate,
      bumpDelayMs: round.delayMs ?? 0,
      syncLagMs: sync.syncLagMs,
      activeSyncGateMs: this.activeSyncGateMs,
      sigmaEff: vol.sigmaEff,
      spotRet10s: this.volatility.getRecentLogReturn(10),
      spotRet30s: this.volatility.getRecentLogReturn(30),
      momentumFirewallEnabled: this.momentumFirewallEnabled,
    });

    for (const sig of decision.emittedSignals) {
      this.store.insertTradeSignal(sig);
      const fillTargetMs = sig.t0Ms + sig.latencyMs;
      const bumpTargetMs = sig.t0Ms + (sig.bumpDelayMs ?? 0);
      this.pendingExecutions.push({
        signal: sig,
        feeRate,
        bumpTargetMs,
        bumpDone: false,
        bumpMid: null,
        bumpAsk: null,
        bumpSpread: null,
        bumpAskDepthUsd: null,
        fillTargetMs,
        fillDone: false,
        fillFraction: null,
        vwapFill: null,
        costFill: null,
        markout5sTargetMs: fillTargetMs + STRATEGY_SPEC_V2_1.execution.markoutHorizonsMs[0],
        markout5sDone: false,
        markout15sTargetMs: fillTargetMs + STRATEGY_SPEC_V2_1.execution.markoutHorizonsMs[1],
        markout15sDone: false,
      });
    }

    if (decision.emittedSignals.length > 0) {
      this.processPendingExecutions(nowMs);
    }
  }

  public processPendingExecutions(nowMs: number): void {
    for (let i = this.pendingExecutions.length - 1; i >= 0; i--) {
      const p = this.pendingExecutions[i]!;

      // P1-5: Speed-bump segment anchor (t0 -> t0 + delayMs)
      // delayMs <= 0 => write NULL (excluded from mean); otherwise de-vigged bumpMid - t0MStar
      if (!p.bumpDone && nowMs >= p.bumpTargetMs) {
        p.bumpDone = true;
        if ((p.signal.bumpDelayMs ?? 0) <= 0) {
          this.store.updateTradeBump({
            signalId: p.signal.signalId,
            bumpMid: null,
            bumpAsk: null,
            bumpSpread: null,
            bumpAskDepthUsd: null,
            markoutBump: null,
          });
        } else {
          const bookAtBump = this.bookBuffer.getSnapshotAt(p.signal.marketId, p.bumpTargetMs);
          if (bookAtBump) {
            const sideBump = p.signal.side === 'UP' ? bookAtBump.up : bookAtBump.down;
            const bumpMid = this.getSideMid(bookAtBump, p.signal.side);
            const bumpAsk = sideBump.bestAsk;
            const bumpSpread = sideBump.spread;
            const bumpAskDepthUsd = sideBump.topAskDepthUsd;
            const markoutBump = bumpMid !== null ? bumpMid - p.signal.t0MStar : null;
            p.bumpMid = bumpMid;
            p.bumpAsk = bumpAsk;
            p.bumpSpread = bumpSpread;
            p.bumpAskDepthUsd = bumpAskDepthUsd;
            this.store.updateTradeBump({
              signalId: p.signal.signalId,
              bumpMid,
              bumpAsk,
              bumpSpread,
              bumpAskDepthUsd,
              markoutBump,
            });
          } else {
            this.store.updateTradeBump({
              signalId: p.signal.signalId,
              bumpMid: null,
              bumpAsk: null,
              bumpSpread: null,
              bumpAskDepthUsd: null,
              markoutBump: null,
            });
          }
        }
      }

      // P1-6 + Item 1/6: Execution at t0 + Δt (strict NULL on missing book, NEVER pass []!)
      // Captures top-5 L2 asks for exact $25/$50 & slippage shadows, 150ms->500ms segment, and fill_spot_price.
      if (!p.fillDone && nowMs >= p.fillTargetMs) {
        const bookAtFill = this.bookBuffer.getSnapshotAt(p.signal.marketId, p.fillTargetMs);
        const fillSpotPrice = this.spotBuffer.getLatestInRange(p.signal.t0Ms, p.fillTargetMs);
        p.fillDone = true;
        if (bookAtFill === null) {
          p.fillFraction = null;
          p.vwapFill = null;
          p.costFill = null;
          this.store.updateTradeFill({
            signalId: p.signal.signalId,
            fillAtMs: p.fillTargetMs,
            fillFraction: null,
            filledShares: null,
            vwapFill: null,
            costFill: null,
            costFillByLevel: null,
            fillSkipReason: 'MISSING_BOOK_AT_FILL',
            fillSpotPrice,
          });
        } else {
          const sideFill = p.signal.side === 'UP' ? bookAtFill.up : bookAtFill.down;
          const asks = sideFill.asks;
          const fillRes = simulateIocFill(asks, p.signal.t0Ask, p.signal.qShares, p.feeRate);
          p.fillFraction = fillRes.fillFraction;
          p.vwapFill = fillRes.vwapFill;
          p.costFill = fillRes.costFill;

          const fillMid = this.getSideMid(bookAtFill, p.signal.side);
          const fillAsk = sideFill.bestAsk;
          const fillSpread = sideFill.spread;
          const fillAskDepthUsd = sideFill.topAskDepthUsd;

          // Item 6: Split t0+delayMs -> t0+500ms cancel/spread drift segment (only when latency > delayMs > 0)
          const hasPostBumpSeg =
            (p.signal.bumpDelayMs ?? 0) > 0 && p.signal.latencyMs > (p.signal.bumpDelayMs ?? 0);
          const postBumpMidDrift =
            hasPostBumpSeg && fillMid !== null && p.bumpMid !== null ? fillMid - p.bumpMid : null;
          const postBumpAskShift =
            hasPostBumpSeg && fillAsk !== null && p.bumpAsk !== null ? fillAsk - p.bumpAsk : null;
          const postBumpSpreadChange =
            hasPostBumpSeg && fillSpread !== null && p.bumpSpread !== null
              ? fillSpread - p.bumpSpread
              : null;
          const postBumpDepthChangeUsd =
            hasPostBumpSeg && p.bumpAskDepthUsd !== null
              ? fillAskDepthUsd - p.bumpAskDepthUsd
              : null;

          this.store.updateTradeFill({
            signalId: p.signal.signalId,
            fillAtMs: p.fillTargetMs,
            fillFraction: fillRes.fillFraction,
            filledShares: fillRes.filledShares,
            vwapFill: fillRes.vwapFill,
            costFill: fillRes.costFill,
            costFillByLevel: fillRes.costFillByLevel,
            fillSkipReason: null,
            fillL2AsksJson: JSON.stringify(asks.slice(0, 5)),
            fillSpotPrice,
            fillMid,
            fillAsk,
            fillSpread,
            fillAskDepthUsd,
            postBumpMidDrift,
            postBumpAskShift,
            postBumpSpreadChange,
            postBumpDepthChangeUsd,
          });
        }
      }

      // Post-fill markout segment (fill -> fill + 5s / + 15s)
      if (p.fillDone && !p.markout5sDone && nowMs >= p.markout5sTargetMs) {
        this.captureMarkout(p, 5, p.markout5sTargetMs);
        p.markout5sDone = true;
      }

      if (p.fillDone && !p.markout15sDone && nowMs >= p.markout15sTargetMs) {
        this.captureMarkout(p, 15, p.markout15sTargetMs);
        p.markout15sDone = true;
      }

      if (p.bumpDone && p.fillDone && p.markout5sDone && p.markout15sDone) {
        this.pendingExecutions.splice(i, 1);
      }
    }
  }

  private captureMarkout(p: PendingExecution, horizonSec: 5 | 15, targetMs: number): void {
    if (p.fillFraction === null) return;
    const book = this.bookBuffer.getSnapshotAt(p.signal.marketId, targetMs);
    if (!book) return;
    const mid = this.getSideMid(book, p.signal.side);
    if (mid === null) return;

    const gross =
      p.fillFraction > 0 && p.vwapFill !== null ? p.fillFraction * (mid - p.vwapFill) : 0;
    const net =
      p.fillFraction > 0 && p.costFill !== null ? p.fillFraction * (mid - p.costFill) : 0;
    // Item 2: Counterfactual markout on unfilled orders (fillFraction === 0)
    const unfilledMarkout = p.fillFraction === 0 ? mid - p.signal.t0Ask : null;

    this.store.updateTradeMarkout({
      signalId: p.signal.signalId,
      horizonSec,
      markoutMid: mid,
      markoutGross: gross,
      markoutNet: net,
      unfilledMarkout,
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
    roundEndsAtMs?: number,
  ): RoundOutcome {
    this.processPendingExecutions(resolvedAtMs);
    const outcome: RoundOutcome =
      endPrice > s0 ? 'UP' : endPrice < s0 ? 'DOWN' : 'FLAT';

    // Item 3: Compute exact settlement basis residual (endPrice vs estimated S_t at round end)
    let settlementBasisResidualBps: number | null = null;
    const endTs = roundEndsAtMs ?? resolvedAtMs;
    const spotAtEnd = this.volatility.getPriceAtMs(endTs, 2);
    if (spotAtEnd !== null && spotAtEnd > 0 && endPrice > 0) {
      const estStAtEnd = this.basis.estimateSt(spotAtEnd);
      if (estStAtEnd > 0) {
        settlementBasisResidualBps = Math.log(endPrice / estStAtEnd) * 1e4;
      }
    }

    this.store.resolveRound(roundId, endPrice, outcome, resolvedAtMs, settlementBasisResidualBps);
    this.trigger.resetRoundLocks(roundId);
    this.capturedCalTaus.delete(roundId);
    return outcome;
  }
}
