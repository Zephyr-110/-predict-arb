import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { evaluateDecisionGates } from '../src/analytics/decisionGates.ts';
import { loadOrFreezeDailyParams } from '../src/analytics/walkForward.ts';
import {
  EPOCH_REASON,
  EPOCH_START_ISO,
  EPOCH_START_MS,
  EPOCH_START_UTC_ISO,
  MS_PER_DAY,
  REFERENCE_SEGMENT_LABEL,
} from '../src/config/epoch.ts';
import { loadRuntimeConfig, STRATEGY_SPEC_V2_1 } from '../src/config/specV21.ts';
import { readDashboardSnapshot } from '../src/dashboard/reader.ts';
import {
  DEFAULT_MAX_BOOK_STALENESS_MS,
  OrderbookHistoryBuffer,
  PaperTradingEngine,
  type ActiveRoundContext,
} from '../src/engine/paperRunner.ts';
import {
  normalizeYesOrderbook,
  type SidePendingComparisonObservation,
} from '../src/math/orderbook.ts';
import { createPriorFusionParams } from '../src/math/probability.ts';
import { StrategyStore, toUtcDay } from '../src/storage/store.ts';

function warmEngine61Min(engine: PaperTradingEngine, endMs: number, basePrice = 100_000): void {
  const startSec = Math.floor(endMs / 1000) - 3660;
  for (let i = 0; i <= 3660; i++) {
    const tsMs = (startSec + i) * 1000;
    const price = basePrice + (i % 2 === 0 ? 5 : -5);
    engine.onSpotTick({ price, tsMs, bid: price - 0.5, ask: price + 0.5 }, tsMs);
  }
}

function makeRound(id: string, startsAtMs: number): ActiveRoundContext {
  return {
    roundId: id,
    marketId: `m_${id}`,
    symbol: 'BTCUSDT',
    startsAtMs,
    endsAtMs: startsAtMs + 300_000,
    s0: 100_000,
    feeRateBps: 200,
    delayMs: 150,
    isRemovalLocked: true,
    priceFeedProvider: 'CHAINLINK',
    tradingOpen: true,
  };
}

function seedFilledPrimaryTrade(params: {
  store: StrategyStore;
  roundId: string;
  startsAtMs: number;
  outcome?: 'UP' | 'DOWN' | 'FLAT';
  markout5sGross?: number;
  markout5sNet?: number;
  markout15sGross?: number;
  markout15sNet?: number;
}): void {
  const { store, roundId, startsAtMs } = params;
  const outcome = params.outcome ?? 'UP';
  const utcDay = toUtcDay(startsAtMs);
  const t0Ms = startsAtMs + 120_000;
  const t0Ask = 0.5;
  const fee = 0.02 * Math.min(t0Ask, 1 - t0Ask); // 0.01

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

  const signalId = `${roundId}_PRIMARY_500MS`;
  store.insertTradeSignal({
    signalId,
    roundId,
    marketId: `m_${roundId}`,
    utcDay,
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
    remainingSec: 180,
    side: 'UP',
    qShares: 1,
    t0Bid: 0.49,
    t0Ask,
    t0Mid: 0.495,
    t0MStar: 0.495,
    t0Spread: 0.01,
    t0DepthUsd: 100,
    t0VwapAsk: t0Ask,
    t0Cost0: t0Ask + fee,
    pFinal: 0.62,
    netEdge: 0.11,
    deltaLogit: 0.3,
    syncLagMs: 50,
  });

  store.updateTradeFill({
    signalId,
    fillAtMs: t0Ms + 500,
    fillFraction: 1,
    filledShares: 1,
    vwapFill: t0Ask,
    costFill: t0Ask + fee,
    costFillByLevel: t0Ask + fee,
    fillL2AsksJson: JSON.stringify([[t0Ask, 50]]),
  });

  if (params.markout5sGross !== undefined || params.markout5sNet !== undefined) {
    const gross = params.markout5sGross ?? (params.markout5sNet! + fee);
    const net = params.markout5sNet ?? gross - fee;
    store.updateTradeMarkout({
      signalId,
      horizonSec: 5,
      markoutMid: t0Ask + gross,
      markoutGross: gross,
      markoutNet: net,
    });
  }
  if (params.markout15sGross !== undefined || params.markout15sNet !== undefined) {
    const gross = params.markout15sGross ?? (params.markout15sNet! + fee);
    const net = params.markout15sNet ?? gross - fee;
    store.updateTradeMarkout({
      signalId,
      horizonSec: 15,
      markoutMid: t0Ask + gross,
      markoutGross: gross,
      markoutNet: net,
    });
  }

  store.resolveRound(roundId, outcome === 'UP' ? 100_100 : 99_900, outcome, startsAtMs + 301_000);
}

