import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bootstrapMean, evaluateClusteredCalibration } from '../analytics/calibration.ts';
import { evaluateCoreDecisionGates } from '../analytics/decisionGates.ts';
import {
  computeCapitalOccupancy,
  computeRollingDriftWindow,
  computeVolatilityCalibrationRatio,
  type CapitalLockInterval,
  type CapitalOccupancyStats,
  type RollingDriftWindow,
  type RoundVolInput,
} from '../analytics/driftAndLock.ts';
import {
  evaluateFixedNotionalShadow,
  type FixedNotionalInputSignal,
  type FixedNotionalShadowReport,
} from '../analytics/fixedNotionalShadow.ts';
import {
  SHADOW_NOTIONAL_SIZES_USD,
  summarizeSizingShadow,
  type SizingShadowInputTrade,
  type SizingShadowSummary,
} from '../analytics/sizingShadow.ts';
import {
  evaluateSlippageShadow,
  type SlippageShadowInputSignal,
  type SlippageShadowReport,
} from '../analytics/slippageShadow.ts';
import { fitBayesianMarketFusion } from '../analytics/walkForward.ts';
import {
  computeCleanElapsedDays,
  EPOCH_DEPLOY_COMMIT,
  EPOCH_REASON,
  EPOCH_START_ISO,
  EPOCH_START_MS,
  EPOCH_START_UTC_ISO,
  REFERENCE_SEGMENT_LABEL,
} from '../config/epoch.ts';
import { computeSpecHash, STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import type { OrderLevel, RoundOutcome, Side } from '../math/orderbook.ts';
import type { FlatTier } from '../math/probability.ts';
import { mean, quantile } from '../math/stats.ts';
import type { ResolvedCalibrationRow, SignalTrack } from '../storage/store.ts';

export type SemanticStatus = 'ok' | 'warn' | 'kill' | 'pending';

export interface DashboardTopBar {
  status: 'LIVE' | 'STALE' | 'OFFLINE' | 'EMPTY';
  updatedAtMs: number | null;
  ageSec: number | null;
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
  coldStart: boolean | null;
  coldStartMinutes: number | null;
  oracleMode: string | null;
  breakerFlags: string[];
}

export interface EquityPoint {
  idx: number;
  tsMs: number;
  roundId: string;
  pnl: number;
  cumPnl: number;
  side: Side;
  outcome: RoundOutcome;
}

export interface RecentSignalItem {
  signalId: string;
  t0Ms: number;
  roundId: string;
  side: Side;
  netEdge: number;
  t0Ask: number;
  fillFraction: number | null;
  fillSkipReason: string | null;
  fillStatus: 'FILLED' | 'PARTIAL' | 'UNFILLED' | 'MISSING_BOOK' | 'PENDING';
  pnl: number | null;
  markout5s: number | null;
  unfilledMarkout5s: number | null;
  unfilledMarkout15s: number | null;
  markoutBump: number | null;
  outcome: RoundOutcome | null;
  excluded: boolean;
  exclusionReasons: string[];
}

export interface PostBumpSegmentStats {
  sampleCount: number;
  meanMidDrift: number | null;
  meanAskShift: number | null;
  meanSpreadChange: number | null;
  meanDepthChangeUsd: number | null;
  quotePulledEligibleCount: number;
  quotePulledRate: number | null;
}

export interface DashboardTrackSignals {
  track: SignalTrack;
  triggerCount: number;
  filledCount: number;
  unfilledCount: number;
  missingBookCount: number;
  pendingCount: number;
  cumulativePnl: number;
  winRate: number | null;
  winCount: number;
  lossCount: number;
  flatCount: number;
  unfilledDirectionAccuracy: number | null;
  unfilledResolvedDirectionalCount: number;
  avgMarkout5s: number | null;
  avgMarkout5sNet: number | null;
  avgMarkout15s: number | null;
  avgUnfilledMarkout5s: number | null;
  avgUnfilledMarkout15s: number | null;
  adverseSelectionGap5s: number | null;
  adverseSelectionGap15s: number | null;
  avgMarkoutBump: number | null;
  postBumpSegment: PostBumpSegmentStats;
  sizingShadows: SizingShadowSummary[];
  equityCurve: EquityPoint[];
  recentSignals: RecentSignalItem[];
}

export interface CalibrationBin {
  binIndex: number;
  rangeLabel: string;
  rangeLow: number;
  rangeHigh: number;
  count: number;
  meanModelProb: number;
  meanMarketProb: number;
  empiricalFreq: number;
}

export interface DashboardKillSwitch {
  id: string;
  shortName: string;
  rule: string;
  status: SemanticStatus;
  valueText: string;
  thresholdText: string;
  detail: string;
}

export interface DashboardCalibration {
  gamma: number | null;
  gammaFrozen: number | null;
  gammaSe: number | null;
  gammaProbGt010: number | null;
  gammaStatus: SemanticStatus;
  alpha: number | null;
  alphaSe: number | null;
  modelLogLoss: number | null;
  marketLogLoss: number | null;
  deltaLogLoss: number | null;
  deltaLogLossCiLow: number | null;
  deltaLogLossCiHigh: number | null;
  modelBrier: number | null;
  marketBrier: number | null;
  deltaBrier: number | null;
  roundCount: number;
  snapshotCount: number;
  elapsedDays: number;
  flatPayoutPrimary: number;
  verdict: 'KILL' | 'PROMOTE_CANARY' | 'CONTINUE_PAPER' | 'NO_DATA';
  calibrationBins: CalibrationBin[];
  byTau: Array<{
    targetTauSec: number;
    snapshotCount: number;
    modelLogLoss: number;
    marketLogLoss: number;
    deltaLogLoss: number;
  }>;
  rollingDrift: {
    d3: RollingDriftWindow;
    d7: RollingDriftWindow;
    allTimeVolRatio: number | null;
    allTimeVolRounds: number;
  };
  killSwitches: DashboardKillSwitch[];
}

export interface DashboardHealth {
  paperAlive: boolean;
  uptimeSec: number | null;
  processStartedAtMs: number | null;
  syncP50Ms: number | null;
  syncP95Ms: number | null;
  syncP99Ms: number | null;
  syncSampleCount: number;
  syncInvalidSampleCount: number;
  syncClockCalibrated: boolean | null;
  syncWarning: string | null;
  syncStatus: SemanticStatus;
  wsReconnectCount: number | null;
  predictWsReconnects: number | null;
  binanceWsReconnects: number | null;
  breakerStatus: SemanticStatus;
  breakerLabel: string;
  breakerFlags: string[];
  settlementBasisResidualMeanBps: number | null;
  settlementBasisResidualP95Bps: number | null;
  settlementBasisResidualCount: number;
  settlementBasisResidualSource: 'ROUND_SETTLEMENT' | 'ORACLE_SNAPSHOT' | 'NONE';
  settlementBasisResidualStatus: SemanticStatus;
  capitalOccupancy: CapitalOccupancyStats;
  logSizeBytes: number;
  dbSizeBytes: number;
  specVersion: string;
  specHash: string;
}

export interface DashboardEpochMeta {
  epochStartMs: number;
  epochStartIso: string;
  epochStartUtcIso: string;
  deployCommit: string;
  reason: string;
  activeSegment: 'clean';
  cleanRoundCount: number;
  cleanSignalCount: number;
  referenceRoundCount: number;
  referenceSignalCount: number;
  hasReferenceData: boolean;
}

export interface DashboardReferenceCalibration {
  gamma: number | null;
  gammaFrozen: number | null;
  gammaSe: number | null;
  gammaProbGt010: number | null;
  alpha: number | null;
  alphaSe: number | null;
  modelLogLoss: number | null;
  marketLogLoss: number | null;
  deltaLogLoss: number | null;
  deltaLogLossCiLow: number | null;
  deltaLogLossCiHigh: number | null;
  modelBrier: number | null;
  marketBrier: number | null;
  deltaBrier: number | null;
  roundCount: number;
  snapshotCount: number;
  observedDays: number;
}

export interface DashboardReferenceSegment {
  hasData: boolean;
  label: string;
  disclaimer: string;
  roundCount: number;
  observedDays: number;
  firstTsMs: number | null;
  lastTsMs: number | null;
  signalsByTrack: Record<string, DashboardTrackSignals>;
  slippageShadow: SlippageShadowReport;
  fixedNotionalShadow: FixedNotionalShadowReport;
  calibration: DashboardReferenceCalibration;
}

export interface DashboardPayload {
  serverTimeMs: number;
  hasData: boolean;
  dbReadable: boolean;
  dbError: string | null;
  epoch: DashboardEpochMeta;
  topBar: DashboardTopBar;
  signalsByTrack: Record<string, DashboardTrackSignals>;
  slippageShadow: SlippageShadowReport;
  fixedNotionalShadow: FixedNotionalShadowReport;
  calibration: DashboardCalibration;
  health: DashboardHealth;
  /** Strictly segregated pre-epoch (ts < epochStartMs) reference data; NEVER mixed into headline stats or gates. */
  referenceSegment: DashboardReferenceSegment;
}

export interface DashboardReaderOptions {
  dbPath: string;
  jsonlDir: string;
  nowMs?: number;
  bootstrapReplicates?: number;
  /** Override clean sample epoch boundary in ms (defaults to shared EPOCH_START_MS). */
  epochStartMs?: number;
  /** Override minimum clean rounds per 24h bucket for valid operating day count (defaults to MIN_ROUNDS_PER_VALID_DAY). */
  minRoundsPerValidDay?: number;
}

function getFileSizeSafe(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function getDirSizeRecursive(dirPath: string): number {
  if (!dirPath || !existsSync(dirPath)) return 0;
  let total = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      const full = join(dirPath, ent.name);
      if (ent.isFile()) {
        total += getFileSizeSafe(full);
      } else if (ent.isDirectory()) {
        total += getDirSizeRecursive(full);
      }
    }
  } catch {
    return 0;
  }
  return total;
}

