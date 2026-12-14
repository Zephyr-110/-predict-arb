import { EPOCH_START_MS } from '../config/epoch.ts';
import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { BasisEstimator, type BasisCheckpointState } from '../math/basis.ts';
import {
  buildSidePendingObservation,
  computeEntryCost0,
  simulateIocFill,
  type DualSideBook,
  type OrderLevel,
  type RoundOutcome,
  type Side,
} from '../math/orderbook.ts';
import {
  computeFullProbabilities,
  createPriorFusionParams,
  type FusionParams,
} from '../math/probability.ts';
import {
  SpotVolatilityEngine,
  type SpotTick,
  type VolatilityCheckpointState,
} from '../math/volatility.ts';
import {
  StrategyStore,
  toUtcDay,
  type RoundRecord,
  type TradeSignalRecord,
} from '../storage/store.ts';
import { RateLimitedLogger, type LogSink } from './paperGuards.ts';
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

export const DEFAULT_MAX_BOOK_STALENESS_MS = 3_000;
const PAPER_BOOK_LOOKBACK_MS = 30_000;
const DEFAULT_MAX_BOOK_FRAMES = 2_000;
const DEFAULT_MAX_HISTORY_ASK_LEVELS = 10;
const DEFAULT_MAX_SPOT_TICKS = 12_000;
const DEFAULT_PERP_STALE_TIMEOUT_MS = 30_000;
const DEFAULT_CHECKPOINT_INTERVAL_MS = 30_000;
const DEFAULT_CHECKPOINT_MAX_GAP_SEC = 30;
const EMPTY_LEVELS: readonly OrderLevel[] = Object.freeze([]);

interface BookSeries {
  frames: DualSideBook[];
  head: number;
}

/**
 * Rolling timestamped WS L2 orderbook history per market for exact t0 + delayMs,
 * t0 + Δt, and markout reconstruction.
 *
 * P1-6 invariant: NEVER leaks future state! Returns `null` if no snapshot exists with
 * `localRecvMs <= targetMs` (NEVER falls back to `arr[0]`).
 *
 * Memory hardening:
 * - Hard per-market cap (`maxFrames`, default 2000) with head-index batch compaction (no O(n) shift loops).
 * - Trims unused deep bid levels and excess ask levels from stored historical frames while preserving
 *   all scalar BBO/mid/spread/depth metrics and top-10 asks needed for IOC fill & L2 shadows.
 */
export class OrderbookHistoryBuffer {
  private readonly retentionMs: number;
  private readonly maxFrames: number;
  private readonly maxAskLevels: number;
  private readonly books = new Map<string, BookSeries>();

  constructor(
    retentionMs = 180_000,
    maxFrames = DEFAULT_MAX_BOOK_FRAMES,
    maxAskLevels = DEFAULT_MAX_HISTORY_ASK_LEVELS,
  ) {
    this.retentionMs = retentionMs;
    this.maxFrames = Math.max(2, maxFrames);
    this.maxAskLevels = Math.max(5, maxAskLevels);
  }

  private compactBookForHistory(book: DualSideBook): DualSideBook {
    const upAsks =
      book.up.asks.length > this.maxAskLevels
        ? book.up.asks.slice(0, this.maxAskLevels)
        : book.up.asks;
    const downAsks =
      book.down.asks.length > this.maxAskLevels
        ? book.down.asks.slice(0, this.maxAskLevels)
        : book.down.asks;
    return {
      marketId: book.marketId,
      version: book.version,
      updateTimestampMs: book.updateTimestampMs,
      localRecvMs: book.localRecvMs,
      up: {
        ...book.up,
        asks: upAsks,
        bids: EMPTY_LEVELS,
      },
      down: {
        ...book.down,
        asks: downAsks,
        bids: EMPTY_LEVELS,
      },
      mUStar: book.mUStar,
      mDStar: book.mDStar,
      pendingComparison: book.pendingComparison,
    };
  }

