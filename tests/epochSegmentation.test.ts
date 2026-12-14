import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  evaluateDecisionGates,
  formatDecisionReportMarkdown,
} from '../src/analytics/decisionGates.ts';
import {
  evaluateSegmentedFixedNotionalShadow,
  type FixedNotionalInputSignal,
} from '../src/analytics/fixedNotionalShadow.ts';
import {
  evaluateSegmentedSlippageShadow,
  type SlippageShadowInputSignal,
} from '../src/analytics/slippageShadow.ts';
import {
  classifyEpochSegment,
  EPOCH_DEPLOY_COMMIT,
  EPOCH_REASON,
  EPOCH_START_ISO,
  EPOCH_START_MS,
  EPOCH_START_UTC_ISO,
  isCleanEpochTs,
  REFERENCE_SEGMENT_LABEL,
} from '../src/config/epoch.ts';
import { computeSpecHash, STRATEGY_SPEC_V2_1 } from '../src/config/specV21.ts';
import { readDashboardSnapshot } from '../src/dashboard/reader.ts';
import { StrategyStore, toUtcDay } from '../src/storage/store.ts';

function seedRoundWithSignalAndCal(params: {
  store: StrategyStore;
  roundId: string;
  startsAtMs: number;
  t0Ms: number;
  outcome: 'UP' | 'DOWN' | 'FLAT';
  side?: 'UP' | 'DOWN';
  t0Ask?: number;
  fillL2AsksJson?: string | null;
  fillFraction?: number;
  vwapFill?: number | null;
  costFill?: number | null;
  markout5sMid?: number | null;
  markout5sGross?: number | null;
  markout15sMid?: number | null;
  markout15sGross?: number | null;
  pContUp?: number;
  mUStar?: number;
  pFinalUp?: number;
  settlementResidualBps?: number | null;
}): void {
  const { store, roundId, startsAtMs, t0Ms, outcome } = params;
  const utcDay = toUtcDay(startsAtMs);
  const side = params.side ?? 'UP';
  const t0Ask = params.t0Ask ?? 0.5;
  const fillFraction = params.fillFraction ?? 1.0;
  const vwapFill = params.vwapFill !== undefined ? params.vwapFill : fillFraction > 0 ? t0Ask : null;
  const costFill =
    params.costFill !== undefined
      ? params.costFill
      : fillFraction > 0
        ? t0Ask + 0.02 * Math.min(t0Ask, 1 - t0Ask)
        : null;
  const fillL2 =
    params.fillL2AsksJson !== undefined ? params.fillL2AsksJson : JSON.stringify([[t0Ask, 50]]);

  store.upsertRound({
    roundId,
    marketId: `m_${roundId}`,
    symbol: 'BTCUSDT',
    startsAtMs,
    endsAtMs: startsAtMs + 300_000,
    s0: 100_000,
    feeRateBps: 200,
    delayMs: 150,
    isRemovalLocked: true,
    priceFeedProvider: 'CHAINLINK',
    utcDay,
  });

  // Insert 5 calibration snapshots inside the round (at startsAtMs + 60..270s, anchored near t0Ms)
  const pContUp = params.pContUp ?? (outcome === 'UP' ? 0.72 : 0.28);
  const mUStar = params.mUStar ?? 0.5;
  const pFinalUp = params.pFinalUp ?? (outcome === 'UP' ? 0.65 : 0.35);
  for (const tau of [240, 180, 120, 60, 30]) {
    store.insertCalibrationSnapshot({
      roundId,
      marketId: `m_${roundId}`,
      utcDay,
      targetTauSec: tau,
      actualTauSec: tau,
      capturedAtMs: t0Ms,
      s0: 100_000,
      spotPrice: outcome === 'UP' ? 100_050 : 99_950,
      perpPrice: outcome === 'UP' ? 100_050 : 99_950,
      oraclePrice: null,
      oracleTsMs: null,
      basisEwma: 0,
      basisDevBps: 0,
      basisInnovationBps: 0,
      perpSpotSpreadBps: 0,
      st: outcome === 'UP' ? 100_050 : 99_950,
      sigmaFast: 0.001,
      sigmaSlow: 0.001,
      sigmaEff: 0.001,
      sSigma: 0.15,
      coldStart: false,
      zScoreCenter: 0.5,
      flatTier: 'FAR',
      pFlatHat: 0.005,
      pContUp,
      pRawUp: pContUp,
      pRawDn: 1 - pContUp,
      upBid: 0.49,
      upAsk: 0.51,
      upMid: 0.5,
      upSpread: 0.02,
      upDepthUsd: 100,
      upVwapAsk: 0.51,
      upCost0: 0.52,
      dnBid: 0.49,
      dnAsk: 0.51,
      dnMid: 0.5,
      dnSpread: 0.02,
      dnDepthUsd: 100,
      dnVwapAsk: 0.51,
      dnCost0: 0.52,
      mUStar,
      mDStar: 1 - mUStar,
      deltaLogitUp: 0.3,
      alphaFrozen: 0,
      gammaFrozen: 0.3,
      qUp: pFinalUp,
      qDn: 1 - pFinalUp,
      pFinalUp,
      pFinalDn: 1 - pFinalUp,
      netEdgeUp: 0.03,
      netEdgeDn: -0.03,
      syncLagMs: 50,
      predictBookAgeMs: 50,
      binanceTickAgeMs: 20,
      breakerFlags: [],
    });
  }

  const signalId = `${roundId}_PRIMARY_500MS`;
  store.insertTradeSignal({
    signalId,
    roundId,
    marketId: `m_${roundId}`,
    utcDay: toUtcDay(t0Ms),
    track: 'PRIMARY_500MS',
    isPrimary: true,
    excluded: false,
    exclusionReasons: [],
    momentumTagged: false,
    momentumBlocked: false,
    spotRet10s: 0,
    spotRet30s: 0,
    edgeThreshold: 0.02,
    latencyMs: 500,
    bumpDelayMs: 150,
    t0Ms,
    remainingSec: 150,
    side,
    qShares: 1,
    t0Bid: t0Ask - 0.01,
    t0Ask,
    t0Mid: t0Ask - 0.005,
    t0MStar: t0Ask - 0.005,
    t0Spread: 0.01,
    t0DepthUsd: 100,
    t0VwapAsk: t0Ask,
    t0Cost0: t0Ask + 0.02 * Math.min(t0Ask, 1 - t0Ask),
    pFinal: Math.min(0.95, t0Ask + 0.08),
    netEdge: 0.05,
    deltaLogit: 0.25,
    syncLagMs: 50,
  });

  store.updateTradeFill({
    signalId,
    fillAtMs: t0Ms + 500,
    fillFraction,
    filledShares: fillFraction,
    vwapFill,
    costFill,
    costFillByLevel: costFill,
    fillL2AsksJson: fillL2,
  });

  if (params.markout5sGross !== undefined || params.markout5sMid !== undefined) {
    store.updateTradeMarkout({
      signalId,
      horizonSec: 5,
      markoutMid: params.markout5sMid ?? t0Ask + (params.markout5sGross ?? 0),
      markoutGross: params.markout5sGross ?? 0,
      markoutNet: (params.markout5sGross ?? 0) - 0.01,
    });
  }
  if (params.markout15sGross !== undefined || params.markout15sMid !== undefined) {
    store.updateTradeMarkout({
      signalId,
      horizonSec: 15,
      markoutMid: params.markout15sMid ?? t0Ask + (params.markout15sGross ?? 0),
      markoutGross: params.markout15sGross ?? 0,
      markoutNet: (params.markout15sGross ?? 0) - 0.01,
    });
  }

  const endPrice = outcome === 'UP' ? 100_100 : outcome === 'DOWN' ? 99_900 : 100_000;
  store.resolveRound(
    roundId,
    endPrice,
    outcome,
    startsAtMs + 301_000,
    params.settlementResidualBps ?? null,
  );
}

