import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  evaluateCoreDecisionGates,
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
import { runDailyWalkForwardFreeze } from '../src/analytics/walkForward.ts';
import {
  classifyEpochSegment,
  computeCleanElapsedDays,
  EPOCH_DEPLOY_COMMIT,
  EPOCH_REASON,
  EPOCH_START_ISO,
  EPOCH_START_MS,
  EPOCH_START_UTC_ISO,
  isCleanEpochTs,
  MIN_ROUNDS_PER_VALID_DAY,
  MS_PER_DAY,
  REFERENCE_SEGMENT_LABEL,
} from '../src/config/epoch.ts';
import { computeSpecHash, STRATEGY_SPEC_V2_1 } from '../src/config/specV21.ts';
import { readDashboardSnapshot } from '../src/dashboard/reader.ts';
import { PaperTradingEngine } from '../src/engine/paperRunner.ts';
import { createPriorFusionParams } from '../src/math/probability.ts';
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

describe('Sample Epoch Segmentation', () => {
  it('1) Shared EPOCH_START_MS derives cleanly from single EPOCH_START_ISO after 2026-12-14T18:22+08 and preserves Strategy v2.2-prelaunch spec untouched', () => {
    assert.equal(EPOCH_START_MS, Date.parse(EPOCH_START_ISO));
    assert.equal(EPOCH_START_UTC_ISO, new Date(EPOCH_START_MS).toISOString());
    assert.ok(
      EPOCH_START_MS > Date.parse('2026-12-14T18:22:00+08:00'),
      `EPOCH_START_ISO (${EPOCH_START_ISO}) must be strictly after 2026-12-14T18:22:00+08:00`,
    );
    assert.ok(EPOCH_DEPLOY_COMMIT.length > 0);
    assert.ok(EPOCH_REASON.includes(EPOCH_START_ISO));
    assert.ok(EPOCH_REASON.includes('OOM'));
    assert.ok(REFERENCE_SEGMENT_LABEL.includes('历史参考段'));
    assert.ok(REFERENCE_SEGMENT_LABEL.includes(EPOCH_START_ISO));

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

      // Headline calibration: strictly 1 clean round (5 snapshots), 0 elapsed full days (only 10m after epoch; P1c never counts partial day!)
      assert.equal(snap.calibration.elapsedDays, 0);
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

      // Add 2 full valid clean days (>= MIN_ROUNDS_PER_VALID_DAY rounds/day) with healthy trades & fast sync
      for (let cd = 0; cd < 2; cd++) {
        const cleanStart = EPOCH_START_MS + cd * MS_PER_DAY;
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
        for (let extra = 1; extra < MIN_ROUNDS_PER_VALID_DAY; extra++) {
          const rs = cleanStart + extra * 300_000;
          const padId = `clean_d${cd}_pad_${extra}`;
          store.upsertRound({
            roundId: padId,
            marketId: `m_${padId}`,
            symbol: 'BTCUSDT',
            startsAtMs: rs,
            endsAtMs: rs + 300_000,
            s0: 100_000,
            feeRateBps: 200,
            delayMs: 150,
            isRemovalLocked: true,
            priceFeedProvider: 'CHAINLINK',
            utcDay: toUtcDay(rs),
          });
          store.resolveRound(padId, 100_050, 'UP', rs + 301_000);
        }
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

      const report = evaluateDecisionGates(store, {
        bootstrapReplicates: 200,
        bootstrapSeed: 7,
        nowMs: EPOCH_START_MS + 2 * MS_PER_DAY,
      });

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

  it('6) P0 Regression: Pre-epoch dirty data + zero clean data => walkForward freeze outputs pure prior defaults with zero leak & invalidates stale 2026-12-14 daily_params', () => {
    const store = new StrategyStore(':memory:');
    try {
      // Poison 10 pre-epoch days (Dec 4 .. Dec 13) with:
      // - strong calibration bias + FLAT outcomes (would distort alpha, gamma, flatState)
      // - 10 days of low sync lag samples (would freeze syncGateMs << 2000)
      // - 60 momentum-tagged losing primary trades + 60 untagged winning trades (would enable momentumFirewall!)
      for (let d = 0; d < 10; d++) {
        const dayMs = Date.UTC(2026, 11, 4 + d, 0, 0, 0);
        const utcDay = toUtcDay(dayMs);
        for (let r = 0; r < 15; r++) {
          const rStart = dayMs + r * 300_000;
          const rid = `dirty_pre_d${d}_r${r}`;
          const isFlat = r % 5 === 0;
          const isTagged = r < 6;
          const outcome: 'UP' | 'DOWN' | 'FLAT' = isFlat ? 'FLAT' : isTagged ? 'DOWN' : 'UP';
          seedRoundWithSignalAndCal({
            store,
            roundId: rid,
            startsAtMs: rStart,
            t0Ms: rStart + 120_000,
            outcome,
            side: 'UP',
            t0Ask: 0.45,
            pContUp: outcome === 'UP' ? 0.92 : 0.08,
            mUStar: 0.5,
            pFinalUp: outcome === 'UP' ? 0.85 : 0.15,
          });
          // Mark first 6 signals per day as momentum-tagged losers to trip momentum firewall if leaked
          if (isTagged) {
            store.db
              .prepare(`UPDATE trade_signals SET momentum_tagged = 1 WHERE signal_id = ?`)
              .run(`${rid}_PRIMARY_500MS`);
          }
        }
        for (let s = 0; s < 20; s++) {
          store.recordSyncTelemetry({
            tsMs: dayMs + s * 1000,
            utcDay,
            roundId: `dirty_pre_d${d}_r0`,
            binanceTickAgeMs: 20,
            predictBookAgeMs: 90,
            crossFeedSkewMs: 90,
            syncLagMs: 90,
          });
        }
      }
      store.flushSyncTelemetry();

      // Inject a legacy pre-patch tainted daily_params row for 2026-12-14 (epoch_start_ms = NULL, frozen AFTER EPOCH_START_MS)
      // AND a pre-epoch 2026-12-13 daily_params row
      store.saveDailyParams({
        utcDay: '2026-12-13',
        frozenAtMs: Date.UTC(2026, 11, 13, 0, 0, 0),
        alpha: 0.25,
        gamma: 0.91,
        gammaSe: 0.05,
        gammaProbGt010: 0.999,
        flatNearAlpha: 12,
        flatNearBeta: 110,
        flatFarAlpha: 8,
        flatFarBeta: 120,
        syncGateMs: 320,
        syncGateFrozen: true,
        momentumFirewallEnabled: true,
        momentumTaggedN: 60,
        momentumDiffUsd: 0.45,
        trainRounds: 150,
        epochStartMs: null,
      });
      store.saveDailyParams({
        utcDay: '2026-12-14',
        frozenAtMs: EPOCH_START_MS + 60_000, // after epochStartMs, simulating pre-patch startup on Dec 14!
        alpha: 0.31,
        gamma: 0.88,
        gammaSe: 0.06,
        gammaProbGt010: 0.999,
        flatNearAlpha: 15,
        flatNearBeta: 120,
        flatFarAlpha: 10,
        flatFarBeta: 130,
        syncGateMs: 350,
        syncGateFrozen: true,
        momentumFirewallEnabled: true,
        momentumTaggedN: 60,
        momentumDiffUsd: 0.5,
        trainRounds: 150,
        epochStartMs: null, // pre-patch row has no clean epoch stamp!
      });

      const priors = createPriorFusionParams();
      const pCfg = STRATEGY_SPEC_V2_1.probability;

      // 1) PaperTradingEngine constructed directly MUST ignore untagged/tainted 2026-12-14 row and fall back to prior defaults
      const directEngine = new PaperTradingEngine(store, {
        persistLiveState: false,
        nowMs: EPOCH_START_MS + 120_000,
      });
      assert.deepEqual(directEngine['fusionParams'], priors);
      assert.equal(directEngine['activeSyncGateMs'], STRATEGY_SPEC_V2_1.trigger.syncGateHardCapMs);
      assert.equal(directEngine['momentumFirewallEnabled'], false);

      // 2) Even WITHOUT invalidation, UTC rollover freeze for 2026-12-15 ignores tainted 2026-12-14 row & all pre-epoch data!
      const rolloverWithoutInvalidate = runDailyWalkForwardFreeze(
        store,
        '2026-12-15',
        EPOCH_START_MS + MS_PER_DAY,
      );
      assert.equal(rolloverWithoutInvalidate.record.alpha, pCfg.alphaPriorMean);
      assert.equal(rolloverWithoutInvalidate.record.gamma, pCfg.gammaPriorMean);
      assert.equal(rolloverWithoutInvalidate.record.flatNearAlpha, pCfg.flatPriorAlpha);
      assert.equal(rolloverWithoutInvalidate.record.flatNearBeta, pCfg.flatPriorBeta);
      assert.equal(rolloverWithoutInvalidate.record.flatFarAlpha, pCfg.flatPriorAlpha);
      assert.equal(rolloverWithoutInvalidate.record.flatFarBeta, pCfg.flatPriorBeta);
      assert.equal(
        rolloverWithoutInvalidate.record.syncGateMs,
        STRATEGY_SPEC_V2_1.trigger.syncGateHardCapMs,
      );
      assert.equal(rolloverWithoutInvalidate.record.syncGateFrozen, false);
      assert.equal(rolloverWithoutInvalidate.record.momentumFirewallEnabled, false);
      assert.equal(rolloverWithoutInvalidate.record.momentumTaggedN, 0);
      assert.equal(rolloverWithoutInvalidate.record.momentumDiffUsd, null);
      assert.equal(rolloverWithoutInvalidate.record.trainRounds, 0);
      assert.equal(rolloverWithoutInvalidate.record.epochStartMs, EPOCH_START_MS);

      // 3) Startup invalidation purges tainted 2026-12-14 row and recomputes clean prior defaults
      const deletedCount = store.invalidateStaleDailyParams(EPOCH_START_MS);
      assert.equal(deletedCount, 1);

      const startupFreeze = runDailyWalkForwardFreeze(store, '2026-12-14', EPOCH_START_MS + 180_000);
      assert.equal(startupFreeze.record.alpha, pCfg.alphaPriorMean);
      assert.equal(startupFreeze.record.gamma, pCfg.gammaPriorMean);
      assert.equal(startupFreeze.record.flatNearAlpha, pCfg.flatPriorAlpha);
      assert.equal(startupFreeze.record.flatNearBeta, pCfg.flatPriorBeta);
      assert.equal(startupFreeze.record.flatFarAlpha, pCfg.flatPriorAlpha);
      assert.equal(startupFreeze.record.flatFarBeta, pCfg.flatPriorBeta);
      assert.equal(startupFreeze.record.syncGateMs, STRATEGY_SPEC_V2_1.trigger.syncGateHardCapMs);
      assert.equal(startupFreeze.record.syncGateFrozen, false);
      assert.equal(startupFreeze.record.momentumFirewallEnabled, false);
      assert.equal(startupFreeze.record.trainRounds, 0);
      assert.equal(startupFreeze.record.epochStartMs, EPOCH_START_MS);
    } finally {
      store.close();
    }
  });

  it('7) P1a Regression: Whole-round attribution assigns straddling round (starts_at_ms < EPOCH_START_MS, captured/t0 >= EPOCH_START_MS) strictly to reference segment everywhere', () => {
    const dir = mkdtempSync(join(tmpdir(), 'epoch-p1a-'));
    const dbPath = join(dir, 'straddle.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      // Round starts 2 minutes BEFORE epoch, but calibration snapshots & trade signal occur AFTER epoch!
      seedRoundWithSignalAndCal({
        store,
        roundId: 'straddle_round',
        startsAtMs: EPOCH_START_MS - 120_000,
        t0Ms: EPOCH_START_MS + 45_000, // strictly AFTER EPOCH_START_MS!
        outcome: 'DOWN',
        side: 'UP',
        t0Ask: 0.55,
        fillL2AsksJson: JSON.stringify([[0.55, 50]]),
        markout5sGross: -0.1,
        markout15sGross: -0.15,
        pContUp: 0.9,
        mUStar: 0.4,
        pFinalUp: 0.85,
      });

      // Store queries with cleanFilter must return ZERO rows for straddling round
      assert.equal(store.getResolvedCalibrationRows(undefined, { minTsMs: EPOCH_START_MS }).length, 0);
      assert.equal(store.getResolvedTrades(undefined, undefined, { minTsMs: EPOCH_START_MS }).length, 0);
      assert.equal(
        store.getResolvedCalibrationRows(undefined, { maxTsMsExclusive: EPOCH_START_MS }).length,
        5,
      );
      assert.equal(
        store.getResolvedTrades('PRIMARY_500MS', undefined, { maxTsMsExclusive: EPOCH_START_MS })
          .length,
        1,
      );

      // Walk-forward freeze for next day must see 0 clean training rounds
      const wf = runDailyWalkForwardFreeze(store, '2026-12-15', EPOCH_START_MS + MS_PER_DAY);
      assert.equal(wf.record.trainRounds, 0);
      assert.equal(wf.record.gamma, STRATEGY_SPEC_V2_1.probability.gammaPriorMean);

      // Decision gates must report 0 clean cal/trades and 1 reference round/trade
      const report = evaluateDecisionGates(store, {
        bootstrapReplicates: 200,
        nowMs: EPOCH_START_MS + MS_PER_DAY,
      });
      assert.equal(report.calibration.roundCount, 0);
      assert.equal(report.primaryTriggerCount, 0);
      assert.equal(report.filledPrimaryCount, 0);
      assert.equal(report.referenceSegment.calibrationRoundCount, 1);
      assert.equal(report.referenceSegment.primaryTriggerCount, 1);

      // Dashboard reader must assign ALL of straddling round's snapshots, signals, and shadows to reference
      const snap = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dir, 'none'),
        nowMs: EPOCH_START_MS + MS_PER_DAY,
        bootstrapReplicates: 200,
      });
      assert.equal(snap.epoch.cleanRoundCount, 0);
      assert.equal(snap.epoch.cleanSignalCount, 0);
      assert.equal(snap.epoch.referenceRoundCount, 1);
      assert.equal(snap.epoch.referenceSignalCount, 1);
      assert.equal(snap.calibration.roundCount, 0);
      assert.equal(snap.signalsByTrack.PRIMARY_500MS!.triggerCount, 0);
      assert.equal(snap.slippageShadow.eligibleTriggerCount, 0);
      assert.equal(snap.fixedNotionalShadow.eligibleCount, 0);

      assert.equal(snap.referenceSegment.roundCount, 1);
      assert.equal(snap.referenceSegment.calibration.roundCount, 1);
      assert.equal(snap.referenceSegment.calibration.snapshotCount, 5);
      assert.equal(snap.referenceSegment.signalsByTrack.PRIMARY_500MS!.triggerCount, 1);
      assert.equal(snap.referenceSegment.slippageShadow.eligibleTriggerCount, 1);
      assert.equal(snap.referenceSegment.fixedNotionalShadow.eligibleCount, 1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('8) P1c Regression: elapsedDays uses floor((nowMs - EPOCH_START_MS)/86400000) + min rounds/day validity consistently in reader and decisionGates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'epoch-p1c-'));
    const dbPath = join(dir, 'elapsed.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      // Direct unit check on computeCleanElapsedDays:
      // Day 0: 144 rounds (valid), Day 1: 143 rounds (down/partial -> invalid), Day 2: 200 rounds (valid), Day 3 (in-progress partial): 280 rounds
      const starts: number[] = [];
      for (let i = 0; i < 144; i++) starts.push(EPOCH_START_MS + i * 300_000);
      for (let i = 0; i < 143; i++) starts.push(EPOCH_START_MS + MS_PER_DAY + i * 300_000);
      for (let i = 0; i < 200; i++) starts.push(EPOCH_START_MS + 2 * MS_PER_DAY + i * 300_000);
      for (let i = 0; i < 280; i++) starts.push(EPOCH_START_MS + 3 * MS_PER_DAY + i * 300_000);

      // 23h59m after epoch -> 0 full days even though Day 0 has 144 rounds!
      assert.equal(
        computeCleanElapsedDays(starts, { nowMs: EPOCH_START_MS + MS_PER_DAY - 1000 }).elapsedDays,
        0,
      );
      // Exactly 24h after epoch -> Day 0 complete & valid => 1
      assert.equal(
        computeCleanElapsedDays(starts, { nowMs: EPOCH_START_MS + MS_PER_DAY }).elapsedDays,
        1,
      );
      // 48h after epoch -> Day 1 only had 143 (< 144) rounds => still 1!
      assert.equal(
        computeCleanElapsedDays(starts, { nowMs: EPOCH_START_MS + 2 * MS_PER_DAY }).elapsedDays,
        1,
      );
      // 72h + 23h after epoch -> Day 0 valid, Day 1 invalid, Day 2 valid, Day 3 incomplete => 2!
      assert.equal(
        computeCleanElapsedDays(starts, { nowMs: EPOCH_START_MS + 4 * MS_PER_DAY - 1000 })
          .elapsedDays,
        2,
      );

      // Persist the exact same resolved rounds to SQLite and verify reader vs decisionGates match identically
      for (let idx = 0; idx < starts.length; idx++) {
        const s = starts[idx]!;
        const rid = `p1c_r_${idx}`;
        store.upsertRound({
          roundId: rid,
          marketId: `m_${idx}`,
          symbol: 'BTCUSDT',
          startsAtMs: s,
          endsAtMs: s + 300_000,
          s0: 100_000,
          feeRateBps: 200,
          delayMs: 150,
          priceFeedProvider: 'CHAINLINK',
          utcDay: toUtcDay(s),
        });
        store.resolveRound(rid, 100_050, 'UP', s + 301_000);
      }

      const checkNow = EPOCH_START_MS + 4 * MS_PER_DAY - 1000;
      const report = evaluateDecisionGates(store, { nowMs: checkNow, bootstrapReplicates: 100 });
      const snap = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dir, 'none'),
        nowMs: checkNow,
        bootstrapReplicates: 100,
      });
      assert.equal(report.elapsedDays, 2);
      assert.equal(snap.calibration.elapsedDays, 2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('9) P1b Regression: readDashboardSnapshot vs evaluateDecisionGates produce IDENTICAL gate states (K1-K6 & verdict) across K2, K5, and P5 edge cases', () => {
    const assertGatesIdentical = (dbPath: string, store: StrategyStore, nowMs: number, label: string) => {
      const report = evaluateDecisionGates(store, {
        nowMs,
        bootstrapReplicates: 300,
        bootstrapSeed: STRATEGY_SPEC_V2_1.decisionGates.bootstrapSeed,
      });
      const snap = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dbPath, '..', 'none'),
        nowMs,
        bootstrapReplicates: 300,
      });

      assert.equal(
        snap.calibration.elapsedDays,
        report.elapsedDays,
        `${label}: elapsedDays mismatch`,
      );
      assert.equal(snap.calibration.verdict, report.verdict, `${label}: verdict mismatch`);
      assert.equal(snap.calibration.killSwitches.length, report.killSwitches.length);
      for (const rk of report.killSwitches) {
        const dk = snap.calibration.killSwitches.find((k) => k.id === rk.id)!;
        assert.equal(
          dk.status === 'kill',
          rk.triggeredOrPassed,
          `${label}: gate ${rk.id} kill state mismatch (reader=${dk.status}, gates=${rk.triggeredOrPassed})`,
        );
      }
      return { report, snap };
    };

    // --- Case A: K2 drift trap (85 filled trades, but only 20 have markout samples < 80) ---
    {
      const dir = mkdtempSync(join(tmpdir(), 'epoch-p1b-k2-'));
      const dbPath = join(dir, 'k2.sqlite');
      const store = new StrategyStore(dbPath);
      try {
        for (let i = 0; i < 85; i++) {
          const rs = EPOCH_START_MS + i * 300_000;
          seedRoundWithSignalAndCal({
            store,
            roundId: `k2_r_${i}`,
            startsAtMs: rs,
            t0Ms: rs + 120_000,
            outcome: 'UP',
            side: 'UP',
            t0Ask: 0.45,
            // Only first 20 trades have negative markouts (< 80 threshold!); remaining 65 have null markout
            markout5sGross: i < 20 ? -0.08 : undefined,
            markout15sGross: i < 20 ? -0.09 : undefined,
          });
        }
        const { report, snap } = assertGatesIdentical(
          dbPath,
          store,
          EPOCH_START_MS + MS_PER_DAY,
          'Case A (K2 m5/m15 < 80)',
        );
        assert.equal(
          report.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!.triggeredOrPassed,
          false,
        );
        assert.notEqual(
          snap.calibration.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!.status,
          'kill',
        );
        assert.equal(report.verdict, 'CONTINUE_PAPER');
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // --- Case B: K5 drift trap (14 valid days, 20 resolved primary triggers + 15 UNRESOLVED primary triggers = 35 total) ---
    {
      const dir = mkdtempSync(join(tmpdir(), 'epoch-p1b-k5-'));
      const dbPath = join(dir, 'k5.sqlite');
      const store = new StrategyStore(dbPath);
      try {
        for (let d = 0; d < 14; d++) {
          const dayStart = EPOCH_START_MS + d * MS_PER_DAY;
          for (let r = 0; r < MIN_ROUNDS_PER_VALID_DAY; r++) {
            const rs = dayStart + r * 300_000;
            const rid = `k5_d${d}_r${r}`;
            store.upsertRound({
              roundId: rid,
              marketId: `m_${rid}`,
              symbol: 'BTCUSDT',
              startsAtMs: rs,
              endsAtMs: rs + 300_000,
              s0: 100_000,
              feeRateBps: 200,
              delayMs: 150,
              priceFeedProvider: 'CHAINLINK',
              utcDay: toUtcDay(rs),
            });
            store.resolveRound(rid, 100_050, 'UP', rs + 301_000);
          }
        }
        // 20 resolved primary triggers (< 30)
        for (let i = 0; i < 20; i++) {
          const d = i % 14;
          const rs = EPOCH_START_MS + d * MS_PER_DAY + (i + 1) * 300_000;
          seedRoundWithSignalAndCal({
            store,
            roundId: `k5_d${d}_r${i + 1}`,
            startsAtMs: rs,
            t0Ms: rs + 120_000,
            outcome: 'UP',
            side: 'UP',
            t0Ask: 0.45,
          });
        }
        // 15 UNRESOLVED primary triggers (total triggers = 35 >= 30, but resolved = 20 < 30 -> K5 MUST KILL!)
        for (let u = 0; u < 15; u++) {
          const rs = EPOCH_START_MS + 13 * MS_PER_DAY + (u + 30) * 300_000;
          const rid = `k5_d13_r${u + 30}`;
          store.insertTradeSignal({
            signalId: `${rid}_PRIMARY_500MS`,
            roundId: rid,
            marketId: `m_${rid}`,
            utcDay: toUtcDay(rs),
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
            t0Ms: rs + 120_000,
            remainingSec: 150,
            side: 'UP',
            qShares: 1,
            t0Bid: 0.49,
            t0Ask: 0.5,
            t0Mid: 0.495,
            t0MStar: 0.495,
            t0Spread: 0.01,
            t0DepthUsd: 100,
            t0VwapAsk: 0.5,
            t0Cost0: 0.51,
            pFinal: 0.6,
            netEdge: 0.09,
            deltaLogit: 0.25,
            syncLagMs: 50,
          });
        }

        const { report, snap } = assertGatesIdentical(
          dbPath,
          store,
          EPOCH_START_MS + 14 * MS_PER_DAY,
          'Case B (K5 resolved-only triggers)',
        );
        assert.equal(
          report.killSwitches.find((k) => k.id === 'K5_LOW_TRIGGERS')!.triggeredOrPassed,
          true,
        );
        assert.equal(
          snap.calibration.killSwitches.find((k) => k.id === 'K5_LOW_TRIGGERS')!.status,
          'kill',
        );
        assert.equal(report.verdict, 'KILL');
        assert.equal(snap.calibration.verdict, 'KILL');
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // --- Case C: P5 drift trap (P1..P4 & P6 pass, SHADOW_LAT_800MS has 10 losing resolved fills + 30 UNSETTLED fills) ---
    {
      const dir = mkdtempSync(join(tmpdir(), 'epoch-p1b-p5-'));
      const dbPath = join(dir, 'p5.sqlite');
      const store = new StrategyStore(dbPath);
      try {
        // 21 valid days with 144 rounds/day; 15 winning primary trades/day (= 315 filled primary wins, gamma >> 0.15)
        for (let d = 0; d < 21; d++) {
          const dayStart = EPOCH_START_MS + d * MS_PER_DAY;
          for (let r = 0; r < MIN_ROUNDS_PER_VALID_DAY; r++) {
            const rs = dayStart + r * 300_000;
            const rid = `p5_d${d}_r${r}`;
            if (r < 15) {
              const outcome: 'UP' | 'DOWN' = r % 2 === 0 ? 'UP' : 'DOWN';
              seedRoundWithSignalAndCal({
                store,
                roundId: rid,
                startsAtMs: rs,
                t0Ms: rs + 120_000,
                outcome,
                side: outcome,
                t0Ask: 0.45,
                markout5sGross: 0.04,
                markout15sGross: 0.05,
                pContUp: outcome === 'UP' ? 0.85 : 0.15,
                mUStar: 0.5,
                pFinalUp: outcome === 'UP' ? 0.75 : 0.25,
              });
            } else {
              store.upsertRound({
                roundId: rid,
                marketId: `m_${rid}`,
                symbol: 'BTCUSDT',
                startsAtMs: rs,
                endsAtMs: rs + 300_000,
                s0: 100_000,
                feeRateBps: 200,
                delayMs: 150,
                priceFeedProvider: 'CHAINLINK',
                utcDay: toUtcDay(rs),
              });
              // Leave d=0 r=20..29 unresolved until SHADOW_LAT_800MS signals are inserted & resolved as FLAT below
              if (!(d === 0 && r >= 20 && r < 30)) {
                store.resolveRound(rid, 100_050, 'UP', rs + 301_000);
              }
            }
          }
          for (let s = 0; s < 10; s++) {
            store.recordSyncTelemetry({
              tsMs: dayStart + s * 1000,
              utcDay: toUtcDay(dayStart),
              roundId: `p5_d${d}_r0`,
              binanceTickAgeMs: 20,
              predictBookAgeMs: 80,
              crossFeedSkewMs: 80,
              syncLagMs: 80,
            });
          }
        }
        store.flushSyncTelemetry();

        // Add 10 RESOLVED SHADOW_LAT_800MS fills with pnl = -0.01 (EV = -0.01 <= -0.005 => P5 MUST FAIL!)
        for (let i = 0; i < 10; i++) {
          const rid = `p5_d0_r${i + 20}`;
          const rs = EPOCH_START_MS + (i + 20) * 300_000;
          const sigId = `${rid}_SHADOW_LAT_800MS`;
          store.insertTradeSignal({
            signalId: sigId,
            roundId: rid,
            marketId: `m_${rid}`,
            utcDay: toUtcDay(rs),
            track: 'SHADOW_LAT_800MS',
            isPrimary: false,
            excluded: false,
            exclusionReasons: [],
            momentumTagged: false,
            momentumBlocked: false,
            spotRet10s: 0,
            spotRet30s: 0,
            edgeThreshold: 0.02,
            latencyMs: 800,
            bumpDelayMs: 150,
            t0Ms: rs + 120_000,
            remainingSec: 150,
            side: 'UP',
            qShares: 1,
            t0Bid: 0.5,
            t0Ask: 0.51,
            t0Mid: 0.505,
            t0MStar: 0.505,
            t0Spread: 0.01,
            t0DepthUsd: 100,
            t0VwapAsk: 0.51,
            t0Cost0: 0.51,
            pFinal: 0.6,
            netEdge: 0.08,
            deltaLogit: 0.25,
            syncLagMs: 80,
          });
          store.updateTradeFill({
            signalId: sigId,
            fillAtMs: rs + 120_800,
            fillFraction: 1,
            filledShares: 1,
            vwapFill: 0.51,
            costFill: 0.51,
            costFillByLevel: 0.51,
          });
          // Resolve as FLAT (0.5 payout - 0.51 cost = -0.01 PnL per trade!)
          store.resolveRound(rid, 100_000, 'FLAT', rs + 301_000);
        }

        // Add 30 UNSETTLED SHADOW_LAT_800MS fills (resolved = 0, fillFraction = 1, pnl_primary = null).
        // Old reader divided (-0.10) / (10 + 30) = -0.0025 > -0.005 and WRONGLY promoted to PROMOTE_CANARY!
        for (let u = 0; u < 30; u++) {
          const rid = `p5_d20_r${u + 20}`;
          const rs = EPOCH_START_MS + 20 * MS_PER_DAY + (u + 20) * 300_000;
          const sigId = `${rid}_SHADOW_LAT_800MS`;
          store.insertTradeSignal({
            signalId: sigId,
            roundId: rid,
            marketId: `m_${rid}`,
            utcDay: toUtcDay(rs),
            track: 'SHADOW_LAT_800MS',
            isPrimary: false,
            excluded: false,
            exclusionReasons: [],
            momentumTagged: false,
            momentumBlocked: false,
            spotRet10s: 0,
            spotRet30s: 0,
            edgeThreshold: 0.02,
            latencyMs: 800,
            bumpDelayMs: 150,
            t0Ms: rs + 120_000,
            remainingSec: 150,
            side: 'UP',
            qShares: 1,
            t0Bid: 0.5,
            t0Ask: 0.51,
            t0Mid: 0.505,
            t0MStar: 0.505,
            t0Spread: 0.01,
            t0DepthUsd: 100,
            t0VwapAsk: 0.51,
            t0Cost0: 0.51,
            pFinal: 0.6,
            netEdge: 0.08,
            deltaLogit: 0.25,
            syncLagMs: 80,
          });
          store.updateTradeFill({
            signalId: sigId,
            fillAtMs: rs + 120_800,
            fillFraction: 1,
            filledShares: 1,
            vwapFill: 0.51,
            costFill: 0.51,
            costFillByLevel: 0.51,
          });
        }

        const { report, snap } = assertGatesIdentical(
          dbPath,
          store,
          EPOCH_START_MS + 21 * MS_PER_DAY,
          'Case C (P5 unsettled fills excluded from shadow800Ev denominator)',
        );
        assert.ok(Math.abs((report.shadow800msEv ?? 0) - -0.01) < 1e-9);
        assert.equal(
          report.canaryPromotionGates.find((g) => g.id === 'P5_SHADOW_800MS_EV')!.triggeredOrPassed,
          false,
        );
        assert.equal(report.verdict, 'CONTINUE_PAPER');
        assert.equal(snap.calibration.verdict, 'CONTINUE_PAPER');
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('10) Residual #1 Regression: K2 binds >=80 sample check to each arm separately to prevent cross-arm false kill', () => {
    const baseInputs = {
      elapsedDays: 3,
      calibration: {
        roundCount: 85,
        snapshotCount: 425,
        modelLogLoss: 0.6,
        marketLogLoss: 0.65,
        modelBrier: 0.2,
        marketBrier: 0.22,
        deltaLogLoss: { estimate: -0.05, ciLow: -0.07, ciHigh: -0.03, probPositive: 0, probNegative: 1, se: 0.01 },
        deltaBrier: { estimate: -0.02, ciLow: -0.03, ciHigh: -0.01, probPositive: 0, probNegative: 1, se: 0.005 },
        byTau: [],
      },
      gammaFit: {
        alphaHat: 0,
        gammaHatUnconstrained: 0.4,
        gammaFrozen: 0.4,
        alphaSe: 0.05,
        gammaSeLaplace: 0.1,
        gammaSeCluster: 0.1,
        gammaSe: 0.1,
        gammaProbGt010: 0.99,
        trainRounds: 85,
        trainSnapshots: 425,
        converged: true,
      },
      primaryResolvedTriggerCount: 85,
      primaryFilledCount: 85,
      primaryEvBootstrap: { estimate: 0.05, ciLow: 0.02, ciHigh: 0.08, probPositive: 0.99, probNegative: 0.01, se: 0.015 },
      shadow800msEv: 0.01,
      syncSampleCount: 200,
      syncP95Ms: 120,
    };

    const healthyBoot = { estimate: 0.03, ciLow: 0.01, ciHigh: 0.05, probPositive: 0.99, probNegative: 0.01, se: 0.01 };
    const negBoot = { estimate: -0.06, ciLow: -0.09, ciHigh: -0.03, probPositive: 0.0, probNegative: 1.0, se: 0.015 };

    // A) m5Count=85 (healthy) + m15Count=12 (<80, strongly negative CI_hi < 0) => MUST NOT KILL!
    const crossA = evaluateCoreDecisionGates({
      ...baseInputs,
      m5Count: 85,
      m15Count: 12,
      markout5sNetBootstrap: healthyBoot,
      markout15sNetBootstrap: negBoot,
    });
    const k2A = crossA.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!;
    assert.equal(k2A.evaluated, true);
    assert.equal(k2A.triggeredOrPassed, false, 'm5>=80 must NOT unlock m15<80 to trigger K2 kill');
    assert.equal(crossA.verdict, 'CONTINUE_PAPER');

    // B) m15Count=85 (healthy) + m5Count=12 (<80, strongly negative CI_hi < 0) => MUST NOT KILL!
    const crossB = evaluateCoreDecisionGates({
      ...baseInputs,
      m5Count: 12,
      m15Count: 85,
      markout5sNetBootstrap: negBoot,
      markout15sNetBootstrap: healthyBoot,
    });
    const k2B = crossB.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!;
    assert.equal(k2B.evaluated, true);
    assert.equal(k2B.triggeredOrPassed, false, 'm15>=80 must NOT unlock m5<80 to trigger K2 kill');
    assert.equal(crossB.verdict, 'CONTINUE_PAPER');

    // C) Same arm reaches >=80 with CI_hi < 0 => MUST KILL (both m5 and m15 verified independently)
    const killM5 = evaluateCoreDecisionGates({
      ...baseInputs,
      m5Count: 80,
      m15Count: 12,
      markout5sNetBootstrap: negBoot,
      markout15sNetBootstrap: healthyBoot,
    });
    assert.equal(killM5.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!.triggeredOrPassed, true);
    assert.equal(killM5.verdict, 'KILL');

    const killM15 = evaluateCoreDecisionGates({
      ...baseInputs,
      m5Count: 12,
      m15Count: 80,
      markout5sNetBootstrap: healthyBoot,
      markout15sNetBootstrap: negBoot,
    });
    assert.equal(killM15.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!.triggeredOrPassed, true);
    assert.equal(killM15.verdict, 'KILL');

    // D) End-to-end SQLite verification: 85 filled trades with 85 positive m5 (+0.03) and 15 negative m15 (-0.08)
    // Both evaluateDecisionGates and readDashboardSnapshot MUST agree: NO KILL!
    const dir = mkdtempSync(join(tmpdir(), 'epoch-k2-crossarm-'));
    const dbPath = join(dir, 'k2_crossarm.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      for (let i = 0; i < 85; i++) {
        const rs = EPOCH_START_MS + i * 300_000;
        seedRoundWithSignalAndCal({
          store,
          roundId: `k2_xarm_${i}`,
          startsAtMs: rs,
          t0Ms: rs + 120_000,
          outcome: 'UP',
          side: 'UP',
          t0Ask: 0.45,
          markout5sGross: 0.03,
          markout15sGross: i < 15 ? -0.08 : undefined,
        });
      }
      const report = evaluateDecisionGates(store, {
        nowMs: EPOCH_START_MS + MS_PER_DAY,
        bootstrapReplicates: 300,
      });
      const snap = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dir, 'none'),
        nowMs: EPOCH_START_MS + MS_PER_DAY,
        bootstrapReplicates: 300,
      });
      const rk2 = report.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!;
      const dk2 = snap.calibration.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!;
      assert.equal(rk2.evaluated, true);
      assert.equal(rk2.triggeredOrPassed, false);
      assert.notEqual(dk2.status, 'kill');
      assert.equal(report.verdict, 'CONTINUE_PAPER');
      assert.equal(snap.calibration.verdict, 'CONTINUE_PAPER');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('11) Residual #3 Regression: elapsedDays counts ONLY resolved rounds (outcome IS NOT NULL) identically in store, decisionGates, and reader', () => {
    const dir = mkdtempSync(join(tmpdir(), 'epoch-outcome-filter-'));
    const dbPath = join(dir, 'outcome_filter.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      // Day 0: 200 UNSETTLED rounds (outcome IS NULL) -> MUST NOT count as a valid day!
      for (let i = 0; i < 200; i++) {
        const rs = EPOCH_START_MS + i * 300_000;
        store.upsertRound({
          roundId: `unsettled_d0_${i}`,
          marketId: `m_unsettled_d0_${i}`,
          symbol: 'BTCUSDT',
          startsAtMs: rs,
          endsAtMs: rs + 300_000,
          s0: 100_000,
          feeRateBps: 200,
          delayMs: 150,
          priceFeedProvider: 'CHAINLINK',
          utcDay: toUtcDay(rs),
        });
      }
      // Day 1: 143 RESOLVED rounds + 50 UNSETTLED rounds (total 193 >= 144, resolved 143 < 144) -> STILL 0 valid days!
      for (let i = 0; i < 193; i++) {
        const rs = EPOCH_START_MS + MS_PER_DAY + i * 300_000;
        const rid = `mixed_d1_${i}`;
        store.upsertRound({
          roundId: rid,
          marketId: `m_${rid}`,
          symbol: 'BTCUSDT',
          startsAtMs: rs,
          endsAtMs: rs + 300_000,
          s0: 100_000,
          feeRateBps: 200,
          delayMs: 150,
          priceFeedProvider: 'CHAINLINK',
          utcDay: toUtcDay(rs),
        });
        if (i < 143) {
          store.resolveRound(rid, 100_050, 'UP', rs + 301_000);
        }
      }

      const checkNow = EPOCH_START_MS + 2 * MS_PER_DAY;
      assert.equal(store.getRoundStartsAtMs({ minTsMs: EPOCH_START_MS }).length, 143);

      const reportBefore = evaluateDecisionGates(store, { nowMs: checkNow, bootstrapReplicates: 100 });
      const snapBefore = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dir, 'none'),
        nowMs: checkNow,
        bootstrapReplicates: 100,
      });
      assert.equal(reportBefore.elapsedDays, 0);
      assert.equal(snapBefore.calibration.elapsedDays, 0);

      // Resolve 1 more round on Day 1 (now 144 resolved on Day 1, 0 resolved on Day 0) => elapsedDays becomes 1!
      store.resolveRound('mixed_d1_143', 99_950, 'DOWN', EPOCH_START_MS + MS_PER_DAY + 143 * 300_000 + 301_000);
      assert.equal(store.getRoundStartsAtMs({ minTsMs: EPOCH_START_MS }).length, 144);

      const reportAfter = evaluateDecisionGates(store, { nowMs: checkNow, bootstrapReplicates: 100 });
      const snapAfter = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dir, 'none'),
        nowMs: checkNow,
        bootstrapReplicates: 100,
      });
      assert.equal(reportAfter.elapsedDays, 1);
      assert.equal(snapAfter.calibration.elapsedDays, 1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('12) Residual #2 & #4 Regression: walkForward syncGateMeasureDays uses computeCleanElapsedDays & dashboard K6 clearly labels 14d approximation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'epoch-wf-syncgate-'));
    const dbPath = join(dir, 'wf_syncgate.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      // Seed 7 distinct clean UTC days (Dec 15..21) each with ONLY 10 resolved rounds (<144) + 200 low-lag sync samples
      const baseStartMs = Date.UTC(2026, 11, 15, 0, 0, 0);
      for (let d = 0; d < 7; d++) {
        const dayStartMs = baseStartMs + d * MS_PER_DAY;
        const utcDay = toUtcDay(dayStartMs);
        for (let r = 0; r < 10; r++) {
          const rs = dayStartMs + r * 300_000;
          const rid = `sparse_d${d}_r${r}`;
          store.upsertRound({
            roundId: rid,
            marketId: `m_${rid}`,
            symbol: 'BTCUSDT',
            startsAtMs: rs,
            endsAtMs: rs + 300_000,
            s0: 100_000,
            feeRateBps: 200,
            delayMs: 150,
            priceFeedProvider: 'CHAINLINK',
            utcDay,
          });
          store.resolveRound(rid, 100_050, 'UP', rs + 301_000);
        }
        for (let s = 0; s < 30; s++) {
          store.recordSyncTelemetry({
            tsMs: dayStartMs + s * 1000,
            utcDay,
            roundId: `sparse_d${d}_r0`,
            binanceTickAgeMs: 20,
            predictBookAgeMs: 100,
            crossFeedSkewMs: 100,
            syncLagMs: 100,
          });
        }
      }
      store.flushSyncTelemetry();

      // Old getObservedUtcDays saw 7 distinct days and froze syncGate early; computeCleanElapsedDays returns 0 -> MUST NOT freeze!
      const sparseFreeze = runDailyWalkForwardFreeze(
        store,
        '2026-12-22',
        Date.UTC(2026, 11, 22, 0, 0, 0),
      );
      assert.equal(sparseFreeze.record.syncGateFrozen, false);
      assert.equal(sparseFreeze.record.syncGateMs, STRATEGY_SPEC_V2_1.trigger.syncGateHardCapMs);

      // Now populate 7 full valid completed 24h epoch-day buckets (starting at EPOCH_START_MS) with 144 resolved rounds each
      for (let d = 0; d < 7; d++) {
        const bucketStart = EPOCH_START_MS + d * MS_PER_DAY;
        for (let r = 0; r < MIN_ROUNDS_PER_VALID_DAY; r++) {
          const rs = bucketStart + r * 300_000;
          const rid = `full_b${d}_r${r}`;
          store.upsertRound({
            roundId: rid,
            marketId: `m_${rid}`,
            symbol: 'BTCUSDT',
            startsAtMs: rs,
            endsAtMs: rs + 300_000,
            s0: 100_000,
            feeRateBps: 200,
            delayMs: 150,
            priceFeedProvider: 'CHAINLINK',
            utcDay: toUtcDay(rs),
          });
          store.resolveRound(rid, 100_050, 'UP', rs + 301_000);
        }
      }

      // On 2026-12-22T00:00:00Z, all 7 completed 24h buckets [Dec 14 08:37Z .. Dec 21 08:37Z) are strictly < 2026-12-22T00:00Z!
      const fullFreeze = runDailyWalkForwardFreeze(
        store,
        '2026-12-22',
        Date.UTC(2026, 11, 22, 0, 0, 0),
      );
      assert.equal(fullFreeze.record.syncGateFrozen, true);
      assert.equal(fullFreeze.record.syncGateMs, 250);

      // Residual #4: Dashboard K6 explicitly labels 14-day approximation & evaluate authoritative
      const snap = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dir, 'none'),
        nowMs: Date.UTC(2026, 11, 22, 0, 0, 0),
        bootstrapReplicates: 100,
      });
      const k6 = snap.calibration.killSwitches.find((k) => k.id === 'K6_SYNC_P95')!;
      assert.ok(k6.shortName.includes('14d近似'));
      assert.ok(k6.rule.includes('14天') && k6.rule.includes('evaluate'));
      assert.ok(k6.detail.includes('14天近似') && k6.detail.includes('evaluate'));

      const emptySnap = readDashboardSnapshot({
        dbPath: join(dir, 'missing.sqlite'),
        jsonlDir: join(dir, 'none'),
      });
      const emptyK6 = emptySnap.calibration.killSwitches.find((k) => k.id === 'K6_SYNC_P95')!;
      assert.ok(emptyK6.shortName.includes('14d近似'));
      assert.ok(emptyK6.rule.includes('14天') && emptyK6.rule.includes('evaluate'));
      assert.ok(emptyK6.detail.includes('14天近似') && emptyK6.detail.includes('evaluate'));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
