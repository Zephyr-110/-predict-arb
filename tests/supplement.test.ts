import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  computeCapitalOccupancy,
  computeVolatilityCalibrationRatio,
} from '../src/analytics/driftAndLock.ts';
import {
  evaluateSizingShadowTrade,
  summarizeSizingShadow,
} from '../src/analytics/sizingShadow.ts';
import { EPOCH_START_MS } from '../src/config/epoch.ts';
import { readDashboardSnapshot } from '../src/dashboard/reader.ts';
import { PaperTradingEngine } from '../src/engine/paperRunner.ts';
import { runSyntheticSimulation } from '../src/engine/syntheticSim.ts';
import { normalizeYesOrderbook } from '../src/math/orderbook.ts';
import { createPriorFusionParams } from '../src/math/probability.ts';
import { StrategyStore } from '../src/storage/store.ts';

describe('P0 + P1 Supplement Work Order Regression Suite', () => {
  it('Item 1: $25/$50 L2 sizing shadow recomputes IOC fill & VWAP, charges 0.05U redeem gas ONLY on wins & 50-50 flat (zero gas on losses)', () => {
    const baseTrade = {
      signalId: 's1',
      side: 'UP' as const,
      t0Ask: 0.5,
      t0DepthUsd: 100,
      feeRate: 0.02,
      fillFractionQ1: 1,
      vwapFillQ1: 0.5,
      costFillQ1: 0.51,
      // Only 30 shares available <= limit 0.50; $25 needs 50 shares => 60% partial fill!
      asksAtFill: [
        [0.5, 30],
        [0.52, 200],
      ] as const,
    };

    const win25 = evaluateSizingShadowTrade({ ...baseTrade, outcome: 'UP' }, 25, 0.5);
    assert.equal(win25.source, 'EXACT_L2');
    assert.ok(Math.abs((win25.fillFraction ?? 0) - 0.6) < 1e-9);
    assert.equal(win25.filledShares, 30);
    assert.equal(win25.redeemTriggered, true);
    // Win: 30 * (1 - 0.51) = 14.70; with 0.05U redeem gas => 14.65
    assert.ok(Math.abs((win25.pnlUsdGas0 ?? 0) - 14.7) < 1e-9);
    assert.ok(Math.abs((win25.pnlUsdGas005 ?? 0) - 14.65) < 1e-9);

    // Flat 50-50: Y=0.5 > 0 => redeem gas IS charged!
    const flat50 = evaluateSizingShadowTrade({ ...baseTrade, outcome: 'FLAT' }, 50, 0.5);
    assert.equal(flat50.redeemTriggered, true);
    assert.ok(Math.abs((flat50.pnlUsdGas0 ?? 0) - (flat50.pnlUsdGas005 ?? 0) - 0.05) < 1e-9);

    // Loss: Y=0 => ZERO redeem gas!
    const loss25 = evaluateSizingShadowTrade({ ...baseTrade, outcome: 'DOWN' }, 25, 0.5);
    assert.equal(loss25.redeemTriggered, false);
    assert.equal(loss25.pnlUsdGas0, loss25.pnlUsdGas005);

    // Fallback when asksAtFill is absent (pre-restart DB row)
    const estSummary = summarizeSizingShadow(
      [{ ...baseTrade, asksAtFill: null, t0DepthUsd: 30, outcome: 'UP' }],
      50,
      0.5,
    );
    assert.equal(estSummary.topBookEstimateCount, 1);
    assert.equal(estSummary.exactL2Count, 0);
    assert.ok(Math.abs((estSummary.avgFillFraction ?? 0) - 0.6) < 1e-9);
  });

  it('Item 2: Read-only dashboard computes counterfactual unfilled_markout_5s/15s and adverse selection gap even on pre-restart legacy DB without new columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dash-legacy-unfilled-'));
    const dbPath = join(dir, 'legacy_paper.sqlite');
    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE rounds (
          round_id TEXT PRIMARY KEY, market_id TEXT NOT NULL, symbol TEXT NOT NULL,
          starts_at_ms INTEGER NOT NULL, ends_at_ms INTEGER NOT NULL, s0 REAL NOT NULL,
          end_price REAL, outcome TEXT, fee_rate_bps REAL NOT NULL, delay_ms REAL,
          price_feed_provider TEXT NOT NULL, resolved_at_ms INTEGER, utc_day TEXT NOT NULL
        );
        CREATE TABLE trade_signals (
          signal_id TEXT PRIMARY KEY, round_id TEXT NOT NULL, market_id TEXT NOT NULL,
          utc_day TEXT NOT NULL, track TEXT NOT NULL, is_primary INTEGER NOT NULL,
          excluded INTEGER NOT NULL, exclusion_reasons_json TEXT NOT NULL,
          momentum_tagged INTEGER NOT NULL, momentum_blocked INTEGER NOT NULL,
          spot_ret_10s REAL, spot_ret_30s REAL, edge_threshold REAL NOT NULL,
          latency_ms INTEGER NOT NULL, t0_ms INTEGER NOT NULL, remaining_sec REAL NOT NULL,
          side TEXT NOT NULL, q_shares REAL NOT NULL, t0_bid REAL NOT NULL, t0_ask REAL NOT NULL,
          t0_mid REAL NOT NULL, t0_m_star REAL NOT NULL, t0_spread REAL NOT NULL,
          t0_depth_usd REAL NOT NULL, t0_vwap_ask REAL NOT NULL, t0_cost0 REAL NOT NULL,
          p_final REAL NOT NULL, net_edge REAL NOT NULL, delta_logit REAL NOT NULL,
          sync_lag_ms REAL NOT NULL, fill_at_ms INTEGER, fill_fraction REAL,
          filled_shares REAL, vwap_fill REAL, cost_fill REAL, cost_fill_by_level REAL,
          markout_5s_mid REAL, markout_5s_gross REAL, markout_5s_net REAL,
          markout_15s_mid REAL, markout_15s_gross REAL, markout_15s_net REAL,
          outcome TEXT, pnl_flat0 REAL, pnl_flat05 REAL, pnl_primary REAL,
          resolved INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO rounds VALUES ('r1','m1','BTCUSDT',${EPOCH_START_MS + 1000},${EPOCH_START_MS + 301000},100000,100100,'UP',200,150,'CHAINLINK',${EPOCH_START_MS + 302000},'2026-12-14');
        INSERT INTO rounds VALUES ('r2','m2','BTCUSDT',${EPOCH_START_MS + 301000},${EPOCH_START_MS + 601000},100100,100000,'DOWN',200,150,'CHAINLINK',${EPOCH_START_MS + 602000},'2026-12-14');
        -- Filled trade with negative 5s markout (-0.01) and -0.02 at 15s
        INSERT INTO trade_signals VALUES (
          's_fill','r2','m2','2026-12-14','PRIMARY_500MS',1,0,'[]',0,0,0,0,0.02,500,${EPOCH_START_MS + 450000},150,'UP',1,
          0.49,0.50,0.495,0.495,0.01,100,0.50,0.51,0.54,0.03,0.2,50,${EPOCH_START_MS + 450500},1.0,1.0,0.50,0.51,0.51,
          0.49,-0.01,-0.02,0.48,-0.02,-0.03,'DOWN',-0.51,-0.51,-0.51,1
        );
        -- Unfilled trade whose price ran UP to 0.54 (+0.04 at 5s) and 0.56 (+0.06 at 15s)
        INSERT INTO trade_signals VALUES (
          's_unfill','r1','m1','2026-12-14','PRIMARY_500MS',1,0,'[]',0,0,0,0,0.02,500,${EPOCH_START_MS + 150000},150,'UP',1,
          0.49,0.50,0.495,0.495,0.01,100,0.50,0.51,0.54,0.03,0.2,50,${EPOCH_START_MS + 150500},0.0,0.0,NULL,NULL,NULL,
          0.54,0.0,0.0,0.56,0.0,0.0,'UP',0.0,0.0,0.0,1
        );
      `);
      db.close();

      const snap = readDashboardSnapshot({ dbPath, jsonlDir: join(dir, 'none') });
      const prim = snap.signalsByTrack.PRIMARY_500MS!;
      assert.ok(Math.abs((prim.avgMarkout5s ?? 0) - -0.01) < 1e-9);
      assert.ok(Math.abs((prim.avgUnfilledMarkout5s ?? 0) - 0.04) < 1e-9);
      assert.ok(Math.abs((prim.avgUnfilledMarkout15s ?? 0) - 0.06) < 1e-9);
      // Adverse selection gap = filled (-0.01) - unfilled (+0.04) = -0.05!
      assert.ok(Math.abs((prim.adverseSelectionGap5s ?? 0) - -0.05) < 1e-9);
      assert.ok(Math.abs((prim.adverseSelectionGap15s ?? 0) - -0.08) < 1e-9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Item 4 & 5: Volatility calibration ratio equals 1.0 when realized variance matches sigma_eff^2*5; capital occupancy sweep-line computes exact peak concurrency & turnover', () => {
    const sigma = 0.001;
    const expectedRet = Math.sqrt(5) * sigma;
    const volRes = computeVolatilityCalibrationRatio([
      { roundId: 'a', utcDay: '2026-12-14', s0: 100_000, endPrice: 100_000 * Math.exp(expectedRet), meanSigmaEff: sigma },
      { roundId: 'b', utcDay: '2026-12-14', s0: 100_000, endPrice: 100_000 * Math.exp(-expectedRet), meanSigmaEff: sigma },
    ]);
    assert.equal(volRes.count, 2);
    assert.ok(Math.abs((volRes.ratio ?? 0) - 1.0) < 1e-9);

    const occ = computeCapitalOccupancy(
      [
        { fillAtMs: 0, releaseAtMs: 180_000, capitalUsd: 0.51, resolved: true },
        { fillAtMs: 100_000, releaseAtMs: 260_000, capitalUsd: 0.52, resolved: true },
      ],
      1,
    );
    assert.equal(occ.peakConcurrentPositions, 2);
    assert.ok(Math.abs(occ.peakConcurrentUsdQ1 - 1.03) < 1e-9);
    assert.equal(occ.peakConcurrentUsdAt25, 50);
    assert.equal(occ.peakConcurrentUsdAt50, 100);
    assert.equal(occ.meanLockSec, 170);
    assert.ok(Math.abs((occ.theoreticalMaxDailyTurnover ?? 0) - 86400 / 170) < 1e-6);
  });

  it('Item 3 & 6: Captures settlement basis residual bps and 150ms->500ms cancel/spread change segment end-to-end into read-only dashboard', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dash-seg-'));
    const dbPath = join(dir, 'seg.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      const engine = new PaperTradingEngine(store);
      const tStart = Date.UTC(2026, 11, 14, 9, 0, 0);
      for (let s = -3660; s <= 150; s++) {
        const px = s === 150 ? 100_018 : 100_000 + (s % 2 === 0 ? 5 : -5);
        engine.onSpotTick(
          { price: px, tsMs: tStart + s * 1000, bid: px - 0.5, ask: px + 0.5 },
          tStart + s * 1000,
        );
      }
      engine.setFrozenParams({
        fusion: { ...createPriorFusionParams(), gamma: 0.7 },
        syncGateMs: 2000,
        momentumFirewallEnabled: false,
      });
      engine.setPredictClockOffsetMs(0);

      engine.setActiveRound({
        roundId: 'r_seg',
        marketId: 'm_seg',
        symbol: 'BTCUSDT',
        startsAtMs: tStart,
        endsAtMs: tStart + 300_000,
        s0: 100_000,
        feeRateBps: 200,
        delayMs: 150,
        priceFeedProvider: 'CHAINLINK',
        tradingOpen: true,
      });

      const t0 = tStart + 150_000;
      // t0: ask=0.505, bid=0.495, spread=0.010
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_seg',
          version: 1,
          updateTimestampMs: t0 - 20,
          localRecvMs: t0,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t0);

      // t0 + 150ms: still fillable at 0.505, spread still 0.010
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_seg',
          version: 2,
          updateTimestampMs: t0 + 140,
          localRecvMs: t0 + 150,
          asks: [[0.505, 180]],
          bids: [[0.495, 200]],
        }),
      );
      engine.processPendingExecutions(t0 + 150);

      // t0 + 500ms: makers cancel -> ask lifts to 0.520 (+0.015), bid drops to 0.490, spread=0.030 (+0.020)!
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_seg',
          version: 3,
          updateTimestampMs: t0 + 490,
          localRecvMs: t0 + 500,
          asks: [[0.52, 100]],
          bids: [[0.49, 100]],
        }),
      );
      engine.processPendingExecutions(t0 + 500);

      // Advance spot ticks chronologically from s=151..300 so spot(t=300s) = 100_005
      for (let s = 151; s <= 300; s++) {
        const px = 100_000 + (s % 2 === 0 ? 5 : -5);
        engine.onSpotTick(
          { price: px, tsMs: tStart + s * 1000, bid: px - 0.5, ask: px + 0.5 },
          tStart + s * 1000,
        );
      }

      // Resolve with endPrice +2.5 bps above spot(t=300s) = 100_005 -> residual ~ +2.5 bps
      const endPrice = 100_005 * Math.exp(0.00025);
      engine.resolveRound('r_seg', endPrice, 100_000, tStart + 301_000, tStart + 300_000);

      const snap = readDashboardSnapshot({ dbPath, jsonlDir: join(dir, 'none') });
      const pb = snap.signalsByTrack.PRIMARY_500MS!.postBumpSegment;
      assert.equal(pb.sampleCount, 1);
      assert.ok(Math.abs((pb.meanAskShift ?? 0) - 0.015) < 1e-9);
      assert.ok(Math.abs((pb.meanSpreadChange ?? 0) - 0.02) < 1e-9);
      assert.equal(pb.quotePulledEligibleCount, 1);
      assert.equal(pb.quotePulledRate, 1);

      assert.equal(snap.health.settlementBasisResidualSource, 'ROUND_SETTLEMENT');
      assert.equal(snap.health.settlementBasisResidualCount, 1);
      assert.ok(Math.abs((snap.health.settlementBasisResidualMeanBps ?? 0) - 2.5) < 0.05);
      assert.equal(snap.health.settlementBasisResidualStatus, 'ok');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('End-to-end 8-day simulation populates 3d/7d rolling drift, $25/$50 exact L2 sizing shadows, capital occupancy, and settlement residuals', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dash-sim8-'));
    const dbPath = join(dir, 'sim8.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      runSyntheticSimulation(store, { days: 8, roundsPerDay: 10, seed: 2026 });
      const snap = readDashboardSnapshot({ dbPath, jsonlDir: join(dir, 'none') });

      assert.equal(snap.calibration.rollingDrift.d3.daysCovered, 3);
      assert.equal(snap.calibration.rollingDrift.d7.daysCovered, 7);
      assert.ok(snap.calibration.rollingDrift.d7.volCalibrationRatio !== null);
      assert.ok(snap.calibration.rollingDrift.d7.gamma !== null);

      const prim = snap.signalsByTrack.PRIMARY_500MS!;
      assert.equal(prim.sizingShadows.length, 2);
      assert.equal(prim.sizingShadows[0]!.notionalUsd, 25);
      assert.equal(prim.sizingShadows[1]!.notionalUsd, 50);
      assert.ok(prim.sizingShadows[0]!.exactL2Count > 0);
      assert.ok(snap.health.settlementBasisResidualCount > 0);
      assert.ok(snap.health.capitalOccupancy.filledTrades >= 0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