function safeFinite(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function emptyPostBump(): PostBumpSegmentStats {
  return {
    sampleCount: 0,
    meanMidDrift: null,
    meanAskShift: null,
    meanSpreadChange: null,
    meanDepthChangeUsd: null,
    quotePulledEligibleCount: 0,
    quotePulledRate: null,
  };
}

function emptyTrackSignals(track: SignalTrack): DashboardTrackSignals {
  return {
    track,
    triggerCount: 0,
    filledCount: 0,
    unfilledCount: 0,
    missingBookCount: 0,
    pendingCount: 0,
    cumulativePnl: 0,
    winRate: null,
    winCount: 0,
    lossCount: 0,
    flatCount: 0,
    unfilledDirectionAccuracy: null,
    unfilledResolvedDirectionalCount: 0,
    avgMarkout5s: null,
    avgMarkout5sNet: null,
    avgMarkout15s: null,
    avgUnfilledMarkout5s: null,
    avgUnfilledMarkout15s: null,
    adverseSelectionGap5s: null,
    adverseSelectionGap15s: null,
    avgMarkoutBump: null,
    postBumpSegment: emptyPostBump(),
    sizingShadows: SHADOW_NOTIONAL_SIZES_USD.map((n) => summarizeSizingShadow([], n, 0.5)),
    equityCurve: [],
    recentSignals: [],
  };
}

function buildEmptyKillSwitches(): DashboardKillSwitch[] {
  return [
    {
      id: 'K1_CALIBRATION_LL',
      shortName: 'K1 校准劣化',
      rule: '5天后 ΔLL CI下界 > 0',
      status: 'pending',
      valueText: '—',
      thresholdText: 'CI下界 ≤ 0',
      detail: '暂无校准数据',
    },
    {
      id: 'K2_MARKOUT_FAST_KILL',
      shortName: 'K2 净Markout快杀',
      rule: '80笔成交净 markout 显著为负',
      status: 'pending',
      valueText: '0 / 80',
      thresholdText: 'CI上界 ≥ 0',
      detail: '暂无成交样本',
    },
    {
      id: 'K3_GAMMA_COLLAPSE',
      shortName: 'K3 γ后验坍缩',
      rule: '14天 P(γ>0.10) < 10%',
      status: 'pending',
      valueText: '—',
      thresholdText: '≥ 10%',
      detail: '暂无校准轮次',
    },
    {
      id: 'K4_EV_COLLAPSE',
      shortName: 'K4 EV坍缩',
      rule: '150笔 P(EV>0) < 10%',
      status: 'pending',
      valueText: '0 / 150',
      thresholdText: '≥ 10%',
      detail: '暂无成交样本',
    },
    {
      id: 'K5_LOW_TRIGGERS',
      shortName: 'K5 低触发频次',
      rule: '14天主轨触发 < 30',
      status: 'pending',
      valueText: '0 / 30',
      thresholdText: '≥ 30 笔/14d',
      detail: '暂无运行天数',
    },
    {
      id: 'K6_SYNC_P95',
      shortName: 'K6 同步延迟 (14d近似)',
      rule: '近14天1m聚合近似 P95 > 2000ms（全段精确裁决以 npm run evaluate 为准）',
      status: 'pending',
      valueText: '—',
      thresholdText: '≤ 2000ms',
      detail: '近14天近似 · 暂无同步采样 · 裁决以 evaluate 为准',
    },
  ];
}

function buildEmptyReferenceSegment(
  flatPayoutPrimary: number = STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault,
): DashboardReferenceSegment {
  const tracks: SignalTrack[] = [
    'PRIMARY_500MS',
    'SHADOW_LAT_800MS',
    'SHADOW_LAT_0MS',
    'SHADOW_EXCLUDED',
  ];
  const signalsByTrack: Record<string, DashboardTrackSignals> = {};
  for (const t of tracks) signalsByTrack[t] = emptyTrackSignals(t);
  return {
    hasData: false,
    label: REFERENCE_SEGMENT_LABEL,
    disclaimer: EPOCH_REASON,
    roundCount: 0,
    observedDays: 0,
    firstTsMs: null,
    lastTsMs: null,
    signalsByTrack,
    slippageShadow: evaluateSlippageShadow([], flatPayoutPrimary),
    fixedNotionalShadow: evaluateFixedNotionalShadow([], flatPayoutPrimary),
    calibration: {
      gamma: null,
      gammaFrozen: null,
      gammaSe: null,
      gammaProbGt010: null,
      alpha: null,
      alphaSe: null,
      modelLogLoss: null,
      marketLogLoss: null,
      deltaLogLoss: null,
      deltaLogLossCiLow: null,
      deltaLogLossCiHigh: null,
      modelBrier: null,
      marketBrier: null,
      deltaBrier: null,
      roundCount: 0,
      snapshotCount: 0,
      observedDays: 0,
    },
  };
}

function buildEpochMeta(
  epochStartMs: number,
  counts?: {
    cleanRoundCount: number;
    cleanSignalCount: number;
    referenceRoundCount: number;
    referenceSignalCount: number;
    hasReferenceData: boolean;
  },
): DashboardEpochMeta {
  const isDefault = epochStartMs === EPOCH_START_MS;
  return {
    epochStartMs,
    epochStartIso: isDefault ? EPOCH_START_ISO : new Date(epochStartMs).toISOString(),
    epochStartUtcIso: isDefault ? EPOCH_START_UTC_ISO : new Date(epochStartMs).toISOString(),
    deployCommit: EPOCH_DEPLOY_COMMIT,
    reason: EPOCH_REASON,
    activeSegment: 'clean',
    cleanRoundCount: counts?.cleanRoundCount ?? 0,
    cleanSignalCount: counts?.cleanSignalCount ?? 0,
    referenceRoundCount: counts?.referenceRoundCount ?? 0,
    referenceSignalCount: counts?.referenceSignalCount ?? 0,
    hasReferenceData: counts?.hasReferenceData ?? false,
  };
}

function buildEmptyPayload(
  serverTimeMs: number,
  dbReadable: boolean,
  dbError: string | null,
  dbSizeBytes: number,
  logSizeBytes: number,
  epochStartMs: number = EPOCH_START_MS,
): DashboardPayload {
  const tracks: SignalTrack[] = [
    'PRIMARY_500MS',
    'SHADOW_LAT_800MS',
    'SHADOW_LAT_0MS',
    'SHADOW_EXCLUDED',
  ];
  const signalsByTrack: Record<string, DashboardTrackSignals> = {};
  for (const t of tracks) signalsByTrack[t] = emptyTrackSignals(t);

  return {
    serverTimeMs,
    hasData: false,
    dbReadable,
    dbError,
    epoch: buildEpochMeta(epochStartMs),
    topBar: {
      status: 'EMPTY',
      updatedAtMs: null,
      ageSec: null,
      roundId: null,
      marketId: null,
      symbol: null,
      startsAtMs: null,
      endsAtMs: null,
      remainingSec: null,
      s0: null,
      spotPrice: null,
      st: null,
      distanceBps: null,
      upAsk: null,
      dnAsk: null,
      upBid: null,
      dnBid: null,
      spread: null,
      sigmaFast: null,
      sigmaSlow: null,
      sigmaEff: null,
      basisEwmaBps: null,
      basisDevBps: null,
      perpSpotSpreadBps: null,
      coldStart: null,
      coldStartMinutes: null,
      oracleMode: null,
      breakerFlags: [],
    },
    signalsByTrack,
    slippageShadow: evaluateSlippageShadow([], STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault),
    fixedNotionalShadow: evaluateFixedNotionalShadow(
      [],
      STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault,
    ),
    calibration: {
      gamma: null,
      gammaFrozen: null,
      gammaSe: null,
      gammaProbGt010: null,
      gammaStatus: 'pending',
      alpha: null,
      alphaSe: null,
      modelLogLoss: null,
      marketLogLoss: null,
      deltaLogLoss: null,
      deltaLogLossCiLow: null,
      deltaLogLossCiHigh: null,
      modelBrier: null,
      marketBrier: null,
      deltaBrier: null,
      roundCount: 0,
      snapshotCount: 0,
      elapsedDays: 0,
      flatPayoutPrimary: STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault,
      verdict: 'NO_DATA',
      calibrationBins: [],
      byTau: [],
      rollingDrift: {
        d3: computeRollingDriftWindow({
          windowDays: 3,
          anchorUtcDay: null,
          calRows: [],
          volRounds: [],
          useFlat05Target: true,
        }),
        d7: computeRollingDriftWindow({
          windowDays: 7,
          anchorUtcDay: null,
          calRows: [],
          volRounds: [],
          useFlat05Target: true,
        }),
        allTimeVolRatio: null,
        allTimeVolRounds: 0,
      },
      killSwitches: buildEmptyKillSwitches(),
    },
    health: {
      paperAlive: false,
      uptimeSec: null,
      processStartedAtMs: null,
      syncP50Ms: null,
      syncP95Ms: null,
      syncP99Ms: null,
      syncSampleCount: 0,
      syncInvalidSampleCount: 0,
      syncClockCalibrated: null,
      syncWarning: null,
      syncStatus: 'pending',
      wsReconnectCount: null,
      predictWsReconnects: null,
      binanceWsReconnects: null,
      breakerStatus: 'pending',
      breakerLabel: '无数据',
      breakerFlags: [],
      settlementBasisResidualMeanBps: null,
      settlementBasisResidualP95Bps: null,
      settlementBasisResidualCount: 0,
      settlementBasisResidualSource: 'NONE',
      settlementBasisResidualStatus: 'pending',
      capitalOccupancy: computeCapitalOccupancy([], 0),
      logSizeBytes,
      dbSizeBytes,
      specVersion: STRATEGY_SPEC_V2_1.version,
      specHash: computeSpecHash(),
    },
    referenceSegment: buildEmptyReferenceSegment(STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault),
  };
}

function buildCalibrationBins(
  rows: readonly ResolvedCalibrationRow[],
  useFlat05: boolean,
  numBins = 10,
): CalibrationBin[] {
  if (rows.length === 0) return [];
  const buckets: Array<{ model: number[]; market: number[]; y: number[] }> = Array.from(
    { length: numBins },
    () => ({ model: [], market: [], y: [] }),
  );

  for (const r of rows) {
    const pModel = useFlat05 ? (1 - r.pFlatHat) * r.qUp + 0.5 * r.pFlatHat : r.pFinalUp;
    const y = useFlat05 ? r.yUpFlat05 : r.yUp;
    const idx = Math.min(numBins - 1, Math.max(0, Math.floor(pModel * numBins)));
    const b = buckets[idx]!;
    b.model.push(pModel);
    b.market.push(r.mUStar);
    b.y.push(y);
  }

  const out: CalibrationBin[] = [];
  for (let i = 0; i < numBins; i++) {
    const b = buckets[i]!;
    if (b.model.length === 0) continue;
    const lo = i / numBins;
    const hi = (i + 1) / numBins;
    out.push({
      binIndex: i,
      rangeLabel: `${Math.round(lo * 100)}–${Math.round(hi * 100)}%`,
      rangeLow: lo,
      rangeHigh: hi,
      count: b.model.length,
      meanModelProb: mean(b.model),
      meanMarketProb: mean(b.market),
      empiricalFreq: mean(b.y),
    });
  }
  return out;
}

export function parseL2AsksJson(raw: string | null): OrderLevel[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const levels: OrderLevel[] = [];
    for (const item of parsed) {
      if (Array.isArray(item) && item.length >= 2) {
        const p = Number(item[0]);
        const q = Number(item[1]);
        if (Number.isFinite(p) && Number.isFinite(q) && p > 0 && p < 1 && q > 0) {
          levels.push([p, q]);
        }
      }
    }
    if (parsed.length > 0 && levels.length === 0) return null;
    return levels;
  } catch {
    return null;
  }
}