  public push(book: DualSideBook): void {
    let series = this.books.get(book.marketId);
    if (!series) {
      series = { frames: [], head: 0 };
      this.books.set(book.marketId, series);
    }
    const { frames } = series;
    frames.push(this.compactBookForHistory(book));

    const cutoff = book.localRecvMs - this.retentionMs;
    while (frames.length - series.head > 2 && frames[series.head]!.localRecvMs < cutoff) {
      series.head++;
    }
    if (frames.length - series.head > this.maxFrames) {
      series.head = frames.length - this.maxFrames;
    }
    if (
      series.head >= 128 &&
      (series.head * 2 >= frames.length || frames.length > this.maxFrames + 128)
    ) {
      frames.splice(0, series.head);
      series.head = 0;
    }
  }

  public getLatest(marketId: string): DualSideBook | null {
    const series = this.books.get(marketId);
    if (!series || series.frames.length <= series.head) return null;
    return series.frames[series.frames.length - 1]!;
  }

  /**
   * Reconstruct exact L2 book state as of `targetMs` (latest snapshot with
   * `targetMs - maxStalenessMs <= localRecvMs <= targetMs`).
   * Returns `null` if no snapshot <= targetMs exists (zero future leakage!) OR if the
   * latest snapshot is strictly older than `maxStalenessMs` (default 3000ms) relative to `targetMs`.
   */
  public getSnapshotAt(
    marketId: string,
    targetMs: number,
    maxStalenessMs: number = DEFAULT_MAX_BOOK_STALENESS_MS,
  ): DualSideBook | null {
    const series = this.books.get(marketId);
    if (!series || series.frames.length <= series.head) return null;
    const best = this.findSnapshotIndex(series.frames, series.head, targetMs);
    if (best < series.head) return null;
    const snap = series.frames[best]!;
    if (targetMs - snap.localRecvMs > maxStalenessMs) return null;
    return snap;
  }

  private findSnapshotIndex(arr: DualSideBook[], startIdx: number, targetMs: number): number {
    let lo = startIdx;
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
    const series = this.books.get(marketId);
    if (!series) return;
    // Keep the as-of snapshot at the cutoff even when the stream was quiet.
    const keepFrom = this.findSnapshotIndex(series.frames, series.head, cutoffMs);
    const dropCount = keepFrom > series.head ? keepFrom : series.head;
    if (dropCount > 0) {
      series.frames.splice(0, dropCount);
      series.head = 0;
    }
  }

