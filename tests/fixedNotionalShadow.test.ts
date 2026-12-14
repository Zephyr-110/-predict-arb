import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  evaluateFixedNotionalShadow,
  FIXED_NOTIONAL_GAS_PER_FILL_USD,
  FIXED_NOTIONAL_TARGET_USD,
  replayFixedNotionalTrade,
  type FixedNotionalInputSignal,
} from '../src/analytics/fixedNotionalShadow.ts';
import { EPOCH_START_MS } from '../src/config/epoch.ts';
import { readDashboardSnapshot } from '../src/dashboard/reader.ts';
import { runSyntheticSimulation } from '../src/engine/syntheticSim.ts';
import { computeTradePnl, simulateIocFill } from '../src/math/orderbook.ts';
import { StrategyStore } from '../src/storage/store.ts';

describe('Offline Fixed-1U Shadow Ledger Regression Suite', () => {
  it('Buys ~1.32 shares at 0.76 and ~3.03 shares at 0.33, with per-level fees on both sides of 0.5 sitting outside 1U face notional', () => {
    const feeRate = 0.02;

    // Price = 0.76 (> 0.5): shares = 1 / 0.76 ≈ 1.315789 (~1.32), fee/share = 0.02 * 0.24 = 0.0048
    const trade76 = replayFixedNotionalTrade({
      signalId: 'p76',
      side: 'UP',
      t0Ask: 0.76,
      feeRate,
      asksAtFill: [[0.76, 50]],
      outcome: 'UP',
      flatPayoutPrimary: 0.5,
    });
    const expShares76 = 1 / 0.76;
    const expFee76 = expShares76 * (0.02 * 0.24);
    assert.equal(trade76.filled, true);
    assert.equal(trade76.underfilled, false);
    assert.ok(Math.abs(trade76.filledShares - expShares76) < 1e-12);
    assert.ok(Math.abs(trade76.filledShares - 1.32) < 0.005);
    assert.ok(Math.abs(trade76.notionalSpent - FIXED_NOTIONAL_TARGET_USD) < 1e-12);
    assert.ok(Math.abs(trade76.totalFee - expFee76) < 1e-12);
    assert.ok(Math.abs(trade76.totalCost - (1.0 + expFee76)) < 1e-12);
    assert.ok(Math.abs(trade76.pnl - (expShares76 - (1.0 + expFee76))) < 1e-12);
    assert.ok(
      Math.abs(trade76.pnlAfterGas - (trade76.pnl - FIXED_NOTIONAL_GAS_PER_FILL_USD)) < 1e-12,
    );

    // Price = 0.33 (< 0.5): shares = 1 / 0.33 ≈ 3.030303 (~3 shares), fee/share = 0.02 * 0.33 = 0.0066
    const trade33 = replayFixedNotionalTrade({
      signalId: 'p33',
      side: 'DOWN',
      t0Ask: 0.33,
      feeRate,
      asksAtFill: [[0.33, 50]],
      outcome: 'DOWN',
      flatPayoutPrimary: 0.5,
    });
    const expShares33 = 1 / 0.33;
    const expFee33 = expShares33 * (0.02 * 0.33); // exactly 0.02
    assert.equal(trade33.filled, true);
    assert.equal(trade33.underfilled, false);
    assert.ok(Math.abs(trade33.filledShares - expShares33) < 1e-12);
    assert.ok(Math.abs(trade33.filledShares - 3.03) < 0.005);
    assert.ok(Math.abs(trade33.notionalSpent - 1.0) < 1e-12);
    assert.ok(Math.abs(trade33.totalFee - 0.02) < 1e-12);
    assert.ok(Math.abs(trade33.totalCost - 1.02) < 1e-12);
    assert.ok(Math.abs(trade33.pnl - (expShares33 - 1.02)) < 1e-12);

    // Multi-level fill crossing 0.5: 1.0 share @ 0.40 (0.40U) + 1.0 share @ 0.60 (0.60U) = 1.00U exact
    // Per-level fee = 1.0*(0.02*0.40) + 1.0*(0.02*0.40) = 0.016 (NOT VWAP fee at 0.50 which would be 0.020!)
    const crossHalf = replayFixedNotionalTrade({
      signalId: 'cross_half',
      side: 'UP',
      t0Ask: 0.6,
      feeRate,
      asksAtFill: [
        [0.4, 1.0],
        [0.6, 5.0],
        [0.65, 50],
      ],
      outcome: 'UP',
      flatPayoutPrimary: 0.5,
    });
    assert.equal(crossHalf.filled, true);
    assert.equal(crossHalf.underfilled, false);
    assert.ok(Math.abs(crossHalf.filledShares - 2.0) < 1e-12);
    assert.ok(Math.abs(crossHalf.notionalSpent - 1.0) < 1e-12);
    assert.ok(Math.abs(crossHalf.totalFee - 0.016) < 1e-12);
    assert.ok(Math.abs(crossHalf.totalCost - 1.016) < 1e-12);
    assert.ok(Math.abs(crossHalf.pnl - (2.0 - 1.016)) < 1e-12);
  });

  it('Strictly ignores asks above limit, flags insufficient depth as underfilled, settles FLAT at 0.5U/share, and deducts 0.01U gas on fills only', () => {
    const feeRate = 0.02;

    // 1. All asks strictly above t0Ask -> unfilled, 0 PnL, 0 gas, NOT underfilled
    const unfilled = replayFixedNotionalTrade({
      signalId: 'unfilled',
      side: 'UP',
      t0Ask: 0.55,
      feeRate,
      asksAtFill: [
        [0.56, 100],
        [0.6, 100],
      ],
      outcome: 'UP',
    });
    assert.equal(unfilled.filled, false);
    assert.equal(unfilled.underfilled, false);
    assert.equal(unfilled.filledShares, 0);
    assert.equal(unfilled.pnl, 0);
    assert.equal(unfilled.pnlAfterGas, 0);

    // 2. Insufficient depth <= limit (0.50 * 1.2 = 0.60U < 1.0U), next level 0.51 > limit MUST NOT be eaten!
    // Outcome = FLAT -> pays 0.5U/share = 0.60U
    const underfilledFlat = replayFixedNotionalTrade({
      signalId: 'underfilled_flat',
      side: 'UP',
      t0Ask: 0.5,
      feeRate,
      asksAtFill: [
        [0.5, 1.2],
        [0.51, 100],
      ],
      outcome: 'FLAT',
      flatPayoutPrimary: 0.5,
    });
    const expFee = 1.2 * (0.02 * 0.5); // 0.012
    assert.equal(underfilledFlat.filled, true);
    assert.equal(underfilledFlat.underfilled, true);
    assert.ok(Math.abs(underfilledFlat.filledShares - 1.2) < 1e-12);
    assert.ok(Math.abs(underfilledFlat.notionalSpent - 0.6) < 1e-12);
    assert.ok(Math.abs(underfilledFlat.totalFee - expFee) < 1e-12);
    assert.ok(Math.abs(underfilledFlat.payout - 0.6) < 1e-12); // 1.2 * 0.5
    assert.ok(Math.abs(underfilledFlat.pnl - (0.6 - 0.612)) < 1e-12); // -0.012
    assert.ok(Math.abs(underfilledFlat.pnlAfterGas - (-0.012 - 0.01)) < 1e-12);

    // 3. Losing filled trade still pays 0.01U gas
    const lossFill = replayFixedNotionalTrade({
      signalId: 'loss_fill',
      side: 'UP',
      t0Ask: 0.4,
      feeRate,
      asksAtFill: [[0.4, 50]],
      outcome: 'DOWN',
      flatPayoutPrimary: 0.5,
    });
    assert.equal(lossFill.filled, true);
    assert.ok(Math.abs(lossFill.pnl - -1.02) < 1e-12);
    assert.ok(Math.abs(lossFill.pnlAfterGas - -1.03) < 1e-12);
  });

  it('Excludes missing-L2 rows with exact count, ignores unsettled & non-primary rows, includes unfilled in EV denominator, and aligns same-sample primary baseline', () => {
    const feeRate = 0.02;
    const signals: FixedNotionalInputSignal[] = [
      // #1 Eligible WIN at 0.50 (full 1U -> 2 shares)
      {
        signalId: 'e1_win',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.5,
        feeRate,
        asksAtFill: [[0.5, 10]],
        resolved: true,
        outcome: 'UP',
      },
      // #2 Eligible FLAT at 0.40 (underfilled: only 1.5 shares = 0.60U < 1U, level 0.45 ignored!)
      {
        signalId: 'e2_flat_underfilled',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.4,
        feeRate,
        asksAtFill: [
          [0.4, 1.5],
          [0.45, 50],
        ],
        resolved: true,
        outcome: 'FLAT',
      },
      // #3 Eligible UNFILLED (ask lifted 0.60 -> 0.62) -> 0 PnL, 0 gas, STILL in denominator (n=3)!
      {
        signalId: 'e3_unfilled',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.6,
        feeRate,
        asksAtFill: [[0.62, 50]],
        resolved: true,
        outcome: 'UP',
      },
      // #4 Missing L2 settled primary -> excluded and counted in excludedNoL2!
      {
        signalId: 'no_l2_1',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.5,
        feeRate,
        asksAtFill: null,
        resolved: true,
        outcome: 'UP',
      },
      // #5 Second missing L2 settled primary -> excludedNoL2 = 2!
      {
        signalId: 'no_l2_2',
        track: 'PRIMARY_500MS',
        side: 'DOWN',
        t0Ask: 0.45,
        feeRate,
        asksAtFill: null,
        resolved: true,
        outcome: 'DOWN',
      },
      // #6 Unsettled primary with L2 -> MUST NOT enter eligibleCount or excludedNoL2
      {
        signalId: 'unsettled_prim',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.5,
        feeRate,
        asksAtFill: [[0.5, 50]],
        resolved: false,
        outcome: null,
      },
      // #7 Non-primary shadow track -> MUST be ignored
      {
        signalId: 'shadow_ignored',
        track: 'SHADOW_LAT_0MS',
        side: 'UP',
        t0Ask: 0.5,
        feeRate,
        asksAtFill: [[0.5, 50]],
        resolved: true,
        outcome: 'UP',
      },
    ];

    const report = evaluateFixedNotionalShadow(signals, 0.5);
    assert.equal(report.settledPrimaryTriggers, 5);
    assert.equal(report.eligibleCount, 3);
    assert.equal(report.excludedNoL2, 2);
    assert.equal(report.filledCount, 2);
    assert.equal(report.underfilledCount, 1);

    // Exact fixed-1U PnL:
    // #1: 2 shares * 1 - (1.00 + 2 * 0.01) = 2 - 1.02 = +0.98
    // #2: 1.5 shares * 0.5 - (0.60 + 1.5 * 0.008) = 0.75 - 0.612 = +0.138
    // #3: unfilled = 0
    const expTotalPnl = 0.98 + 0.138;
    const expTotalPnlAfterGas = expTotalPnl - 2 * 0.01; // ONLY 2 fills pay gas; unfilled #3 pays 0!
    assert.ok(Math.abs((report.totalPnl ?? 0) - expTotalPnl) < 1e-12);
    // Denominator MUST be 3 (includes unfilled #3!)
    assert.ok(Math.abs((report.evPerTrigger ?? 0) - expTotalPnl / 3) < 1e-12);
    assert.ok(Math.abs((report.totalPnlAfterGas ?? 0) - expTotalPnlAfterGas) < 1e-12);
    assert.ok(Math.abs((report.evPerTriggerAfterGas ?? 0) - expTotalPnlAfterGas / 3) < 1e-12);

    // Exact same-sample primary baseline (q=1):
    // #1: 1 * (1 - 0.51) = +0.49
    // #2: 1 * (0.5 - 0.408) = +0.092
    // #3: unfilled = 0
    const expPrimaryTotal = 0.49 + 0.092;
    assert.equal(report.primaryBaseline.filledCount, 2);
    assert.ok(Math.abs((report.primaryBaseline.totalPnl ?? 0) - expPrimaryTotal) < 1e-12);
    assert.ok(Math.abs((report.primaryBaseline.evPerTrigger ?? 0) - expPrimaryTotal / 3) < 1e-12);
  });

  it('Preserves primary track results trade-by-trade on real SQLite DB and renders clean empty state without fake data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fixed1u-e2e-'));
    try {
      // 1. Empty DB -> zero fake data
      const emptySnap = readDashboardSnapshot({
        dbPath: join(dir, 'absent.sqlite'),
        jsonlDir: join(dir, 'none'),
      });
      assert.equal(emptySnap.fixedNotionalShadow.eligibleCount, 0);
      assert.equal(emptySnap.fixedNotionalShadow.excludedNoL2, 0);
      assert.equal(emptySnap.fixedNotionalShadow.totalPnl, null);
      assert.equal(emptySnap.fixedNotionalShadow.evPerTrigger, null);
      assert.equal(emptySnap.fixedNotionalShadow.totalPnlAfterGas, null);
      assert.equal(emptySnap.fixedNotionalShadow.primaryBaseline.totalPnl, null);

      // 2. End-to-end simulation DB + injected legacy no-L2 row & dirty-L2 row
      const dbPath = join(dir, 'sim.sqlite');
      const store = new StrategyStore(dbPath);
      try {
        runSyntheticSimulation(store, { days: 6, roundsPerDay: 12, seed: 20261214 });

        // Verify every settled PRIMARY_500MS row matches untouched q=1 simulateIocFill trade-by-trade!
        const dbRows = store.db
          .prepare(
            `SELECT ts.signal_id, ts.side, ts.t0_ask, ts.fill_fraction, ts.cost_fill,
                    ts.fill_l2_asks_json, ts.outcome, ts.pnl_primary, r.fee_rate_bps
             FROM trade_signals ts
             JOIN rounds r ON r.round_id = ts.round_id
             WHERE ts.track = 'PRIMARY_500MS' AND ts.resolved = 1 AND ts.outcome IS NOT NULL`,
          )
          .all() as Array<{
          signal_id: string;
          side: 'UP' | 'DOWN';
          t0_ask: number;
          fill_fraction: number | null;
          cost_fill: number | null;
          fill_l2_asks_json: string | null;
          outcome: 'UP' | 'DOWN' | 'FLAT';
          pnl_primary: number | null;
          fee_rate_bps: number;
        }>;
        assert.ok(dbRows.length > 0);

        let expectedPrimarySum = 0;
        for (const r of dbRows) {
          assert.ok(r.fill_l2_asks_json !== null);
          const asks = JSON.parse(r.fill_l2_asks_json) as Array<[number, number]>;
          const sim = simulateIocFill(asks, r.t0_ask, 1, r.fee_rate_bps / 10000);
          assert.ok(Math.abs((r.fill_fraction ?? -1) - sim.fillFraction) < 1e-12);
          const recomputedPnl = computeTradePnl(
            sim.fillFraction,
            sim.costFill,
            r.outcome,
            r.side,
            0.5,
          );
          assert.ok(Math.abs((r.pnl_primary ?? 0) - (recomputedPnl ?? 0)) < 1e-12);
          expectedPrimarySum += r.pnl_primary ?? 0;
        }

        // Inject 1 NULL-L2 settled row + 1 dirty [[1.0, 10]] settled row inside the clean epoch
        store.upsertRound({
          roundId: 'r_legacy_nol2',
          marketId: 'm_legacy',
          symbol: 'BTCUSDT',
          startsAtMs: EPOCH_START_MS + 1000,
          endsAtMs: EPOCH_START_MS + 301_000,
          s0: 100_000,
          feeRateBps: 200,
          delayMs: 150,
          priceFeedProvider: 'CHAINLINK',
          utcDay: '2026-12-14',
        });
        for (const [sid, l2Json] of [
          ['legacy_null_l2', null],
          ['legacy_dirty_l2', '[[1.0, 10]]'],
        ] as const) {
          store.insertTradeSignal({
            signalId: sid,
            roundId: 'r_legacy_nol2',
            marketId: 'm_legacy',
            utcDay: '2026-12-14',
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
            t0Ms: EPOCH_START_MS + 150_000,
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
            pFinal: 0.55,
            netEdge: 0.04,
            deltaLogit: 0.2,
            syncLagMs: 50,
          });
          store.updateTradeFill({
            signalId: sid,
            fillAtMs: EPOCH_START_MS + 150_500,
            fillFraction: 1,
            filledShares: 1,
            vwapFill: 0.5,
            costFill: 0.51,
            costFillByLevel: 0.51,
            fillL2AsksJson: l2Json,
          });
        }
        store.resolveRound('r_legacy_nol2', 100_100, 'UP', EPOCH_START_MS + 302_000);

        const snap = readDashboardSnapshot({ dbPath, jsonlDir: join(dir, 'none') });
        const f1 = snap.fixedNotionalShadow;
        assert.equal(f1.eligibleCount, dbRows.length);
        assert.equal(f1.excludedNoL2, 2);
        // Same-sample primary baseline MUST equal exact sum of the eligible primary rows (excludes the 2 no-L2 rows!)
        assert.ok(Math.abs((f1.primaryBaseline.totalPnl ?? 0) - expectedPrimarySum) < 1e-12);
        assert.ok(
          Math.abs((f1.primaryBaseline.evPerTrigger ?? 0) - expectedPrimarySum / dbRows.length) <
            1e-12,
        );
        // Gas version strictly equals totalPnl - filledCount * 0.01
        assert.ok(
          Math.abs(
            (f1.totalPnlAfterGas ?? 0) - ((f1.totalPnl ?? 0) - f1.filledCount * 0.01),
          ) < 1e-12,
        );
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
