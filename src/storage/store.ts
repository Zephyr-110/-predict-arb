import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeSpecHash, STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { computeSettlementPayout, computeTradePnl, type RoundOutcome, type Side } from '../math/orderbook.ts';
import type { FlatTier, FusionParams } from '../math/probability.ts';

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
  momentumTagged: boolean;
  momentumBlocked: boolean;
  spotRet10s: number | null;
  spotRet30s: number | null;
  edgeThreshold: number;
  latencyMs: number;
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
}

export interface FillUpdate {
  signalId: string;
  fillAtMs: number;
  fillFraction: number;
  filledShares: number;
  vwapFill: number | null;
  costFill: number | null;
  costFillByLevel: number | null;
}

export interface MarkoutUpdate {
  signalId: string;
  horizonSec: 5 | 15;
  markoutMid: number;
  markoutGross: number;
  markoutNet: number;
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
  momentumTagged: boolean;
  momentumBlocked: boolean;
  side: Side;
  latencyMs: number;
  t0Ms: number;
  fillFraction: number;
  costFill: number | null;
  markout5sGross: number | null;
  markout5sNet: number | null;
  markout15sGross: number | null;
  markout15sNet: number | null;
  outcome: RoundOutcome;
  pnlFlat0: number;
  pnlFlat05: number;
  pnlPrimary: number;
}

