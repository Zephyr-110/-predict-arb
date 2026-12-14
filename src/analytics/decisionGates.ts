import {
  computeCleanElapsedDays,
  EPOCH_DEPLOY_COMMIT,
  EPOCH_REASON,
  EPOCH_START_ISO,
  EPOCH_START_MS,
} from '../config/epoch.ts';
import { computeSpecHash, STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import {
  evaluateMomentumFirewallActivation,
  type MomentumFirewallStats,
} from '../engine/trigger.ts';
import { mean, quantile } from '../math/stats.ts';
import type { ResolvedTradeRow, SignalTrack, StrategyStore } from '../storage/store.ts';
import {
  bootstrapMean,
  evaluateClusteredCalibration,
  type BootstrapInterval,
  type CalibrationReport,
} from './calibration.ts';
import { fitBayesianMarketFusion, type GammaFitResult } from './walkForward.ts';

export interface GateCheckResult {
  id: string;
  name: string;
  triggeredOrPassed: boolean;
  evaluated: boolean;
  detail: string;
}

export interface TrackSummary {
  track: SignalTrack;
  signals: number;
  missingBookCount: number;
  filledCount: number;
  avgFillFraction: number;
  evFlat0: number;
  evFlat05: number;
  evPrimary: number;
  totalPnlPrimary: number;
  markoutBumpMean: number | null;
  markout5sGross: number | null;
  markout15sGross: number | null;
  markout5sNet: number | null;
  markout15sNet: number | null;
}

export interface ExclusionCounterfactual {
  reason: string;
  count: number;
  filledCount: number;
  meanPnlPrimary: number;
  meanMarkout15sGross: number | null;
}

export interface DecisionReferenceSummary {
  observedDays: number;
  calibrationRoundCount: number;
  primaryTriggerCount: number;
  filledPrimaryCount: number;
}

export interface DecisionReport {
  generatedAtIso: string;
  specVersion: string;
  specHash: string;
  epochStartMs: number;
  epochStartIso: string;
  epochDeployCommit: string;
  epochReason: string;
  flatPayoutPrimary: number;
  calibrationUsesFlat05: boolean;
  disclaimer: string;
  verdict: 'KILL' | 'PROMOTE_CANARY' | 'CONTINUE_PAPER';
  elapsedDays: number;
  primaryTriggerCount: number;
  primaryMissingBookCount: number;
  filledPrimaryCount: number;
  syncSampleCount: number;
  syncInvalidSampleCount: number;
  syncP50Ms: number | null;
  syncP95Ms: number | null;
  syncP99Ms: number | null;
  calibration: CalibrationReport;
  gammaFit: GammaFitResult;
  primaryEvBootstrap: BootstrapInterval;
  primaryEvFlat05Bootstrap: BootstrapInterval;
  primaryMarkoutBumpMean: number | null;
  markout5sGrossBootstrap: BootstrapInterval;
  markout15sGrossBootstrap: BootstrapInterval;
  markout5sNetBootstrap: BootstrapInterval;
  markout15sNetBootstrap: BootstrapInterval;
  shadow800msEv: number | null;
  momentumFirewall: MomentumFirewallStats;
  killSwitches: GateCheckResult[];
  canaryPromotionGates: GateCheckResult[];
  tracks: TrackSummary[];
  exclusionCounterfactuals: ExclusionCounterfactual[];
  /** Separate pre-epoch (ts < epochStartMs) reference summary; NEVER mixed into gates or headline stats. */
  referenceSegment: DecisionReferenceSummary;
}

function summarizeTrack(track: SignalTrack, rows: readonly ResolvedTradeRow[]): TrackSummary {
  // P1-6: Exclude fillFraction === null (missing book at fill) from denominator
  const validBookRows = rows.filter((r) => r.fillFraction !== null);
  const missingBookCount = rows.length - validBookRows.length;
  const filled = validBookRows.filter((r) => r.fillFraction! > 0);

  const mb = rows.map((r) => r.markoutBump).filter((v): v is number => v !== null);
  const m5g = filled.map((r) => r.markout5sGross).filter((v): v is number => v !== null);
  const m15g = filled.map((r) => r.markout15sGross).filter((v): v is number => v !== null);
  const m5n = filled.map((r) => r.markout5sNet).filter((v): v is number => v !== null);
  const m15n = filled.map((r) => r.markout15sNet).filter((v): v is number => v !== null);

  const pnl0Vals = filled.map((r) => r.pnlFlat0).filter((v): v is number => v !== null);
  const pnl05Vals = filled.map((r) => r.pnlFlat05).filter((v): v is number => v !== null);
  const pnlPrimVals = filled.map((r) => r.pnlPrimary).filter((v): v is number => v !== null);

  return {
    track,
    signals: rows.length,
    missingBookCount,
    filledCount: filled.length,
    avgFillFraction:
      validBookRows.length > 0 ? mean(validBookRows.map((r) => r.fillFraction!)) : Number.NaN,
    evFlat0: pnl0Vals.length > 0 ? mean(pnl0Vals) : Number.NaN,
    evFlat05: pnl05Vals.length > 0 ? mean(pnl05Vals) : Number.NaN,
    evPrimary: pnlPrimVals.length > 0 ? mean(pnlPrimVals) : Number.NaN,
    totalPnlPrimary: pnlPrimVals.reduce((acc, v) => acc + v, 0),
    markoutBumpMean: mb.length > 0 ? mean(mb) : null,
    markout5sGross: m5g.length > 0 ? mean(m5g) : null,
    markout15sGross: m15g.length > 0 ? mean(m15g) : null,
    markout5sNet: m5n.length > 0 ? mean(m5n) : null,
    markout15sNet: m15n.length > 0 ? mean(m15n) : null,
  };
}

export interface CoreDecisionGateInputs {
  elapsedDays: number;
  calibration: CalibrationReport;
  gammaFit: GammaFitResult;
  primaryResolvedTriggerCount: number;
  primaryFilledCount: number;
  primaryEvBootstrap: BootstrapInterval;
  m5Count: number;
  m15Count: number;
  markout5sNetBootstrap: BootstrapInterval;
  markout15sNetBootstrap: BootstrapInterval;
  shadow800msEv: number | null;
  syncSampleCount: number;
  syncInvalidSampleCount?: number;
  syncP95Ms: number | null;
}

export interface CoreDecisionGateResult {
  killSwitches: GateCheckResult[];
  canaryPromotionGates: GateCheckResult[];
  anyKill: boolean;
  allPromote: boolean;
  verdict: 'KILL' | 'PROMOTE_CANARY' | 'CONTINUE_PAPER';
}

/**
 * Pure, shared Kill-Switch (K1-K6) & Canary Promotion (P1-P6) gate evaluator.
 * Reused by BOTH `evaluateDecisionGates` and `readDashboardSnapshot` so gate states
 * and verdicts are guaranteed identical on the same DB without drift.
 */
export function evaluateCoreDecisionGates(inputs: CoreDecisionGateInputs): CoreDecisionGateResult {
  const kCfg = STRATEGY_SPEC_V2_1.decisionGates.kill;
  const pCfg = STRATEGY_SPEC_V2_1.decisionGates.canaryPromotion;
  const {
    elapsedDays,
    calibration,
    gammaFit,
    primaryResolvedTriggerCount,
    primaryFilledCount,
    primaryEvBootstrap,
    m5Count,
    m15Count,
    markout5sNetBootstrap,
    markout15sNetBootstrap,
    shadow800msEv,
    syncSampleCount,
    syncInvalidSampleCount = 0,
    syncP95Ms,
  } = inputs;

  // --- 6 KILL SWITCHES (判死任一) ---
  const k1Evaluated = elapsedDays >= kCfg.calibrationMinDays && calibration.roundCount > 0;
  const k1Triggered = k1Evaluated && calibration.deltaLogLoss.ciLow > 0;

  const k2MinTrades = kCfg.markoutFastKillMinTrades;
  const k2M5Eligible = primaryFilledCount >= k2MinTrades && m5Count >= k2MinTrades;
  const k2M15Eligible = primaryFilledCount >= k2MinTrades && m15Count >= k2MinTrades;
  const k2Evaluated = k2M5Eligible || k2M15Eligible;
  const k2Triggered =
    (k2M5Eligible &&
      Number.isFinite(markout5sNetBootstrap.ciHigh) &&
      markout5sNetBootstrap.ciHigh < 0) ||
    (k2M15Eligible &&
      Number.isFinite(markout15sNetBootstrap.ciHigh) &&
      markout15sNetBootstrap.ciHigh < 0);

  const k3Evaluated = elapsedDays >= kCfg.gammaMinDays && gammaFit.trainRounds > 0;
  const k3Triggered = k3Evaluated && gammaFit.gammaProbGt010 < kCfg.gammaMinProb;

  const k4Evaluated = primaryFilledCount >= kCfg.evMinTrades;
  const k4Triggered = k4Evaluated && primaryEvBootstrap.probPositive < kCfg.evMinProb;

  const k5Evaluated = elapsedDays >= kCfg.triggersMinDays;
  const k5Triggered = k5Evaluated && primaryResolvedTriggerCount < kCfg.triggersMinCount;

  const k6Evaluated = syncSampleCount >= 100 && syncP95Ms !== null;
  const k6Triggered = k6Evaluated && syncP95Ms! > kCfg.syncP95MaxMs;

  const killSwitches: GateCheckResult[] = [
    {
      id: 'K1_CALIBRATION_LL',
      name: '5天后 ΔLL 95% CI 下界 > 0',
      evaluated: k1Evaluated,
      triggeredOrPassed: k1Triggered,
      detail: `days=${elapsedDays}/${kCfg.calibrationMinDays}, ΔLL=${fmt(calibration.deltaLogLoss.estimate, 5)} [${fmt(calibration.deltaLogLoss.ciLow, 5)}, ${fmt(calibration.deltaLogLoss.ciHigh, 5)}]`,
    },
    {
      id: 'K2_MARKOUT_FAST_KILL',
      name: '80笔成交净 markout 快杀',
      evaluated: k2Evaluated,
      triggeredOrPassed: k2Triggered,
      detail: `filled=${primaryFilledCount}/${k2MinTrades}, m5_net(n=${m5Count})=${fmt(markout5sNetBootstrap.estimate, 5)} (CI_hi=${fmt(markout5sNetBootstrap.ciHigh, 5)}), m15_net(n=${m15Count})=${fmt(markout15sNetBootstrap.estimate, 5)} (CI_hi=${fmt(markout15sNetBootstrap.ciHigh, 5)})`,
    },
    {
      id: 'K3_GAMMA_COLLAPSE',
      name: '14天 γ 后验 P(γ>0.10) < 10%',
      evaluated: k3Evaluated,
      triggeredOrPassed: k3Triggered,
      detail: `days=${elapsedDays}/${kCfg.gammaMinDays}, γ=${fmt(gammaFit.gammaHatUnconstrained, 4)} (SE=${fmt(gammaFit.gammaSe, 4)}), P(γ>0.10)=${fmtPct(gammaFit.gammaProbGt010)}`,
    },
    {
      id: 'K4_EV_COLLAPSE',
      name: '150笔 P(EV>0) < 10%',
      evaluated: k4Evaluated,
      triggeredOrPassed: k4Triggered,
      detail: `filled=${primaryFilledCount}/${kCfg.evMinTrades}, EV=${fmt(primaryEvBootstrap.estimate, 5)}, P(EV>0)=${fmtPct(primaryEvBootstrap.probPositive)}`,
    },
    {
      id: 'K5_LOW_TRIGGERS',
      name: '14天触发 < 30',
      evaluated: k5Evaluated,
      triggeredOrPassed: k5Triggered,
      detail: `days=${elapsedDays}/${kCfg.triggersMinDays}, triggers=${primaryResolvedTriggerCount}/${kCfg.triggersMinCount}`,
    },
    {
      id: 'K6_SYNC_P95',
      name: '同步 P95 > 2s',
      evaluated: k6Evaluated,
      triggeredOrPassed: k6Triggered,
      detail: `samples=${syncSampleCount}${syncInvalidSampleCount > 0 ? ` (untrusted=${syncInvalidSampleCount}, UNCALIBRATED_CLOCK)` : ''}, syncP95=${syncP95Ms !== null ? `${syncP95Ms.toFixed(1)}ms` : 'N/A'} (cap=${kCfg.syncP95MaxMs}ms)`,
    },
  ];

  // --- 6 CANARY PROMOTION GATES (晋级金丝雀全满足) ---
  const p1 = elapsedDays >= pCfg.minDays;
  const p2 = primaryFilledCount >= pCfg.minFilledTrades;
  const p3 =
    primaryFilledCount > 0 && primaryEvBootstrap.probPositive >= pCfg.minEvPositiveProb;
  const p4 =
    Number.isFinite(markout5sNetBootstrap.estimate) &&
    Number.isFinite(markout15sNetBootstrap.estimate) &&
    markout5sNetBootstrap.estimate > 0 &&
    markout15sNetBootstrap.estimate > 0;
  const p5 = shadow800msEv !== null && shadow800msEv > pCfg.minShadow800msEv;
  const p6 = gammaFit.gammaHatUnconstrained > pCfg.minGamma;

  const canaryPromotionGates: GateCheckResult[] = [
    {
      id: 'P1_MIN_DAYS',
      name: '运行天数 ≥ 21天',
      evaluated: true,
      triggeredOrPassed: p1,
      detail: `${elapsedDays} / ${pCfg.minDays} days`,
    },
    {
      id: 'P2_MIN_FILLS',
      name: '主轨成交 ≥ 300笔',
      evaluated: true,
      triggeredOrPassed: p2,
      detail: `${primaryFilledCount} / ${pCfg.minFilledTrades} fills`,
    },
    {
      id: 'P3_PROB_EV_POS',
      name: 'P(EV>0) ≥ 90%',
      evaluated: primaryFilledCount > 0,
      triggeredOrPassed: p3,
      detail: `P(EV>0)=${fmtPct(primaryEvBootstrap.probPositive)}, EV=${fmt(primaryEvBootstrap.estimate, 5)}`,
    },
    {
      id: 'P4_POSITIVE_MARKOUT',
      name: '5s & 15s 净 markout > 0',
      evaluated: m5Count > 0 && m15Count > 0,
      triggeredOrPassed: p4,
      detail: `m5_net=${fmt(markout5sNetBootstrap.estimate, 5)}, m15_net=${fmt(markout15sNetBootstrap.estimate, 5)}`,
    },
    {
      id: 'P5_SHADOW_800MS_EV',
      name: '800ms 影子轨 EV > -0.005',
      evaluated: shadow800msEv !== null,
      triggeredOrPassed: p5,
      detail: `EV_800ms=${shadow800msEv !== null ? fmt(shadow800msEv, 5) : 'N/A'} (min=${pCfg.minShadow800msEv})`,
    },
    {
      id: 'P6_GAMMA_GT_015',
      name: 'γ > 0.15',
      evaluated: gammaFit.trainRounds > 0,
      triggeredOrPassed: p6,
      detail: `γ=${fmt(gammaFit.gammaHatUnconstrained, 4)} (frozen=${fmt(gammaFit.gammaFrozen, 4)}, min=${pCfg.minGamma})`,
    },
  ];

  const anyKill = killSwitches.some((k) => k.triggeredOrPassed);
  const allPromote = canaryPromotionGates.every((g) => g.triggeredOrPassed);
  const verdict = anyKill ? 'KILL' : allPromote ? 'PROMOTE_CANARY' : 'CONTINUE_PAPER';

  return {
    killSwitches,
    canaryPromotionGates,
    anyKill,
    allPromote,
    verdict,
  };
}

/**
 * Evaluate all Strategy v2.2-prelaunch Kill Switches (6 rules) & Canary Promotion Gates (6 rules).
 * P1-4: Automatically aligns calibration target with `store.flatPayoutPrimary === 0.5`.
 * Epoch segmentation: Strictly evaluates on clean post-epoch samples (`starts_at_ms >= epochStartMs`,
 * default `EPOCH_START_MS`) and counts elapsed full valid operating days from the epoch boundary only.
 */
export function evaluateDecisionGates(
  store: StrategyStore,
  options?: {
    bootstrapReplicates?: number;
    bootstrapSeed?: number;
    epochStartMs?: number;
    nowMs?: number;
    minRoundsPerValidDay?: number;
  },
): DecisionReport {
  const replicates =
    options?.bootstrapReplicates ?? STRATEGY_SPEC_V2_1.decisionGates.bootstrapReplicates;
  const seed = options?.bootstrapSeed ?? STRATEGY_SPEC_V2_1.decisionGates.bootstrapSeed;
  const epochStartMs = options?.epochStartMs ?? EPOCH_START_MS;
  const nowMs = options?.nowMs ?? Date.now();
  const cleanFilter = { minTsMs: epochStartMs };
  const refFilter = { maxTsMsExclusive: epochStartMs };
  const useFlat05Target = store.flatPayoutPrimary === 0.5;

  // Clean segment only: completed 24h epoch-days with >= minRoundsPerValidDay clean rounds (P1c)
  const cleanRoundStartsAtMs = store.getRoundStartsAtMs(cleanFilter);
  const { elapsedDays } = computeCleanElapsedDays(cleanRoundStartsAtMs, {
    nowMs,
    epochStartMs,
    minRoundsPerValidDay: options?.minRoundsPerValidDay,
  });

  const calRows = store.getResolvedCalibrationRows(undefined, cleanFilter);
  const calibration = evaluateClusteredCalibration(calRows, {
    replicates,
    seed,
    useFlat05Target,
  });
  const gammaFit = fitBayesianMarketFusion(calRows);

  const allTrades = store.getResolvedTrades(undefined, undefined, cleanFilter);
  const byTrack = new Map<SignalTrack, ResolvedTradeRow[]>();
  const trackOrder: SignalTrack[] = [
    'PRIMARY_500MS',
    'SHADOW_LAT_0MS',
    'SHADOW_LAT_200MS',
    'SHADOW_LAT_800MS',
    'SHADOW_LAT_1500MS',
    'SHADOW_EDGE_1PCT',
    'SHADOW_EDGE_3PCT',
    'SHADOW_EXCLUDED',
  ];
  for (const t of trackOrder) byTrack.set(t, []);
  for (const row of allTrades) {
    byTrack.get(row.track)?.push(row);
  }

  const tracks = trackOrder.map((t) => summarizeTrack(t, byTrack.get(t) ?? []));
  const primarySummary = tracks[0]!;
  const primaryRows = byTrack.get('PRIMARY_500MS') ?? [];
  const primaryFilled = primaryRows.filter(
    (r) => r.fillFraction !== null && r.fillFraction > 0 && r.pnlPrimary !== null,
  );
  const shadow800Rows = (byTrack.get('SHADOW_LAT_800MS') ?? []).filter(
    (r) => r.fillFraction !== null && r.fillFraction > 0 && r.pnlPrimary !== null,
  );
  const shadow800msEv =
    shadow800Rows.length > 0 ? mean(shadow800Rows.map((r) => r.pnlPrimary!)) : null;

  const primaryEvBootstrap = bootstrapMean(
    primaryFilled.map((r) => r.pnlPrimary!),
    replicates,
    seed + 101,
  );
  const primaryEvFlat05Bootstrap = bootstrapMean(
    primaryFilled.map((r) => r.pnlFlat05!).filter((v) => v !== null),
    replicates,
    seed + 102,
  );
  const m5GrossValues = primaryFilled
    .map((r) => r.markout5sGross)
    .filter((v): v is number => v !== null);
  const m15GrossValues = primaryFilled
    .map((r) => r.markout15sGross)
    .filter((v): v is number => v !== null);
  const m5NetValues = primaryFilled
    .map((r) => r.markout5sNet)
    .filter((v): v is number => v !== null);
  const m15NetValues = primaryFilled
    .map((r) => r.markout15sNet)
    .filter((v): v is number => v !== null);
  const markout5sGrossBootstrap = bootstrapMean(m5GrossValues, replicates, seed + 105);
  const markout15sGrossBootstrap = bootstrapMean(m15GrossValues, replicates, seed + 106);
  const markout5sNetBootstrap = bootstrapMean(m5NetValues, replicates, seed + 103);
  const markout15sNetBootstrap = bootstrapMean(m15NetValues, replicates, seed + 104);

  const syncSamples = store.getSyncLagSamples(undefined, cleanFilter);
  const syncInvalidSampleCount = store.getInvalidSyncSampleCount(undefined, cleanFilter);
  const syncP50Ms = syncSamples.length > 0 ? quantile(syncSamples, 0.5) : null;
  const syncP95Ms = syncSamples.length > 0 ? quantile(syncSamples, 0.95) : null;
  const syncP99Ms = syncSamples.length > 0 ? quantile(syncSamples, 0.99) : null;

  // Separate pre-epoch reference counts (informational only; NEVER mixed into gates)
  const refObservedDays = store.getObservedUtcDays(refFilter);
  const refCalRows = store.getResolvedCalibrationRows(undefined, refFilter);
  const refCalRounds = new Set(refCalRows.map((r) => r.roundId)).size;
  const refPrimaryTrades = store.getResolvedTrades('PRIMARY_500MS', undefined, refFilter);
  const refFilledPrimary = refPrimaryTrades.filter(
    (r) => r.fillFraction !== null && r.fillFraction > 0 && r.pnlPrimary !== null,
  ).length;

  const momentumFirewall = evaluateMomentumFirewallActivation(primaryRows);

  // Exclusion counterfactuals
  const excludedRows = byTrack.get('SHADOW_EXCLUDED') ?? [];
  const byReason = new Map<string, ResolvedTradeRow[]>();
  for (const r of excludedRows) {
    for (const reason of r.exclusionReasons) {
      let arr = byReason.get(reason);
      if (!arr) {
        arr = [];
        byReason.set(reason, arr);
      }
      arr.push(r);
    }
  }
  const exclusionCounterfactuals: ExclusionCounterfactual[] = [...byReason.entries()].map(
    ([reason, list]) => {
      const filled = list.filter(
        (r) => r.fillFraction !== null && r.fillFraction > 0 && r.pnlPrimary !== null,
      );
      const m15 = filled.map((r) => r.markout15sGross).filter((v): v is number => v !== null);
      return {
        reason,
        count: list.length,
        filledCount: filled.length,
        meanPnlPrimary: filled.length > 0 ? mean(filled.map((r) => r.pnlPrimary!)) : Number.NaN,
        meanMarkout15sGross: m15.length > 0 ? mean(m15) : null,
      };
    },
  );

  const { killSwitches, canaryPromotionGates, verdict } = evaluateCoreDecisionGates({
    elapsedDays,
    calibration,
    gammaFit,
    primaryResolvedTriggerCount: primaryRows.length,
    primaryFilledCount: primaryFilled.length,
    primaryEvBootstrap,
    m5Count: m5NetValues.length,
    m15Count: m15NetValues.length,
    markout5sNetBootstrap,
    markout15sNetBootstrap,
    shadow800msEv,
    syncSampleCount: syncSamples.length,
    syncInvalidSampleCount,
    syncP95Ms,
  });

  return {
    generatedAtIso: new Date(nowMs).toISOString(),
    specVersion: STRATEGY_SPEC_V2_1.version,
    specHash: computeSpecHash(),
    epochStartMs,
    epochStartIso: epochStartMs === EPOCH_START_MS ? EPOCH_START_ISO : new Date(epochStartMs).toISOString(),
    epochDeployCommit: EPOCH_DEPLOY_COMMIT,
    epochReason: EPOCH_REASON,
    flatPayoutPrimary: store.flatPayoutPrimary,
    calibrationUsesFlat05: useFlat05Target,
    disclaimer: STRATEGY_SPEC_V2_1.disclaimer,
    verdict,
    elapsedDays,
    primaryTriggerCount: primaryRows.length,
    primaryMissingBookCount: primarySummary.missingBookCount,
    filledPrimaryCount: primaryFilled.length,
    syncSampleCount: syncSamples.length,
    syncInvalidSampleCount,
    syncP50Ms,
    syncP95Ms,
    syncP99Ms,
    calibration,
    gammaFit,
    primaryEvBootstrap,
    primaryEvFlat05Bootstrap,
    primaryMarkoutBumpMean: primarySummary.markoutBumpMean,
    markout5sGrossBootstrap,
    markout15sGrossBootstrap,
    markout5sNetBootstrap,
    markout15sNetBootstrap,
    shadow800msEv,
    momentumFirewall,
    killSwitches,
    canaryPromotionGates,
    tracks,
    exclusionCounterfactuals,
    referenceSegment: {
      observedDays: refObservedDays.length,
      calibrationRoundCount: refCalRounds,
      primaryTriggerCount: refPrimaryTrades.length,
      filledPrimaryCount: refFilledPrimary,
    },
  };
}

function fmt(n: number | null | undefined, digits = 4): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'N/A';
  return n.toFixed(digits);
}

