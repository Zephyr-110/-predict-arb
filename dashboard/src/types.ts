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
  markoutBump: number | null;
  outcome: RoundOutcome | null;
  excluded: boolean;
  exclusionReasons: string[];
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
  avgMarkoutBump: number | null;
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
  syncStatus: SemanticStatus;
  wsReconnectCount: number | null;
  predictWsReconnects: number | null;
  binanceWsReconnects: number | null;
  breakerStatus: SemanticStatus;
  breakerLabel: string;
  breakerFlags: string[];
  logSizeBytes: number;
  dbSizeBytes: number;
  specVersion: string;
  specHash: string;
}

export interface DashboardPayload {
  serverTimeMs: number;
  hasData: boolean;
  dbReadable: boolean;
  dbError: string | null;
  topBar: DashboardTopBar;
  signalsByTrack: Record<string, DashboardTrackSignals>;
  calibration: DashboardCalibration;
  health: DashboardHealth;
}