interface RoundMeta {
  startsAtMs: number;
  utcDay: string;
  s0: number;
  endPrice: number | null;
  endsAtMs: number;
  resolvedAtMs: number | null;
  feeRate: number;
}

interface RawTradeRow {
  signal_id: string;
  round_id: string;
  track: SignalTrack;
  t0_ms: number;
  side: Side;
  p_final: number;
  net_edge: number;
  t0_ask: number;
  t0_depth_usd: number;
  fill_at_ms: number | null;
  fill_fraction: number | null;
  filled_shares: number | null;
  vwap_fill: number | null;
  cost_fill: number | null;
  fill_skip_reason: string | null;
  fill_l2_asks_json: string | null;
  fill_spot_price: number | null;
  bump_ask: number | null;
  markout_bump: number | null;
  post_bump_mid_drift: number | null;
  post_bump_ask_shift: number | null;
  post_bump_spread_change: number | null;
  post_bump_depth_change_usd: number | null;
  markout_5s_mid: number | null;
  markout_5s_gross: number | null;
  markout_5s_net: number | null;
  markout_15s_mid: number | null;
  markout_15s_gross: number | null;
  markout_15s_net: number | null;
  unfilled_markout_5s: number | null;
  unfilled_markout_15s: number | null;
  outcome: RoundOutcome | null;
  pnl_primary: number | null;
  excluded: number;
  exclusion_reasons_json: string;
  resolved: number;
}

