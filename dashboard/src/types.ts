export type SemanticStatus = 'ok' | 'warn' | 'kill' | 'pending';
export type Side = 'UP' | 'DOWN';
export type RoundOutcome = 'UP' | 'DOWN' | 'FLAT';
export type TrackKey =
  | 'PRIMARY_500MS'
  | 'SHADOW_LAT_800MS'
  | 'SHADOW_LAT_0MS'
  | 'SHADOW_EXCLUDED';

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

export interface SizingShadowSummary {
  notionalUsd: number;
  sampleSignals: number;
  exactL2Count: number;
  topBookEstimateCount: number;
  validBookCount: number;
  filledCount: number;
  avgFillFraction: number | null;
  avgVwapFill: number | null;
  totalPnlUsdGas0: number;
  totalPnlUsdGas005: number;
  evUsdPerFilledGas0: number | null;
  evUsdPerFilledGas005: number | null;
  evPerShareGas0: number | null;
  evPerShareGas005: number | null;
  roiPctGas0: number | null;
  roiPctGas005: number | null;
  redeemCount: number;
}

export interface DashboardTrackSignals {
  track: TrackKey;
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

export interface RollingDriftWindow {
  windowDays: number;
  daysCovered: number;
  roundCount: number;
  deltaLogLoss: number | null;
  deltaLogLossCiLow: number | null;
  deltaLogLossCiHigh: number | null;
  gamma: number | null;
  gammaSe: number | null;
  gammaProbGt010: number | null;
  volCalibrationRatio: number | null;
  volRoundsCount: number;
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

export interface CapitalOccupancyStats {
  filledTrades: number;
  resolvedLockSamples: number;
  meanLockSec: number | null;
  p95LockSec: number | null;
  peakConcurrentPositions: number;
  peakConcurrentUsdQ1: number;
  peakConcurrentUsdAt25: number;
  peakConcurrentUsdAt50: number;
  theoreticalMaxDailyTurnover: number | null;
  observedDailyFills: number | null;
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

export type SlippageGroupId =
  | 'A_BASELINE'
  | 'B_KEEP_1PCT'
  | 'C_MILD_1C'
  | 'D_KEEP_15PCT';

export interface SlippageIncrementalSummary {
  orderCount: number;
  resolvedOrderCount: number;
  extraShares: number;
  totalPnl: number | null;
  evPerTrigger: number | null;
  evPerOrder: number | null;
  markout5s: number | null;
  markout5sCount: number;
  markout15s: number | null;
  markout15sCount: number;
}

export interface SlippageShadowGroupSummary {
  id: SlippageGroupId;
  label: string;
  rule: string;
  triggerCount: number;
  resolvedTriggerCount: number;
  unsettledTriggerCount: number;
  filledCount: number;
  partialFillCount: number;
  totalFilledShares: number;
  fillRate: number | null;
  avgFillPrice: number | null;
  avgCostFill: number | null;
  evPerTrigger: number | null;
  totalPnl: number | null;
  incremental: SlippageIncrementalSummary;
}

export interface SlippageShadowReport {
  totalPrimaryTriggers: number;
  eligibleTriggerCount: number;
  resolvedTriggerCount: number;
  unsettledTriggerCount: number;
  excludedNoL2: number;
  flatPayoutPrimary: number;
  groups: SlippageShadowGroupSummary[];
}

export interface FixedNotionalPrimaryComparison {
  filledCount: number;
  totalPnl: number | null;
  evPerTrigger: number | null;
}

export interface FixedNotionalShadowReport {
  targetNotionalUsd: number;
  gasPerFilledUsd: number;
  flatPayoutPrimary: number;
  settledPrimaryTriggers: number;
  eligibleCount: number;
  excludedNoL2: number;
  filledCount: number;
  underfilledCount: number;
  totalSharesBought: number;
  totalNotionalSpent: number;
  totalFeesPaid: number;
  avgSharesPerFill: number | null;
  avgNotionalPerFill: number | null;
  totalPnl: number | null;
  evPerTrigger: number | null;
  totalPnlAfterGas: number | null;
  evPerTriggerAfterGas: number | null;
  primaryBaseline: FixedNotionalPrimaryComparison;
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
  referenceSegment: DashboardReferenceSegment;
}
