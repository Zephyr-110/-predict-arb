import { mkdirSync, statSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { EPOCH_START_MS, type TimestampRangeFilter } from '../config/epoch.ts';
import { computeSpecHash, STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { RateLimitedLogger, type LogSink } from '../engine/paperGuards.ts';
import {
  computeSettlementPayout,
  computeTradePnl,
  type RoundOutcome,
  type Side,
} from '../math/orderbook.ts';
import type { FlatTier, FusionParams } from '../math/probability.ts';
import { quantile } from '../math/stats.ts';

export type SignalTrack =
  | 'PRIMARY_500MS'
  | 'SHADOW_LAT_0MS'
  | 'SHADOW_LAT_200MS'
  | 'SHADOW_LAT_800MS'
  | 'SHADOW_LAT_1500MS'
  | 'SHADOW_EDGE_1PCT'
  | 'SHADOW_EDGE_3PCT'
  | 'SHADOW_EXCLUDED';

export interface RoundRecord {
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
  utcDay: string;
}

export interface CalibrationSnapshotRecord {
  roundId: string;
  marketId: string;
  utcDay: string;
  targetTauSec: number;
  actualTauSec: number;
  capturedAtMs: number;
  s0: number;
  spotPrice: number;
  perpPrice: number | null;
  oraclePrice: number | null;
  oracleTsMs: number | null;
  basisEwma: number;
  basisDevBps: number;
  basisInnovationBps: number;
  perpSpotSpreadBps: number | null;
  st: number;
  sigmaFast: number;
  sigmaSlow: number;
  sigmaEff: number;
  sSigma: number;
  coldStart: boolean;
  zScoreCenter: number;
  flatTier: FlatTier;
  pFlatHat: number;
  pContUp: number;
  pRawUp: number;
  pRawDn: number;
  upBid: number;
  upAsk: number;
  upMid: number;
  upSpread: number;
  upDepthUsd: number;
  upVwapAsk: number | null;
  upCost0: number | null;
  dnBid: number;
  dnAsk: number;
  dnMid: number;
  dnSpread: number;
  dnDepthUsd: number;
  dnVwapAsk: number | null;
  dnCost0: number | null;
  mUStar: number;
  mDStar: number;
  deltaLogitUp: number;
  alphaFrozen: number;
  gammaFrozen: number;
  qUp: number;
  qDn: number;
  pFinalUp: number;
  pFinalDn: number;
  netEdgeUp: number | null;
  netEdgeDn: number | null;
  syncLagMs: number;
  predictBookAgeMs: number;
  binanceTickAgeMs: number;
  breakerFlags: string[];
}

export interface TradeSignalRecord {
  signalId: string;
  roundId: string;
  marketId: string;
  utcDay: string;
  track: SignalTrack;
  isPrimary: boolean;
  excluded: boolean;
  exclusionReasons: string[];
  boundaryBasisWarn?: boolean;
  momentumTagged: boolean;
  momentumBlocked: boolean;
  spotRet10s: number | null;
  spotRet30s: number | null;
  edgeThreshold: number;
  latencyMs: number;
  bumpDelayMs?: number;
  t0Ms: number;
  remainingSec: number;
  side: Side;
  qShares: number;
  t0Bid: number;
  t0Ask: number;
  t0Mid: number;
  t0MStar: number;
  t0Spread: number;
  t0DepthUsd: number;
  t0VwapAsk: number;
  t0Cost0: number;
  pFinal: number;
  netEdge: number;
  deltaLogit: number;
  syncLagMs: number;
  t0PendingComparisonJson?: string | null;
}

export interface FillUpdate {
  signalId: string;
  fillAtMs: number;
  fillFraction: number | null;
  filledShares: number | null;
  vwapFill: number | null;
  costFill: number | null;
  costFillByLevel: number | null;
  fillSkipReason?: string | null;
  fillL2AsksJson?: string | null;
  fillPendingComparisonJson?: string | null;
  fillSpotPrice?: number | null;
  fillMid?: number | null;
  fillAsk?: number | null;
  fillSpread?: number | null;
  fillAskDepthUsd?: number | null;
  postBumpMidDrift?: number | null;
  postBumpAskShift?: number | null;
  postBumpSpreadChange?: number | null;
  postBumpDepthChangeUsd?: number | null;
}

export interface BumpMarkoutUpdate {
  signalId: string;
  bumpMid: number | null;
  bumpAsk: number | null;
  bumpSpread?: number | null;
  bumpAskDepthUsd?: number | null;
  markoutBump: number | null;
}

export interface MarkoutUpdate {
  signalId: string;
  horizonSec: 5 | 15;
  markoutMid: number | null;
  markoutGross: number | null;
  markoutNet: number | null;
  unfilledMarkout?: number | null;
}

export interface DailyParamsRecord {
  utcDay: string;
  frozenAtMs: number;
  alpha: number;
  gamma: number;
  gammaSe: number | null;
  gammaProbGt010: number | null;
  flatNearAlpha: number;
  flatNearBeta: number;
  flatFarAlpha: number;
  flatFarBeta: number;
  syncGateMs: number;
  syncGateFrozen: boolean;
  momentumFirewallEnabled: boolean;
  momentumTaggedN: number;
  momentumDiffUsd: number | null;
  trainRounds: number;
  /** Clean epoch boundary (ms) used when fitting this row (`null`/undefined for legacy pre-patch rows). */
  epochStartMs?: number | null;
}

export interface ResolvedCalibrationRow {
  roundId: string;
  utcDay: string;
  targetTauSec: number;
  flatTier: FlatTier;
  pContUp: number;
  mUStar: number;
  qUp: number;
  pFinalUp: number;
  pFlatHat: number;
  outcome: RoundOutcome;
  yUp: number;
  yUpFlat05: number;
}

export interface ResolvedTradeRow {
  signalId: string;
  roundId: string;
  utcDay: string;
  track: SignalTrack;
  isPrimary: boolean;
  excluded: boolean;
  exclusionReasons: string[];
  boundaryBasisWarn: boolean;
  momentumTagged: boolean;
  momentumBlocked: boolean;
  side: Side;
  latencyMs: number;
  bumpDelayMs: number;
  t0Ms: number;
  fillFraction: number | null;
  fillSkipReason: string | null;
  costFill: number | null;
  bumpMid: number | null;
  bumpAsk: number | null;
  markoutBump: number | null;
  markout5sGross: number | null;
  markout5sNet: number | null;
  markout15sGross: number | null;
  markout15sNet: number | null;
  outcome: RoundOutcome;
  pnlFlat0: number | null;
  pnlFlat05: number | null;
  pnlPrimary: number | null;
}

export interface LiveStateRecord {
  updatedAtMs: number;
  processStartedAtMs: number;
  roundId: string | null;
  marketId: string | null;
  symbol: string | null;
  startsAtMs: number | null;
  endsAtMs: number | null;
  remainingSec: number | null;
  s0: number | null;
  spotPrice: number | null;
  st: number | null;
  distanceBps: number | null;
  upAsk: number | null;
  dnAsk: number | null;
  upBid: number | null;
  dnBid: number | null;
  spread: number | null;
  sigmaFast: number | null;
  sigmaSlow: number | null;
  sigmaEff: number | null;
  basisEwmaBps: number | null;
  basisDevBps: number | null;
  perpSpotSpreadBps: number | null;
  coldStart: boolean;
  coldStartMinutes: number;
  breakerFlags: string[];
  wsReconnectCount: number;
  predictWsReconnects: number;
  binanceWsReconnects: number;
  oracleMode: string;
  volRestoredFromCheckpoint?: boolean;
  checkpointGapSec?: number | null;
}

export interface EngineStateCheckpointRecord {
  savedAtMs: number;
  symbol: string;
  volStateJson: string;
  basisStateJson: string;
}

export interface RoundSignalLockRow {
  roundId: string;
  track: SignalTrack;
  exclusionReasons: string[];
}

export interface JsonlStats {
  queueLength: number;
  maxQueueSize: number;
  droppedCount: number;
  writeErrorCount: number;
}

export interface StrategyStoreOptions {
  jsonlDir?: string | null;
  flatPayoutPrimary?: number;
  maxJsonlQueueSize?: number;
  jsonlWarnIntervalMs?: number;
  logger?: LogSink;
  appendFileFn?: (path: string, data: string, encoding: BufferEncoding) => Promise<void>;
}

export interface SyncTelemetrySample {
  tsMs: number;
  utcDay: string;
  roundId: string | null;
  binanceTickAgeMs: number;
  predictBookAgeMs: number;
  predictTransitLagMs?: number | null;
  predictClockCalibrated?: boolean;
  syncSampleValid?: boolean;
  crossFeedSkewMs: number;
  syncLagMs: number | null;
}

interface MinuteSyncBucket {
  minuteTsMs: number;
  utcDay: string;
  syncLags: number[];
  invalidCount: number;
  binanceAges: number[];
  predictTransits: number[];
  crossSkews: number[];
}

export function toUtcDay(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

/**
 * Persistent SQLite (node:sqlite) + async buffered JSONL audit store.
 *
 * Optimizations & migration guarantees:
 * - Caches all hot prepared statements on initialization.
 * - Aggregates sync telemetry in memory per minute and batch-writes 1 row/minute to `sync_telemetry_1m`.
 * - Async non-blocking JSONL append queue with flush support.
 * - Idempotent `ALTER TABLE ADD COLUMN` migrations for existing v2.1 SQLite files.
 */
const DEFAULT_JOURNAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_MAX_JSONL_QUEUE_SIZE = 1000;
const JSONL_DRAIN_BATCH_LIMIT = 64;

export class StrategyStore {
  public readonly dbPath: string;
  public readonly db: DatabaseSync;
  public readonly flatPayoutPrimary: number;
  private readonly jsonlDir: string | null;
  private readonly maxJsonlQueueSize: number;
  private readonly appendFileFn: (
    path: string,
    data: string,
    encoding: BufferEncoding,
  ) => Promise<void>;
  private readonly rateLogger: RateLimitedLogger;
  private readonly jsonlQueue: Array<{ filePath: string; line: string }> = [];
  private jsonlHead = 0;
  private jsonlDrainPromise: Promise<void> | null = null;
  private jsonlDroppedCount = 0;
  private jsonlWriteErrorCount = 0;
  private pendingSyncBucket: MinuteSyncBucket | null = null;

  // Cached prepared statements (P2-1)
  private stmtRecordRun!: StatementSync;
  private stmtUpsertRound!: StatementSync;
  private stmtUpdateRoundS0!: StatementSync;
  private stmtInsertCal!: StatementSync;
  private stmtInsertSig!: StatementSync;
  private stmtUpdateFill!: StatementSync;
  private stmtUpdateBump!: StatementSync;
  private stmtUpdateMarkout5!: StatementSync;
  private stmtUpdateMarkout15!: StatementSync;
  private stmtUpsertSync1m!: StatementSync;
  private stmtUpsertLiveState!: StatementSync;
  private stmtSaveDailyParams!: StatementSync;
  private stmtUpsertCheckpoint!: StatementSync;
  private stmtLoadCheckpoint!: StatementSync;
  private stmtResolveRound!: StatementSync;
  private stmtResolveCal!: StatementSync;
  private stmtSelectRoundSigs!: StatementSync;
  private stmtResolveSig!: StatementSync;
  private stmtCheckpointPassive!: StatementSync;
  private stmtCheckpointTruncate!: StatementSync;
  private stmtMarkRoundExpired!: StatementSync;
  private stmtIsRoundSettled!: StatementSync;
  private stmtObservedDays!: StatementSync;
  private stmtObservedDaysSince!: StatementSync;

  constructor(dbPath: string, options?: StrategyStoreOptions) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.jsonlDir = options?.jsonlDir ?? null;
    if (this.jsonlDir) {
      mkdirSync(this.jsonlDir, { recursive: true });
    }
    this.maxJsonlQueueSize = Math.max(1, options?.maxJsonlQueueSize ?? DEFAULT_MAX_JSONL_QUEUE_SIZE);
    this.appendFileFn = options?.appendFileFn ?? ((p, data, enc) => appendFile(p, data, enc));
    this.rateLogger = new RateLimitedLogger({
      intervalMs: options?.jsonlWarnIntervalMs ?? 60_000,
      sink: options?.logger,
    });
    this.flatPayoutPrimary =
      options?.flatPayoutPrimary ?? STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault;

    this.db = new DatabaseSync(dbPath);
    this.db.exec(
      `PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = ${DEFAULT_JOURNAL_SIZE_LIMIT_BYTES};`,
    );
    this.initSchema();
    this.migrateSchema();
    this.prepareStatements();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        spec_version TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        started_at_ms INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        mode TEXT NOT NULL,
        flat_payout_primary REAL NOT NULL,
        vol_restored_from_checkpoint INTEGER NOT NULL DEFAULT 0,
        checkpoint_gap_sec REAL
      );

      CREATE TABLE IF NOT EXISTS rounds (
        round_id TEXT PRIMARY KEY,
        market_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        starts_at_ms INTEGER NOT NULL,
        ends_at_ms INTEGER NOT NULL,
        s0 REAL NOT NULL,
        end_price REAL,
        outcome TEXT,
        fee_rate_bps REAL NOT NULL,
        delay_ms REAL,
        is_removal_locked INTEGER,
        price_feed_provider TEXT NOT NULL,
        resolved_at_ms INTEGER,
        settlement_expired_at_ms INTEGER,
        utc_day TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS calibration_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        round_id TEXT NOT NULL,
        market_id TEXT NOT NULL,
        utc_day TEXT NOT NULL,
        target_tau_sec INTEGER NOT NULL,
        actual_tau_sec REAL NOT NULL,
        captured_at_ms INTEGER NOT NULL,
        s0 REAL NOT NULL,
        spot_price REAL NOT NULL,
        perp_price REAL,
        oracle_price REAL,
        oracle_ts_ms INTEGER,
        basis_ewma REAL NOT NULL,
        basis_dev_bps REAL NOT NULL,
        basis_innovation_bps REAL NOT NULL,
        perp_spot_spread_bps REAL,
        st REAL NOT NULL,
        sigma_fast REAL NOT NULL,
        sigma_slow REAL NOT NULL,
        sigma_eff REAL NOT NULL,
        s_sigma REAL NOT NULL,
        cold_start INTEGER NOT NULL,
        z_score_center REAL NOT NULL,
        flat_tier TEXT NOT NULL,
        p_flat_hat REAL NOT NULL,
        p_cont_up REAL NOT NULL,
        p_raw_up REAL NOT NULL,
        p_raw_dn REAL NOT NULL,
        up_bid REAL NOT NULL,
        up_ask REAL NOT NULL,
        up_mid REAL NOT NULL,
        up_spread REAL NOT NULL,
        up_depth_usd REAL NOT NULL,
        up_vwap_ask REAL,
        up_cost0 REAL,
        dn_bid REAL NOT NULL,
        dn_ask REAL NOT NULL,
        dn_mid REAL NOT NULL,
        dn_spread REAL NOT NULL,
        dn_depth_usd REAL NOT NULL,
        dn_vwap_ask REAL,
        dn_cost0 REAL,
        m_u_star REAL NOT NULL,
        m_d_star REAL NOT NULL,
        delta_logit_up REAL NOT NULL,
        alpha_frozen REAL NOT NULL,
        gamma_frozen REAL NOT NULL,
        q_up REAL NOT NULL,
        q_dn REAL NOT NULL,
        p_final_up REAL NOT NULL,
        p_final_dn REAL NOT NULL,
        net_edge_up REAL,
        net_edge_dn REAL,
        sync_lag_ms REAL NOT NULL,
        predict_book_age_ms REAL NOT NULL,
        binance_tick_age_ms REAL NOT NULL,
        breaker_flags_json TEXT NOT NULL,
        outcome TEXT,
        y_up REAL,
        y_dn REAL,
        y_up_flat05 REAL,
        y_dn_flat05 REAL,
        UNIQUE(round_id, target_tau_sec)
      );

      CREATE TABLE IF NOT EXISTS trade_signals (
        signal_id TEXT PRIMARY KEY,
        round_id TEXT NOT NULL,
        market_id TEXT NOT NULL,
        utc_day TEXT NOT NULL,
        track TEXT NOT NULL,
        is_primary INTEGER NOT NULL,
        excluded INTEGER NOT NULL,
        exclusion_reasons_json TEXT NOT NULL,
        boundary_basis_warn INTEGER NOT NULL DEFAULT 0,
        momentum_tagged INTEGER NOT NULL,
        momentum_blocked INTEGER NOT NULL,
        spot_ret_10s REAL,
        spot_ret_30s REAL,
        edge_threshold REAL NOT NULL,
        latency_ms INTEGER NOT NULL,
        bump_delay_ms REAL NOT NULL DEFAULT 0,
        t0_ms INTEGER NOT NULL,
        remaining_sec REAL NOT NULL,
        side TEXT NOT NULL,
        q_shares REAL NOT NULL,
        t0_bid REAL NOT NULL,
        t0_ask REAL NOT NULL,
        t0_mid REAL NOT NULL,
        t0_m_star REAL NOT NULL,
        t0_spread REAL NOT NULL,
        t0_depth_usd REAL NOT NULL,
        t0_vwap_ask REAL NOT NULL,
        t0_cost0 REAL NOT NULL,
        p_final REAL NOT NULL,
        net_edge REAL NOT NULL,
        delta_logit REAL NOT NULL,
        sync_lag_ms REAL NOT NULL,
        t0_pending_comparison_json TEXT,
        fill_at_ms INTEGER,
        fill_fraction REAL,
        filled_shares REAL,
        fill_skip_reason TEXT,
        fill_pending_comparison_json TEXT,
        fill_spot_price REAL,
        vwap_fill REAL,
        cost_fill REAL,
        cost_fill_by_level REAL,
        bump_mid REAL,
        bump_ask REAL,
        markout_bump REAL,
        markout_5s_mid REAL,
        markout_5s_gross REAL,
        markout_5s_net REAL,
        markout_15s_mid REAL,
        markout_15s_gross REAL,
        markout_15s_net REAL,
        outcome TEXT,
        pnl_flat0 REAL,
        pnl_flat05 REAL,
        pnl_primary REAL,
        resolved INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS sync_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL,
        utc_day TEXT NOT NULL,
        round_id TEXT,
        binance_tick_age_ms REAL NOT NULL,
        predict_book_age_ms REAL NOT NULL,
        predict_transit_lag_ms REAL,
        predict_clock_calibrated INTEGER,
        cross_feed_skew_ms REAL NOT NULL,
        sync_lag_ms REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_telemetry_1m (
        minute_ts_ms INTEGER PRIMARY KEY,
        utc_day TEXT NOT NULL,
        sample_count INTEGER NOT NULL,
        invalid_sample_count INTEGER NOT NULL DEFAULT 0,
        sync_p50_ms REAL NOT NULL,
        sync_p95_ms REAL NOT NULL,
        sync_p99_ms REAL NOT NULL,
        sync_max_ms REAL NOT NULL,
        binance_age_p95_ms REAL NOT NULL,
        predict_transit_p95_ms REAL,
        cross_skew_p95_ms REAL NOT NULL,
        samples_ms_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS live_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        updated_at_ms INTEGER NOT NULL,
        process_started_at_ms INTEGER NOT NULL,
        round_id TEXT,
        market_id TEXT,
        symbol TEXT,
        starts_at_ms INTEGER,
        ends_at_ms INTEGER,
        remaining_sec REAL,
        s0 REAL,
        spot_price REAL,
        st REAL,
        distance_bps REAL,
        up_ask REAL,
        dn_ask REAL,
        up_bid REAL,
        dn_bid REAL,
        spread REAL,
        sigma_fast REAL,
        sigma_slow REAL,
        sigma_eff REAL,
        basis_ewma_bps REAL,
        basis_dev_bps REAL,
        perp_spot_spread_bps REAL,
        cold_start INTEGER NOT NULL,
        cold_start_minutes INTEGER NOT NULL,
        breaker_flags_json TEXT NOT NULL,
        ws_reconnect_count INTEGER NOT NULL DEFAULT 0,
        predict_ws_reconnects INTEGER NOT NULL DEFAULT 0,
        binance_ws_reconnects INTEGER NOT NULL DEFAULT 0,
        oracle_mode TEXT,
        vol_restored_from_checkpoint INTEGER NOT NULL DEFAULT 0,
        checkpoint_gap_sec REAL
      );

      CREATE TABLE IF NOT EXISTS engine_state_checkpoint (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        saved_at_ms INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        vol_state_json TEXT NOT NULL,
        basis_state_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS daily_params (
        utc_day TEXT PRIMARY KEY,
        frozen_at_ms INTEGER NOT NULL,
        alpha REAL NOT NULL,
        gamma REAL NOT NULL,
        gamma_se REAL,
        gamma_prob_gt_010 REAL,
        flat_near_alpha REAL NOT NULL,
        flat_near_beta REAL NOT NULL,
        flat_far_alpha REAL NOT NULL,
        flat_far_beta REAL NOT NULL,
        sync_gate_ms REAL NOT NULL,
        sync_gate_frozen INTEGER NOT NULL,
        momentum_firewall_enabled INTEGER NOT NULL,
        momentum_tagged_n INTEGER NOT NULL,
        momentum_diff_usd REAL,
        train_rounds INTEGER NOT NULL,
        epoch_start_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_cal_day ON calibration_snapshots(utc_day);
      CREATE INDEX IF NOT EXISTS idx_cal_round ON calibration_snapshots(round_id);
      CREATE INDEX IF NOT EXISTS idx_sig_track ON trade_signals(track, resolved);
      CREATE INDEX IF NOT EXISTS idx_sig_round ON trade_signals(round_id);
      CREATE INDEX IF NOT EXISTS idx_sync_day ON sync_telemetry(utc_day);
      CREATE INDEX IF NOT EXISTS idx_sync1m_day ON sync_telemetry_1m(utc_day);
    `);
  }

  /**
   * Idempotent schema migrations for upgrading existing v2.1 SQLite files cleanly.
   */
  private migrateSchema(): void {
    const ensureColumns = (table: string, defs: ReadonlyArray<readonly [string, string]>): void => {
      const existing = new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      for (const [col, sqlType] of defs) {
        if (!existing.has(col)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${sqlType}`);
        }
      }
    };

    ensureColumns('runs', [
      ['vol_restored_from_checkpoint', 'INTEGER NOT NULL DEFAULT 0'],
      ['checkpoint_gap_sec', 'REAL'],
    ]);
    ensureColumns('live_state', [
      ['vol_restored_from_checkpoint', 'INTEGER NOT NULL DEFAULT 0'],
      ['checkpoint_gap_sec', 'REAL'],
    ]);
    ensureColumns('rounds', [
      ['is_removal_locked', 'INTEGER'],
      ['settlement_basis_residual_bps', 'REAL'],
      ['settlement_expired_at_ms', 'INTEGER'],
    ]);
    ensureColumns('trade_signals', [
      ['boundary_basis_warn', 'INTEGER NOT NULL DEFAULT 0'],
      ['bump_delay_ms', 'REAL NOT NULL DEFAULT 0'],
      ['fill_skip_reason', 'TEXT'],
      ['fill_l2_asks_json', 'TEXT'],
      ['fill_spot_price', 'REAL'],
      ['bump_mid', 'REAL'],
      ['bump_ask', 'REAL'],
      ['bump_spread', 'REAL'],
      ['bump_ask_depth_usd', 'REAL'],
      ['markout_bump', 'REAL'],
      ['fill_mid', 'REAL'],
      ['fill_ask', 'REAL'],
      ['fill_spread', 'REAL'],
      ['fill_ask_depth_usd', 'REAL'],
      ['post_bump_mid_drift', 'REAL'],
      ['post_bump_ask_shift', 'REAL'],
      ['post_bump_spread_change', 'REAL'],
      ['post_bump_depth_change_usd', 'REAL'],
      ['unfilled_markout_5s', 'REAL'],
      ['unfilled_markout_15s', 'REAL'],
      ['t0_pending_comparison_json', 'TEXT'],
      ['fill_pending_comparison_json', 'TEXT'],
    ]);
    ensureColumns('sync_telemetry', [
      ['predict_transit_lag_ms', 'REAL'],
      ['predict_clock_calibrated', 'INTEGER'],
    ]);
    ensureColumns('sync_telemetry_1m', [
      ['invalid_sample_count', 'INTEGER NOT NULL DEFAULT 0'],
    ]);
    ensureColumns('daily_params', [['epoch_start_ms', 'INTEGER']]);
  }

  private prepareStatements(): void {
    this.stmtRecordRun = this.db.prepare(`
      INSERT OR REPLACE INTO runs (
        run_id, spec_version, spec_hash, started_at_ms, symbol, mode,
        flat_payout_primary, vol_restored_from_checkpoint, checkpoint_gap_sec
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.stmtUpsertRound = this.db.prepare(`
      INSERT OR IGNORE INTO rounds (
        round_id, market_id, symbol, starts_at_ms, ends_at_ms, s0,
        fee_rate_bps, delay_ms, is_removal_locked, price_feed_provider, utc_day
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.stmtUpdateRoundS0 = this.db.prepare(`
      UPDATE rounds SET s0 = ? WHERE round_id = ?
    `);

    this.stmtInsertCal = this.db.prepare(`
      INSERT OR IGNORE INTO calibration_snapshots (
        round_id, market_id, utc_day, target_tau_sec, actual_tau_sec, captured_at_ms,
        s0, spot_price, perp_price, oracle_price, oracle_ts_ms,
        basis_ewma, basis_dev_bps, basis_innovation_bps, perp_spot_spread_bps, st,
        sigma_fast, sigma_slow, sigma_eff, s_sigma, cold_start,
        z_score_center, flat_tier, p_flat_hat, p_cont_up, p_raw_up, p_raw_dn,
        up_bid, up_ask, up_mid, up_spread, up_depth_usd, up_vwap_ask, up_cost0,
        dn_bid, dn_ask, dn_mid, dn_spread, dn_depth_usd, dn_vwap_ask, dn_cost0,
        m_u_star, m_d_star, delta_logit_up, alpha_frozen, gamma_frozen,
        q_up, q_dn, p_final_up, p_final_dn, net_edge_up, net_edge_dn,
        sync_lag_ms, predict_book_age_ms, binance_tick_age_ms, breaker_flags_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `);

    this.stmtInsertSig = this.db.prepare(`
      INSERT OR IGNORE INTO trade_signals (
        signal_id, round_id, market_id, utc_day, track, is_primary, excluded,
        exclusion_reasons_json, boundary_basis_warn, momentum_tagged, momentum_blocked,
        spot_ret_10s, spot_ret_30s, edge_threshold, latency_ms, bump_delay_ms,
        t0_ms, remaining_sec, side, q_shares,
        t0_bid, t0_ask, t0_mid, t0_m_star, t0_spread, t0_depth_usd,
        t0_vwap_ask, t0_cost0, p_final, net_edge, delta_logit, sync_lag_ms,
        t0_pending_comparison_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?
      )
    `);

    this.stmtUpdateFill = this.db.prepare(`
      UPDATE trade_signals
      SET fill_at_ms = ?, fill_fraction = ?, filled_shares = ?, fill_skip_reason = ?,
          vwap_fill = ?, cost_fill = ?, cost_fill_by_level = ?,
          fill_l2_asks_json = ?, fill_pending_comparison_json = ?, fill_spot_price = ?, fill_mid = ?, fill_ask = ?, fill_spread = ?, fill_ask_depth_usd = ?,
          post_bump_mid_drift = ?, post_bump_ask_shift = ?, post_bump_spread_change = ?, post_bump_depth_change_usd = ?
      WHERE signal_id = ?
    `);

    this.stmtUpdateBump = this.db.prepare(`
      UPDATE trade_signals
      SET bump_mid = ?, bump_ask = ?, bump_spread = ?, bump_ask_depth_usd = ?, markout_bump = ?
      WHERE signal_id = ?
    `);

    this.stmtUpdateMarkout5 = this.db.prepare(`
      UPDATE trade_signals
      SET markout_5s_mid = ?, markout_5s_gross = ?, markout_5s_net = ?, unfilled_markout_5s = ?
      WHERE signal_id = ?
    `);

    this.stmtUpdateMarkout15 = this.db.prepare(`
      UPDATE trade_signals
      SET markout_15s_mid = ?, markout_15s_gross = ?, markout_15s_net = ?, unfilled_markout_15s = ?
      WHERE signal_id = ?
    `);

    this.stmtUpsertSync1m = this.db.prepare(`
      INSERT OR REPLACE INTO sync_telemetry_1m (
        minute_ts_ms, utc_day, sample_count, invalid_sample_count,
        sync_p50_ms, sync_p95_ms, sync_p99_ms, sync_max_ms,
        binance_age_p95_ms, predict_transit_p95_ms, cross_skew_p95_ms, samples_ms_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.stmtUpsertLiveState = this.db.prepare(`
      INSERT OR REPLACE INTO live_state (
        id, updated_at_ms, process_started_at_ms,
        round_id, market_id, symbol, starts_at_ms, ends_at_ms, remaining_sec,
        s0, spot_price, st, distance_bps,
        up_ask, dn_ask, up_bid, dn_bid, spread,
        sigma_fast, sigma_slow, sigma_eff,
        basis_ewma_bps, basis_dev_bps, perp_spot_spread_bps,
        cold_start, cold_start_minutes, breaker_flags_json,
        ws_reconnect_count, predict_ws_reconnects, binance_ws_reconnects, oracle_mode,
        vol_restored_from_checkpoint, checkpoint_gap_sec
      ) VALUES (
        1, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?
      )
    `);

    this.stmtSaveDailyParams = this.db.prepare(`
      INSERT OR REPLACE INTO daily_params (
        utc_day, frozen_at_ms, alpha, gamma, gamma_se, gamma_prob_gt_010,
        flat_near_alpha, flat_near_beta, flat_far_alpha, flat_far_beta,
        sync_gate_ms, sync_gate_frozen, momentum_firewall_enabled,
        momentum_tagged_n, momentum_diff_usd, train_rounds, epoch_start_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.stmtUpsertCheckpoint = this.db.prepare(`
      INSERT OR REPLACE INTO engine_state_checkpoint (
        id, saved_at_ms, symbol, vol_state_json, basis_state_json
      ) VALUES (1, ?, ?, ?, ?)
    `);

    this.stmtLoadCheckpoint = this.db.prepare(`
      SELECT saved_at_ms, symbol, vol_state_json, basis_state_json
      FROM engine_state_checkpoint
      WHERE id = 1
    `);

    this.stmtResolveRound = this.db.prepare(`
      UPDATE rounds
      SET end_price = ?, outcome = ?, resolved_at_ms = ?, settlement_basis_residual_bps = ?
      WHERE round_id = ?
    `);

    this.stmtResolveCal = this.db.prepare(`
      UPDATE calibration_snapshots
      SET outcome = ?, y_up = ?, y_dn = ?, y_up_flat05 = ?, y_dn_flat05 = ?
      WHERE round_id = ?
    `);

    this.stmtSelectRoundSigs = this.db.prepare(`
      SELECT signal_id, side, fill_fraction, cost_fill
      FROM trade_signals
      WHERE round_id = ?
    `);

    this.stmtResolveSig = this.db.prepare(`
      UPDATE trade_signals
      SET outcome = ?, pnl_flat0 = ?, pnl_flat05 = ?, pnl_primary = ?, resolved = 1
      WHERE signal_id = ?
    `);

    this.stmtCheckpointPassive = this.db.prepare(`PRAGMA wal_checkpoint(PASSIVE)`);
    this.stmtCheckpointTruncate = this.db.prepare(`PRAGMA wal_checkpoint(TRUNCATE)`);

    this.stmtMarkRoundExpired = this.db.prepare(`
      UPDATE rounds SET settlement_expired_at_ms = ? WHERE round_id = ? AND outcome IS NULL
    `);

    this.stmtIsRoundSettled = this.db.prepare(`
      SELECT outcome FROM rounds WHERE round_id = ?
    `);

    this.stmtObservedDays = this.db.prepare(`
      SELECT DISTINCT utc_day FROM rounds ORDER BY utc_day ASC
    `);

    this.stmtObservedDaysSince = this.db.prepare(`
      SELECT DISTINCT utc_day FROM rounds WHERE starts_at_ms >= ? ORDER BY utc_day ASC
    `);
  }

  /**
   * Run a SQLite WAL checkpoint (`PASSIVE` by default so readers/writers never block).
   */
  public checkpointWal(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): {
    busy: number;
    log: number;
    checkpointed: number;
  } {
    if (this.dbPath === ':memory:') {
      return { busy: 0, log: 0, checkpointed: 0 };
    }
    const stmt = mode === 'TRUNCATE' ? this.stmtCheckpointTruncate : this.stmtCheckpointPassive;
    const row = stmt.get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    return {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  }

  public getWalSizeBytes(): number {
    if (this.dbPath === ':memory:') return 0;
    try {
      return statSync(`${this.dbPath}-wal`).size;
    } catch {
      return 0;
    }
  }

  public getJsonlStats(): JsonlStats {
    return {
      queueLength: this.jsonlQueue.length - this.jsonlHead,
      maxQueueSize: this.maxJsonlQueueSize,
      droppedCount: this.jsonlDroppedCount,
      writeErrorCount: this.jsonlWriteErrorCount,
    };
  }

  /**
   * Async non-blocking UTC-day-rotated JSONL append with bounded queue (default 1000).
   * Drops on overflow with rate-limited warning and logs disk write errors instead of swallowing.
   */
  private appendJsonlAsync(
    streamName: 'calibration_snapshots' | 'trade_signals',
    utcDay: string,
    record: unknown,
  ): void {
    if (!this.jsonlDir) return;
    const pendingCount = this.jsonlQueue.length - this.jsonlHead;
    if (pendingCount >= this.maxJsonlQueueSize) {
      this.jsonlDroppedCount++;
      this.rateLogger.warn(
        'JSONL_OVERFLOW',
        `[JSONL] Pending write queue full (${pendingCount}/${this.maxJsonlQueueSize}); dropping ${streamName} record (totalDropped=${this.jsonlDroppedCount})`,
      );
      return;
    }
    const dayTag = /^\d{4}-\d{2}-\d{2}$/.test(utcDay) ? utcDay : toUtcDay(Date.now());
    const filePath = join(this.jsonlDir, `${streamName}_${dayTag}.jsonl`);
    const line = `${JSON.stringify(record)}\n`;
    this.jsonlQueue.push({ filePath, line });
    this.scheduleJsonlDrain();
  }

  private scheduleJsonlDrain(): void {
    if (this.jsonlDrainPromise !== null) return;
    this.jsonlDrainPromise = this.drainJsonlQueue().finally(() => {
      this.jsonlDrainPromise = null;
      if (this.jsonlQueue.length > this.jsonlHead) {
        this.scheduleJsonlDrain();
      }
    });
  }

  private async drainJsonlQueue(): Promise<void> {
    while (this.jsonlHead < this.jsonlQueue.length) {
      const first = this.jsonlQueue[this.jsonlHead]!;
      const targetPath = first.filePath;
      let chunk = first.line;
      this.jsonlHead++;

      let count = 1;
      while (
        count < JSONL_DRAIN_BATCH_LIMIT &&
        this.jsonlHead < this.jsonlQueue.length &&
        this.jsonlQueue[this.jsonlHead]!.filePath === targetPath
      ) {
        chunk += this.jsonlQueue[this.jsonlHead]!.line;
        this.jsonlHead++;
        count++;
      }

      if (this.jsonlHead >= this.jsonlQueue.length) {
        this.jsonlQueue.length = 0;
        this.jsonlHead = 0;
      } else if (this.jsonlHead >= 256 && this.jsonlHead * 2 >= this.jsonlQueue.length) {
        this.jsonlQueue.splice(0, this.jsonlHead);
        this.jsonlHead = 0;
      }

      try {
        await this.appendFileFn(targetPath, chunk, 'utf8');
      } catch (err) {
        this.jsonlWriteErrorCount++;
        const msg = err instanceof Error ? err.message : String(err);
        this.rateLogger.warn(
          'JSONL_WRITE_ERR',
          `[JSONL] Write failed for ${targetPath}: ${msg} (totalErrors=${this.jsonlWriteErrorCount})`,
        );
      }
    }
  }

  public async flushJsonl(): Promise<void> {
    while (this.jsonlDrainPromise !== null || this.jsonlHead < this.jsonlQueue.length) {
      if (this.jsonlDrainPromise === null) {
        this.scheduleJsonlDrain();
      }
      await this.jsonlDrainPromise;
    }
  }

  public recordRun(
    runId: string,
    symbol: string,
    mode: 'LIVE_PAPER' | 'SIM',
    startedAtMs: number,
    checkpointMeta?: { volRestoredFromCheckpoint?: boolean; checkpointGapSec?: number | null },
  ): void {
    this.stmtRecordRun.run(
      runId,
      STRATEGY_SPEC_V2_1.version,
      computeSpecHash(),
      startedAtMs,
      symbol,
      mode,
      this.flatPayoutPrimary,
      checkpointMeta?.volRestoredFromCheckpoint ? 1 : 0,
      checkpointMeta?.checkpointGapSec ?? null,
    );
  }

  public upsertRound(round: RoundRecord): void {
    this.stmtUpsertRound.run(
      round.roundId,
      round.marketId,
      round.symbol,
      round.startsAtMs,
      round.endsAtMs,
      round.s0,
      round.feeRateBps,
      round.delayMs,
      round.isRemovalLocked === undefined || round.isRemovalLocked === null
        ? null
        : round.isRemovalLocked
          ? 1
          : 0,
      round.priceFeedProvider,
      round.utcDay,
    );
  }

  public updateRoundS0(roundId: string, s0: number): void {
    this.stmtUpdateRoundS0.run(s0, roundId);
  }

  public upsertLiveState(state: LiveStateRecord): void {
    this.stmtUpsertLiveState.run(
      state.updatedAtMs,
      state.processStartedAtMs,
      state.roundId,
      state.marketId,
      state.symbol,
      state.startsAtMs,
      state.endsAtMs,
      state.remainingSec,
      state.s0,
      state.spotPrice,
      state.st,
      state.distanceBps,
      state.upAsk,
      state.dnAsk,
      state.upBid,
      state.dnBid,
      state.spread,
      state.sigmaFast,
      state.sigmaSlow,
      state.sigmaEff,
      state.basisEwmaBps,
      state.basisDevBps,
      state.perpSpotSpreadBps,
      state.coldStart ? 1 : 0,
      state.coldStartMinutes,
      JSON.stringify(state.breakerFlags),
      state.wsReconnectCount,
      state.predictWsReconnects,
      state.binanceWsReconnects,
      state.oracleMode,
      state.volRestoredFromCheckpoint ? 1 : 0,
      state.checkpointGapSec ?? null,
    );
  }

  public insertCalibrationSnapshot(snap: CalibrationSnapshotRecord): void {
    const res = this.stmtInsertCal.run(
      snap.roundId,
      snap.marketId,
      snap.utcDay,
      snap.targetTauSec,
      snap.actualTauSec,
      snap.capturedAtMs,
      snap.s0,
      snap.spotPrice,
      snap.perpPrice,
      snap.oraclePrice,
      snap.oracleTsMs,
      snap.basisEwma,
      snap.basisDevBps,
      snap.basisInnovationBps,
      snap.perpSpotSpreadBps,
      snap.st,
      snap.sigmaFast,
      snap.sigmaSlow,
      snap.sigmaEff,
      snap.sSigma,
      snap.coldStart ? 1 : 0,
      snap.zScoreCenter,
      snap.flatTier,
      snap.pFlatHat,
      snap.pContUp,
      snap.pRawUp,
      snap.pRawDn,
      snap.upBid,
      snap.upAsk,
      snap.upMid,
      snap.upSpread,
      snap.upDepthUsd,
      snap.upVwapAsk,
      snap.upCost0,
      snap.dnBid,
      snap.dnAsk,
      snap.dnMid,
      snap.dnSpread,
      snap.dnDepthUsd,
      snap.dnVwapAsk,
      snap.dnCost0,
      snap.mUStar,
      snap.mDStar,
      snap.deltaLogitUp,
      snap.alphaFrozen,
      snap.gammaFrozen,
      snap.qUp,
      snap.qDn,
      snap.pFinalUp,
      snap.pFinalDn,
      snap.netEdgeUp,
      snap.netEdgeDn,
      snap.syncLagMs,
      snap.predictBookAgeMs,
      snap.binanceTickAgeMs,
      JSON.stringify(snap.breakerFlags),
    );
    if (Number(res.changes) > 0) {
      this.appendJsonlAsync('calibration_snapshots', snap.utcDay, snap);
    }
  }

  /**
   * Insert a trade signal with `INSERT OR IGNORE` (never overwrites existing signal on restart).
   * Returns `true` if a new row was inserted, `false` if a signal with the same deterministic
   * `signalId` already existed.
   */
  public insertTradeSignal(sig: TradeSignalRecord): boolean {
    const res = this.stmtInsertSig.run(
      sig.signalId,
      sig.roundId,
      sig.marketId,
      sig.utcDay,
      sig.track,
      sig.isPrimary ? 1 : 0,
      sig.excluded ? 1 : 0,
      JSON.stringify(sig.exclusionReasons),
      sig.boundaryBasisWarn ? 1 : 0,
      sig.momentumTagged ? 1 : 0,
      sig.momentumBlocked ? 1 : 0,
      sig.spotRet10s,
      sig.spotRet30s,
      sig.edgeThreshold,
      sig.latencyMs,
      sig.bumpDelayMs ?? 0,
      sig.t0Ms,
      sig.remainingSec,
      sig.side,
      sig.qShares,
      sig.t0Bid,
      sig.t0Ask,
      sig.t0Mid,
      sig.t0MStar,
      sig.t0Spread,
      sig.t0DepthUsd,
      sig.t0VwapAsk,
      sig.t0Cost0,
      sig.pFinal,
      sig.netEdge,
      sig.deltaLogit,
      sig.syncLagMs,
      sig.t0PendingComparisonJson ?? null,
    );
    const inserted = Number(res.changes) > 0;
    if (inserted) {
      this.appendJsonlAsync('trade_signals', sig.utcDay, sig);
    }
    return inserted;
  }

  /**
   * Load recent round signal tracks & exclusion signatures from SQLite so TriggerEngine
   * can restore `roundLocks` on restart without duplicating or overwriting same-round signals.
   */
  public getRecentRoundSignalLocks(limitRounds = 288): RoundSignalLockRow[] {
    const rows = this.db
      .prepare(
        `SELECT round_id, track, exclusion_reasons_json
         FROM trade_signals
         WHERE round_id IN (
           SELECT round_id FROM (
             SELECT round_id, MAX(t0_ms) AS last_t0
             FROM trade_signals
             GROUP BY round_id
             ORDER BY last_t0 DESC
             LIMIT ?
           )
         )
         ORDER BY t0_ms ASC`,
      )
      .all(limitRounds) as Array<{
      round_id: string;
      track: SignalTrack;
      exclusion_reasons_json: string;
    }>;

    return rows.map((r) => {
      let exclusionReasons: string[] = [];
      try {
        const parsed = JSON.parse(String(r.exclusion_reasons_json)) as unknown;
        if (Array.isArray(parsed)) {
          exclusionReasons = parsed.map((x) => String(x));
        }
      } catch {
        exclusionReasons = [];
      }
      return {
        roundId: String(r.round_id),
        track: String(r.track) as SignalTrack,
        exclusionReasons,
      };
    });
  }

  public saveEngineStateCheckpoint(record: EngineStateCheckpointRecord): void {
    this.stmtUpsertCheckpoint.run(
      record.savedAtMs,
      record.symbol,
      record.volStateJson,
      record.basisStateJson,
    );
  }

  public loadEngineStateCheckpoint(
    symbol?: string,
    minSavedAtMs?: number,
  ): EngineStateCheckpointRecord | null {
    const row = this.stmtLoadCheckpoint.get() as
      | {
          saved_at_ms: number;
          symbol: string;
          vol_state_json: string;
          basis_state_json: string;
        }
      | undefined;
    if (!row) return null;
    const savedSymbol = String(row.symbol);
    if (symbol && savedSymbol !== symbol) return null;
    const savedAtMs = Number(row.saved_at_ms);
    if (minSavedAtMs !== undefined && savedAtMs < minSavedAtMs) return null;
    return {
      savedAtMs,
      symbol: savedSymbol,
      volStateJson: String(row.vol_state_json),
      basisStateJson: String(row.basis_state_json),
    };
  }

  public updateTradeFill(fill: FillUpdate): void {
    this.stmtUpdateFill.run(
      fill.fillAtMs,
      fill.fillFraction,
      fill.filledShares,
      fill.fillSkipReason ?? null,
      fill.vwapFill,
      fill.costFill,
      fill.costFillByLevel,
      fill.fillL2AsksJson ?? null,
      fill.fillPendingComparisonJson ?? null,
      fill.fillSpotPrice ?? null,
      fill.fillMid ?? null,
      fill.fillAsk ?? null,
      fill.fillSpread ?? null,
      fill.fillAskDepthUsd ?? null,
      fill.postBumpMidDrift ?? null,
      fill.postBumpAskShift ?? null,
      fill.postBumpSpreadChange ?? null,
      fill.postBumpDepthChangeUsd ?? null,
      fill.signalId,
    );
  }

  public updateTradeBump(bump: BumpMarkoutUpdate): void {
    this.stmtUpdateBump.run(
      bump.bumpMid,
      bump.bumpAsk,
      bump.bumpSpread ?? null,
      bump.bumpAskDepthUsd ?? null,
      bump.markoutBump,
      bump.signalId,
    );
  }

  public updateTradeMarkout(markout: MarkoutUpdate): void {
    const stmt = markout.horizonSec === 5 ? this.stmtUpdateMarkout5 : this.stmtUpdateMarkout15;
    stmt.run(
      markout.markoutMid,
      markout.markoutGross,
      markout.markoutNet,
      markout.unfilledMarkout ?? null,
      markout.signalId,
    );
  }

  /**
   * Buffer sync telemetry in memory and write 1 aggregated row per minute to `sync_telemetry_1m`.
   * Invalid/untrusted samples (e.g. uncalibrated Predict clock or null syncLagMs) are counted in
   * `invalid_sample_count` and NEVER mixed into valid K6 `syncLags` / `sample_count`.
   */
  public recordSyncTelemetry(sample: SyncTelemetrySample): void {
    const minuteTsMs = Math.floor(sample.tsMs / 60_000) * 60_000;
    if (this.pendingSyncBucket && this.pendingSyncBucket.minuteTsMs !== minuteTsMs) {
      this.flushSyncTelemetry();
    }
    if (!this.pendingSyncBucket) {
      this.pendingSyncBucket = {
        minuteTsMs,
        utcDay: sample.utcDay,
        syncLags: [],
        invalidCount: 0,
        binanceAges: [],
        predictTransits: [],
        crossSkews: [],
      };
    }
    const isValid =
      sample.syncSampleValid !== undefined
        ? sample.syncSampleValid && sample.syncLagMs !== null && Number.isFinite(sample.syncLagMs)
        : sample.predictClockCalibrated === false
          ? false
          : sample.syncLagMs !== null && Number.isFinite(sample.syncLagMs);

    if (isValid) {
      this.pendingSyncBucket.syncLags.push(Math.round(sample.syncLagMs!));
    } else {
      this.pendingSyncBucket.invalidCount++;
    }
    this.pendingSyncBucket.binanceAges.push(Math.round(sample.binanceTickAgeMs));
    this.pendingSyncBucket.crossSkews.push(Math.round(sample.crossFeedSkewMs));
    if (sample.predictTransitLagMs !== undefined && sample.predictTransitLagMs !== null) {
      this.pendingSyncBucket.predictTransits.push(Math.round(sample.predictTransitLagMs));
    }
  }

  public flushSyncTelemetry(): void {
    const b = this.pendingSyncBucket;
    if (!b || (b.syncLags.length === 0 && b.invalidCount === 0)) return;
    this.pendingSyncBucket = null;

    const hasValid = b.syncLags.length > 0;
    const p50 = hasValid ? quantile(b.syncLags, 0.5) : 0;
    const p95 = hasValid ? quantile(b.syncLags, 0.95) : 0;
    const p99 = hasValid ? quantile(b.syncLags, 0.99) : 0;
    const maxLag = hasValid ? Math.max(...b.syncLags) : 0;
    const binP95 = b.binanceAges.length > 0 ? quantile(b.binanceAges, 0.95) : 0;
    const predP95 = b.predictTransits.length > 0 ? quantile(b.predictTransits, 0.95) : null;
    const skewP95 = b.crossSkews.length > 0 ? quantile(b.crossSkews, 0.95) : 0;

    this.stmtUpsertSync1m.run(
      b.minuteTsMs,
      b.utcDay,
      b.syncLags.length,
      b.invalidCount,
      p50,
      p95,
      p99,
      maxLag,
      binP95,
      predP95,
      skewP95,
      JSON.stringify(b.syncLags),
    );
  }

  public resolveRound(
    roundId: string,
    endPrice: number,
    outcome: RoundOutcome,
    resolvedAtMs: number,
    settlementBasisResidualBps: number | null = null,
  ): void {
    const yUp = computeSettlementPayout(outcome, 'UP', 0);
    const yDn = computeSettlementPayout(outcome, 'DOWN', 0);
    const yUpFlat05 = computeSettlementPayout(outcome, 'UP', 0.5);
    const yDnFlat05 = computeSettlementPayout(outcome, 'DOWN', 0.5);

    this.db.exec('BEGIN');
    try {
      this.stmtResolveRound.run(endPrice, outcome, resolvedAtMs, settlementBasisResidualBps, roundId);
      this.stmtResolveCal.run(outcome, yUp, yDn, yUpFlat05, yDnFlat05, roundId);

      const signals = this.stmtSelectRoundSigs.all(roundId) as Array<{
        signal_id: string;
        side: Side;
        fill_fraction: number | null;
        cost_fill: number | null;
      }>;

      for (const s of signals) {
        // P1-6: If fill_fraction is NULL (missing book data), keep PnL NULL (never coerce to 0!)
        const pnl0 = computeTradePnl(s.fill_fraction, s.cost_fill, outcome, s.side, 0);
        const pnl05 = computeTradePnl(s.fill_fraction, s.cost_fill, outcome, s.side, 0.5);
        const pnlPrimary =
          this.flatPayoutPrimary === 0.5
            ? pnl05
            : computeTradePnl(s.fill_fraction, s.cost_fill, outcome, s.side, this.flatPayoutPrimary);
        this.stmtResolveSig.run(outcome, pnl0, pnl05, pnlPrimary, s.signal_id);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public saveDailyParams(rec: DailyParamsRecord): void {
    this.stmtSaveDailyParams.run(
      rec.utcDay,
      rec.frozenAtMs,
      rec.alpha,
      rec.gamma,
      rec.gammaSe,
      rec.gammaProbGt010,
      rec.flatNearAlpha,
      rec.flatNearBeta,
      rec.flatFarAlpha,
      rec.flatFarBeta,
      rec.syncGateMs,
      rec.syncGateFrozen ? 1 : 0,
      rec.momentumFirewallEnabled ? 1 : 0,
      rec.momentumTaggedN,
      rec.momentumDiffUsd,
      rec.trainRounds,
      rec.epochStartMs ?? null,
    );
  }

  /**
   * Invalidate any `daily_params` rows on or after the epoch UTC day that were fitted
   * without clean epoch attribution (`epoch_start_ms IS NULL`), under an older epoch,
   * or prior to `epochStartMs` (e.g. a 2026-12-14 row fitted from pre-epoch data before patch).
   * Returns the number of deleted rows.
   */
  public invalidateStaleDailyParams(epochStartMs: number = EPOCH_START_MS): number {
    const epochUtcDay = toUtcDay(epochStartMs);
    const res = this.db
      .prepare(
        `DELETE FROM daily_params
         WHERE utc_day >= ?
           AND (epoch_start_ms IS NULL OR epoch_start_ms < ? OR frozen_at_ms < ?)`,
      )
      .run(epochUtcDay, epochStartMs, epochStartMs);
    return Number(res.changes ?? 0);
  }

  private parseDailyParamsRow(
    row: Record<string, unknown>,
  ): DailyParamsRecord & { fusion: FusionParams } {
    const rec: DailyParamsRecord = {
      utcDay: String(row.utc_day),
      frozenAtMs: Number(row.frozen_at_ms),
      alpha: Number(row.alpha),
      gamma: Number(row.gamma),
      gammaSe: row.gamma_se === null ? null : Number(row.gamma_se),
      gammaProbGt010: row.gamma_prob_gt_010 === null ? null : Number(row.gamma_prob_gt_010),
      flatNearAlpha: Number(row.flat_near_alpha),
      flatNearBeta: Number(row.flat_near_beta),
      flatFarAlpha: Number(row.flat_far_alpha),
      flatFarBeta: Number(row.flat_far_beta),
      syncGateMs: Number(row.sync_gate_ms),
      syncGateFrozen: Number(row.sync_gate_frozen) === 1,
      momentumFirewallEnabled: Number(row.momentum_firewall_enabled) === 1,
      momentumTaggedN: Number(row.momentum_tagged_n),
      momentumDiffUsd: row.momentum_diff_usd === null ? null : Number(row.momentum_diff_usd),
      trainRounds: Number(row.train_rounds),
      epochStartMs:
        row.epoch_start_ms === null || row.epoch_start_ms === undefined
          ? null
          : Number(row.epoch_start_ms),
    };
    return {
      ...rec,
      fusion: {
        alpha: rec.alpha,
        gamma: rec.gamma,
        flatState: {
          near: { alpha: rec.flatNearAlpha, beta: rec.flatNearBeta },
          far: { alpha: rec.flatFarAlpha, beta: rec.flatFarBeta },
        },
      },
    };
  }

  /**
   * Retrieve the frozen `daily_params` row for an exact `utcDay`, enforcing clean-epoch
   * validity (`epoch_start_ms >= minTsMs` AND `frozen_at_ms >= minTsMs`) when `filter.minTsMs`
   * is supplied. Used on startup so restarts load today's valid clean row instead of overwriting it.
   */
  public getDailyParamsForDay(
    utcDay: string,
    filter?: TimestampRangeFilter,
  ): (DailyParamsRecord & { fusion: FusionParams }) | null {
    const clauses: string[] = ['utc_day = ?'];
    const params: Array<string | number> = [utcDay];
    if (filter?.minTsMs !== undefined) {
      clauses.push('frozen_at_ms >= ?');
      params.push(filter.minTsMs);
      clauses.push('epoch_start_ms IS NOT NULL');
      clauses.push('epoch_start_ms >= ?');
      params.push(filter.minTsMs);
    }
    if (filter?.maxTsMsExclusive !== undefined) {
      clauses.push('frozen_at_ms < ?');
      params.push(filter.maxTsMsExclusive);
    }
    const row = this.db
      .prepare(`SELECT * FROM daily_params WHERE ${clauses.join(' AND ')} LIMIT 1`)
      .get(...params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.parseDailyParamsRow(row);
  }

  /**
   * Retrieve latest frozen daily params strictly prior to `beforeUtcDay` when supplied (P2-2).
   * When `filter.minTsMs` is supplied, ONLY returns rows explicitly fitted under a clean epoch
   * (`epoch_start_ms >= minTsMs` AND `frozen_at_ms >= minTsMs`) so legacy pre-patch / pre-epoch
   * rows can NEVER leak into the live engine or walk-forward rollover.
   */
  public getLatestDailyParams(
    beforeUtcDay?: string,
    filter?: TimestampRangeFilter,
  ): (DailyParamsRecord & { fusion: FusionParams }) | null {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (beforeUtcDay) {
      clauses.push('utc_day < ?');
      params.push(beforeUtcDay);
    }
    if (filter?.minTsMs !== undefined) {
      clauses.push('frozen_at_ms >= ?');
      params.push(filter.minTsMs);
      clauses.push('epoch_start_ms IS NOT NULL');
      clauses.push('epoch_start_ms >= ?');
      params.push(filter.minTsMs);
    }
    if (filter?.maxTsMsExclusive !== undefined) {
      clauses.push('frozen_at_ms < ?');
      params.push(filter.maxTsMsExclusive);
    }
    const sql =
      clauses.length > 0
        ? `SELECT * FROM daily_params WHERE ${clauses.join(' AND ')} ORDER BY utc_day DESC LIMIT 1`
        : `SELECT * FROM daily_params ORDER BY utc_day DESC LIMIT 1`;
    const row = this.db.prepare(sql).get(...params) as Record<string, unknown> | undefined;

    if (!row) return null;
    return this.parseDailyParamsRow(row);
  }

  public getResolvedCalibrationRows(
    beforeUtcDay?: string,
    filter?: TimestampRangeFilter,
  ): ResolvedCalibrationRow[] {
    const clauses = ['c.outcome IS NOT NULL', 'c.cold_start = 0'];
    const params: Array<string | number> = [];
    if (beforeUtcDay) {
      clauses.push('COALESCE(r.utc_day, c.utc_day) < ?');
      params.push(beforeUtcDay);
    }
    if (filter?.minTsMs !== undefined) {
      // P1a: Whole-round segment attribution via parent round's starts_at_ms
      clauses.push('COALESCE(r.starts_at_ms, c.captured_at_ms) >= ?');
      params.push(filter.minTsMs);
    }
    if (filter?.maxTsMsExclusive !== undefined) {
      clauses.push('COALESCE(r.starts_at_ms, c.captured_at_ms) < ?');
      params.push(filter.maxTsMsExclusive);
    }
    const sql = `SELECT c.round_id, c.utc_day, c.target_tau_sec, c.flat_tier, c.p_cont_up, c.m_u_star, c.q_up, c.p_final_up, c.p_flat_hat, c.outcome, c.y_up, c.y_up_flat05
         FROM calibration_snapshots c
         LEFT JOIN rounds r ON c.round_id = r.round_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY c.captured_at_ms ASC`;

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      roundId: String(r.round_id),
      utcDay: String(r.utc_day),
      targetTauSec: Number(r.target_tau_sec),
      flatTier: (r.flat_tier === 'NEAR' ? 'NEAR' : 'FAR') as FlatTier,
      pContUp: Number(r.p_cont_up),
      mUStar: Number(r.m_u_star),
      qUp: Number(r.q_up),
      pFinalUp: Number(r.p_final_up),
      pFlatHat: Number(r.p_flat_hat),
      outcome: String(r.outcome) as RoundOutcome,
      yUp: Number(r.y_up),
      yUpFlat05: Number(r.y_up_flat05),
    }));
  }

  public getResolvedTrades(
    track?: SignalTrack,
    beforeUtcDay?: string,
    filter?: TimestampRangeFilter,
  ): ResolvedTradeRow[] {
    const clauses = ['t.resolved = 1'];
    const params: Array<string | number> = [];
    if (track) {
      clauses.push('t.track = ?');
      params.push(track);
    }
    if (beforeUtcDay) {
      clauses.push('COALESCE(r.utc_day, t.utc_day) < ?');
      params.push(beforeUtcDay);
    }
    if (filter?.minTsMs !== undefined) {
      // P1a: Whole-round segment attribution via parent round's starts_at_ms
      clauses.push('COALESCE(r.starts_at_ms, t.t0_ms) >= ?');
      params.push(filter.minTsMs);
    }
    if (filter?.maxTsMsExclusive !== undefined) {
      clauses.push('COALESCE(r.starts_at_ms, t.t0_ms) < ?');
      params.push(filter.maxTsMsExclusive);
    }
    const sql = `
      SELECT t.signal_id, t.round_id, t.utc_day, t.track, t.is_primary, t.excluded, t.exclusion_reasons_json,
             t.boundary_basis_warn, t.momentum_tagged, t.momentum_blocked, t.side, t.latency_ms, t.bump_delay_ms, t.t0_ms,
             t.fill_fraction, t.fill_skip_reason, t.cost_fill,
             t.bump_mid, t.bump_ask, t.markout_bump,
             t.markout_5s_gross, t.markout_5s_net, t.markout_15s_gross, t.markout_15s_net,
             t.outcome, t.pnl_flat0, t.pnl_flat05, t.pnl_primary
      FROM trade_signals t
      LEFT JOIN rounds r ON t.round_id = r.round_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY t.t0_ms ASC
    `;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      signalId: String(r.signal_id),
      roundId: String(r.round_id),
      utcDay: String(r.utc_day),
      track: String(r.track) as SignalTrack,
      isPrimary: Number(r.is_primary) === 1,
      excluded: Number(r.excluded) === 1,
      exclusionReasons: JSON.parse(String(r.exclusion_reasons_json)) as string[],
      boundaryBasisWarn: Number(r.boundary_basis_warn ?? 0) === 1,
      momentumTagged: Number(r.momentum_tagged) === 1,
      momentumBlocked: Number(r.momentum_blocked) === 1,
      side: String(r.side) as Side,
      latencyMs: Number(r.latency_ms),
      bumpDelayMs: Number(r.bump_delay_ms ?? 0),
      t0Ms: Number(r.t0_ms),
      fillFraction: r.fill_fraction === null ? null : Number(r.fill_fraction),
      fillSkipReason: r.fill_skip_reason === null ? null : String(r.fill_skip_reason),
      costFill: r.cost_fill === null ? null : Number(r.cost_fill),
      bumpMid: r.bump_mid === null ? null : Number(r.bump_mid),
      bumpAsk: r.bump_ask === null ? null : Number(r.bump_ask),
      markoutBump: r.markout_bump === null ? null : Number(r.markout_bump),
      markout5sGross: r.markout_5s_gross === null ? null : Number(r.markout_5s_gross),
      markout5sNet: r.markout_5s_net === null ? null : Number(r.markout_5s_net),
      markout15sGross: r.markout_15s_gross === null ? null : Number(r.markout_15s_gross),
      markout15sNet: r.markout_15s_net === null ? null : Number(r.markout_15s_net),
      outcome: String(r.outcome) as RoundOutcome,
      pnlFlat0: r.pnl_flat0 === null ? null : Number(r.pnl_flat0),
      pnlFlat05: r.pnl_flat05 === null ? null : Number(r.pnl_flat05),
      pnlPrimary: r.pnl_primary === null ? null : Number(r.pnl_primary),
    }));
  }

  public getSyncLagSamples(beforeUtcDay?: string, filter?: TimestampRangeFilter): number[] {
    this.flushSyncTelemetry();
    const out: number[] = [];

    // 1. Minute-aggregated table (primary fast path)
    const clauses1m: string[] = [];
    const params1m: Array<string | number> = [];
    if (beforeUtcDay) {
      clauses1m.push('utc_day < ?');
      params1m.push(beforeUtcDay);
    }
    if (filter?.minTsMs !== undefined) {
      clauses1m.push('minute_ts_ms >= ?');
      params1m.push(filter.minTsMs);
    }
    if (filter?.maxTsMsExclusive !== undefined) {
      clauses1m.push('minute_ts_ms < ?');
      params1m.push(filter.maxTsMsExclusive);
    }
    const sql1m =
      clauses1m.length > 0
        ? `SELECT samples_ms_json FROM sync_telemetry_1m WHERE ${clauses1m.join(' AND ')}`
        : `SELECT samples_ms_json FROM sync_telemetry_1m`;
    const rows1m = this.db.prepare(sql1m).all(...params1m) as Array<{ samples_ms_json: string }>;
    for (const r of rows1m) {
      const parsed = JSON.parse(r.samples_ms_json) as number[];
      for (let i = 0; i < parsed.length; i++) out.push(parsed[i]!);
    }

    // 2. Legacy per-second rows if opening an older v2.1 DB (exclude explicitly uncalibrated rows)
    const clausesLegacy: string[] = ['(predict_clock_calibrated IS NULL OR predict_clock_calibrated != 0)'];
    const paramsLegacy: Array<string | number> = [];
    if (beforeUtcDay) {
      clausesLegacy.push('utc_day < ?');
      paramsLegacy.push(beforeUtcDay);
    }
    if (filter?.minTsMs !== undefined) {
      clausesLegacy.push('ts_ms >= ?');
      paramsLegacy.push(filter.minTsMs);
    }
    if (filter?.maxTsMsExclusive !== undefined) {
      clausesLegacy.push('ts_ms < ?');
      paramsLegacy.push(filter.maxTsMsExclusive);
    }
    const sqlLegacy = `SELECT sync_lag_ms FROM sync_telemetry WHERE ${clausesLegacy.join(' AND ')}`;
    const legacyRows = this.db.prepare(sqlLegacy).all(...paramsLegacy) as Array<{
      sync_lag_ms: number;
    }>;
    for (const r of legacyRows) out.push(Number(r.sync_lag_ms));

    return out;
  }

  public getInvalidSyncSampleCount(beforeUtcDay?: string, filter?: TimestampRangeFilter): number {
    this.flushSyncTelemetry();
    let total = 0;

    const clauses1m: string[] = [];
    const params1m: Array<string | number> = [];
    if (beforeUtcDay) {
      clauses1m.push('utc_day < ?');
      params1m.push(beforeUtcDay);
    }
    if (filter?.minTsMs !== undefined) {
      clauses1m.push('minute_ts_ms >= ?');
      params1m.push(filter.minTsMs);
    }
    if (filter?.maxTsMsExclusive !== undefined) {
      clauses1m.push('minute_ts_ms < ?');
      params1m.push(filter.maxTsMsExclusive);
    }
    const sql1m =
      clauses1m.length > 0
        ? `SELECT COALESCE(SUM(invalid_sample_count), 0) AS c FROM sync_telemetry_1m WHERE ${clauses1m.join(' AND ')}`
        : `SELECT COALESCE(SUM(invalid_sample_count), 0) AS c FROM sync_telemetry_1m`;
    const r1m = this.db.prepare(sql1m).get(...params1m) as { c: number } | undefined;
    total += Number(r1m?.c ?? 0);

    const clausesLegacy: string[] = ['predict_clock_calibrated = 0'];
    const paramsLegacy: Array<string | number> = [];
    if (beforeUtcDay) {
      clausesLegacy.push('utc_day < ?');
      paramsLegacy.push(beforeUtcDay);
    }
    if (filter?.minTsMs !== undefined) {
      clausesLegacy.push('ts_ms >= ?');
      paramsLegacy.push(filter.minTsMs);
    }
    if (filter?.maxTsMsExclusive !== undefined) {
      clausesLegacy.push('ts_ms < ?');
      paramsLegacy.push(filter.maxTsMsExclusive);
    }
    const sqlLegacy = `SELECT COUNT(*) AS c FROM sync_telemetry WHERE ${clausesLegacy.join(' AND ')}`;
    const rLeg = this.db.prepare(sqlLegacy).get(...paramsLegacy) as { c: number } | undefined;
    total += Number(rLeg?.c ?? 0);

    return total;
  }

  public getObservedUtcDays(filter?: TimestampRangeFilter): string[] {
    if (!filter || (filter.minTsMs === undefined && filter.maxTsMsExclusive === undefined)) {
      const rows = this.stmtObservedDays.all() as Array<{ utc_day: string }>;
      return rows.map((r) => String(r.utc_day));
    }
    if (filter.minTsMs !== undefined && filter.maxTsMsExclusive === undefined) {
      const rows = this.stmtObservedDaysSince.all(filter.minTsMs) as Array<{ utc_day: string }>;
      return rows.map((r) => String(r.utc_day));
    }
    const clauses: string[] = [];
    const params: number[] = [];
    if (filter.minTsMs !== undefined) {
      clauses.push('starts_at_ms >= ?');
      params.push(filter.minTsMs);
    }
    if (filter.maxTsMsExclusive !== undefined) {
      clauses.push('starts_at_ms < ?');
      params.push(filter.maxTsMsExclusive);
    }
    const rows = this.db
      .prepare(`SELECT DISTINCT utc_day FROM rounds WHERE ${clauses.join(' AND ')} ORDER BY utc_day ASC`)
      .all(...params) as Array<{ utc_day: string }>;
    return rows.map((r) => String(r.utc_day));
  }

  /**
   * Return sorted `starts_at_ms` timestamps for resolved rounds (`outcome IS NOT NULL`)
   * matching an optional epoch filter.
   * Used by `computeCleanElapsedDays` so `decisionGates`, `walkForward`, and `reader`
   * compute identical `elapsedDays` without counting unsettled/expired rounds.
   */
  public getRoundStartsAtMs(filter?: TimestampRangeFilter): number[] {
    const clauses: string[] = ['outcome IS NOT NULL'];
    const params: number[] = [];
    if (filter?.minTsMs !== undefined) {
      clauses.push('starts_at_ms >= ?');
      params.push(filter.minTsMs);
    }
    if (filter?.maxTsMsExclusive !== undefined) {
      clauses.push('starts_at_ms < ?');
      params.push(filter.maxTsMsExclusive);
    }
    const sql = `SELECT starts_at_ms FROM rounds WHERE ${clauses.join(' AND ')} ORDER BY starts_at_ms ASC`;
    const rows = this.db.prepare(sql).all(...params) as Array<{ starts_at_ms: number }>;
    return rows.map((r) => Number(r.starts_at_ms));
  }

  /**
   * Read unsettled rounds (`outcome IS NULL` and not previously marked expired) for startup recovery.
   */
  public getUnsettledRounds(symbol?: string): RoundRecord[] {
    const sql = symbol
      ? `SELECT round_id, market_id, symbol, starts_at_ms, ends_at_ms, s0,
                fee_rate_bps, delay_ms, is_removal_locked, price_feed_provider, utc_day
         FROM rounds
         WHERE outcome IS NULL AND settlement_expired_at_ms IS NULL AND symbol = ?
         ORDER BY ends_at_ms ASC`
      : `SELECT round_id, market_id, symbol, starts_at_ms, ends_at_ms, s0,
                fee_rate_bps, delay_ms, is_removal_locked, price_feed_provider, utc_day
         FROM rounds
         WHERE outcome IS NULL AND settlement_expired_at_ms IS NULL
         ORDER BY ends_at_ms ASC`;

    const rows = (symbol ? this.db.prepare(sql).all(symbol) : this.db.prepare(sql).all()) as Array<
      Record<string, unknown>
    >;

    return rows.map((r) => ({
      roundId: String(r.round_id),
      marketId: String(r.market_id),
      symbol: String(r.symbol),
      startsAtMs: Number(r.starts_at_ms),
      endsAtMs: Number(r.ends_at_ms),
      s0: Number(r.s0),
      feeRateBps: Number(r.fee_rate_bps),
      delayMs: r.delay_ms === null ? null : Number(r.delay_ms),
      isRemovalLocked:
        r.is_removal_locked === null || r.is_removal_locked === undefined
          ? null
          : Number(r.is_removal_locked) === 1,
      priceFeedProvider: String(r.price_feed_provider),
      utcDay: String(r.utc_day),
    }));
  }

  /**
   * Mark a stale unsettled round (>24h past end) as settlement-expired so future restarts skip it
   * cleanly without fabricating a fake `outcome`.
   */
  public markRoundSettlementExpired(roundId: string, expiredAtMs: number): void {
    this.stmtMarkRoundExpired.run(expiredAtMs, roundId);
  }

  /**
   * Check whether a round already has a finalized outcome (prevents duplicate settlement).
   */
  public isRoundSettled(roundId: string): boolean {
    const row = this.stmtIsRoundSettled.get(roundId) as { outcome: string | null } | undefined;
    return row !== undefined && row.outcome !== null;
  }

  public close(): void {
    this.flushSyncTelemetry();
    this.db.close();
  }
}