function aggregateTrackSignals(params: {
  rows: readonly RawTradeRow[];
  targetTracks: readonly SignalTrack[];
  roundMetaMap: ReadonlyMap<string, RoundMeta>;
  flatPayoutPrimary: number;
  nowMs: number;
}): {
  signalsByTrack: Record<string, DashboardTrackSignals>;
  primaryResolvedTriggerCount: number;
  primaryFilledPnls: number[];
  primaryM5Net: number[];
  primaryM15Net: number[];
  shadow800ResolvedFilledPnls: number[];
  primaryLockIntervals: CapitalLockInterval[];
  primarySlippageInputs: SlippageShadowInputSignal[];
  primaryFixed1uInputs: FixedNotionalInputSignal[];
} {
  const { rows, targetTracks, roundMetaMap, flatPayoutPrimary, nowMs } = params;
  const signalsByTrack: Record<string, DashboardTrackSignals> = {};
  const grouped = new Map<SignalTrack, RawTradeRow[]>();
  for (const t of targetTracks) {
    signalsByTrack[t] = emptyTrackSignals(t);
    grouped.set(t, []);
  }
  for (const row of rows) {
    grouped.get(row.track)?.push(row);
  }

  let primaryResolvedTriggerCount = 0;
  const primaryFilledPnls: number[] = [];
  const primaryM5Net: number[] = [];
  const primaryM15Net: number[] = [];
  const shadow800ResolvedFilledPnls: number[] = [];
  const primaryLockIntervals: CapitalLockInterval[] = [];
  const primarySlippageInputs: SlippageShadowInputSignal[] = [];
  const primaryFixed1uInputs: FixedNotionalInputSignal[] = [];

  for (const track of targetTracks) {
    const list = grouped.get(track) ?? [];
    const res = emptyTrackSignals(track);
    res.triggerCount = list.length;

    let cumPnl = 0;
    let unfilledDirCorrect = 0;
    let unfilledDirTotal = 0;
    const m5g: number[] = [];
    const m5n: number[] = [];
    const m15g: number[] = [];
    const unfM5: number[] = [];
    const unfM15: number[] = [];
    const mBump: number[] = [];
    const pbMid: number[] = [];
    const pbAsk: number[] = [];
    const pbSpread: number[] = [];
    const pbDepth: number[] = [];
    let quotePulledEligible = 0;
    let quotePulledCount = 0;

    const sizingInputs: SizingShadowInputTrade[] = [];

    for (const r of list) {
      const isResolved = Number(r.resolved) === 1;
      const ff = r.fill_fraction === null ? null : Number(r.fill_fraction);
      const pnl = r.pnl_primary === null ? null : Number(r.pnl_primary);
      const rMeta = roundMetaMap.get(String(r.round_id));

      // Item 6: 150ms -> 500ms cancel / spread drift metrics
      if (r.post_bump_mid_drift !== null) pbMid.push(Number(r.post_bump_mid_drift));
      if (r.post_bump_ask_shift !== null) pbAsk.push(Number(r.post_bump_ask_shift));
      if (r.post_bump_spread_change !== null) pbSpread.push(Number(r.post_bump_spread_change));
      if (r.post_bump_depth_change_usd !== null) {
        pbDepth.push(Number(r.post_bump_depth_change_usd));
      }
      if (r.bump_ask !== null && Number(r.bump_ask) <= Number(r.t0_ask) + 1e-12 && ff !== null) {
        quotePulledEligible++;
        if (ff === 0) quotePulledCount++;
      }

      const parsedL2Asks = parseL2AsksJson(r.fill_l2_asks_json);

      // Slippage & Fixed-1U shadow inputs (strictly PRIMARY_500MS only; missing L2 counted as excludedNoL2)
      if (track === 'PRIMARY_500MS') {
        if (isResolved) primaryResolvedTriggerCount++;
        const rowFeeRate = rMeta?.feeRate ?? STRATEGY_SPEC_V2_1.trigger.defaultFeeRate;
        primarySlippageInputs.push({
          signalId: String(r.signal_id),
          track: r.track,
          side: r.side,
          t0Ask: Number(r.t0_ask),
          pFinal: Number(r.p_final),
          feeRate: rowFeeRate,
          t0Ms: Number(r.t0_ms),
          roundStartsAtMs: rMeta?.startsAtMs,
          asksAtFill: parsedL2Asks,
          markout5sMid: r.markout_5s_mid === null ? null : Number(r.markout_5s_mid),
          markout15sMid: r.markout_15s_mid === null ? null : Number(r.markout_15s_mid),
          resolved: isResolved,
          outcome: r.outcome,
        });
        primaryFixed1uInputs.push({
          signalId: String(r.signal_id),
          track: r.track,
          side: r.side,
          t0Ask: Number(r.t0_ask),
          feeRate: rowFeeRate,
          t0Ms: Number(r.t0_ms),
          roundStartsAtMs: rMeta?.startsAtMs,
          asksAtFill: parsedL2Asks,
          resolved: isResolved,
          outcome: r.outcome,
          primaryFillFraction: ff,
          primaryPnl: pnl,
        });
      }

      // Item 1: Sizing shadow input for resolved signals
      if (isResolved && r.outcome !== null) {
        sizingInputs.push({
          signalId: String(r.signal_id),
          side: r.side,
          t0Ask: Number(r.t0_ask),
          t0DepthUsd: Number(r.t0_depth_usd),
          feeRate: rMeta?.feeRate ?? STRATEGY_SPEC_V2_1.trigger.defaultFeeRate,
          fillFractionQ1: ff,
          vwapFillQ1: r.vwap_fill === null ? null : Number(r.vwap_fill),
          costFillQ1: r.cost_fill === null ? null : Number(r.cost_fill),
          asksAtFill: parsedL2Asks,
          outcome: r.outcome,
        });
      }

      if (!isResolved && ff === null && r.fill_skip_reason === null) {
        res.pendingCount++;
      } else if (ff === null) {
        res.missingBookCount++;
      } else if (ff > 0) {
        res.filledCount++;
        if (r.markout_5s_gross !== null) m5g.push(Number(r.markout_5s_gross));
        if (r.markout_5s_net !== null) m5n.push(Number(r.markout_5s_net));
        if (r.markout_15s_gross !== null) m15g.push(Number(r.markout_15s_gross));

        if (track === 'PRIMARY_500MS') {
          // Item 5: Capital lock interval for primary filled trade
          const fillMs = r.fill_at_ms !== null ? Number(r.fill_at_ms) : Number(r.t0_ms) + 500;
          const releaseMs = rMeta?.resolvedAtMs ?? rMeta?.endsAtMs ?? nowMs;
          const lockedCap =
            (r.filled_shares !== null ? Number(r.filled_shares) : ff) *
            (r.cost_fill !== null ? Number(r.cost_fill) : Number(r.t0_ask));
          primaryLockIntervals.push({
            fillAtMs: fillMs,
            releaseAtMs: releaseMs,
            capitalUsd: Math.max(0, lockedCap),
            resolved:
              isResolved && rMeta?.resolvedAtMs !== null && rMeta?.resolvedAtMs !== undefined,
          });

          if (isResolved && pnl !== null) {
            primaryFilledPnls.push(pnl);
            if (r.markout_5s_net !== null) primaryM5Net.push(Number(r.markout_5s_net));
            if (r.markout_15s_net !== null) primaryM15Net.push(Number(r.markout_15s_net));
          }
        } else if (track === 'SHADOW_LAT_800MS' && isResolved && pnl !== null) {
          // P1b: Exclude unsettled SHADOW_LAT_800MS fills from P5 shadow800msEv numerator & denominator
          shadow800ResolvedFilledPnls.push(pnl);
        }

        if (isResolved && pnl !== null && r.outcome !== null) {
          cumPnl += pnl;
          if (r.outcome === 'FLAT') res.flatCount++;
          else if (r.outcome === r.side) res.winCount++;
          else res.lossCount++;
          res.equityCurve.push({
            idx: res.equityCurve.length + 1,
            tsMs: Number(r.t0_ms),
            roundId: String(r.round_id),
            pnl,
            cumPnl,
            side: r.side,
            outcome: r.outcome,
          });
        }
      } else {
        res.unfilledCount++;
        // Item 2: Read-only counterfactual markout on unfilled orders (works on pre-restart DBs!)
        const u5 =
          r.unfilled_markout_5s !== null
            ? Number(r.unfilled_markout_5s)
            : r.markout_5s_mid !== null
              ? Number(r.markout_5s_mid) - Number(r.t0_ask)
              : null;
        const u15 =
          r.unfilled_markout_15s !== null
            ? Number(r.unfilled_markout_15s)
            : r.markout_15s_mid !== null
              ? Number(r.markout_15s_mid) - Number(r.t0_ask)
              : null;
        if (u5 !== null) unfM5.push(u5);
        if (u15 !== null) unfM15.push(u15);

        if (isResolved && (r.outcome === 'UP' || r.outcome === 'DOWN')) {
          unfilledDirTotal++;
          if (r.outcome === r.side) unfilledDirCorrect++;
        }
      }

      if (r.markout_bump !== null) {
        mBump.push(Number(r.markout_bump));
      }
    }

    res.cumulativePnl = cumPnl;
    const resolvedFilledTotal = res.winCount + res.lossCount + res.flatCount;
    res.winRate = resolvedFilledTotal > 0 ? res.winCount / resolvedFilledTotal : null;
    res.unfilledResolvedDirectionalCount = unfilledDirTotal;
    res.unfilledDirectionAccuracy =
      unfilledDirTotal > 0 ? unfilledDirCorrect / unfilledDirTotal : null;
    res.avgMarkout5s = m5g.length > 0 ? mean(m5g) : null;
    res.avgMarkout5sNet = m5n.length > 0 ? mean(m5n) : null;
    res.avgMarkout15s = m15g.length > 0 ? mean(m15g) : null;
    res.avgUnfilledMarkout5s = unfM5.length > 0 ? mean(unfM5) : null;
    res.avgUnfilledMarkout15s = unfM15.length > 0 ? mean(unfM15) : null;
    res.adverseSelectionGap5s =
      res.avgMarkout5s !== null && res.avgUnfilledMarkout5s !== null
        ? res.avgMarkout5s - res.avgUnfilledMarkout5s
        : null;
    res.adverseSelectionGap15s =
      res.avgMarkout15s !== null && res.avgUnfilledMarkout15s !== null
        ? res.avgMarkout15s - res.avgUnfilledMarkout15s
        : null;
    res.avgMarkoutBump = mBump.length > 0 ? mean(mBump) : null;

    res.postBumpSegment = {
      sampleCount: Math.max(pbMid.length, pbAsk.length, pbSpread.length),
      meanMidDrift: pbMid.length > 0 ? mean(pbMid) : null,
      meanAskShift: pbAsk.length > 0 ? mean(pbAsk) : null,
      meanSpreadChange: pbSpread.length > 0 ? mean(pbSpread) : null,
      meanDepthChangeUsd: pbDepth.length > 0 ? mean(pbDepth) : null,
      quotePulledEligibleCount: quotePulledEligible,
      quotePulledRate: quotePulledEligible > 0 ? quotePulledCount / quotePulledEligible : null,
    };

    res.sizingShadows = SHADOW_NOTIONAL_SIZES_USD.map((notionalUsd) =>
      summarizeSizingShadow(sizingInputs, notionalUsd, flatPayoutPrimary),
    );

    const recent = list.slice(-50).reverse();
    res.recentSignals = recent.map((r) => {
      const ff = r.fill_fraction === null ? null : Number(r.fill_fraction);
      const isResolved = Number(r.resolved) === 1;
      let fillStatus: RecentSignalItem['fillStatus'];
      if (ff === null && r.fill_skip_reason) fillStatus = 'MISSING_BOOK';
      else if (ff === null && !isResolved) fillStatus = 'PENDING';
      else if (ff === null) fillStatus = 'MISSING_BOOK';
      else if (ff >= 0.999) fillStatus = 'FILLED';
      else if (ff > 0) fillStatus = 'PARTIAL';
      else fillStatus = 'UNFILLED';

      let reasons: string[] = [];
      try {
        reasons = JSON.parse(String(r.exclusion_reasons_json ?? '[]')) as string[];
      } catch {
        reasons = [];
      }

      const unfilledM5 =
        ff === 0
          ? r.unfilled_markout_5s !== null
            ? Number(r.unfilled_markout_5s)
            : r.markout_5s_mid !== null
              ? Number(r.markout_5s_mid) - Number(r.t0_ask)
              : null
          : null;
      const unfilledM15 =
        ff === 0
          ? r.unfilled_markout_15s !== null
            ? Number(r.unfilled_markout_15s)
            : r.markout_15s_mid !== null
              ? Number(r.markout_15s_mid) - Number(r.t0_ask)
              : null
          : null;

      return {
        signalId: String(r.signal_id),
        t0Ms: Number(r.t0_ms),
        roundId: String(r.round_id),
        side: r.side,
        netEdge: Number(r.net_edge),
        t0Ask: Number(r.t0_ask),
        fillFraction: ff,
        fillSkipReason: r.fill_skip_reason === null ? null : String(r.fill_skip_reason),
        fillStatus,
        pnl: r.pnl_primary === null ? null : Number(r.pnl_primary),
        markout5s: r.markout_5s_gross === null ? null : Number(r.markout_5s_gross),
        unfilledMarkout5s: unfilledM5,
        unfilledMarkout15s: unfilledM15,
        markoutBump: r.markout_bump === null ? null : Number(r.markout_bump),
        outcome: r.outcome,
        excluded: Number(r.excluded) === 1,
        exclusionReasons: reasons,
      };
    });

    signalsByTrack[track] = res;
  }

  return {
    signalsByTrack,
    primaryResolvedTriggerCount,
    primaryFilledPnls,
    primaryM5Net,
    primaryM15Net,
    shadow800ResolvedFilledPnls,
    primaryLockIntervals,
    primarySlippageInputs,
    primaryFixed1uInputs,
  };
}

/**
 * STRICT READ-ONLY SQLite reader for the dashboard API.
 * Opens SQLite with `{ readOnly: true }`, computes ALL P0/P1 analytics offline without requiring
 * a paper-process restart, handles missing files/tables cleanly, and closes immediately.
 *
 * Epoch segmentation:
 * - Headline stats, calibration, kill switches (K1-K6), canary verdict, Fixed-1U & slippage
 *   shadows, sync telemetry, and day counts strictly evaluate on clean samples (`ts >= epochStartMs`).
 * - Pre-epoch samples (`ts < epochStartMs`) are aggregated strictly into `referenceSegment` and
 *   NEVER mixed into headline numbers or decision gates.
 */