describe('Sample Epoch Segmentation (2026-12-14T16:37:00+08:00 / deploy 57798da)', () => {
  it('1) Shared EPOCH_START_MS constant matches exact UTC boundary and preserves Strategy v2.2-prelaunch spec untouched', () => {
    assert.equal(EPOCH_START_ISO, '2026-12-14T16:37:00+08:00');
    assert.equal(EPOCH_START_UTC_ISO, '2026-12-14T08:37:00.000Z');
    assert.equal(EPOCH_START_MS, Date.UTC(2026, 11, 14, 8, 37, 0));
    assert.equal(EPOCH_START_MS, 1_797_237_420_000);
    assert.equal(EPOCH_DEPLOY_COMMIT, '57798da');
    assert.ok(EPOCH_REASON.includes('OOM'));
    assert.ok(EPOCH_REASON.includes('57798da'));
    assert.ok(REFERENCE_SEGMENT_LABEL.includes('历史参考段'));

    // Exact boundary semantics: ts < EPOCH_START_MS => reference, ts >= EPOCH_START_MS => clean
    assert.equal(isCleanEpochTs(EPOCH_START_MS - 1), false);
    assert.equal(classifyEpochSegment(EPOCH_START_MS - 1), 'reference');
    assert.equal(isCleanEpochTs(EPOCH_START_MS), true);
    assert.equal(classifyEpochSegment(EPOCH_START_MS), 'clean');
    assert.equal(isCleanEpochTs(EPOCH_START_MS + 1), true);

    // Strategy parameters and main-track caliber remain untouched
    assert.equal(STRATEGY_SPEC_V2_1.version, '2.2-prelaunch');
    assert.equal(STRATEGY_SPEC_V2_1.trigger.primaryNetEdgeMin, 0.02);
    assert.equal(STRATEGY_SPEC_V2_1.execution.primaryLatencyMs, 500);
    assert.equal(STRATEGY_SPEC_V2_1.execution.flatPayoutPrimaryDefault, 0.5);
    assert.equal(computeSpecHash().length, 16);
  });

  it('2) Dashboard reader defaults ALL headline stats, calibration, shadows, sync, and gates to clean segment and isolates reference segment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'epoch-dash-'));
    const dbPath = join(dir, 'mixed.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      // Seed 2 pre-epoch (reference) rounds across Dec 13 & Dec 14 pre-16:37+08:00 (including exact EPOCH_START_MS - 1!)
      // Both pre-epoch trades LOSS with terrible slippage/residuals/sync lag
      seedRoundWithSignalAndCal({
        store,
        roundId: 'ref_d1',
        startsAtMs: Date.UTC(2026, 11, 13, 12, 0, 0),
        t0Ms: Date.UTC(2026, 11, 13, 12, 2, 0),
        outcome: 'DOWN',
        side: 'UP',
        t0Ask: 0.6,
        fillL2AsksJson: JSON.stringify([[0.6, 50]]),
        markout5sGross: -0.15,
        markout15sGross: -0.2,
        pContUp: 0.85,
        mUStar: 0.3,
        pFinalUp: 0.85,
        settlementResidualBps: 45, // huge pre-epoch residual that must NOT pollute clean health!
      });
      seedRoundWithSignalAndCal({
        store,
        roundId: 'ref_boundary_minus_1ms',
        startsAtMs: EPOCH_START_MS - 300_000,
        t0Ms: EPOCH_START_MS - 1, // exact 1ms before epoch -> MUST be reference!
        outcome: 'DOWN',
        side: 'UP',
        t0Ask: 0.68,
        fillFraction: 0,
        fillL2AsksJson: JSON.stringify([[0.69, 50]]), // Group C catches 0.69 in reference slippage shadow!
        markout5sMid: 0.65,
        markout15sMid: 0.64,
        settlementResidualBps: 50,
      });

      // Seed 150 pre-epoch horrible sync samples (>3000ms) -> MUST NOT trip clean K6!
      for (let i = 0; i < 150; i++) {
        store.recordSyncTelemetry({
          tsMs: EPOCH_START_MS - 120_000 + i * 200,
          utcDay: '2026-12-14',
          roundId: 'ref_boundary_minus_1ms',
          binanceTickAgeMs: 100,
          predictBookAgeMs: 3500,
          crossFeedSkewMs: 3500,
          syncLagMs: 3500,
        });
      }

      // Seed 1 clean round right AT exact EPOCH_START_MS -> MUST be clean!
      seedRoundWithSignalAndCal({
        store,
        roundId: 'clean_exact_boundary',
        startsAtMs: EPOCH_START_MS,
        t0Ms: EPOCH_START_MS,
        outcome: 'UP',
        side: 'UP',
        t0Ask: 0.5,
        fillL2AsksJson: JSON.stringify([[0.5, 50]]),
        markout5sGross: 0.04,
        markout15sGross: 0.05,
        pContUp: 0.8,
        mUStar: 0.5,
        pFinalUp: 0.72,
        settlementResidualBps: 1.0,
      });

      // Seed clean sync samples (80ms) right at EPOCH_START_MS
      for (let i = 0; i < 120; i++) {
        store.recordSyncTelemetry({
          tsMs: EPOCH_START_MS + i * 500,
          utcDay: '2026-12-14',
          roundId: 'clean_exact_boundary',
          binanceTickAgeMs: 20,
          predictBookAgeMs: 80,
          crossFeedSkewMs: 80,
          syncLagMs: 80,
        });
      }
      store.flushSyncTelemetry();

      const snap = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dir, 'none'),
        nowMs: EPOCH_START_MS + 600_000,
        bootstrapReplicates: 200,
      });

      // Epoch metadata
      assert.equal(snap.epoch.epochStartMs, EPOCH_START_MS);
      assert.equal(snap.epoch.activeSegment, 'clean');
      assert.equal(snap.epoch.cleanRoundCount, 1);
      assert.equal(snap.epoch.cleanSignalCount, 1);
      assert.equal(snap.epoch.referenceRoundCount, 2);
      assert.equal(snap.epoch.referenceSignalCount, 2);
      assert.equal(snap.epoch.hasReferenceData, true);

      // Headline signals: strictly the 1 clean WIN trade (zero pre-epoch LOSS contamination!)
      const cleanPrim = snap.signalsByTrack.PRIMARY_500MS!;
      assert.equal(cleanPrim.triggerCount, 1);
      assert.equal(cleanPrim.filledCount, 1);
      assert.equal(cleanPrim.unfilledCount, 0);
      assert.equal(cleanPrim.winCount, 1);
      assert.equal(cleanPrim.lossCount, 0);
      assert.ok(cleanPrim.cumulativePnl > 0);
      assert.ok(Math.abs((cleanPrim.avgMarkout5s ?? 0) - 0.04) < 1e-9);
      assert.equal(cleanPrim.recentSignals.length, 1);
      assert.equal(cleanPrim.recentSignals[0]!.signalId, 'clean_exact_boundary_PRIMARY_500MS');

      // Headline calibration: strictly 1 clean round (5 snapshots), 1 elapsed day (NOT 2!)
      assert.equal(snap.calibration.elapsedDays, 1);
      assert.equal(snap.calibration.roundCount, 1);
      assert.equal(snap.calibration.snapshotCount, 5);

      // Headline health: sync P95 = 80ms (pre-epoch 3500ms excluded!), K6 safe, residual = 1.0 bps (NOT 45/50!)
      assert.equal(snap.health.syncSampleCount, 120);
      assert.equal(snap.health.syncP95Ms, 80);
      assert.equal(snap.health.syncStatus, 'ok');
      const k6 = snap.calibration.killSwitches.find((k) => k.id === 'K6_SYNC_P95')!;
      assert.equal(k6.status, 'ok');
      assert.equal(snap.health.settlementBasisResidualCount, 1);
      assert.ok(Math.abs((snap.health.settlementBasisResidualMeanBps ?? 0) - 1.0) < 1e-9);
      assert.equal(snap.health.settlementBasisResidualStatus, 'ok');

      // Headline Fixed-1U & Slippage shadows: strictly the 1 clean signal
      assert.equal(snap.fixedNotionalShadow.eligibleCount, 1);
      assert.equal(snap.fixedNotionalShadow.filledCount, 1);
      assert.ok((snap.fixedNotionalShadow.totalPnl ?? 0) > 0);

      assert.equal(snap.slippageShadow.eligibleTriggerCount, 1);
      assert.equal(snap.slippageShadow.groups.find((g) => g.id === 'A_BASELINE')!.filledCount, 1);
      assert.equal(
        snap.slippageShadow.groups.find((g) => g.id === 'C_MILD_1C')!.incremental.orderCount,
        0,
      );

      // Reference segment: strictly the 2 pre-epoch signals & 2 pre-epoch rounds, completely isolated!
      const ref = snap.referenceSegment;
      assert.equal(ref.hasData, true);
      assert.equal(ref.roundCount, 2);
      assert.equal(ref.observedDays, 2); // Dec 13 + Dec 14 pre-epoch
      assert.equal(ref.calibration.roundCount, 2);
      assert.equal(ref.calibration.snapshotCount, 10);

      const refPrim = ref.signalsByTrack.PRIMARY_500MS!;
      assert.equal(refPrim.triggerCount, 2);
      assert.equal(refPrim.filledCount, 1);
      assert.equal(refPrim.unfilledCount, 1);
      assert.equal(refPrim.lossCount, 1);
      assert.ok(refPrim.cumulativePnl < 0);

      // Reference Fixed-1U & Slippage shadows strictly hold pre-epoch rows
      assert.equal(ref.fixedNotionalShadow.eligibleCount, 2);
      assert.equal(ref.fixedNotionalShadow.filledCount, 1);
      assert.ok((ref.fixedNotionalShadow.totalPnl ?? 0) < 0);

      assert.equal(ref.slippageShadow.eligibleTriggerCount, 2);
      assert.equal(ref.slippageShadow.groups.find((g) => g.id === 'A_BASELINE')!.filledCount, 1);
      assert.equal(
        ref.slippageShadow.groups.find((g) => g.id === 'C_MILD_1C')!.incremental.orderCount,
        1,
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3) Pre-epoch-only DB leaves clean headline empty & pending while exposing reference segment separately', () => {
    const dir = mkdtempSync(join(tmpdir(), 'epoch-preonly-'));
    const dbPath = join(dir, 'preonly.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      seedRoundWithSignalAndCal({
        store,
        roundId: 'pre_only_1',
        startsAtMs: EPOCH_START_MS - 600_000,
        t0Ms: EPOCH_START_MS - 450_000,
        outcome: 'UP',
        side: 'UP',
        t0Ask: 0.5,
      });
      for (let i = 0; i < 120; i++) {
        store.recordSyncTelemetry({
          tsMs: EPOCH_START_MS - 300_000 + i * 500,
          utcDay: '2026-12-14',
          roundId: 'pre_only_1',
          binanceTickAgeMs: 50,
          predictBookAgeMs: 4000,
          crossFeedSkewMs: 4000,
          syncLagMs: 4000,
        });
      }
      store.flushSyncTelemetry();

      const snap = readDashboardSnapshot({ dbPath, jsonlDir: join(dir, 'none') });
      assert.equal(snap.hasData, false);
      assert.equal(snap.calibration.verdict, 'NO_DATA');
      assert.equal(snap.calibration.elapsedDays, 0);
      assert.equal(snap.calibration.roundCount, 0);
      assert.equal(snap.signalsByTrack.PRIMARY_500MS!.triggerCount, 0);
      assert.equal(snap.slippageShadow.eligibleTriggerCount, 0);
      assert.equal(snap.fixedNotionalShadow.eligibleCount, 0);
      assert.equal(snap.health.syncSampleCount, 0);
      assert.equal(snap.health.syncP95Ms, null);
      assert.ok(snap.calibration.killSwitches.every((k) => k.status === 'pending'));

      assert.equal(snap.epoch.hasReferenceData, true);
      assert.equal(snap.referenceSegment.hasData, true);
      assert.equal(snap.referenceSegment.roundCount, 1);
      assert.equal(snap.referenceSegment.signalsByTrack.PRIMARY_500MS!.triggerCount, 1);
      assert.equal(snap.referenceSegment.fixedNotionalShadow.eligibleCount, 1);
      assert.equal(snap.referenceSegment.slippageShadow.eligibleTriggerCount, 1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4) Decision gates (K1-K6) and canary promotion criteria count ONLY clean segment and count days strictly from epoch', () => {
    const store = new StrategyStore(':memory:');
    try {
      // Poison pre-epoch with 25 days, 160 filled losing trades (negative markout & negative EV),
      // terrible calibration (pFinal=0.90 on DOWN outcomes), and 200 sync lag samples at 4500ms!
      // Without epoch filtering this would trigger K1, K2, K3, K4, K6 and inflate elapsedDays to 25+!
      for (let d = 0; d < 25; d++) {
        const dayMs = Date.UTC(2026, 10, 15 + d, 0, 0, 0); // Nov 15 .. Dec 9 (all < EPOCH_START_MS)
        for (let r = 0; r < 7; r++) {
          const rStart = dayMs + r * 300_000;
          seedRoundWithSignalAndCal({
            store,
            roundId: `pre_d${d}_r${r}`,
            startsAtMs: rStart,
            t0Ms: rStart + 150_000,
            outcome: 'DOWN',
            side: 'UP',
            t0Ask: 0.6,
            markout5sGross: -0.08,
            markout15sGross: -0.12,
            pContUp: 0.9,
            mUStar: 0.25,
            pFinalUp: 0.9,
          });
        }
        for (let k = 0; k < 10; k++) {
          store.recordSyncTelemetry({
            tsMs: dayMs + k * 1000,
            utcDay: toUtcDay(dayMs),
            roundId: `pre_d${d}_r0`,
            binanceTickAgeMs: 100,
            predictBookAgeMs: 4500,
            crossFeedSkewMs: 4500,
            syncLagMs: 4500,
          });
        }
      }

      // Add just 2 clean days (Dec 14 post-epoch + Dec 15) with healthy trades & fast sync
      for (let cd = 0; cd < 2; cd++) {
        const cleanStart = EPOCH_START_MS + cd * 86_400_000;
        seedRoundWithSignalAndCal({
          store,
          roundId: `clean_d${cd}`,
          startsAtMs: cleanStart,
          t0Ms: cleanStart + 150_000,
          outcome: 'UP',
          side: 'UP',
          t0Ask: 0.45,
          markout5sGross: 0.03,
          markout15sGross: 0.04,
          pContUp: 0.8,
          mUStar: 0.5,
          pFinalUp: 0.7,
        });
        for (let k = 0; k < 60; k++) {
          store.recordSyncTelemetry({
            tsMs: cleanStart + k * 1000,
            utcDay: toUtcDay(cleanStart),
            roundId: `clean_d${cd}`,
            binanceTickAgeMs: 30,
            predictBookAgeMs: 110,
            crossFeedSkewMs: 110,
            syncLagMs: 110,
          });
        }
      }
      store.flushSyncTelemetry();

      const report = evaluateDecisionGates(store, { bootstrapReplicates: 200, bootstrapSeed: 7 });

      // Day count strictly from epoch (2 clean days, NOT 27!)
      assert.equal(report.elapsedDays, 2);
      assert.equal(report.primaryTriggerCount, 2);
      assert.equal(report.filledPrimaryCount, 2);
      assert.equal(report.calibration.roundCount, 2);
      assert.equal(report.syncSampleCount, 120);
      assert.equal(report.syncP95Ms, 110);

      // NONE of K1..K6 triggered by pre-epoch poison!
      assert.equal(report.verdict, 'CONTINUE_PAPER');
      for (const ks of report.killSwitches) {
        assert.equal(ks.triggeredOrPassed, false, `${ks.id} must NOT trigger on pre-epoch data`);
      }
      // K1..K5 must NOT even be evaluated yet (only 2 clean days & 2 clean fills!)
      for (const id of [
        'K1_CALIBRATION_LL',
        'K2_MARKOUT_FAST_KILL',
        'K3_GAMMA_COLLAPSE',
        'K4_EV_COLLAPSE',
        'K5_LOW_TRIGGERS',
      ]) {
        const ks = report.killSwitches.find((k) => k.id === id)!;
        assert.equal(ks.evaluated, false, `${id} should remain unevaluated on 2 clean days/fills`);
      }
      assert.equal(
        report.killSwitches.find((k) => k.id === 'K6_SYNC_P95')!.evaluated,
        true,
      );

      // Canary promotion gates P1 (days>=21) & P2 (fills>=300) strictly count clean only -> false!
      const p1 = report.canaryPromotionGates.find((g) => g.id === 'P1_MIN_DAYS')!;
      const p2 = report.canaryPromotionGates.find((g) => g.id === 'P2_MIN_FILLS')!;
      assert.equal(p1.triggeredOrPassed, false);
      assert.ok(p1.detail.startsWith('2 / 21'));
      assert.equal(p2.triggeredOrPassed, false);
      assert.ok(p2.detail.startsWith('2 / 300'));

      // Reference summary tracked separately (never mixed)
      assert.equal(report.referenceSegment.observedDays, 25);
      assert.equal(report.referenceSegment.primaryTriggerCount, 175);
      assert.equal(report.referenceSegment.filledPrimaryCount, 175);

      const md = formatDecisionReportMarkdown(report);
      assert.ok(md.includes(EPOCH_START_ISO));
      assert.ok(md.includes(EPOCH_DEPLOY_COMMIT));
      assert.ok(md.includes('分界前历史参考段'));
    } finally {
      store.close();
    }
  });

  it('5) Direct Fixed-1U and L2 Slippage shadow evaluators segment cleanly on exact EPOCH_START_MS boundary', () => {
    const fixedSignals: FixedNotionalInputSignal[] = [
      // Pre-epoch LOSS at EPOCH_START_MS - 1
      {
        signalId: 'ref_loss',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.5,
        feeRate: 0.02,
        t0Ms: EPOCH_START_MS - 1,
        asksAtFill: [[0.5, 50]],
        resolved: true,
        outcome: 'DOWN',
      },
      // Clean WIN at exact EPOCH_START_MS
      {
        signalId: 'clean_win',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.5,
        feeRate: 0.02,
        t0Ms: EPOCH_START_MS,
        asksAtFill: [[0.5, 50]],
        resolved: true,
        outcome: 'UP',
      },
    ];

    const segFixed = evaluateSegmentedFixedNotionalShadow(fixedSignals, 0.5);
    assert.equal(segFixed.epochStartMs, EPOCH_START_MS);
    assert.equal(segFixed.clean.eligibleCount, 1);
    assert.equal(segFixed.clean.filledCount, 1);
    assert.ok(Math.abs((segFixed.clean.totalPnl ?? 0) - 0.98) < 1e-12); // 2 shares * 1 - 1.02 = +0.98
    assert.equal(segFixed.reference.eligibleCount, 1);
    assert.equal(segFixed.reference.filledCount, 1);
    assert.ok(Math.abs((segFixed.reference.totalPnl ?? 0) - -1.02) < 1e-12); // 0 - 1.02 = -1.02

    const slippageSignals: SlippageShadowInputSignal[] = [
      // Pre-epoch incremental fill (A misses 0.69, C catches 0.69) -> LOSS
      {
        signalId: 'ref_slip',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.68,
        pFinal: 0.74,
        feeRate: 0.02,
        t0Ms: EPOCH_START_MS - 1,
        asksAtFill: [[0.69, 20]],
        markout5sMid: 0.6,
        markout15sMid: 0.58,
        resolved: true,
        outcome: 'DOWN',
      },
      // Clean incremental fill (A misses 0.51, C catches 0.51) -> WIN
      {
        signalId: 'clean_slip',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.5,
        pFinal: 0.58,
        feeRate: 0.02,
        t0Ms: EPOCH_START_MS,
        asksAtFill: [[0.51, 20]],
        markout5sMid: 0.56,
        markout15sMid: 0.57,
        resolved: true,
        outcome: 'UP',
      },
    ];

    const segSlip = evaluateSegmentedSlippageShadow(slippageSignals, 0.5);
    assert.equal(segSlip.epochStartMs, EPOCH_START_MS);
    assert.equal(segSlip.clean.eligibleTriggerCount, 1);
    assert.equal(segSlip.reference.eligibleTriggerCount, 1);

    const cleanC = segSlip.clean.groups.find((g) => g.id === 'C_MILD_1C')!;
    const refC = segSlip.reference.groups.find((g) => g.id === 'C_MILD_1C')!;
    assert.equal(cleanC.incremental.orderCount, 1);
    assert.ok((cleanC.incremental.totalPnl ?? 0) > 0);
    assert.equal(refC.incremental.orderCount, 1);
    assert.ok((refC.incremental.totalPnl ?? 0) < 0);
  });
});