describe('Final Consolidated Patch (2026-12-14 Evening定案)', () => {
  it('1) K2 and P4 gates use NET markout (fee deducted) instead of gross while preserving per-arm >=80 binding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'patch-k2p4-net-'));
    const dbPath = join(dir, 'net.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      // 85 filled trades where GROSS markout is positive (+0.004) but NET markout is negative (-0.006 after 0.01 fee)!
      for (let i = 0; i < 85; i++) {
        seedFilledPrimaryTrade({
          store,
          roundId: `net_kill_${i}`,
          startsAtMs: EPOCH_START_MS + i * 300_000,
          outcome: 'UP',
          markout5sGross: 0.004,
          markout5sNet: -0.006,
          markout15sGross: 0.005,
          markout15sNet: -0.005,
        });
      }

      const nowMs = EPOCH_START_MS + MS_PER_DAY;
      const report = evaluateDecisionGates(store, { nowMs, bootstrapReplicates: 300 });
      const snap = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dir, 'none'),
        nowMs,
        bootstrapReplicates: 300,
      });

      // Gross estimates are positive, NET estimates are negative
      assert.ok(report.markout5sGrossBootstrap.estimate > 0);
      assert.ok(report.markout15sGrossBootstrap.estimate > 0);
      assert.ok(report.markout5sNetBootstrap.estimate < 0);
      assert.ok(report.markout15sNetBootstrap.estimate < 0);

      // K2 MUST trigger KILL on NET markout in BOTH evaluateDecisionGates and readDashboardSnapshot!
      const k2 = report.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!;
      assert.equal(k2.evaluated, true);
      assert.equal(k2.triggeredOrPassed, true);
      assert.equal(report.verdict, 'KILL');

      const dashK2 = snap.calibration.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!;
      assert.equal(dashK2.status, 'kill');
      assert.equal(snap.calibration.verdict, 'KILL');

      // P4 MUST fail because NET markout <= 0 (even though GROSS markout > 0!)
      const p4 = report.canaryPromotionGates.find((g) => g.id === 'P4_POSITIVE_MARKOUT')!;
      assert.equal(p4.evaluated, true);
      assert.equal(p4.triggeredOrPassed, false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // Per-arm >=80 binding still prevents cross-arm false kill on NET markout
    const storeCross = new StrategyStore(':memory:');
    try {
      for (let i = 0; i < 85; i++) {
        seedFilledPrimaryTrade({
          store: storeCross,
          roundId: `net_xarm_${i}`,
          startsAtMs: EPOCH_START_MS + i * 300_000,
          outcome: 'UP',
          markout5sGross: 0.03,
          markout5sNet: 0.02, // healthy net on 85 trades
          // Only 15 trades (<80) have negative 15s net markout
          markout15sGross: i < 15 ? -0.05 : undefined,
          markout15sNet: i < 15 ? -0.06 : undefined,
        });
      }
      const rep = evaluateDecisionGates(storeCross, {
        nowMs: EPOCH_START_MS + MS_PER_DAY,
        bootstrapReplicates: 300,
      });
      const k2 = rep.killSwitches.find((k) => k.id === 'K2_MARKOUT_FAST_KILL')!;
      assert.equal(k2.evaluated, true);
      assert.equal(k2.triggeredOrPassed, false, 'm15_net n=15 (<80) must NOT kill via m5_net n=85');
      assert.equal(rep.verdict, 'CONTINUE_PAPER');
    } finally {
      storeCross.close();
    }
  });

  it('2) bookBuffer.getSnapshotAt rejects snapshots older than 3000ms relative to targetMs and marks fill/markout missing', () => {
    assert.equal(DEFAULT_MAX_BOOK_STALENESS_MS, 3000);
    const buf = new OrderbookHistoryBuffer();
    const baseMs = EPOCH_START_MS + 10_000;
    buf.push(
      normalizeYesOrderbook({
        marketId: 'm_stale',
        version: 1,
        updateTimestampMs: baseMs,
        localRecvMs: baseMs,
        asks: [[0.51, 200]],
        bids: [[0.49, 200]],
      }),
    );

    // Future target -> null (zero future leakage)
    assert.equal(buf.getSnapshotAt('m_stale', baseMs - 1), null);
    // Exact boundary 0ms and 3000ms -> valid
    assert.equal(buf.getSnapshotAt('m_stale', baseMs)?.version, 1);
    assert.equal(buf.getSnapshotAt('m_stale', baseMs + 3000)?.version, 1);
    // 3001ms older than targetMs -> invalid (null)
    assert.equal(buf.getSnapshotAt('m_stale', baseMs + 3001), null);
    assert.equal(buf.getSnapshotAt('m_stale', baseMs + 10_000), null);

    // End-to-end fill & markout staleness check in PaperTradingEngine
    const store = new StrategyStore(':memory:');
    try {
      const engine = new PaperTradingEngine(store, {
        persistLiveState: false,
        enableCheckpointing: false,
      });
      const tStart = EPOCH_START_MS + 3_600_000;
      const t0 = tStart + 150_000;
      warmEngine61Min(engine, t0 - 1000);
      engine.onSpotTick({ price: 100_018, tsMs: t0, bid: 100_017.5, ask: 100_018.5 }, t0);
      engine.setFrozenParams({
        fusion: { ...createPriorFusionParams(), gamma: 0.7 },
        syncGateMs: 2000,
        momentumFirewallEnabled: false,
      });
      engine.setPredictClockOffsetMs(0);

      // Case A: Book pushed 2600ms BEFORE t0 -> at fill target (t0 + 500ms) age is 3100ms (>3000ms) => MISSING_BOOK_AT_FILL!
      const rStaleFill = makeRound('r_stale_fill', tStart);
      engine.setActiveRound(rStaleFill);
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: rStaleFill.marketId,
          version: 1,
          updateTimestampMs: t0 - 2600,
          localRecvMs: t0 - 2600,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t0);
      engine.processPendingExecutions(t0 + 500);

      const staleFillRow = store.db
        .prepare(
          `SELECT fill_fraction, fill_skip_reason FROM trade_signals WHERE round_id = ? AND track = 'PRIMARY_500MS'`,
        )
        .get(rStaleFill.roundId) as { fill_fraction: number | null; fill_skip_reason: string | null };
      assert.equal(staleFillRow.fill_fraction, null);
      assert.equal(staleFillRow.fill_skip_reason, 'MISSING_BOOK_AT_FILL');

      // Case B: Fresh fill at t0 + 500ms, then no updates before t0 + 5500ms (age 5000ms > 3000ms) => markout_5s stays NULL!
      const tStart2 = tStart + 300_000;
      const t0b = tStart2 + 150_000;
      for (let s = 1; s <= 300; s++) {
        const ts = t0 + s * 1000;
        const px = ts === t0b ? 100_018 : 100_000 + (s % 2 === 0 ? 5 : -5);
        engine.onSpotTick({ price: px, tsMs: ts, bid: px - 0.5, ask: px + 0.5 }, ts);
      }
      const rStaleMo = makeRound('r_stale_mo', tStart2);
      engine.setActiveRound(rStaleMo);
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: rStaleMo.marketId,
          version: 1,
          updateTimestampMs: t0b,
          localRecvMs: t0b,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t0b);
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: rStaleMo.marketId,
          version: 2,
          updateTimestampMs: t0b + 500,
          localRecvMs: t0b + 500,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.processPendingExecutions(t0b + 500);
      // Advance past +5s markout without any new book frame (age at t0b + 5500 is 5000ms > 3000ms)
      engine.processPendingExecutions(t0b + 5500);

      const staleMoRow = store.db
        .prepare(
          `SELECT fill_fraction, markout_5s_mid, markout_5s_net FROM trade_signals WHERE round_id = ? AND track = 'PRIMARY_500MS'`,
        )
        .get(rStaleMo.roundId) as {
        fill_fraction: number | null;
        markout_5s_mid: number | null;
        markout_5s_net: number | null;
      };
      assert.equal(staleMoRow.fill_fraction, 1);
      assert.equal(staleMoRow.markout_5s_mid, null, 'stale >3000ms book must NOT populate 5s markout');
      assert.equal(staleMoRow.markout_5s_net, null);
    } finally {
      store.close();
    }
  });

  it('3) K6 sync lag: null predictClockOffsetMs marks samples invalid/untrusted (never degrades to binanceTickAgeMs) and surfaces warning in health/dashboard', () => {
    const dir = mkdtempSync(join(tmpdir(), 'patch-k6-uncal-'));
    const dbPath = join(dir, 'uncal.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      const tStart = EPOCH_START_MS + 60_000;
      const engine = new PaperTradingEngine(store, {
        persistLiveState: true,
        enableCheckpointing: false,
        nowMs: tStart,
      });
      // Do NOT set predictClockOffsetMs -> remains null!
      engine.setActiveRound(makeRound('r_uncal', tStart));

      for (let i = 1; i <= 120; i++) {
        const nowMs = tStart + i * 1000;
        engine.onSpotTick({ price: 100_000, tsMs: nowMs - 25 }, nowMs - 25);
        engine.onOrderbook(
          normalizeYesOrderbook({
            marketId: 'm_r_uncal',
            version: i,
            updateTimestampMs: nowMs - 50,
            localRecvMs: nowMs,
            asks: [[0.51, 200]],
            bids: [[0.49, 200]],
          }),
        );
        const m = engine.computeSyncMetrics(nowMs, engine.bookBuffer.getLatest('m_r_uncal')!);
        assert.equal(m.predictClockCalibrated, false);
        assert.equal(m.syncSampleValid, false);
        assert.equal(m.syncLagMs, null, 'must NOT silently degrade to binanceTickAgeMs');
        engine.onTick(nowMs);
      }
      store.flushSyncTelemetry();

      // Zero valid samples accepted into K6; 120 untrusted samples recorded
      assert.equal(store.getSyncLagSamples(undefined, { minTsMs: EPOCH_START_MS }).length, 0);
      assert.equal(store.getInvalidSyncSampleCount(undefined, { minTsMs: EPOCH_START_MS }), 120);

      const report = evaluateDecisionGates(store, {
        nowMs: tStart + 125_000,
        bootstrapReplicates: 100,
      });
      assert.equal(report.syncSampleCount, 0);
      assert.equal(report.syncInvalidSampleCount, 120);
      assert.equal(report.syncP95Ms, null);
      const k6 = report.killSwitches.find((k) => k.id === 'K6_SYNC_P95')!;
      assert.equal(k6.evaluated, false);
      assert.equal(k6.triggeredOrPassed, false);
      assert.ok(k6.detail.includes('untrusted=120'));

      // Dashboard & health MUST surface explicit warning state (not silent 'ok' or 'pending')
      const snap = readDashboardSnapshot({
        dbPath,
        jsonlDir: join(dir, 'none'),
        nowMs: tStart + 125_000,
        bootstrapReplicates: 100,
      });
      assert.equal(snap.health.syncSampleCount, 0);
      assert.equal(snap.health.syncInvalidSampleCount, 120);
      assert.equal(snap.health.syncClockCalibrated, false);
      assert.equal(snap.health.syncStatus, 'warn');
      assert.ok(snap.health.syncWarning !== null && snap.health.syncWarning.includes('未校准'));
      assert.ok(snap.topBar.breakerFlags.includes('PREDICT_CLOCK_UNCALIBRATED'));
      assert.equal(snap.health.breakerStatus, 'warn');

      const dashK6 = snap.calibration.killSwitches.find((k) => k.id === 'K6_SYNC_P95')!;
      assert.equal(dashK6.status, 'warn');
      assert.equal(dashK6.valueText, '未校准');
      assert.ok(dashK6.detail.includes('不可信n=120'));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4) paper.ts startup loads existing valid clean-segment daily_params for today without recomputing or overwriting', () => {
    const store = new StrategyStore(':memory:');
    try {
      const today = toUtcDay(EPOCH_START_MS);
      const firstFrozenAtMs = EPOCH_START_MS + 60_000;
      // Seed an existing valid clean-segment daily_params row for today
      store.saveDailyParams({
        utcDay: today,
        frozenAtMs: firstFrozenAtMs,
        alpha: 0.042,
        gamma: 0.44,
        gammaSe: 0.09,
        gammaProbGt010: 0.98,
        flatNearAlpha: 1.5,
        flatNearBeta: 120.5,
        flatFarAlpha: 0.7,
        flatFarBeta: 110.3,
        syncGateMs: 777,
        syncGateFrozen: true,
        momentumFirewallEnabled: false,
        momentumTaggedN: 12,
        momentumDiffUsd: 0.005,
        trainRounds: 42,
        epochStartMs: EPOCH_START_MS,
      });

      // Startup step 1: invalidateStaleDailyParams must NOT delete today's valid clean row
      assert.equal(store.invalidateStaleDailyParams(EPOCH_START_MS), 0);

      // Startup step 2: loadOrFreezeDailyParams must LOAD today's row and NOT recompute/overwrite
      const restartAtMs = EPOCH_START_MS + 600_000;
      const loaded = loadOrFreezeDailyParams(store, today, restartAtMs);
      assert.equal(loaded.loadedExisting, true);
      assert.equal(loaded.record.frozenAtMs, firstFrozenAtMs, 'must NOT overwrite frozenAtMs');
      assert.equal(loaded.fusion.alpha, 0.042);
      assert.equal(loaded.fusion.gamma, 0.44);
      assert.equal(loaded.record.syncGateMs, 777);
      assert.equal(loaded.record.trainRounds, 42);

      // Confirm DB row was untouched
      const dbRow = store.getDailyParamsForDay(today, { minTsMs: EPOCH_START_MS })!;
      assert.equal(dbRow.frozenAtMs, firstFrozenAtMs);
      assert.equal(dbRow.alpha, 0.042);
      assert.equal(dbRow.gamma, 0.44);

      // Contrast: stale/untagged row (epochStartMs=null) IS purged and freshly frozen
      store.saveDailyParams({
        ...dbRow,
        epochStartMs: null,
      });
      assert.equal(store.invalidateStaleDailyParams(EPOCH_START_MS), 1);
      const refrozen = loadOrFreezeDailyParams(store, today, restartAtMs);
      assert.equal(refrozen.loadedExisting, false);
      assert.equal(refrozen.record.frozenAtMs, restartAtMs);
      assert.equal(refrozen.record.epochStartMs, EPOCH_START_MS);
      assert.equal(refrozen.fusion.gamma, STRATEGY_SPEC_V2_1.probability.gammaPriorMean);
    } finally {
      store.close();
    }
  });

  it('5) engine_state_checkpoint restore rejects checkpoints with savedAtMs < EPOCH_START_MS even when restart gap <= 30s', () => {
    const store = new StrategyStore(':memory:');
    const warns: string[] = [];
    try {
      const preEpochSaveMs = EPOCH_START_MS - 1;
      const enginePre = new PaperTradingEngine(store, {
        symbol: 'BTCUSDT',
        persistLiveState: false,
        enableCheckpointing: true,
        nowMs: preEpochSaveMs - 3_700_000,
      });
      warmEngine61Min(enginePre, preEpochSaveMs);
      assert.equal(enginePre.onOraclePrint(100_005, preEpochSaveMs - 10_000), true);
      assert.equal(enginePre.onOraclePrint(100_006, preEpochSaveMs), true);
      assert.equal(enginePre.volatility.getSnapshot().coldStart, false);
      assert.equal(enginePre.saveStateCheckpoint(preEpochSaveMs), true);

      // Restart only 5.001s later (gap <= 30s!) at EPOCH_START_MS + 5_000 -> MUST REJECT because savedAtMs < EPOCH_START_MS!
      const enginePost = new PaperTradingEngine(store, {
        symbol: 'BTCUSDT',
        persistLiveState: false,
        enableCheckpointing: true,
        nowMs: EPOCH_START_MS + 5_000,
        logger: { warn: (m) => warns.push(m), error: (m) => warns.push(m) },
      });
      assert.equal(enginePost.volRestoredFromCheckpoint, false);
      assert.equal(enginePost.volatility.getSnapshot().coldStart, true);
      assert.equal(enginePost.volatility.getSnapshot().slowReturnCount, 0);
      assert.equal(enginePost.basis.getState().initialized, false);
      assert.ok(warns.some((w) => w.includes('Rejecting pre-epoch checkpoint')));

      // Store helper with minSavedAtMs also rejects pre-epoch checkpoint directly
      assert.equal(store.loadEngineStateCheckpoint('BTCUSDT', EPOCH_START_MS), null);

      // Exact boundary savedAtMs === EPOCH_START_MS IS accepted on short restart (gap = 5s <= 30s)
      assert.equal(enginePre.saveStateCheckpoint(EPOCH_START_MS), true);
      const engineClean = new PaperTradingEngine(store, {
        symbol: 'BTCUSDT',
        persistLiveState: false,
        enableCheckpointing: true,
        nowMs: EPOCH_START_MS + 5_000,
      });
      assert.equal(engineClean.volRestoredFromCheckpoint, true);
      assert.equal(engineClean.volatility.getSnapshot().coldStart, false);
      assert.equal(engineClean.basis.getState().initialized, true);
    } finally {
      store.close();
    }
  });

  it('6) settlementsPending observability (plan B): persists pre/post-deduction pendingComparison into trade_signals at trigger & fill time without changing DEDUCT_PENDING_SETTLEMENTS default', () => {
    // Default MUST stay false
    assert.equal(loadRuntimeConfig({}).deductPendingSettlements, false);

    const store = new StrategyStore(':memory:');
    try {
      const tStart = EPOCH_START_MS + 3_600_000;
      const t0 = tStart + 150_000;
      const engine = new PaperTradingEngine(store, {
        persistLiveState: false,
        enableCheckpointing: false,
      });
      warmEngine61Min(engine, t0 - 1000);
      engine.onSpotTick({ price: 100_018, tsMs: t0, bid: 100_017.5, ask: 100_018.5 }, t0);
      engine.setFrozenParams({
        fusion: { ...createPriorFusionParams(), gamma: 0.7 },
        syncGateMs: 2000,
        momentumFirewallEnabled: false,
      });
      engine.setPredictClockOffsetMs(0);

      const round = makeRound('r_pending_obs', tStart);
      engine.setActiveRound(round);

      // Trigger book at t0 has settlementsPending wiping 80 of 200 shares at best ask 0.505 (deductPendingSettlements=false!)
      engine.onOrderbook(
        normalizeYesOrderbook(
          {
            marketId: round.marketId,
            version: 1,
            updateTimestampMs: t0 - 20,
            localRecvMs: t0,
            asks: [
              [0.505, 200],
              [0.515, 300],
            ],
            bids: [[0.495, 200]],
            settlementsPending: {
              asks: [[0.505, 80]],
              bids: [],
            },
          },
          { deductPendingSettlements: false },
        ),
      );
      engine.onTick(t0);

      // Fill book at t0 + 500ms has settlementsPending wiping ALL 200 shares at 0.505 -> post-deduction best ask shifts 0.505 -> 0.515!
      engine.onOrderbook(
        normalizeYesOrderbook(
          {
            marketId: round.marketId,
            version: 2,
            updateTimestampMs: t0 + 480,
            localRecvMs: t0 + 500,
            asks: [
              [0.505, 200],
              [0.515, 300],
            ],
            bids: [[0.495, 200]],
            settlementsPending: {
              asks: [[0.505, 200]],
              bids: [],
            },
          },
          { deductPendingSettlements: false },
        ),
      );
      engine.processPendingExecutions(t0 + 500);

      const row = store.db
        .prepare(
          `SELECT side, t0_pending_comparison_json, fill_pending_comparison_json
           FROM trade_signals WHERE round_id = ? AND track = 'PRIMARY_500MS'`,
        )
        .get(round.roundId) as {
        side: string;
        t0_pending_comparison_json: string | null;
        fill_pending_comparison_json: string | null;
      };
      assert.equal(row.side, 'UP');
      assert.ok(row.t0_pending_comparison_json !== null, 't0 pendingComparison must be persisted');
      assert.ok(row.fill_pending_comparison_json !== null, 'fill pendingComparison must be persisted');

      const t0Obs = JSON.parse(row.t0_pending_comparison_json) as SidePendingComparisonObservation;
      assert.equal(t0Obs.deducted, false);
      assert.equal(t0Obs.side, 'UP');
      assert.equal(t0Obs.preDeductBestAsk, 0.505);
      assert.equal(t0Obs.postDeductBestAsk, 0.505);
      assert.equal(t0Obs.bestAskPriceDelta, 0);
      assert.equal(t0Obs.preDeductBestAskShares, 200);
      assert.equal(t0Obs.postDeductBestAskShares, 120);
      assert.equal(t0Obs.pendingAtBestAskShares, 80);
      assert.ok(Math.abs(t0Obs.topAskDepthDeltaUsd - -80 * 0.505) < 1e-9);
      assert.equal(t0Obs.topLevelWiped, false);

      const fillObs = JSON.parse(row.fill_pending_comparison_json) as SidePendingComparisonObservation;
      assert.equal(fillObs.deducted, false);
      assert.equal(fillObs.side, 'UP');
      assert.equal(fillObs.preDeductBestAsk, 0.505);
      assert.equal(fillObs.postDeductBestAsk, 0.515);
      assert.ok(Math.abs((fillObs.bestAskPriceDelta ?? 0) - 0.01) < 1e-9);
      assert.equal(fillObs.preDeductBestAskShares, 200);
      assert.equal(fillObs.postDeductBestAskShares, 0);
      assert.equal(fillObs.pendingAtBestAskShares, 200);
      assert.ok(Math.abs(fillObs.topAskDepthDeltaUsd - -200 * 0.505) < 1e-9);
      assert.equal(fillObs.topLevelWiped, true);
    } finally {
      store.close();
    }
  });

  it('7) EPOCH_START_ISO is single source of truth in epoch.ts and strictly after 2026-12-14T18:22+08', () => {
    const minBoundaryMs = Date.parse('2026-12-14T18:22:00+08:00');
    assert.ok(Number.isFinite(EPOCH_START_MS));
    assert.equal(EPOCH_START_MS, Date.parse(EPOCH_START_ISO));
    assert.equal(EPOCH_START_UTC_ISO, new Date(EPOCH_START_MS).toISOString());
    assert.ok(
      EPOCH_START_MS > minBoundaryMs,
      `Expected EPOCH_START_MS (${EPOCH_START_ISO} = ${EPOCH_START_MS}) > 2026-12-14T18:22:00+08:00 (${minBoundaryMs})`,
    );
    assert.ok(EPOCH_REASON.includes(EPOCH_START_ISO));
    assert.ok(REFERENCE_SEGMENT_LABEL.includes(EPOCH_START_ISO));
  });
});