  public getStats(): { marketCount: number; frameCount: number } {
    let frameCount = 0;
    for (const series of this.books.values()) {
      frameCount += series.frames.length - series.head;
    }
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
 * - Hard upper bound (`maxTicks`, default 12000) with head-index batch compaction (no O(n) shift loops).
 */
export class SpotHistoryBuffer {
  private readonly retentionMs: number;
  private readonly maxTicks: number;
  private readonly ticks: Array<{ localRecvMs: number; price: number }> = [];
  private head = 0;

  constructor(retentionMs = 60_000, maxTicks = DEFAULT_MAX_SPOT_TICKS) {
    this.retentionMs = retentionMs;
    this.maxTicks = Math.max(2, maxTicks);
  }

  public push(localRecvMs: number, price: number): void {
    if (!Number.isFinite(localRecvMs) || !Number.isFinite(price) || price <= 0) return;
    if (
      this.ticks.length === this.head ||
      localRecvMs >= this.ticks[this.ticks.length - 1]!.localRecvMs
    ) {
      this.ticks.push({ localRecvMs, price });
    } else if (
      localRecvMs < this.ticks[this.head]!.localRecvMs &&
      this.ticks.length - this.head >= this.maxTicks
    ) {
      return;
    } else {
      let idx = this.ticks.length - 1;
      while (idx > this.head && this.ticks[idx - 1]!.localRecvMs > localRecvMs) idx--;
      this.ticks.splice(idx, 0, { localRecvMs, price });
    }
    const cutoff = this.ticks[this.ticks.length - 1]!.localRecvMs - this.retentionMs;
    while (
      this.ticks.length - this.head > 2 &&
      this.ticks[this.head]!.localRecvMs < cutoff
    ) {
      this.head++;
    }
    if (this.ticks.length - this.head > this.maxTicks) {
      this.head = this.ticks.length - this.maxTicks;
    }
    if (
      this.head >= 256 &&
      (this.head * 2 >= this.ticks.length || this.head >= 1024)
    ) {
      this.ticks.splice(0, this.head);
      this.head = 0;
    }
  }

  /**
   * Latest accepted spot price strictly after `afterMsExclusive` and at or before `upToMsInclusive`.
   * Returns `null` if no fresh post-trigger tick exists (NEVER falls back to trigger-time spot price).
   */
  public getLatestInRange(afterMsExclusive: number, upToMsInclusive: number): number | null {
    if (this.ticks.length <= this.head || upToMsInclusive <= afterMsExclusive) return null;
    let lo = this.head;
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
    if (best < this.head) return null;
    const hit = this.ticks[best]!;
    return hit.localRecvMs > afterMsExclusive ? hit.price : null;
  }

  public getStats(): { tickCount: number } {
    return { tickCount: this.ticks.length - this.head };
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
  private readonly symbol: string;
  private readonly enableCheckpointing: boolean;
  private readonly checkpointIntervalMs: number;
  private readonly checkpointMaxGapSec: number;
  private readonly perpStaleTimeoutMs: number;
  private readonly rateLogger: RateLimitedLogger;
  private readonly hooks: PaperEngineHooks;

  private activeRound: ActiveRoundContext | null = null;
  private oracleMode: OracleMode = 'LIVE_STREAM';
  private lastPerpPrice: number | null = null;
  private lastPerpRecvMs: number | null = null;
  private lastSpotRecvMs: number | null = null;
  private binanceClockOffsetMs: number | null = null;
  private predictClockOffsetMs: number | null = null;
  private predictWsReconnects = 0;
  private binanceWsReconnects = 0;
  private lastUtcDay: string | null = null;
  private lastCheckpointSavedMs: number | null = null;

  public readonly volRestoredFromCheckpoint: boolean;
  public readonly checkpointGapSec: number | null;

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
      nowMs?: number;
      symbol?: string;
      enableCheckpointing?: boolean;
      checkpointIntervalMs?: number;
      checkpointMaxGapSec?: number;
      perpStaleTimeoutMs?: number;
      /** Clean epoch boundary in ms for loading frozen daily params (defaults to `EPOCH_START_MS`). */
      epochStartMs?: number;
      logger?: LogSink;
      hooks?: PaperEngineHooks;
    },
  ) {
    this.store = store;
    this.flatPayoutPrimary = options?.flatPayoutPrimary ?? store.flatPayoutPrimary;
    this.oracleMode = options?.oracleMode ?? 'LIVE_STREAM';
    this.persistLiveState = options?.persistLiveState ?? true;
    const startupNowMs = options?.nowMs ?? options?.processStartedAtMs ?? Date.now();
    this.processStartedAtMs = options?.processStartedAtMs ?? startupNowMs;
    this.symbol = (options?.symbol ?? 'BTCUSDT').toUpperCase();
    this.enableCheckpointing = options?.enableCheckpointing ?? this.persistLiveState;
    this.checkpointIntervalMs = options?.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
    this.checkpointMaxGapSec = options?.checkpointMaxGapSec ?? DEFAULT_CHECKPOINT_MAX_GAP_SEC;
    this.perpStaleTimeoutMs = options?.perpStaleTimeoutMs ?? DEFAULT_PERP_STALE_TIMEOUT_MS;
    this.rateLogger = new RateLimitedLogger({ intervalMs: 60_000, sink: options?.logger });
    this.hooks = options?.hooks ?? {};

    // P0: Clean-segment engine must ONLY eat clean-epoch-fitted daily params; otherwise fall back to prior defaults
    const epochStartMs = options?.epochStartMs ?? EPOCH_START_MS;
    const saved = this.store.getLatestDailyParams(undefined, { minTsMs: epochStartMs });
    if (saved) {
      this.fusionParams = saved.fusion;
      this.activeSyncGateMs = saved.syncGateMs;
      this.momentumFirewallEnabled = saved.momentumFirewallEnabled;
      this.lastUtcDay = saved.utcDay;
    }

    // Restore recent round locks from SQLite so mid-round restarts never duplicate/overwrite signals
    this.trigger.restoreRoundLocks(this.store.getRecentRoundSignalLocks());

    // Restore volatility & basis state when short-restart gap <= 30s AND checkpoint is post-epoch;
    // otherwise reject and enforce full 60m cold start
    let restored = false;
    let gapSec: number | null = null;
    if (this.enableCheckpointing) {
      const cp = this.store.loadEngineStateCheckpoint(this.symbol);
      if (cp) {
        gapSec = (startupNowMs - cp.savedAtMs) / 1000;
        if (cp.savedAtMs < epochStartMs) {
          this.rateLogger.warn(
            'CHECKPOINT_RESTORE',
            `[CHECKPOINT] Rejecting pre-epoch checkpoint (savedAtMs=${cp.savedAtMs} < epochStartMs=${epochStartMs}); falling back to full cold start`,
            startupNowMs,
          );
        } else if (gapSec >= 0 && gapSec <= this.checkpointMaxGapSec) {
          try {
            const volState = JSON.parse(cp.volStateJson) as VolatilityCheckpointState;
            const basisState = JSON.parse(cp.basisStateJson) as BasisCheckpointState;
            const volOk = this.volatility.restoreCheckpoint(volState, startupNowMs);
            if (volOk) {
              this.basis.restoreCheckpoint(basisState);
              restored = true;
              this.lastCheckpointSavedMs = cp.savedAtMs;
            }
          } catch (err) {
            this.rateLogger.warn(
              'CHECKPOINT_RESTORE',
              `[CHECKPOINT] Failed to parse saved checkpoint; falling back to full cold start: ${err instanceof Error ? err.message : String(err)}`,
              startupNowMs,
            );
          }
        }
      }
    }
    this.volRestoredFromCheckpoint = restored;
    this.checkpointGapSec = gapSec;
  }

  public saveStateCheckpoint(nowMs: number): boolean {
    if (this.volatility.getSnapshot().validSeconds === 0) return false;
    this.store.saveEngineStateCheckpoint({
      savedAtMs: nowMs,
      symbol: this.symbol,
      volStateJson: JSON.stringify(this.volatility.exportCheckpoint()),
      basisStateJson: JSON.stringify(this.basis.exportCheckpoint()),
    });
    this.lastCheckpointSavedMs = nowMs;
    return true;
  }

  public getEffectivePerpState(nowMs: number): {
    perpPrice: number | null;
    perpStale: boolean;
    perpAgeMs: number | null;
  } {
    if (this.lastPerpPrice === null || this.lastPerpRecvMs === null) {
      return { perpPrice: null, perpStale: false, perpAgeMs: null };
    }
    const ageMs = nowMs - this.lastPerpRecvMs;
    if (ageMs > this.perpStaleTimeoutMs) {
      return { perpPrice: null, perpStale: true, perpAgeMs: ageMs };
    }
    return { perpPrice: this.lastPerpPrice, perpStale: false, perpAgeMs: Math.max(0, ageMs) };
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
    const { perpPrice, perpStale } = this.getEffectivePerpState(nowMs);
    const breakers =
      spotPrice !== null
        ? this.basis.evaluateBreakers(spotPrice, perpPrice)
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
    if (perpStale) breakerFlags.push('PERP_FEED_STALE');
    if (this.predictClockOffsetMs === null) breakerFlags.push('PREDICT_CLOCK_UNCALIBRATED');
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
      volRestoredFromCheckpoint: this.volRestoredFromCheckpoint,
      checkpointGapSec: this.checkpointGapSec,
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

  public onPerpPrice(price: number, localRecvMs?: number): void {
    if (Number.isFinite(price) && price > 0) {
      this.lastPerpPrice = price;
      this.lastPerpRecvMs = localRecvMs ?? this.lastSpotRecvMs ?? Date.now();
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
   * Compute sync telemetry metrics:
   * - `crossFeedSkewMs` is recorded for observability ONLY (never enters `syncLagMs`).
   * - When `predictClockOffsetMs` is null (uncalibrated), NEVER silently degrade to
   *   `binanceTickAgeMs`: mark `syncSampleValid = false` and `syncLagMs = null` so K6
   *   does not accept untrusted samples.
   */
  public computeSyncMetrics(
    nowMs: number,
    book: DualSideBook,
  ): {
    binanceTickAgeMs: number;
    predictBookAgeMs: number;
    predictTransitLagMs: number | null;
    predictClockCalibrated: boolean;
    syncSampleValid: boolean;
    crossFeedSkewMs: number;
    syncLagMs: number | null;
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
    const clockCalibrated = this.predictClockOffsetMs !== null;
    const predictClockCalibrated = hasValidBookTs && clockCalibrated;
    const calibratedPredictTransitLagMs = predictClockCalibrated
      ? Math.max(0, book.localRecvMs + this.predictClockOffsetMs! - book.updateTimestampMs)
      : null;

    if (!clockCalibrated) {
      return {
        binanceTickAgeMs,
        predictBookAgeMs,
        predictTransitLagMs: rawPredictTransitLagMs,
        predictClockCalibrated: false,
        syncSampleValid: false,
        crossFeedSkewMs,
        syncLagMs: null,
      };
    }

    const syncLagMs =
      calibratedPredictTransitLagMs !== null
        ? Math.max(binanceTickAgeMs, calibratedPredictTransitLagMs)
        : binanceTickAgeMs;

    return {
      binanceTickAgeMs,
      predictBookAgeMs,
      predictTransitLagMs: calibratedPredictTransitLagMs,
      predictClockCalibrated,
      syncSampleValid: predictClockCalibrated,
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
    const trimCutoffMs = nowMs - PAPER_BOOK_LOOKBACK_MS;
    if (activeMarketId !== null) {
      this.bookBuffer.trimBefore(activeMarketId, trimCutoffMs);
    }
    for (const pendingMarketId of pendingMarketIds) {
      if (pendingMarketId !== activeMarketId) {
        this.bookBuffer.trimBefore(pendingMarketId, trimCutoffMs);
      }
    }

    if (this.persistLiveState) {
      this.writeLiveStateSnapshot(nowMs);
    }

    if (
      this.enableCheckpointing &&
      (this.lastCheckpointSavedMs === null ||
        nowMs - this.lastCheckpointSavedMs >= this.checkpointIntervalMs)
    ) {
      this.saveStateCheckpoint(nowMs);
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
    const { perpPrice, perpStale, perpAgeMs } = this.getEffectivePerpState(nowMs);
    if (perpStale) {
      this.rateLogger.warn(
        'PERP_STALE',
        `[PERP] Last perp price stale (${Math.round((perpAgeMs ?? 0) / 1000)}s > ${Math.round(this.perpStaleTimeoutMs / 1000)}s); treating perpPrice as null`,
        nowMs,
      );
    }
    const breakers = this.basis.evaluateBreakers(vol.lastSpotPrice, perpPrice);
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
      syncSampleValid: sync.syncSampleValid,
      crossFeedSkewMs: sync.crossFeedSkewMs,
      syncLagMs: sync.syncLagMs,
    });
    const effectiveSyncLagForTrigger = sync.syncLagMs ?? sync.binanceTickAgeMs;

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
        if (perpStale) breakerFlags.push('PERP_FEED_STALE');
        if (this.predictClockOffsetMs === null) breakerFlags.push('PREDICT_CLOCK_UNCALIBRATED');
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
          perpPrice,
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
          syncLagMs: effectiveSyncLagForTrigger,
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
      syncLagMs: effectiveSyncLagForTrigger,
      activeSyncGateMs: this.activeSyncGateMs,
      sigmaEff: vol.sigmaEff,
      spotRet10s: this.volatility.getRecentLogReturn(10),
      spotRet30s: this.volatility.getRecentLogReturn(30),
      momentumFirewallEnabled: this.momentumFirewallEnabled,
    });

    for (const sig of decision.emittedSignals) {
      const inserted = this.store.insertTradeSignal(sig);
      if (!inserted) continue;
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

          const fillPendingObs = buildSidePendingObservation(
            p.signal.side,
            bookAtFill.pendingComparison,
          );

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
            fillPendingComparisonJson: fillPendingObs ? JSON.stringify(fillPendingObs) : null,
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