export function toUtcDay(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

/**
 * Persistent SQLite (node:sqlite) + optional append-only JSONL audit store.
 */
export class StrategyStore {
  public readonly db: DatabaseSync;
  private readonly jsonlDir: string | null;
  private readonly flatPayoutPrimary: number;

  constructor(
    dbPath: string,
    options?: { jsonlDir?: string | null; flatPayoutPrimary?: number },
  ) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.jsonlDir = options?.jsonlDir ?? null;
    if (this.jsonlDir) {
      mkdirSync(this.jsonlDir, { recursive: true });
    }
    this.flatPayoutPrimary =
      options?.flatPayoutPrimary ?? STRATEGY_SPEC_V2_1.execution.flatPayoutLockedV21;

    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.initSchema();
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
        flat_payout_primary REAL NOT NULL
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
        price_feed_provider TEXT NOT NULL,
        resolved_at_ms INTEGER,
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
        momentum_tagged INTEGER NOT NULL,
        momentum_blocked INTEGER NOT NULL,
        spot_ret_10s REAL,
        spot_ret_30s REAL,
        edge_threshold REAL NOT NULL,
        latency_ms INTEGER NOT NULL,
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
        fill_at_ms INTEGER,
        fill_fraction REAL,
        filled_shares REAL,
        vwap_fill REAL,
        cost_fill REAL,
        cost_fill_by_level REAL,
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
        cross_feed_skew_ms REAL NOT NULL,
        sync_lag_ms REAL NOT NULL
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
        train_rounds INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cal_day ON calibration_snapshots(utc_day);
      CREATE INDEX IF NOT EXISTS idx_cal_round ON calibration_snapshots(round_id);
      CREATE INDEX IF NOT EXISTS idx_sig_track ON trade_signals(track, resolved);
      CREATE INDEX IF NOT EXISTS idx_sig_round ON trade_signals(round_id);
      CREATE INDEX IF NOT EXISTS idx_sync_day ON sync_telemetry(utc_day);
    `);
  }

  private appendJsonl(streamName: string, record: unknown): void {
    if (!this.jsonlDir) return;
    appendFileSync(join(this.jsonlDir, `${streamName}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
  }

  public recordRun(runId: string, symbol: string, mode: 'LIVE_PAPER' | 'SIM', startedAtMs: number): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO runs (run_id, spec_version, spec_hash, started_at_ms, symbol, mode, flat_payout_primary)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      runId,
      STRATEGY_SPEC_V2_1.version,
      computeSpecHash(),
      startedAtMs,
      symbol,
      mode,
      this.flatPayoutPrimary,
    );
  }

  public upsertRound(round: RoundRecord): void {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO rounds (
        round_id, market_id, symbol, starts_at_ms, ends_at_ms, s0,
        fee_rate_bps, delay_ms, price_feed_provider, utc_day
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      round.roundId,
      round.marketId,
      round.symbol,
      round.startsAtMs,
      round.endsAtMs,
      round.s0,
      round.feeRateBps,
      round.delayMs,
      round.priceFeedProvider,
      round.utcDay,
    );
  }

  public insertCalibrationSnapshot(snap: CalibrationSnapshotRecord): void {
    const stmt = this.db.prepare(`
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
    stmt.run(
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
    this.appendJsonl('calibration_snapshots', snap);
  }

  public insertTradeSignal(sig: TradeSignalRecord): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO trade_signals (
        signal_id, round_id, market_id, utc_day, track, is_primary, excluded,
        exclusion_reasons_json, momentum_tagged, momentum_blocked, spot_ret_10s, spot_ret_30s,
        edge_threshold, latency_ms, t0_ms, remaining_sec, side, q_shares,
        t0_bid, t0_ask, t0_mid, t0_m_star, t0_spread, t0_depth_usd,
        t0_vwap_ask, t0_cost0, p_final, net_edge, delta_logit, sync_lag_ms
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
    `);
    stmt.run(
      sig.signalId,
      sig.roundId,
      sig.marketId,
      sig.utcDay,
      sig.track,
      sig.isPrimary ? 1 : 0,
      sig.excluded ? 1 : 0,
      JSON.stringify(sig.exclusionReasons),
      sig.momentumTagged ? 1 : 0,
      sig.momentumBlocked ? 1 : 0,
      sig.spotRet10s,
      sig.spotRet30s,
      sig.edgeThreshold,
      sig.latencyMs,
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
    );
    this.appendJsonl('trade_signals', sig);
  }

  public updateTradeFill(fill: FillUpdate): void {
    const stmt = this.db.prepare(`
      UPDATE trade_signals
      SET fill_at_ms = ?, fill_fraction = ?, filled_shares = ?,
          vwap_fill = ?, cost_fill = ?, cost_fill_by_level = ?
      WHERE signal_id = ?
    `);
    stmt.run(
      fill.fillAtMs,
      fill.fillFraction,
      fill.filledShares,
      fill.vwapFill,
      fill.costFill,
      fill.costFillByLevel,
      fill.signalId,
    );
  }

  public updateTradeMarkout(markout: MarkoutUpdate): void {
    const colPrefix = markout.horizonSec === 5 ? 'markout_5s' : 'markout_15s';
    const stmt = this.db.prepare(`
      UPDATE trade_signals
      SET ${colPrefix}_mid = ?, ${colPrefix}_gross = ?, ${colPrefix}_net = ?
      WHERE signal_id = ?
    `);
    stmt.run(markout.markoutMid, markout.markoutGross, markout.markoutNet, markout.signalId);
  }

  public recordSyncTelemetry(sample: {
    tsMs: number;
    utcDay: string;
    roundId: string | null;
    binanceTickAgeMs: number;
    predictBookAgeMs: number;
    crossFeedSkewMs: number;
    syncLagMs: number;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO sync_telemetry (
        ts_ms, utc_day, round_id, binance_tick_age_ms, predict_book_age_ms, cross_feed_skew_ms, sync_lag_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      sample.tsMs,
      sample.utcDay,
      sample.roundId,
      sample.binanceTickAgeMs,
      sample.predictBookAgeMs,
      sample.crossFeedSkewMs,
      sample.syncLagMs,
    );
  }

  public resolveRound(
    roundId: string,
    endPrice: number,
    outcome: RoundOutcome,
    resolvedAtMs: number,
  ): void {
    const yUp = computeSettlementPayout(outcome, 'UP', 0);
    const yDn = computeSettlementPayout(outcome, 'DOWN', 0);
    const yUpFlat05 = computeSettlementPayout(outcome, 'UP', 0.5);
    const yDnFlat05 = computeSettlementPayout(outcome, 'DOWN', 0.5);

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `UPDATE rounds SET end_price = ?, outcome = ?, resolved_at_ms = ? WHERE round_id = ?`,
        )
        .run(endPrice, outcome, resolvedAtMs, roundId);

      this.db
        .prepare(
          `UPDATE calibration_snapshots
           SET outcome = ?, y_up = ?, y_dn = ?, y_up_flat05 = ?, y_dn_flat05 = ?
           WHERE round_id = ?`,
        )
        .run(outcome, yUp, yDn, yUpFlat05, yDnFlat05, roundId);

      const signals = this.db
        .prepare(
          `SELECT signal_id, side, fill_fraction, cost_fill FROM trade_signals WHERE round_id = ?`,
        )
        .all(roundId) as Array<{
        signal_id: string;
        side: Side;
        fill_fraction: number | null;
        cost_fill: number | null;
      }>;

      const updateSig = this.db.prepare(`
        UPDATE trade_signals
        SET outcome = ?, pnl_flat0 = ?, pnl_flat05 = ?, pnl_primary = ?, resolved = 1
        WHERE signal_id = ?
      `);

      for (const s of signals) {
        const ff = s.fill_fraction ?? 0;
        const pnl0 = computeTradePnl(ff, s.cost_fill, outcome, s.side, 0);
        const pnl05 = computeTradePnl(ff, s.cost_fill, outcome, s.side, 0.5);
        const pnlPrimary =
          this.flatPayoutPrimary === 0.5
            ? pnl05
            : computeTradePnl(ff, s.cost_fill, outcome, s.side, this.flatPayoutPrimary);
        updateSig.run(outcome, pnl0, pnl05, pnlPrimary, s.signal_id);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public saveDailyParams(rec: DailyParamsRecord): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO daily_params (
        utc_day, frozen_at_ms, alpha, gamma, gamma_se, gamma_prob_gt_010,
        flat_near_alpha, flat_near_beta, flat_far_alpha, flat_far_beta,
        sync_gate_ms, sync_gate_frozen, momentum_firewall_enabled,
        momentum_tagged_n, momentum_diff_usd, train_rounds
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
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
    );
  }

  public getLatestDailyParams(): (DailyParamsRecord & { fusion: FusionParams }) | null {
    const row = this.db
      .prepare(`SELECT * FROM daily_params ORDER BY utc_day DESC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;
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

  public getResolvedCalibrationRows(beforeUtcDay?: string): ResolvedCalibrationRow[] {
    const sql = beforeUtcDay
      ? `SELECT round_id, utc_day, target_tau_sec, flat_tier, p_cont_up, m_u_star, q_up, p_final_up, p_flat_hat, outcome, y_up, y_up_flat05
         FROM calibration_snapshots
         WHERE outcome IS NOT NULL AND cold_start = 0 AND utc_day < ?
         ORDER BY captured_at_ms ASC`
      : `SELECT round_id, utc_day, target_tau_sec, flat_tier, p_cont_up, m_u_star, q_up, p_final_up, p_flat_hat, outcome, y_up, y_up_flat05
         FROM calibration_snapshots
         WHERE outcome IS NOT NULL AND cold_start = 0
         ORDER BY captured_at_ms ASC`;

    const rows = (beforeUtcDay
      ? this.db.prepare(sql).all(beforeUtcDay)
      : this.db.prepare(sql).all()) as Array<Record<string, unknown>>;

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

  public getResolvedTrades(track?: SignalTrack, beforeUtcDay?: string): ResolvedTradeRow[] {
    const clauses = ['resolved = 1'];
    const params: string[] = [];
    if (track) {
      clauses.push('track = ?');
      params.push(track);
    }
    if (beforeUtcDay) {
      clauses.push('utc_day < ?');
      params.push(beforeUtcDay);
    }
    const sql = `
      SELECT signal_id, round_id, utc_day, track, is_primary, excluded, exclusion_reasons_json,
             momentum_tagged, momentum_blocked, side, latency_ms, t0_ms,
             fill_fraction, cost_fill,
             markout_5s_gross, markout_5s_net, markout_15s_gross, markout_15s_net,
             outcome, pnl_flat0, pnl_flat05, pnl_primary
      FROM trade_signals
      WHERE ${clauses.join(' AND ')}
      ORDER BY t0_ms ASC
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
      momentumTagged: Number(r.momentum_tagged) === 1,
      momentumBlocked: Number(r.momentum_blocked) === 1,
      side: String(r.side) as Side,
      latencyMs: Number(r.latency_ms),
      t0Ms: Number(r.t0_ms),
      fillFraction: Number(r.fill_fraction ?? 0),
      costFill: r.cost_fill === null ? null : Number(r.cost_fill),
      markout5sGross: r.markout_5s_gross === null ? null : Number(r.markout_5s_gross),
      markout5sNet: r.markout_5s_net === null ? null : Number(r.markout_5s_net),
      markout15sGross: r.markout_15s_gross === null ? null : Number(r.markout_15s_gross),
      markout15sNet: r.markout_15s_net === null ? null : Number(r.markout_15s_net),
      outcome: String(r.outcome) as RoundOutcome,
      pnlFlat0: Number(r.pnl_flat0 ?? 0),
      pnlFlat05: Number(r.pnl_flat05 ?? 0),
      pnlPrimary: Number(r.pnl_primary ?? 0),
    }));
  }

  public getSyncLagSamples(beforeUtcDay?: string): number[] {
    const sql = beforeUtcDay
      ? `SELECT sync_lag_ms FROM sync_telemetry WHERE utc_day < ?`
      : `SELECT sync_lag_ms FROM sync_telemetry`;
    const rows = (beforeUtcDay
      ? this.db.prepare(sql).all(beforeUtcDay)
      : this.db.prepare(sql).all()) as Array<{ sync_lag_ms: number }>;
    return rows.map((r) => Number(r.sync_lag_ms));
  }

  public getObservedUtcDays(): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT utc_day FROM rounds ORDER BY utc_day ASC`)
      .all() as Array<{ utc_day: string }>;
    return rows.map((r) => String(r.utc_day));
  }

  public close(): void {
    this.db.close();
  }
}
