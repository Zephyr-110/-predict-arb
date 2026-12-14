import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { evaluateDecisionGates } from '../src/analytics/decisionGates.ts';
import {
  computeSlippageLimits,
  evaluateSlippageShadow,
  invertFeeInclusiveCostToMaxAsk,
  replaySlippageIocQ1,
  SLIPPAGE_SHADOW_ABS_PRICE_CAP,
  type SlippageShadowInputSignal,
} from '../src/analytics/slippageShadow.ts';
import { EPOCH_START_MS } from '../src/config/epoch.ts';
import { parseL2AsksJson, readDashboardSnapshot } from '../src/dashboard/reader.ts';
import { PaperTradingEngine, type ActiveRoundContext } from '../src/engine/paperRunner.ts';
import {
  pollUnsettledRounds,
  recoverUnsettledRounds,
  UNSETTLED_ROUND_MAX_AGE_MS,
} from '../src/engine/settlementRecovery.ts';
import { computeTakerFeePerShare, normalizeYesOrderbook } from '../src/math/orderbook.ts';
import { createPriorFusionParams } from '../src/math/probability.ts';
import { StrategyStore } from '../src/storage/store.ts';

describe('Offline Slippage Shadow & Fill Spot Price Regression Suite', () => {
  it('Fee inversion is exact on both sides of 0.5 and fee-inclusive cost never exceeds cap (incl. multi-level cross-0.5)', () => {
    const feeRate = 0.02;
    const targets = [0.2, 0.35, 0.44, 0.51, 0.62, 0.74, 0.82];
    for (const cMax of targets) {
      const pMax = invertFeeInclusiveCostToMaxAsk(cMax, feeRate, SLIPPAGE_SHADOW_ABS_PRICE_CAP);
      assert.ok(pMax > 0 && pMax <= SLIPPAGE_SHADOW_ABS_PRICE_CAP);
      const actualCost = pMax + computeTakerFeePerShare(pMax, feeRate);
      assert.ok(
        Math.abs(actualCost - cMax) < 1e-12,
        `cMax=${cMax}: expected cost=${cMax}, got=${actualCost}`,
      );
      assert.ok(actualCost <= cMax + 1e-12);
    }

    // Explicit check on both sides of kink (0.5 -> cost 0.51)
    const belowHalf = invertFeeInclusiveCostToMaxAsk(0.44, feeRate);
    assert.ok(belowHalf < 0.5);
    assert.ok(Math.abs(belowHalf - 0.44 / 1.02) < 1e-12);

    const atKink = invertFeeInclusiveCostToMaxAsk(0.51, feeRate);
    assert.ok(Math.abs(atKink - 0.5) < 1e-12);

    const aboveHalf = invertFeeInclusiveCostToMaxAsk(0.74, feeRate);
    assert.ok(aboveHalf > 0.5);
    assert.ok(Math.abs(aboveHalf - (0.74 - 0.02) / 0.98) < 1e-12);

    // Multi-level fill crossing 0.5 uses per-level fee and stays strictly <= maxTotalCost
    const maxCost = 0.54;
    const pLimit = invertFeeInclusiveCostToMaxAsk(maxCost, feeRate);
    const replay = replaySlippageIocQ1(
      [
        [0.48, 0.5],
        [0.52, 0.5],
        [0.56, 10], // exceeds pLimit (~0.5306), must NOT fill
      ],
      pLimit,
      feeRate,
    );
    assert.equal(replay.filledShares, 1);
    assert.ok(Math.abs((replay.vwapFill ?? 0) - 0.5) < 1e-12);
    // Per-level fee: 0.5*(0.02*0.48) + 0.5*(0.02*0.48) = 0.0096 => costFill = 0.5096 (NOT VWAP fee 0.5100!)
    assert.ok(Math.abs((replay.costFill ?? 0) - 0.5096) < 1e-12);
    assert.ok((replay.costFill ?? 1) <= maxCost + 1e-12);
  });

  it('Absolute 0.85 bare price cap is strictly enforced even when p_final is very high', () => {
    const limits = computeSlippageLimits({ t0Ask: 0.84, pFinal: 0.95, feeRate: 0.02 });
    assert.equal(limits.B_KEEP_1PCT, 0.85);
    assert.equal(limits.C_MILD_1C, 0.85);
    assert.equal(limits.D_KEEP_15PCT, 0.85);

    // 0.85 fills, 0.86 is strictly blocked even though cost(0.86)=0.8628 < 0.94
    const fill85 = replaySlippageIocQ1([[0.85, 10]], limits.B_KEEP_1PCT, 0.02);
    assert.equal(fill85.fillFraction, 1);
    const block86 = replaySlippageIocQ1([[0.86, 10]], limits.B_KEEP_1PCT, 0.02);
    assert.equal(block86.fillFraction, 0);
  });

  it('Group C allows 0.68 -> 0.69 and blocks 0.72 -> 0.77, while Group D stays monotonic <= Group B', () => {
    // Case 1: t0_ask=0.68 -> L2 at fill moved to 0.69
    const limits1 = computeSlippageLimits({ t0Ask: 0.68, pFinal: 0.73, feeRate: 0.02 });
    assert.ok(limits1.D_KEEP_15PCT <= limits1.B_KEEP_1PCT);
    assert.ok(Math.abs(limits1.C_MILD_1C - 0.69) < 1e-9);
    const resA1 = replaySlippageIocQ1([[0.69, 25]], limits1.A_BASELINE, 0.02);
    const resC1 = replaySlippageIocQ1([[0.69, 25]], limits1.C_MILD_1C, 0.02);
    assert.equal(resA1.fillFraction, 0);
    assert.equal(resC1.fillFraction, 1);
    assert.equal(resC1.vwapFill, 0.69);

    // Case 2: t0_ask=0.72, high p_final=0.82 -> L2 at fill jumped to 0.77
    // Group B allows (~0.8061), but Group C caps at 0.72 + 0.01 = 0.73 and BLOCKS 0.77
    const limits2 = computeSlippageLimits({ t0Ask: 0.72, pFinal: 0.82, feeRate: 0.02 });
    assert.ok(limits2.B_KEEP_1PCT > 0.77);
    assert.ok(Math.abs(limits2.C_MILD_1C - 0.73) < 1e-9);
    assert.ok(limits2.D_KEEP_15PCT <= limits2.B_KEEP_1PCT);
    const resB2 = replaySlippageIocQ1([[0.77, 25]], limits2.B_KEEP_1PCT, 0.02);
    const resC2 = replaySlippageIocQ1([[0.77, 25]], limits2.C_MILD_1C, 0.02);
    assert.equal(resB2.fillFraction, 1);
    assert.equal(resC2.fillFraction, 0);
  });

  it('Excludes missing-L2 legacy rows cleanly with exact excludedNoL2 count and ignores non-primary tracks', () => {
    const signals: SlippageShadowInputSignal[] = [
      {
        signalId: 'legacy_no_l2_1',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.68,
        pFinal: 0.73,
        feeRate: 0.02,
        asksAtFill: null,
        markout5sMid: 0.72,
        markout15sMid: 0.73,
        resolved: true,
        outcome: 'UP',
      },
      {
        signalId: 'legacy_no_l2_2',
        track: 'PRIMARY_500MS',
        side: 'DOWN',
        t0Ask: 0.4,
        pFinal: 0.45,
        feeRate: 0.02,
        asksAtFill: null,
        markout5sMid: 0.44,
        markout15sMid: 0.45,
        resolved: true,
        outcome: 'DOWN',
      },
      {
        signalId: 'non_primary_ignored',
        track: 'SHADOW_LAT_0MS',
        side: 'UP',
        t0Ask: 0.5,
        pFinal: 0.55,
        feeRate: 0.02,
        asksAtFill: [[0.5, 10]],
        markout5sMid: 0.55,
        markout15sMid: 0.55,
        resolved: true,
        outcome: 'UP',
      },
      {
        signalId: 'valid_l2',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.68,
        pFinal: 0.73,
        feeRate: 0.02,
        asksAtFill: [[0.69, 20]],
        markout5sMid: 0.72,
        markout15sMid: 0.74,
        resolved: true,
        outcome: 'UP',
      },
    ];

    const report = evaluateSlippageShadow(signals, 0.5);
    assert.equal(report.totalPrimaryTriggers, 3);
    assert.equal(report.excludedNoL2, 2);
    assert.equal(report.eligibleTriggerCount, 1);
    assert.equal(report.resolvedTriggerCount, 1);
    assert.equal(report.groups[0]!.triggerCount, 1);
    assert.equal(report.groups[0]!.filledCount, 0); // Group A missed 0.69
    assert.equal(report.groups[2]!.filledCount, 1); // Group C filled 0.69
  });

  it('Incremental subset, partial fills, flat 0.5 payout, unsettled exclusion, and per-trigger EV denominator are exact', () => {
    const feeRate = 0.02;
    const signals: SlippageShadowInputSignal[] = [
      // #1 Settled WIN: A fills 1.0 @ 0.60, B/C/D also fill 1.0 @ 0.60 (NOT incremental)
      {
        signalId: 't1',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.6,
        pFinal: 0.65,
        feeRate,
        asksAtFill: [[0.6, 10]],
        markout5sMid: 0.62,
        markout15sMid: 0.63,
        resolved: true,
        outcome: 'UP',
      },
      // #2 Settled WIN: t0=0.68, p_final=0.71 => C_max(B)=0.70 (limitB=0.693878), limitC=0.69, C_max(D)=0.695 (limitD=0.688776)
      // L2 at fill = [[0.69, 10]] => A=0, B=1, C=1, D=0! Incremental for B & C!
      {
        signalId: 't2',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.68,
        pFinal: 0.71,
        feeRate,
        asksAtFill: [[0.69, 10]],
        markout5sMid: 0.74,
        markout15sMid: 0.76,
        resolved: true,
        outcome: 'UP',
      },
      // #3 Settled FLAT (Y = 0.5): t0=0.40, p_final=0.45 => A partially fills 0.4 @ 0.40;
      // B/C/D fill 1.0 (0.4 @ 0.40 + 0.6 @ 0.41) => Partial-fill incremental (+0.6 shares) for B, C, D!
      {
        signalId: 't3',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.4,
        pFinal: 0.45,
        feeRate,
        asksAtFill: [
          [0.4, 0.4],
          [0.41, 10],
        ],
        markout5sMid: 0.39,
        markout15sMid: 0.38,
        resolved: true,
        outcome: 'FLAT',
      },
      // #4 Settled LOSS: L2 jumped to 0.90 => A/B/C/D all unfilled (0 PnL, STILL counts in resolved denominator!)
      {
        signalId: 't4',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.6,
        pFinal: 0.65,
        feeRate,
        asksAtFill: [[0.9, 10]],
        markout5sMid: 0.55,
        markout15sMid: 0.5,
        resolved: true,
        outcome: 'DOWN',
      },
      // #5 UNSETTLED: L2 at 0.69 => A=0, B/C=1. Counted in triggerCount & incremental.orderCount,
      // MUST NOT enter resolvedTriggerCount, totalPnl, or evPerTrigger!
      {
        signalId: 't5_unsettled',
        track: 'PRIMARY_500MS',
        side: 'UP',
        t0Ask: 0.68,
        pFinal: 0.72,
        feeRate,
        asksAtFill: [[0.69, 10]],
        markout5sMid: null,
        markout15sMid: null,
        resolved: false,
        outcome: null,
      },
    ];

    const report = evaluateSlippageShadow(signals, 0.5);
    assert.equal(report.eligibleTriggerCount, 5);
    assert.equal(report.resolvedTriggerCount, 4);
    assert.equal(report.unsettledTriggerCount, 1);

    const gA = report.groups.find((g) => g.id === 'A_BASELINE')!;
    const gB = report.groups.find((g) => g.id === 'B_KEEP_1PCT')!;
    const gC = report.groups.find((g) => g.id === 'C_MILD_1C')!;
    const gD = report.groups.find((g) => g.id === 'D_KEEP_15PCT')!;

    // Exact costs:
    const cost060 = 0.6 + 0.02 * 0.4; // 0.608
    const cost069 = 0.69 + 0.02 * 0.31; // 0.6962
    const cost040 = 0.4 + 0.02 * 0.4; // 0.408
    const cost041 = 0.41 + 0.02 * 0.41; // 0.4182
    const costPartialMix = 0.4 * cost040 + 0.6 * cost041; // 0.41412

    // Baseline A: filled #1 (1.0) and #3 (0.4) => totalFilledShares = 1.4 over 5 triggers
    assert.equal(gA.triggerCount, 5);
    assert.equal(gA.filledCount, 2);
    assert.equal(gA.partialFillCount, 1);
    assert.ok(Math.abs((gA.fillRate ?? 0) - 1.4 / 5) < 1e-12);
    const pnlA1 = 1 * (1 - cost060);
    const pnlA3 = 0.4 * (0.5 - cost040);
    const expectedPnlA = pnlA1 + pnlA3; // #2 and #4 unfilled -> 0, #5 unsettled excluded
    assert.ok(Math.abs((gA.totalPnl ?? 0) - expectedPnlA) < 1e-12);
    // Per-trigger EV denominator MUST be 4 (all settled triggers, NOT 2 filled, NOT 5 incl unsettled!)
    assert.ok(Math.abs((gA.evPerTrigger ?? 0) - expectedPnlA / 4) < 1e-12);

    // Group C (same fills as B here): #1 (1.0), #2 (1.0), #3 (1.0), #5 (1.0 unsettled) => 4/5 = 0.8
    assert.ok(Math.abs((gC.fillRate ?? 0) - 4 / 5) < 1e-12);
    const pnlC2 = 1 * (1 - cost069);
    const pnlC3 = 1 * (0.5 - costPartialMix);
    const expectedPnlC = pnlA1 + pnlC2 + pnlC3;
    assert.ok(Math.abs((gC.totalPnl ?? 0) - expectedPnlC) < 1e-12);
    assert.ok(Math.abs((gC.evPerTrigger ?? 0) - expectedPnlC / 4) < 1e-12);

    // Incremental subset for C: #2 (+1.0 settled), #3 (+0.6 settled), #5 (+1.0 unsettled)
    assert.equal(gC.incremental.orderCount, 3);
    assert.equal(gC.incremental.resolvedOrderCount, 2);
    assert.ok(Math.abs(gC.incremental.extraShares - 2.6) < 1e-12);
    const expectedIncPnlC = pnlC2 + (pnlC3 - pnlA3); // exact 0.6 * (0.5 - cost041) on #3!
    assert.ok(Math.abs(pnlC3 - pnlA3 - 0.6 * (0.5 - cost041)) < 1e-12);
    assert.ok(Math.abs((gC.incremental.totalPnl ?? 0) - expectedIncPnlC) < 1e-12);
    // Incremental per-trigger EV MUST equal evPerTrigger(C) - evPerTrigger(A) with denominator 4!
    assert.ok(Math.abs((gC.incremental.evPerTrigger ?? 0) - expectedIncPnlC / 4) < 1e-12);
    assert.ok(
      Math.abs((gC.evPerTrigger ?? 0) - (gA.evPerTrigger ?? 0) - (gC.incremental.evPerTrigger ?? 0)) <
        1e-12,
    );
    // Incremental 5s & 15s markouts: incremental-share-weighted mean of (markoutMid - marginalCost)
    // #2: extraShares = 1.0, marginalCost = cost069; #3: extraShares = 0.6, marginalCost = cost041 (NOT blended costPartialMix!)
    const expM5 = (1.0 * (0.74 - cost069) + 0.6 * (0.39 - cost041)) / (1.0 + 0.6);
    const expM15 = (1.0 * (0.76 - cost069) + 0.6 * (0.38 - cost041)) / (1.0 + 0.6);
    assert.equal(gC.incremental.markout5sCount, 2);
    assert.equal(gC.incremental.markout15sCount, 2);
    assert.ok(Math.abs((gC.incremental.markout5s ?? 0) - expM5) < 1e-12);
    assert.ok(Math.abs((gC.incremental.markout15s ?? 0) - expM15) < 1e-12);

    // Group D: #2 blocked (limitD=0.6887 < 0.69), #3 incremental (+0.6), #5 filled (limitD=0.6989 > 0.69)
    assert.equal(gD.incremental.orderCount, 2);
    assert.equal(gD.incremental.resolvedOrderCount, 1);
    assert.ok(Math.abs((gD.incremental.totalPnl ?? 0) - 0.6 * (0.5 - cost041)) < 1e-12);
    assert.ok((gB.fillRate ?? 0) >= (gD.fillRate ?? 0));
  });

  it('Primary track execution & kill switches stay unchanged; fill_spot_price captures t0+500ms spot and writes NULL when absent (never trigger price)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slip-primary-inv-'));
    const dbPath = join(dir, 'paper.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      const engine = new PaperTradingEngine(store);
      const tStart = Date.UTC(2026, 11, 14, 9, 0, 0);
      // Warm up 60+ minutes of spot bars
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

      // Round 1: Fresh spot tick arrives at t0 + 480ms (and another future tick at t0 + 700ms)
      engine.setActiveRound({
        roundId: 'r_spot_present',
        marketId: 'm_1',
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
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_1',
          version: 1,
          updateTimestampMs: t0 - 10,
          localRecvMs: t0,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t0);

      // Fresh spot tick at t0 + 480ms and future tick at t0 + 700ms
      engine.onSpotTick(
        { price: 100_029, tsMs: t0 + 480, bid: 100_028.5, ask: 100_029.5 },
        t0 + 480,
      );
      engine.onSpotTick(
        { price: 100_099, tsMs: t0 + 700, bid: 100_098.5, ask: 100_099.5 },
        t0 + 700,
      );

      // Orderbook at t0 + 500ms lifted +0.01 (0.505 -> 0.515)
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_1',
          version: 2,
          updateTimestampMs: t0 + 490,
          localRecvMs: t0 + 500,
          asks: [
            [0.515, 100],
            [0.525, 100],
          ],
          bids: [[0.505, 100]],
        }),
      );
      // Processed on next 1s tick (t0 + 1000ms) just like live paper mode
      engine.processPendingExecutions(t0 + 1000);
      engine.resolveRound('r_spot_present', 100_050, 100_000, tStart + 301_000, tStart + 300_000);

      // Round 2: NO spot tick arrives in (t0_2, t0_2 + 500] => fill_spot_price MUST be NULL!
      const tStart2 = tStart + 300_000;
      for (let s = 151; s <= 450; s++) {
        const px = s === 450 ? 100_068 : 100_050 + (s % 2 === 0 ? 5 : -5);
        engine.onSpotTick(
          { price: px, tsMs: tStart + s * 1000, bid: px - 0.5, ask: px + 0.5 },
          tStart + s * 1000,
        );
      }
      engine.setActiveRound({
        roundId: 'r_spot_absent',
        marketId: 'm_2',
        symbol: 'BTCUSDT',
        startsAtMs: tStart2,
        endsAtMs: tStart2 + 300_000,
        s0: 100_050,
        feeRateBps: 200,
        delayMs: 150,
        priceFeedProvider: 'CHAINLINK',
        tradingOpen: true,
      });

      const t0_2 = tStart + 450_000;
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_2',
          version: 1,
          updateTimestampMs: t0_2 - 10,
          localRecvMs: t0_2,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t0_2);

      // No spot tick in (t0_2, t0_2 + 500]; only orderbook at t0_2 + 500ms at original 0.505
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_2',
          version: 2,
          updateTimestampMs: t0_2 + 490,
          localRecvMs: t0_2 + 500,
          asks: [[0.505, 100]],
          bids: [[0.495, 100]],
        }),
      );
      engine.processPendingExecutions(t0_2 + 500);
      engine.resolveRound('r_spot_absent', 100_090, 100_050, tStart2 + 301_000, tStart2 + 300_000);

      const rows = store.db
        .prepare(
          `SELECT round_id, t0_ask, fill_fraction, fill_spot_price, fill_l2_asks_json
           FROM trade_signals
           WHERE track = 'PRIMARY_500MS'
           ORDER BY t0_ms ASC`,
        )
        .all() as Array<{
        round_id: string;
        t0_ask: number;
        fill_fraction: number | null;
        fill_spot_price: number | null;
        fill_l2_asks_json: string | null;
      }>;

      assert.equal(rows.length, 2);
      // Round 1: Primary strictly unfilled because ask lifted 0.505 -> 0.515 (limit=t0_ask unchanged!)
      assert.equal(rows[0]!.round_id, 'r_spot_present');
      assert.equal(rows[0]!.fill_fraction, 0);
      // Captured exact t0+480ms spot (100_029), NOT trigger 100_022 and NOT future 100_099!
      assert.equal(rows[0]!.fill_spot_price, 100_029);
      assert.ok(rows[0]!.fill_l2_asks_json !== null);

      // Round 2: Primary filled at t0_ask=0.505; fill_spot_price is STRICTLY NULL (never trigger price 100_072!)
      assert.equal(rows[1]!.round_id, 'r_spot_absent');
      assert.equal(rows[1]!.fill_fraction, 1);
      assert.equal(rows[1]!.fill_spot_price, null);

      // Offline dashboard reader recomputes slippage shadow: Group A fills 1/2, Group C fills 2/2 (catches 0.515!)
      const snap = readDashboardSnapshot({ dbPath, jsonlDir: join(dir, 'none') });
      assert.equal(snap.slippageShadow.eligibleTriggerCount, 2);
      assert.equal(snap.slippageShadow.excludedNoL2, 0);
      const grpA = snap.slippageShadow.groups.find((g) => g.id === 'A_BASELINE')!;
      const grpC = snap.slippageShadow.groups.find((g) => g.id === 'C_MILD_1C')!;
      assert.equal(grpA.filledCount, 1);
      assert.equal(grpC.filledCount, 2);
      assert.equal(grpC.incremental.orderCount, 1);
      assert.ok((grpC.incremental.totalPnl ?? 0) > 0);

      // Decision gates remain intact and unaffected by slippage shadow
      const gateReport = evaluateDecisionGates(store, { bootstrapReplicates: 200 });
      assert.equal(gateReport.killSwitches.length, 6);
      assert.equal(gateReport.verdict, 'CONTINUE_PAPER');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Idempotent ALTER TABLE migration adds fill_spot_price and read-only reader tolerates legacy DB without fill_spot_price / fill_l2_asks_json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slip-legacy-mig-'));
    const dbPath = join(dir, 'legacy.sqlite');
    try {
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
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
        INSERT INTO trade_signals VALUES (
          'old_1','r1','m1','2026-12-14','PRIMARY_500MS',1,0,'[]',0,0,0,0,0.02,500,${EPOCH_START_MS + 150000},150,'UP',1,
          0.67,0.68,0.675,0.675,0.01,100,0.68,0.6864,0.73,0.0436,0.2,50,${EPOCH_START_MS + 150500},0.0,0.0,NULL,NULL,NULL,
          0.72,0.0,0.0,0.73,0.0,0.0,'UP',0.0,0.0,0.0,1
        );
      `);
      raw.close();

      // 1) Read-only dashboard reads pre-migration DB cleanly and counts excludedNoL2 = 1 (never fakes L2!)
      const preSnap = readDashboardSnapshot({ dbPath, jsonlDir: join(dir, 'none') });
      assert.equal(preSnap.dbReadable, true);
      assert.equal(preSnap.slippageShadow.totalPrimaryTriggers, 1);
      assert.equal(preSnap.slippageShadow.excludedNoL2, 1);
      assert.equal(preSnap.slippageShadow.eligibleTriggerCount, 0);
      assert.equal(preSnap.slippageShadow.groups[0]!.evPerTrigger, null);

      // 2) Opening via StrategyStore runs idempotent ALTER TABLE migration twice without error
      const store1 = new StrategyStore(dbPath);
      const cols = (
        store1.db.prepare(`PRAGMA table_info(trade_signals)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      assert.ok(cols.includes('fill_spot_price'));
      assert.ok(cols.includes('fill_l2_asks_json'));
      store1.close();

      const store2 = new StrategyStore(dbPath);
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Patch #1: Partial-fill baseline uses marginal incremental cost (not blended) and weights markout by incremental shares', () => {
    const feeRate = 0.02;
    // Order 1: Baseline A fills 0.4 @ 0.50 (cost = 0.51), Group C fills 1.0 (0.4 @ 0.50 + 0.6 @ 0.51 -> marginal cost = 0.5198, blended = 0.51588)
    // Mid at 5s = 0.517 -> blended would falsely look positive (+0.112¢), marginal is strictly negative (-0.28¢)!
    const cost051 = 0.51 + 0.02 * 0.49; // 0.5198
    const cost061 = 0.61 + 0.02 * 0.39; // 0.6178

    const singleReport = evaluateSlippageShadow(
      [
        {
          signalId: 'partial_only',
          track: 'PRIMARY_500MS',
          side: 'UP',
          t0Ask: 0.5,
          pFinal: 0.58,
          feeRate,
          asksAtFill: [
            [0.5, 0.4],
            [0.51, 5],
          ],
          markout5sMid: 0.517,
          markout15sMid: 0.515,
          resolved: true,
          outcome: 'UP',
        },
      ],
      0.5,
    );
    const singleC = singleReport.groups.find((g) => g.id === 'C_MILD_1C')!;
    assert.ok(Math.abs(singleC.incremental.extraShares - 0.6) < 1e-12);
    assert.ok((singleC.incremental.markout5s ?? 0) < 0, 'marginal markout must be negative, not blended positive');
    assert.ok(Math.abs((singleC.incremental.markout5s ?? 0) - (0.517 - cost051)) < 1e-12);
    assert.ok(Math.abs((singleC.incremental.markout15s ?? 0) - (0.515 - cost051)) < 1e-12);

    // Add Order 2 with extraShares = 0.2 (A filled 0.8 @ 0.60, C filled +0.2 @ 0.61, mid5s = 0.65 -> +3.22¢)
    // Verify weighting by extraShares (0.6 vs 0.2), NOT unweighted 50/50!
    const multiReport = evaluateSlippageShadow(
      [
        {
          signalId: 'partial_1',
          track: 'PRIMARY_500MS',
          side: 'UP',
          t0Ask: 0.5,
          pFinal: 0.58,
          feeRate,
          asksAtFill: [
            [0.5, 0.4],
            [0.51, 5],
          ],
          markout5sMid: 0.517,
          markout15sMid: 0.515,
          resolved: true,
          outcome: 'UP',
        },
        {
          signalId: 'partial_2',
          track: 'PRIMARY_500MS',
          side: 'UP',
          t0Ask: 0.6,
          pFinal: 0.68,
          feeRate,
          asksAtFill: [
            [0.6, 0.8],
            [0.61, 5],
          ],
          markout5sMid: 0.65,
          markout15sMid: 0.66,
          resolved: true,
          outcome: 'UP',
        },
      ],
      0.5,
    );
    const multiC = multiReport.groups.find((g) => g.id === 'C_MILD_1C')!;
    const expectedWeighted5s = (0.6 * (0.517 - cost051) + 0.2 * (0.65 - cost061)) / 0.8;
    const expectedWeighted15s = (0.6 * (0.515 - cost051) + 0.2 * (0.66 - cost061)) / 0.8;
    const unweighted5s = ((0.517 - cost051) + (0.65 - cost061)) / 2;
    assert.ok(Math.abs((multiC.incremental.markout5s ?? 0) - expectedWeighted5s) < 1e-12);
    assert.ok(Math.abs((multiC.incremental.markout15s ?? 0) - expectedWeighted15s) < 1e-12);
    assert.ok(Math.abs((multiC.incremental.markout5s ?? 0) - unweighted5s) > 0.005);
  });

  it('Patch #2: parseL2AsksJson rejects prices >= 1 (e.g. [[1.0, 10]]) as invalid book into excludedNoL2', () => {
    assert.equal(parseL2AsksJson('[[1.0, 10]]'), null);
    assert.equal(parseL2AsksJson('[[1.25, 10], [0, 5], [-0.1, 2]]'), null);
    assert.deepEqual(parseL2AsksJson('[[0.68, 5], [1.0, 10]]'), [[0.68, 5]]);
    assert.deepEqual(parseL2AsksJson('[]'), []);

    // End-to-end check through SQLite readDashboardSnapshot
    const dir = mkdtempSync(join(tmpdir(), 'slip-dirty-l2-'));
    const dbPath = join(dir, 'dirty.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      store.upsertRound({
        roundId: 'r_dirty',
        marketId: 'm_dirty',
        symbol: 'BTCUSDT',
        startsAtMs: EPOCH_START_MS + 1000,
        endsAtMs: EPOCH_START_MS + 301_000,
        s0: 100_000,
        feeRateBps: 200,
        delayMs: 150,
        priceFeedProvider: 'CHAINLINK',
        utcDay: '2026-12-14',
      });
      store.insertTradeSignal({
        signalId: 'sig_dirty_l2',
        roundId: 'r_dirty',
        marketId: 'm_dirty',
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
        t0Bid: 0.67,
        t0Ask: 0.68,
        t0Mid: 0.675,
        t0MStar: 0.675,
        t0Spread: 0.01,
        t0DepthUsd: 100,
        t0VwapAsk: 0.68,
        t0Cost0: 0.6864,
        pFinal: 0.73,
        netEdge: 0.0436,
        deltaLogit: 0.2,
        syncLagMs: 50,
      });
      store.updateTradeFill({
        signalId: 'sig_dirty_l2',
        fillAtMs: EPOCH_START_MS + 150_500,
        fillFraction: 0,
        filledShares: 0,
        vwapFill: null,
        costFill: null,
        costFillByLevel: null,
        fillL2AsksJson: '[[1.0, 10]]',
      });
      store.resolveRound('r_dirty', 100_100, 'UP', EPOCH_START_MS + 302_000);

      const snap = readDashboardSnapshot({ dbPath, jsonlDir: join(dir, 'none') });
      assert.equal(snap.slippageShadow.totalPrimaryTriggers, 1);
      assert.equal(snap.slippageShadow.eligibleTriggerCount, 0);
      assert.equal(snap.slippageShadow.excludedNoL2, 1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Patch #3 & #4: Store sets PRAGMA busy_timeout=5000; startup recovers unsettled rounds within 24h, skips settled, and marks >24h expired once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slip-recover-'));
    const dbPath = join(dir, 'recover.sqlite');
    const store = new StrategyStore(dbPath);
    try {
      // Patch #4: Verify PRAGMA busy_timeout = 5000
      const bt = store.db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
      assert.equal(bt.timeout, 5000);

      const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);

      // Round 1: Already settled -> must NOT be recovered or double-settled
      store.upsertRound({
        roundId: 'r_settled',
        marketId: 'm_settled',
        symbol: 'BTCUSDT',
        startsAtMs: nowMs - 600_000,
        endsAtMs: nowMs - 300_000,
        s0: 100_000,
        feeRateBps: 200,
        delayMs: 150,
        priceFeedProvider: 'CHAINLINK',
        utcDay: '2026-12-14',
      });
      store.resolveRound('r_settled', 100_050, 'UP', nowMs - 295_000);

      // Round 2: Unsettled, ended 5 minutes ago (< 24h) -> MUST recover & settle via poller
      store.upsertRound({
        roundId: 'r_recent_unsettled',
        marketId: 'm_recent',
        symbol: 'BTCUSDT',
        startsAtMs: nowMs - 600_000,
        endsAtMs: nowMs - 300_000,
        s0: 100_000,
        feeRateBps: 200,
        delayMs: 150,
        priceFeedProvider: 'CHAINLINK',
        utcDay: '2026-12-14',
      });

      // Round 3: Unsettled, ended 25 hours ago (> 24h) -> MUST mark expired, log, and skip
      store.upsertRound({
        roundId: 'r_too_old',
        marketId: 'm_old',
        symbol: 'BTCUSDT',
        startsAtMs: nowMs - UNSETTLED_ROUND_MAX_AGE_MS - 3_900_000,
        endsAtMs: nowMs - UNSETTLED_ROUND_MAX_AGE_MS - 3_600_000,
        s0: 99_000,
        feeRateBps: 200,
        delayMs: 150,
        priceFeedProvider: 'CHAINLINK',
        utcDay: '2026-12-13',
      });

      const logs: { info: string[]; warn: string[]; error: string[] } = {
        info: [],
        warn: [],
        error: [],
      };
      const logger = {
        info: (m: string) => logs.info.push(m),
        warn: (m: string) => logs.warn.push(m),
        error: (m: string) => logs.error.push(m),
      };

      const unresolved = new Map<string, ActiveRoundContext>();
      const rec1 = recoverUnsettledRounds({
        store,
        targetSymbol: 'BTCUSDT',
        nowMs,
        unresolvedRounds: unresolved,
        logger,
      });

      assert.deepEqual(rec1.recoveredRoundIds, ['r_recent_unsettled']);
      assert.deepEqual(rec1.expiredRoundIds, ['r_too_old']);
      assert.equal(unresolved.size, 1);
      assert.ok(unresolved.has('r_recent_unsettled'));
      assert.equal(logs.warn.length, 1);
      assert.ok(logs.warn[0]!.includes('r_too_old'));

      // Verify expired round has settlement_expired_at_ms set AND outcome remains NULL (no fake outcome!)
      const oldRow = store.db
        .prepare(`SELECT outcome, settlement_expired_at_ms FROM rounds WHERE round_id = 'r_too_old'`)
        .get() as { outcome: string | null; settlement_expired_at_ms: number | null };
      assert.equal(oldRow.outcome, null);
      assert.equal(oldRow.settlement_expired_at_ms, nowMs);

      // Simulate second restart: expired round MUST NOT be re-loaded or re-logged!
      const rec2 = recoverUnsettledRounds({
        store,
        targetSymbol: 'BTCUSDT',
        nowMs: nowMs + 60_000,
        unresolvedRounds: new Map(),
        logger,
      });
      assert.deepEqual(rec2.expiredRoundIds, []);
      assert.deepEqual(rec2.recoveredRoundIds, ['r_recent_unsettled']);
      assert.equal(logs.warn.length, 1);

      // Poll settlement for recovered round (and verify already-settled round cannot be double-settled)
      const resolvedCalls: string[] = [];
      const poll1 = await pollUnsettledRounds({
        store,
        unresolvedRounds: unresolved,
        nowMs,
        fetchMarket: async (marketId) => {
          assert.equal(marketId, 'm_recent');
          return { variantData: { endPrice: 100_120 } };
        },
        onResolved: (roundId, _r, endPrice, outcome, resolvedAtMs) => {
          resolvedCalls.push(roundId);
          store.resolveRound(roundId, endPrice, outcome, resolvedAtMs);
        },
        logger,
      });
      assert.deepEqual(poll1.settledRoundIds, ['r_recent_unsettled']);
      assert.deepEqual(resolvedCalls, ['r_recent_unsettled']);
      assert.equal(unresolved.size, 0);
      assert.equal(store.isRoundSettled('r_recent_unsettled'), true);

      // Even if a settled round were somehow re-queued, poller skips it without fetching or re-settling
      unresolved.set('r_settled', {
        roundId: 'r_settled',
        marketId: 'm_settled',
        symbol: 'BTCUSDT',
        startsAtMs: nowMs - 600_000,
        endsAtMs: nowMs - 300_000,
        s0: 100_000,
        feeRateBps: 200,
        delayMs: 150,
        priceFeedProvider: 'CHAINLINK',
        tradingOpen: false,
      });
      let fetchedCount = 0;
      const poll2 = await pollUnsettledRounds({
        store,
        unresolvedRounds: unresolved,
        nowMs,
        fetchMarket: async () => {
          fetchedCount++;
          return { variantData: { endPrice: 100_050 } };
        },
        onResolved: () => {
          resolvedCalls.push('SHOULD_NOT_HAPPEN');
        },
        logger,
      });
      assert.deepEqual(poll2.skippedSettledIds, ['r_settled']);
      assert.equal(fetchedCount, 0);
      assert.deepEqual(resolvedCalls, ['r_recent_unsettled']);
      assert.equal(unresolved.size, 0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