function fmtPct(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'N/A';
  return `${(n * 100).toFixed(1)}%`;
}

export function formatDecisionReportMarkdown(report: DecisionReport): string {
  const lines: string[] = [];
  lines.push(`# Predict.fun 5分钟盘 策略 v${report.specVersion} 评估报告`);
  lines.push('');
  lines.push(`- **决策结论 (Verdict)**: \`${report.verdict}\``);
  lines.push(
    `- **预注册 Spec Hash**: \`${report.specHash}\` | **平盘主轨**: \`Y_flat=${report.flatPayoutPrimary}\` (校准同轨=${report.calibrationUsesFlat05 ? '50-50' : 'Y=0'})`,
  );
  lines.push(
    `- **干净样本分界 (Epoch)**: \`${report.epochStartIso}\` (deploy \`${report.epochDeployCommit}\`) — 以下主口径、天数及 K1–K6 / 金丝雀晋级门仅计分界后干净样本`,
  );
  if (
    report.referenceSegment.observedDays > 0 ||
    report.referenceSegment.primaryTriggerCount > 0 ||
    report.referenceSegment.calibrationRoundCount > 0
  ) {
    lines.push(
      `- **分界前历史参考段（已从主口径与决策门排除）**: \`${report.referenceSegment.observedDays}\` 天 | 校准轮次 \`${report.referenceSegment.calibrationRoundCount}\` | 主轨触发 \`${report.referenceSegment.primaryTriggerCount}\` | 成交 \`${report.referenceSegment.filledPrimaryCount}\``,
    );
  }
  lines.push(`- **免责声明**: ${report.disclaimer}`);
  lines.push(`- **生成时间**: ${report.generatedAtIso}`);
  lines.push(
    `- **样本概况**: 运行 \`${report.elapsedDays}\` 天 | 校准轮次 \`${report.calibration.roundCount}\` (${report.calibration.snapshotCount} 快照) | 主轨触发 \`${report.primaryTriggerCount}\` (缺盘口 \`${report.primaryMissingBookCount}\`) | 主轨成交 \`${report.filledPrimaryCount}\``,
  );
  lines.push(
    `- **同步延迟**: P50=${fmt(report.syncP50Ms, 1)}ms | P95=${fmt(report.syncP95Ms, 1)}ms | P99=${fmt(report.syncP99Ms, 1)}ms (n=${report.syncSampleCount}${report.syncInvalidSampleCount > 0 ? `, ⚠️ 不可信/未校准样本=${report.syncInvalidSampleCount}` : ''})`,
  );
  lines.push(
    `- **主轨减速带段均值 (t0→t0+delayMs)**: \`${fmt(report.primaryMarkoutBumpMean, 5)}\``,
  );
  lines.push('');
  lines.push('## 1. 判死门（任一触发即 KILL）');
  lines.push('| 编号 | 规则 | 状态 | 详情 |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const k of report.killSwitches) {
    const status = k.triggeredOrPassed ? '🔴 KILL' : k.evaluated ? '🟢 SAFE' : '⏳ PENDING';
    lines.push(`| ${k.id} | ${k.name} | ${status} | ${k.detail} |`);
  }
  lines.push('');
  lines.push('## 2. 金丝雀晋级门（全部满足且无判死）');
  lines.push('| 编号 | 规则 | 状态 | 详情 |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const p of report.canaryPromotionGates) {
    const status = p.triggeredOrPassed ? '✅ PASS' : '⬜ NOT_YET';
    lines.push(`| ${p.id} | ${p.name} | ${status} | ${p.detail} |`);
  }
  lines.push('');
  lines.push('## 3. 聚类 Bootstrap 校准 vs 市场基线 (m_U*)');
  lines.push(
    `- **LogLoss**: Model=${fmt(report.calibration.modelLogLoss, 5)} vs Market=${fmt(report.calibration.marketLogLoss, 5)} | ΔLL=${fmt(report.calibration.deltaLogLoss.estimate, 5)} (95% CI [${fmt(report.calibration.deltaLogLoss.ciLow, 5)}, ${fmt(report.calibration.deltaLogLoss.ciHigh, 5)}], P(Model更优)=${fmtPct(report.calibration.deltaLogLoss.probNegative)})`,
  );
  lines.push(
    `- **Brier**: Model=${fmt(report.calibration.modelBrier, 5)} vs Market=${fmt(report.calibration.marketBrier, 5)} | ΔBrier=${fmt(report.calibration.deltaBrier.estimate, 5)} (95% CI [${fmt(report.calibration.deltaBrier.ciLow, 5)}, ${fmt(report.calibration.deltaBrier.ciHigh, 5)}])`,
  );
  lines.push(
    `- **市场融合参数**: α=${fmt(report.gammaFit.alphaHat, 4)} (SE=${fmt(report.gammaFit.alphaSe, 4)}) | γ=${fmt(report.gammaFit.gammaHatUnconstrained, 4)} (SE=${fmt(report.gammaFit.gammaSe, 4)}, P(γ>0.10)=${fmtPct(report.gammaFit.gammaProbGt010)})`,
  );
  lines.push('');
  lines.push('## 4. 主轨与影子轨盈亏汇总');
  lines.push(
    '| Track | 信号数 | 缺盘口 | 成交数 | 有效成交率 | EV (主轨) | EV (平盘Y=0) | EV (平盘Y=0.5) | 减速带段(bump) | 5s Markout(净) | 15s Markout(净) |',
  );
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const t of report.tracks) {
    lines.push(
      `| ${t.track} | ${t.signals} | ${t.missingBookCount} | ${t.filledCount} | ${fmtPct(t.avgFillFraction)} | ${fmt(t.evPrimary, 5)} | ${fmt(t.evFlat0, 5)} | ${fmt(t.evFlat05, 5)} | ${fmt(t.markoutBumpMean, 5)} | ${fmt(t.markout5sNet, 5)} | ${fmt(t.markout15sNet, 5)} |`,
    );
  }
  lines.push('');
  lines.push('## 5. 排除项反事实影子统计 & 动量防火墙');
  lines.push(
    `- **动量防火墙**: tagged_n=${report.momentumFirewall.taggedCount}/50, untagged-tagged差=${fmt(report.momentumFirewall.diffUsd, 5)}, 建议启用=${report.momentumFirewall.shouldEnable}`,
  );
  if (report.exclusionCounterfactuals.length > 0) {
    lines.push('| 排除原因 | 信号数 | 成交数 | 反事实均PnL | 反事实15s Markout |');
    lines.push('| :--- | ---: | ---: | ---: | ---: |');
    for (const ex of report.exclusionCounterfactuals) {
      lines.push(
        `| ${ex.reason} | ${ex.count} | ${ex.filledCount} | ${fmt(ex.meanPnlPrimary, 5)} | ${fmt(ex.meanMarkout15sGross, 5)} |`,
      );
    }
  }
  return lines.join('\n');
}