export function readDashboardSnapshot(options: DashboardReaderOptions): DashboardPayload {
  const nowMs = options.nowMs ?? Date.now();
  const replicates = options.bootstrapReplicates ?? 600;
  const epochStartMs = options.epochStartMs ?? EPOCH_START_MS;

  const dbSizeBytes =
    getFileSizeSafe(options.dbPath) +
    getFileSizeSafe(`${options.dbPath}-wal`) +
    getFileSizeSafe(`${options.dbPath}-shm`);
  const logSizeBytes = getDirSizeRecursive(options.jsonlDir);

  if (!existsSync(options.dbPath)) {
    return buildEmptyPayload(nowMs, false, null, dbSizeBytes, logSizeBytes, epochStartMs);
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(options.dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;');

    const tables = new Set(
      (
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );

    const hasTable = (name: string): boolean => tables.has(name);
    const getColumns = (table: string): Set<string> => {
      if (!hasTable(table)) return new Set();
      return new Set(
        (db!.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
    };

    let flatPayoutPrimary: number = STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault;
    let specVersion: string = STRATEGY_SPEC_V2_1.version;
    let specHash: string = computeSpecHash();
    if (hasTable('runs')) {
      const latestRun = db
        .prepare(
          `SELECT spec_version, spec_hash, flat_payout_primary FROM runs ORDER BY started_at_ms DESC LIMIT 1`,
        )
        .get() as
        | { spec_version: string; spec_hash: string; flat_payout_primary: number }
        | undefined;
      if (latestRun) {
        specVersion = String(latestRun.spec_version);
        specHash = String(latestRun.spec_hash);
        flatPayoutPrimary = Number(latestRun.flat_payout_primary);
      }
    }

    // 1. Live State
    let liveRow: Record<string, unknown> | undefined;
    if (hasTable('live_state')) {
      liveRow = db.prepare(`SELECT * FROM live_state WHERE id = 1`).get() as
        | Record<string, unknown>
        | undefined;
    }

    let topBar: DashboardTopBar;
    let paperAlive = false;
    let uptimeSec: number | null = null;
    let processStartedAtMs: number | null = null;
    let wsReconnectCount: number | null = null;
    let predictWsReconnects: number | null = null;
    let binanceWsReconnects: number | null = null;
    let breakerFlags: string[] = [];

    if (liveRow) {
      const updatedAtMs = Number(liveRow.updated_at_ms);
      const ageMs = Math.max(0, nowMs - updatedAtMs);
      const ageSec = ageMs / 1000;
      const status: DashboardTopBar['status'] =
        ageMs <= 15_000 ? 'LIVE' : ageMs <= 60_000 ? 'STALE' : 'OFFLINE';
      paperAlive = status === 'LIVE' || status === 'STALE';
      processStartedAtMs = Number(liveRow.process_started_at_ms);
      uptimeSec = paperAlive ? Math.max(0, (nowMs - processStartedAtMs) / 1000) : null;
      wsReconnectCount = Number(liveRow.ws_reconnect_count ?? 0);
      predictWsReconnects = Number(liveRow.predict_ws_reconnects ?? 0);
      binanceWsReconnects = Number(liveRow.binance_ws_reconnects ?? 0);
      try {
        breakerFlags = JSON.parse(String(liveRow.breaker_flags_json ?? '[]')) as string[];
      } catch {
        breakerFlags = [];
      }

      const endsAtMs = liveRow.ends_at_ms === null ? null : Number(liveRow.ends_at_ms);
      const rawRem = liveRow.remaining_sec === null ? null : Number(liveRow.remaining_sec);
      const remainingSec =
        status === 'LIVE' && endsAtMs !== null
          ? Math.max(0, (endsAtMs - nowMs) / 1000)
          : rawRem;

      topBar = {
        status,
        updatedAtMs,
        ageSec,
        roundId: liveRow.round_id === null ? null : String(liveRow.round_id),
        marketId: liveRow.market_id === null ? null : String(liveRow.market_id),
        symbol: liveRow.symbol === null ? null : String(liveRow.symbol),
        startsAtMs: liveRow.starts_at_ms === null ? null : Number(liveRow.starts_at_ms),
        endsAtMs,
        remainingSec,
        s0: liveRow.s0 === null ? null : Number(liveRow.s0),
        spotPrice: liveRow.spot_price === null ? null : Number(liveRow.spot_price),
        st: liveRow.st === null ? null : Number(liveRow.st),
        distanceBps: liveRow.distance_bps === null ? null : Number(liveRow.distance_bps),
        upAsk: liveRow.up_ask === null ? null : Number(liveRow.up_ask),
        dnAsk: liveRow.dn_ask === null ? null : Number(liveRow.dn_ask),
        upBid: liveRow.up_bid === null ? null : Number(liveRow.up_bid),
        dnBid: liveRow.dn_bid === null ? null : Number(liveRow.dn_bid),
        spread: liveRow.spread === null ? null : Number(liveRow.spread),
        sigmaFast: liveRow.sigma_fast === null ? null : Number(liveRow.sigma_fast),
        sigmaSlow: liveRow.sigma_slow === null ? null : Number(liveRow.sigma_slow),
        sigmaEff: liveRow.sigma_eff === null ? null : Number(liveRow.sigma_eff),
        basisEwmaBps: liveRow.basis_ewma_bps === null ? null : Number(liveRow.basis_ewma_bps),
        basisDevBps: liveRow.basis_dev_bps === null ? null : Number(liveRow.basis_dev_bps),
        perpSpotSpreadBps:
          liveRow.perp_spot_spread_bps === null ? null : Number(liveRow.perp_spot_spread_bps),
        coldStart: Number(liveRow.cold_start) === 1,
        coldStartMinutes: Number(liveRow.cold_start_minutes ?? 0),
        oracleMode: liveRow.oracle_mode === null ? null : String(liveRow.oracle_mode),
        breakerFlags,
      };
    } else {
      topBar = buildEmptyPayload(nowMs, true, null, dbSizeBytes, logSizeBytes, epochStartMs).topBar;
    }

    // 2. Rounds metadata map (all rounds for fee/lock lookup; epoch-partitioned for day counts & residuals)
    const roundCols = getColumns('rounds');
    const roundMetaMap = new Map<string, RoundMeta>();
    const roundSettlementResiduals: number[] = [];
    const cleanRoundStartsAtMs: number[] = [];
    const cleanObservedDaysSet = new Set<string>();
    const refObservedDaysSet = new Set<string>();
    let cleanRoundCount = 0;
    let refRoundCount = 0;
    let refFirstTsMs: number | null = null;
    let refLastTsMs: number | null = null;

    const noteRefTs = (ts: number): void => {
      if (!Number.isFinite(ts)) return;
      if (refFirstTsMs === null || ts < refFirstTsMs) refFirstTsMs = ts;
      if (refLastTsMs === null || ts > refLastTsMs) refLastTsMs = ts;
    };

    if (hasTable('rounds')) {
      const outcomeCol = roundCols.has('outcome') ? 'outcome' : 'NULL AS outcome';
      const residCol = roundCols.has('settlement_basis_residual_bps')
        ? 'settlement_basis_residual_bps'
        : 'NULL AS settlement_basis_residual_bps';
      const rRows = db
        .prepare(
          `SELECT round_id, utc_day, starts_at_ms, s0, end_price, ${outcomeCol}, ends_at_ms, resolved_at_ms, fee_rate_bps, ${residCol}
           FROM rounds ORDER BY starts_at_ms ASC`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const r of rRows) {
        const startsAtMs = Number(r.starts_at_ms);
        const utcDay = String(r.utc_day);
        roundMetaMap.set(String(r.round_id), {
          startsAtMs,
          utcDay,
          s0: Number(r.s0),
          endPrice: r.end_price === null ? null : Number(r.end_price),
          endsAtMs: Number(r.ends_at_ms),
          resolvedAtMs: r.resolved_at_ms === null ? null : Number(r.resolved_at_ms),
          feeRate: Number(r.fee_rate_bps ?? 200) / 10000,
        });
        if (startsAtMs >= epochStartMs) {
          cleanRoundCount++;
          if (r.outcome !== null && r.outcome !== undefined) {
            cleanRoundStartsAtMs.push(startsAtMs);
          }
          cleanObservedDaysSet.add(utcDay);
          if (r.settlement_basis_residual_bps !== null) {
            const v = Number(r.settlement_basis_residual_bps);
            if (Number.isFinite(v)) roundSettlementResiduals.push(v);
          }
        } else {
          refRoundCount++;
          refObservedDaysSet.add(utcDay);
          noteRefTs(startsAtMs);
        }
      }
    }
    const observedDaysSorted = [...cleanObservedDaysSet].sort();
    // P1c: Completed 24h epoch-days with >= minRoundsPerValidDay clean rounds (consistent with decisionGates)
    const { elapsedDays } = computeCleanElapsedDays(cleanRoundStartsAtMs, {
      nowMs,
      epochStartMs,
      minRoundsPerValidDay: options.minRoundsPerValidDay,
    });
    const latestUtcDay =
      observedDaysSorted.length > 0 ? observedDaysSorted[observedDaysSorted.length - 1]! : null;
    const refObservedDaysCount = refObservedDaysSet.size;

    // 3. Calibration snapshots + per-round sigma_eff (epoch-segmented: clean vs reference)
    const calRows: ResolvedCalibrationRow[] = [];
    const refCalRows: ResolvedCalibrationRow[] = [];
    const sigmaByRound = new Map<string, number[]>();
    const snapshotOracleResiduals: number[] = [];

    if (hasTable('calibration_snapshots')) {
      const rows = db
        .prepare(
          `SELECT round_id, utc_day, target_tau_sec, flat_tier, p_cont_up, m_u_star, q_up,
                  p_final_up, p_flat_hat, sigma_eff, oracle_price, oracle_ts_ms, captured_at_ms, st,
                  outcome, y_up, y_up_flat05
           FROM calibration_snapshots
           WHERE outcome IS NOT NULL AND cold_start = 0
           ORDER BY captured_at_ms ASC`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const rid = String(r.round_id);
        const capturedAtMs = Number(r.captured_at_ms);
        const calItem: ResolvedCalibrationRow = {
          roundId: rid,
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
        };
        // P1a: Unified whole-round segment attribution via parent round's startsAtMs
        const roundMeta = roundMetaMap.get(rid);
        const segmentTsMs = roundMeta ? roundMeta.startsAtMs : capturedAtMs;
        if (segmentTsMs >= epochStartMs) {
          calRows.push(calItem);
          const sigEff = Number(r.sigma_eff);
          if (Number.isFinite(sigEff) && sigEff > 0) {
            let arr = sigmaByRound.get(rid);
            if (!arr) {
              arr = [];
              sigmaByRound.set(rid, arr);
            }
            arr.push(sigEff);
          }
          // Fallback simultaneous oracle print residual when rounds.settlement_basis_residual_bps is absent
          if (
            r.oracle_price !== null &&
            r.oracle_ts_ms !== null &&
            Math.abs(capturedAtMs - Number(r.oracle_ts_ms)) <= 2000
          ) {
            const op = Number(r.oracle_price);
            const stVal = Number(r.st);
            if (op > 0 && stVal > 0) {
              snapshotOracleResiduals.push(Math.log(op / stVal) * 1e4);
            }
          }
        } else {
          refCalRows.push(calItem);
          noteRefTs(capturedAtMs);
        }
      }
    }

    const volRounds: RoundVolInput[] = [];
    for (const [roundId, sigmas] of sigmaByRound.entries()) {
      const meta = roundMetaMap.get(roundId);
      if (!meta || meta.endPrice === null || meta.startsAtMs < epochStartMs) continue;
      volRounds.push({
        roundId,
        utcDay: meta.utcDay,
        s0: meta.s0,
        endPrice: meta.endPrice,
        meanSigmaEff: mean(sigmas),
      });
    }

    const useFlat05 = flatPayoutPrimary === 0.5;
    const calEval = evaluateClusteredCalibration(calRows, {
      replicates,
      seed: STRATEGY_SPEC_V2_1.decisionGates.bootstrapSeed,
      useFlat05Target: useFlat05,
    });
    const gammaFit = fitBayesianMarketFusion(calRows);
    const calibrationBins = buildCalibrationBins(calRows, useFlat05, 10);
    const allTimeVol = computeVolatilityCalibrationRatio(volRounds);

    // Reference calibration (evaluated strictly on refCalRows; skipped when empty to keep soak RSS flat)
    let refCalibration: DashboardReferenceCalibration;
    if (refCalRows.length > 0) {
      const refCalEval = evaluateClusteredCalibration(refCalRows, {
        replicates: Math.min(300, replicates),
        seed: STRATEGY_SPEC_V2_1.decisionGates.bootstrapSeed,
        useFlat05Target: useFlat05,
      });
      const refGammaFit = fitBayesianMarketFusion(refCalRows);
      refCalibration = {
        gamma: refGammaFit.trainRounds > 0 ? refGammaFit.gammaHatUnconstrained : null,
        gammaFrozen: refGammaFit.trainRounds > 0 ? refGammaFit.gammaFrozen : null,
        gammaSe: refGammaFit.trainRounds > 0 ? refGammaFit.gammaSe : null,
        gammaProbGt010: refGammaFit.trainRounds > 0 ? refGammaFit.gammaProbGt010 : null,
        alpha: refGammaFit.trainRounds > 0 ? refGammaFit.alphaHat : null,
        alphaSe: refGammaFit.trainRounds > 0 ? refGammaFit.alphaSe : null,
        modelLogLoss: safeFinite(refCalEval.modelLogLoss),
        marketLogLoss: safeFinite(refCalEval.marketLogLoss),
        deltaLogLoss: safeFinite(refCalEval.deltaLogLoss.estimate),
        deltaLogLossCiLow: safeFinite(refCalEval.deltaLogLoss.ciLow),
        deltaLogLossCiHigh: safeFinite(refCalEval.deltaLogLoss.ciHigh),
        modelBrier: safeFinite(refCalEval.modelBrier),
        marketBrier: safeFinite(refCalEval.marketBrier),
        deltaBrier: safeFinite(refCalEval.deltaBrier.estimate),
        roundCount: refCalEval.roundCount,
        snapshotCount: refCalEval.snapshotCount,
        observedDays: refObservedDaysCount,
      };
    } else {
      refCalibration = {
        ...buildEmptyReferenceSegment(flatPayoutPrimary).calibration,
        observedDays: refObservedDaysCount,
      };
    }

    const driftAnchor =
      latestUtcDay ??
      (calRows.length > 0 ? calRows[calRows.length - 1]!.utcDay : null);
    const rollingDrift = {
      d3: computeRollingDriftWindow({
        windowDays: 3,
        anchorUtcDay: driftAnchor,
        calRows,
        volRounds,
        useFlat05Target: useFlat05,
        bootstrapReplicates: Math.min(300, replicates),
      }),
      d7: computeRollingDriftWindow({
        windowDays: 7,
        anchorUtcDay: driftAnchor,
        calRows,
        volRounds,
        useFlat05Target: useFlat05,
        bootstrapReplicates: Math.min(300, replicates),
      }),
      allTimeVolRatio: allTimeVol.ratio,
      allTimeVolRounds: allTimeVol.count,
    };

    // Settlement basis residual stats (Item 3)
    const residSamples =
      roundSettlementResiduals.length > 0
        ? roundSettlementResiduals
        : snapshotOracleResiduals;
    const residSource: DashboardHealth['settlementBasisResidualSource'] =
      roundSettlementResiduals.length > 0
        ? 'ROUND_SETTLEMENT'
        : snapshotOracleResiduals.length > 0
          ? 'ORACLE_SNAPSHOT'
          : 'NONE';
    const residMeanBps = residSamples.length > 0 ? mean(residSamples) : null;
    const residAbsP95Bps =
      residSamples.length > 0
        ? quantile(
            residSamples.map((x) => Math.abs(x)),
            0.95,
          )
        : null;
    const residStatus: SemanticStatus =
      residAbsP95Bps === null
        ? 'pending'
        : residAbsP95Bps > 5
          ? 'kill'
          : residAbsP95Bps > 3
            ? 'warn'
            : 'ok';

    // 4. Trade Signals (Layer 2 + Items 1, 2, 5, 6) — strictly partitioned by epochStartMs
    const targetTracks: SignalTrack[] = [
      'PRIMARY_500MS',
      'SHADOW_LAT_800MS',
      'SHADOW_LAT_0MS',
      'SHADOW_EXCLUDED',
    ];
    const cleanTradeRows: RawTradeRow[] = [];
    const refTradeRows: RawTradeRow[] = [];

    if (hasTable('trade_signals')) {
      const sigCols = getColumns('trade_signals');
      const optCol = (name: string) => (sigCols.has(name) ? name : `NULL AS ${name}`);

      const allSigs = db
        .prepare(
          `SELECT signal_id, round_id, track, t0_ms, side, p_final, net_edge, t0_ask, t0_depth_usd,
                  fill_at_ms, fill_fraction, filled_shares, vwap_fill, cost_fill,
                  ${optCol('fill_skip_reason')}, ${optCol('fill_l2_asks_json')},
                  ${optCol('fill_spot_price')},
                  ${optCol('bump_ask')}, ${optCol('markout_bump')},
                  ${optCol('post_bump_mid_drift')}, ${optCol('post_bump_ask_shift')},
                  ${optCol('post_bump_spread_change')}, ${optCol('post_bump_depth_change_usd')},
                  markout_5s_mid, markout_5s_gross, markout_5s_net,
                  markout_15s_mid, markout_15s_gross, ${optCol('markout_15s_net')},
                  ${optCol('unfilled_markout_5s')}, ${optCol('unfilled_markout_15s')},
                  outcome, pnl_primary, excluded, exclusion_reasons_json, resolved
           FROM trade_signals
           WHERE track IN ('PRIMARY_500MS', 'SHADOW_LAT_800MS', 'SHADOW_LAT_0MS', 'SHADOW_EXCLUDED')
           ORDER BY t0_ms ASC`,
        )
        .all() as unknown as RawTradeRow[];

      for (const row of allSigs) {
        const t0Ms = Number(row.t0_ms);
        // P1a: Unified whole-round segment attribution via parent round's startsAtMs
        const roundMeta = roundMetaMap.get(String(row.round_id));
        const segmentTsMs = roundMeta ? roundMeta.startsAtMs : t0Ms;
        if (segmentTsMs >= epochStartMs) {
          cleanTradeRows.push(row);
        } else {
          refTradeRows.push(row);
          noteRefTs(t0Ms);
        }
      }
    }

    const cleanAgg = aggregateTrackSignals({
      rows: cleanTradeRows,
      targetTracks,
      roundMetaMap,
      flatPayoutPrimary,
      nowMs,
    });
    const signalsByTrack = cleanAgg.signalsByTrack;
    const primaryFilledPnls = cleanAgg.primaryFilledPnls;
    const primaryM5Net = cleanAgg.primaryM5Net;
    const primaryM15Net = cleanAgg.primaryM15Net;

    const capitalOccupancy = computeCapitalOccupancy(cleanAgg.primaryLockIntervals, elapsedDays);
    const slippageShadow = evaluateSlippageShadow(
      cleanAgg.primarySlippageInputs,
      flatPayoutPrimary,
      { minTsMs: epochStartMs },
    );
    const fixedNotionalShadow = evaluateFixedNotionalShadow(
      cleanAgg.primaryFixed1uInputs,
      flatPayoutPrimary,
      { minTsMs: epochStartMs },
    );

    const refAgg = aggregateTrackSignals({
      rows: refTradeRows,
      targetTracks,
      roundMetaMap,
      flatPayoutPrimary,
      nowMs,
    });
    const refSlippageShadow = evaluateSlippageShadow(
      refAgg.primarySlippageInputs,
      flatPayoutPrimary,
      { maxTsMsExclusive: epochStartMs },
    );
    const refFixedNotionalShadow = evaluateFixedNotionalShadow(
      refAgg.primaryFixed1uInputs,
      flatPayoutPrimary,
      { maxTsMsExclusive: epochStartMs },
    );
    const refHasData = refRoundCount > 0 || refCalRows.length > 0 || refTradeRows.length > 0;
    const referenceSegment: DashboardReferenceSegment = {
      hasData: refHasData,
      label: REFERENCE_SEGMENT_LABEL,
      disclaimer: EPOCH_REASON,
      roundCount: refRoundCount,
      observedDays: refObservedDaysCount,
      firstTsMs: refFirstTsMs,
      lastTsMs: refLastTsMs,
      signalsByTrack: refAgg.signalsByTrack,
      slippageShadow: refSlippageShadow,
      fixedNotionalShadow: refFixedNotionalShadow,
      calibration: refCalibration,
    };

    // 5. Sync Telemetry (clean epoch only, pre-aggregated 1m columns + 14-day window; zero full-history JSON.parse)
    const SYNC_WINDOW_MS = 14 * 86_400_000;
    const weightedPoints: Array<{ value: number; weight: number }> = [];
    let syncSampleCount = 0;
    let syncInvalidSampleCount = 0;

    if (hasTable('sync_telemetry_1m')) {
      const cols1m = getColumns('sync_telemetry_1m');
      const invalidCol = cols1m.has('invalid_sample_count')
        ? 'invalid_sample_count'
        : '0 AS invalid_sample_count';
      const maxRow = db
        .prepare(`SELECT MAX(minute_ts_ms) AS max_ts FROM sync_telemetry_1m WHERE minute_ts_ms >= ?`)
        .get(epochStartMs) as { max_ts: number | null } | undefined;
      if (maxRow && maxRow.max_ts !== null) {
        const cutoffMs = Math.max(epochStartMs, Number(maxRow.max_ts) - SYNC_WINDOW_MS);
        const rows1m = db
          .prepare(
            `SELECT sample_count, ${invalidCol}, sync_p50_ms, sync_p95_ms, sync_p99_ms, sync_max_ms
             FROM sync_telemetry_1m
             WHERE minute_ts_ms >= ?`,
          )
          .all(cutoffMs) as Array<{
          sample_count: number;
          invalid_sample_count: number;
          sync_p50_ms: number;
          sync_p95_ms: number;
          sync_p99_ms: number;
          sync_max_ms: number;
        }>;
        for (const r of rows1m) {
          const inv = Number(r.invalid_sample_count ?? 0);
          if (Number.isFinite(inv) && inv > 0) syncInvalidSampleCount += inv;
          const n = Number(r.sample_count);
          if (!Number.isFinite(n) || n <= 0) continue;
          syncSampleCount += n;
          weightedPoints.push(
            { value: Number(r.sync_p50_ms), weight: 0.5 * n },
            { value: Number(r.sync_p95_ms), weight: 0.45 * n },
            { value: Number(r.sync_p99_ms), weight: 0.04 * n },
            { value: Number(r.sync_max_ms), weight: 0.01 * n },
          );
        }
      }
    }
    if (hasTable('sync_telemetry')) {
      const colsLeg = getColumns('sync_telemetry');
      const calCol = colsLeg.has('predict_clock_calibrated')
        ? 'predict_clock_calibrated'
        : 'NULL AS predict_clock_calibrated';
      const maxLegacy = db
        .prepare(`SELECT MAX(ts_ms) AS max_ts FROM sync_telemetry WHERE ts_ms >= ?`)
        .get(epochStartMs) as { max_ts: number | null } | undefined;
      if (maxLegacy && maxLegacy.max_ts !== null) {
        const cutoffMs = Math.max(epochStartMs, Number(maxLegacy.max_ts) - SYNC_WINDOW_MS);
        const legacy = db
          .prepare(`SELECT sync_lag_ms, ${calCol} FROM sync_telemetry WHERE ts_ms >= ?`)
          .all(cutoffMs) as Array<{ sync_lag_ms: number; predict_clock_calibrated: number | null }>;
        for (const r of legacy) {
          if (r.predict_clock_calibrated !== null && Number(r.predict_clock_calibrated) === 0) {
            syncInvalidSampleCount++;
            continue;
          }
          const v = Number(r.sync_lag_ms);
          if (Number.isFinite(v)) {
            syncSampleCount++;
            weightedPoints.push({ value: v, weight: 1 });
          }
        }
      }
    }

    const computeWeightedQuantile = (
      pts: ReadonlyArray<{ value: number; weight: number }>,
      totalW: number,
      q: number,
    ): number | null => {
      if (pts.length === 0 || totalW <= 0) return null;
      const target = q * totalW;
      let cum = 0;
      for (let i = 0; i < pts.length; i++) {
        cum += pts[i]!.weight;
        if (cum >= target - 1e-12) return pts[i]!.value;
      }
      return pts[pts.length - 1]!.value;
    };

    weightedPoints.sort((a, b) => a.value - b.value);
    const totalSyncWeight = weightedPoints.reduce((acc, p) => acc + p.weight, 0);
    const syncP50Ms = computeWeightedQuantile(weightedPoints, totalSyncWeight, 0.5);
    const syncP95Ms = computeWeightedQuantile(weightedPoints, totalSyncWeight, 0.95);
    const syncP99Ms = computeWeightedQuantile(weightedPoints, totalSyncWeight, 0.99);

    // 6. Kill switches (K1-K6) & Canary promotion (P1-P6) — strictly reusing shared evaluateCoreDecisionGates (P1b)
    const kCfg = STRATEGY_SPEC_V2_1.decisionGates.kill;
    const primaryTrack = signalsByTrack.PRIMARY_500MS!;
    const primaryResolvedTriggerCount = cleanAgg.primaryResolvedTriggerCount;
    const primaryEvBoot = bootstrapMean(
      primaryFilledPnls,
      replicates,
      STRATEGY_SPEC_V2_1.decisionGates.bootstrapSeed + 101,
    );
    const m5NetBoot = bootstrapMean(
      primaryM5Net,
      replicates,
      STRATEGY_SPEC_V2_1.decisionGates.bootstrapSeed + 103,
    );
    const m15NetBoot = bootstrapMean(
      primaryM15Net,
      replicates,
      STRATEGY_SPEC_V2_1.decisionGates.bootstrapSeed + 104,
    );
    const shadow800msEv =
      cleanAgg.shadow800ResolvedFilledPnls.length > 0
        ? mean(cleanAgg.shadow800ResolvedFilledPnls)
        : null;

    const coreGates = evaluateCoreDecisionGates({
      elapsedDays,
      calibration: calEval,
      gammaFit,
      primaryResolvedTriggerCount,
      primaryFilledCount: primaryFilledPnls.length,
      primaryEvBootstrap: primaryEvBoot,
      m5Count: primaryM5Net.length,
      m15Count: primaryM15Net.length,
      markout5sNetBootstrap: m5NetBoot,
      markout15sNetBootstrap: m15NetBoot,
      shadow800msEv,
      syncSampleCount,
      syncInvalidSampleCount,
      syncP95Ms,
    });
    const coreKillById = new Map(coreGates.killSwitches.map((k) => [k.id, k]));

    const k1Kill = coreKillById.get('K1_CALIBRATION_LL')!.triggeredOrPassed;
    const k1Warn =
      !k1Kill &&
      calEval.roundCount > 0 &&
      (calEval.deltaLogLoss.estimate > 0 ||
        (elapsedDays >= 3 && calEval.deltaLogLoss.ciLow > -0.004));
    const k1Status: SemanticStatus = k1Kill
      ? 'kill'
      : calEval.roundCount === 0
        ? 'pending'
        : k1Warn
          ? 'warn'
          : 'ok';

    const k2Kill = coreKillById.get('K2_MARKOUT_FAST_KILL')!.triggeredOrPassed;
    const k2Warn =
      !k2Kill &&
      ((primaryM5Net.length >= 15 && Number.isFinite(m5NetBoot.estimate) && m5NetBoot.estimate < 0) ||
        (primaryM15Net.length >= 15 && Number.isFinite(m15NetBoot.estimate) && m15NetBoot.estimate < 0));
    const k2Status: SemanticStatus = k2Kill
      ? 'kill'
      : primaryM5Net.length === 0 && primaryM15Net.length === 0
        ? 'pending'
        : k2Warn
          ? 'warn'
          : 'ok';

    const k3Kill = coreKillById.get('K3_GAMMA_COLLAPSE')!.triggeredOrPassed;
    const k3Warn =
      !k3Kill &&
      gammaFit.trainRounds > 0 &&
      (gammaFit.gammaProbGt010 < 0.25 || gammaFit.gammaHatUnconstrained < 0.15);
    const k3Status: SemanticStatus = k3Kill
      ? 'kill'
      : gammaFit.trainRounds === 0
        ? 'pending'
        : k3Warn
          ? 'warn'
          : 'ok';

    const k4Kill = coreKillById.get('K4_EV_COLLAPSE')!.triggeredOrPassed;
    const k4Warn =
      !k4Kill &&
      primaryFilledPnls.length >= 20 &&
      primaryEvBoot.probPositive < 0.25;
    const k4Status: SemanticStatus = k4Kill
      ? 'kill'
      : primaryFilledPnls.length === 0
        ? 'pending'
        : k4Warn
          ? 'warn'
          : 'ok';

    const k5Kill = coreKillById.get('K5_LOW_TRIGGERS')!.triggeredOrPassed;
    const expectedPacePerDay = kCfg.triggersMinCount / kCfg.triggersMinDays;
    const k5Warn =
      !k5Kill &&
      elapsedDays >= 3 &&
      primaryResolvedTriggerCount / elapsedDays < expectedPacePerDay * 1.15;
    const k5Status: SemanticStatus = k5Kill
      ? 'kill'
      : elapsedDays === 0
        ? 'pending'
        : k5Warn
          ? 'warn'
          : 'ok';

    const clockUncalibratedLive = breakerFlags.includes('PREDICT_CLOCK_UNCALIBRATED');
    const syncClockCalibrated: boolean | null = clockUncalibratedLive
      ? false
      : liveRow
        ? true
        : syncInvalidSampleCount > 0 && syncSampleCount === 0
          ? false
          : syncSampleCount > 0
            ? true
            : null;
    const totalSyncObs = syncSampleCount + syncInvalidSampleCount;
    const syncUntrustedRatio = totalSyncObs > 0 ? syncInvalidSampleCount / totalSyncObs : 0;
    const syncWarning: string | null = clockUncalibratedLive
      ? 'Predict 时钟未校准，同步采样不可信（未计入 K6）'
      : syncInvalidSampleCount > 0 && syncSampleCount === 0
        ? `仅有 ${syncInvalidSampleCount} 条未校准不可信同步样本（无有效 K6 样本）`
        : syncInvalidSampleCount > 0 && syncUntrustedRatio > 0.05
          ? `不可信同步样本占比偏高 (${(syncUntrustedRatio * 100).toFixed(1)}%, n=${syncInvalidSampleCount})`
          : null;

    const k6Kill = coreKillById.get('K6_SYNC_P95')!.triggeredOrPassed;
    const k6Warn =
      !k6Kill &&
      (syncWarning !== null || (syncP95Ms !== null && syncP95Ms > kCfg.syncP95MaxMs * 0.7));
    const k6Status: SemanticStatus = k6Kill
      ? 'kill'
      : syncWarning !== null
        ? 'warn'
        : syncP95Ms === null
          ? 'pending'
          : k6Warn
            ? 'warn'
            : 'ok';

    const killSwitches: DashboardKillSwitch[] = [
      {
        id: 'K1_CALIBRATION_LL',
        shortName: 'K1 校准劣化',
        rule: '5天后 ΔLL 95% CI下界 > 0',
        status: k1Status,
        valueText:
          calEval.roundCount > 0 ? calEval.deltaLogLoss.estimate.toFixed(5) : '—',
        thresholdText: 'CI下界 ≤ 0',
        detail:
          calEval.roundCount > 0
            ? `${elapsedDays}d | CI [${calEval.deltaLogLoss.ciLow.toFixed(4)}, ${calEval.deltaLogLoss.ciHigh.toFixed(4)}]`
            : '暂无已结算校准轮次',
      },
      {
        id: 'K2_MARKOUT_FAST_KILL',
        shortName: 'K2 净Markout快杀',
        rule: '80笔成交 5s/15s 净markout CI上界 < 0',
        status: k2Status,
        valueText:
          Number.isFinite(m5NetBoot.estimate)
            ? `${(m5NetBoot.estimate * 100).toFixed(2)}¢`
            : `${primaryFilledPnls.length}/80`,
        thresholdText: 'CI上界 ≥ 0',
        detail:
          primaryM5Net.length > 0 || primaryM15Net.length > 0
            ? `成交 ${primaryFilledPnls.length}/80 | m5_net(n=${primaryM5Net.length}) CI上=${Number.isFinite(m5NetBoot.ciHigh) ? m5NetBoot.ciHigh.toFixed(4) : '—'} | m15_net(n=${primaryM15Net.length}) CI上=${Number.isFinite(m15NetBoot.ciHigh) ? m15NetBoot.ciHigh.toFixed(4) : '—'}`
            : `成交 ${primaryFilledPnls.length}/80`,
      },
      {
        id: 'K3_GAMMA_COLLAPSE',
        shortName: 'K3 γ后验坍缩',
        rule: '14天 P(γ>0.10) < 10%',
        status: k3Status,
        valueText:
          gammaFit.trainRounds > 0
            ? `${(gammaFit.gammaProbGt010 * 100).toFixed(1)}%`
            : '—',
        thresholdText: '≥ 10%',
        detail:
          gammaFit.trainRounds > 0
            ? `${elapsedDays}/14d | γ=${gammaFit.gammaHatUnconstrained.toFixed(3)} ± ${gammaFit.gammaSe.toFixed(3)}`
            : '暂无校准轮次',
      },
      {
        id: 'K4_EV_COLLAPSE',
        shortName: 'K4 EV坍缩',
        rule: '150笔 P(EV>0) < 10%',
        status: k4Status,
        valueText:
          primaryFilledPnls.length > 0
            ? `${(primaryEvBoot.probPositive * 100).toFixed(1)}%`
            : '—',
        thresholdText: '≥ 10%',
        detail:
          primaryFilledPnls.length > 0
            ? `成交 ${primaryFilledPnls.length}/150 | EV=${primaryEvBoot.estimate.toFixed(4)}`
            : '暂无已结算成交',
      },
      {
        id: 'K5_LOW_TRIGGERS',
        shortName: 'K5 低触发频次',
        rule: '14天主轨触发 < 30',
        status: k5Status,
        valueText: `${primaryResolvedTriggerCount}`,
        thresholdText: '≥ 30 / 14d',
        detail: `${elapsedDays}/14d | 已结算触发 ${primaryResolvedTriggerCount} 笔`,
      },
      {
        id: 'K6_SYNC_P95',
        shortName: 'K6 同步延迟 (14d近似)',
        rule: '近14天1m聚合近似 P95 > 2000ms（全段精确裁决以 npm run evaluate 为准）',
        status: k6Status,
        valueText:
          syncP95Ms !== null ? `${syncP95Ms.toFixed(0)}ms` : syncWarning !== null ? '未校准' : '—',
        thresholdText: '≤ 2000ms',
        detail:
          syncWarning !== null
            ? `⚠️ ${syncWarning} | 有效n=${syncSampleCount} 不可信n=${syncInvalidSampleCount} | 裁决以 evaluate 为准`
            : `近14天近似 n=${syncSampleCount}${syncInvalidSampleCount > 0 ? ` (不可信=${syncInvalidSampleCount})` : ''} | P50=${syncP50Ms !== null ? `${syncP50Ms.toFixed(0)}ms` : '—'} | 裁决以 evaluate 为准`,
      },
    ];

    const hasData =
      Boolean(liveRow) ||
      calRows.length > 0 ||
      primaryTrack.triggerCount > 0 ||
      syncSampleCount > 0 ||
      syncInvalidSampleCount > 0;

    const verdict: DashboardCalibration['verdict'] = !hasData ? 'NO_DATA' : coreGates.verdict;

    const gammaStatus: SemanticStatus =
      gammaFit.trainRounds === 0
        ? 'pending'
        : k3Kill
          ? 'kill'
          : gammaFit.gammaHatUnconstrained < 0.15 || gammaFit.gammaProbGt010 < 0.25
            ? 'warn'
            : 'ok';

    const hardBreakers = breakerFlags.filter(
      (f) => f === 'BASIS_DEVIATION_BREAKER' || f === 'PERP_SPOT_SPREAD_BREAKER',
    );
    const warnBreakers = breakerFlags.filter(
      (f) =>
        f === 'BASIS_DEVIATION_BOUNDARY_WARN' ||
        f === 'COLD_START' ||
        f === 'PERP_FEED_STALE' ||
        f === 'PREDICT_CLOCK_UNCALIBRATED',
    );
    let breakerStatus: SemanticStatus = 'pending';
    let breakerLabel = '无数据';
    if (liveRow) {
      if (hardBreakers.length > 0) {
        breakerStatus = 'kill';
        breakerLabel = hardBreakers.join(', ');
      } else if (warnBreakers.length > 0) {
        breakerStatus = 'warn';
        breakerLabel = warnBreakers.includes('COLD_START')
          ? '冷启动保护'
          : warnBreakers.includes('PREDICT_CLOCK_UNCALIBRATED')
            ? 'Predict时钟未校准'
            : warnBreakers.includes('PERP_FEED_STALE')
              ? '合约流陈旧'
              : '基差提示';
      } else {
        breakerStatus = 'ok';
        breakerLabel = '正常';
      }
    }

    return {
      serverTimeMs: nowMs,
      hasData,
      dbReadable: true,
      dbError: null,
      epoch: buildEpochMeta(epochStartMs, {
        cleanRoundCount,
        cleanSignalCount: cleanTradeRows.length,
        referenceRoundCount: refRoundCount,
        referenceSignalCount: refTradeRows.length,
        hasReferenceData: refHasData,
      }),
      topBar,
      signalsByTrack,
      slippageShadow,
      fixedNotionalShadow,
      calibration: {
        gamma: gammaFit.trainRounds > 0 ? gammaFit.gammaHatUnconstrained : null,
        gammaFrozen: gammaFit.trainRounds > 0 ? gammaFit.gammaFrozen : null,
        gammaSe: gammaFit.trainRounds > 0 ? gammaFit.gammaSe : null,
        gammaProbGt010: gammaFit.trainRounds > 0 ? gammaFit.gammaProbGt010 : null,
        gammaStatus,
        alpha: gammaFit.trainRounds > 0 ? gammaFit.alphaHat : null,
        alphaSe: gammaFit.trainRounds > 0 ? gammaFit.alphaSe : null,
        modelLogLoss: safeFinite(calEval.modelLogLoss),
        marketLogLoss: safeFinite(calEval.marketLogLoss),
        deltaLogLoss: safeFinite(calEval.deltaLogLoss.estimate),
        deltaLogLossCiLow: safeFinite(calEval.deltaLogLoss.ciLow),
        deltaLogLossCiHigh: safeFinite(calEval.deltaLogLoss.ciHigh),
        modelBrier: safeFinite(calEval.modelBrier),
        marketBrier: safeFinite(calEval.marketBrier),
        deltaBrier: safeFinite(calEval.deltaBrier.estimate),
        roundCount: calEval.roundCount,
        snapshotCount: calEval.snapshotCount,
        elapsedDays,
        flatPayoutPrimary,
        verdict,
        calibrationBins,
        byTau: calEval.byTau.map((t) => ({
          targetTauSec: t.targetTauSec,
          snapshotCount: t.snapshotCount,
          modelLogLoss: t.modelLogLoss,
          marketLogLoss: t.marketLogLoss,
          deltaLogLoss: t.deltaLogLoss,
        })),
        rollingDrift,
        killSwitches,
      },
      health: {
        paperAlive,
        uptimeSec,
        processStartedAtMs,
        syncP50Ms,
        syncP95Ms,
        syncP99Ms,
        syncSampleCount,
        syncInvalidSampleCount,
        syncClockCalibrated,
        syncWarning,
        syncStatus: k6Status,
        wsReconnectCount,
        predictWsReconnects,
        binanceWsReconnects,
        breakerStatus,
        breakerLabel,
        breakerFlags,
        settlementBasisResidualMeanBps: residMeanBps,
        settlementBasisResidualP95Bps: residAbsP95Bps,
        settlementBasisResidualCount: residSamples.length,
        settlementBasisResidualSource: residSource,
        settlementBasisResidualStatus: residStatus,
        capitalOccupancy,
        logSizeBytes,
        dbSizeBytes,
        specVersion,
        specHash,
      },
      referenceSegment,
    };
  } catch (err) {
    return buildEmptyPayload(
      nowMs,
      false,
      err instanceof Error ? err.message : String(err),
      dbSizeBytes,
      logSizeBytes,
      epochStartMs,
    );
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
