import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateClusteredCalibration } from '../src/analytics/calibration.ts';
import { evaluateDecisionGates } from '../src/analytics/decisionGates.ts';
import { fitBayesianMarketFusion } from '../src/analytics/walkForward.ts';
import { MIN_ROUNDS_PER_VALID_DAY, MS_PER_DAY } from '../src/config/epoch.ts';
import { runSyntheticSimulation } from '../src/engine/syntheticSim.ts';
import { createRng, logistic, logit } from '../src/math/stats.ts';
import { StrategyStore, type ResolvedCalibrationRow } from '../src/storage/store.ts';

describe('Walk-Forward Calibration, Cluster Bootstrap & Decision Gates', () => {
  it('Bayesian MAP recovers true gamma > 0 when model has real signal, and collapses gamma -> 0 when market is efficient', () => {
    const rng = createRng(42);
    const makeDataset = (trueGamma: number, nRounds: number): ResolvedCalibrationRow[] => {
      const rows: ResolvedCalibrationRow[] = [];
      for (let r = 0; r < nRounds; r++) {
        const mU = 0.25 + 0.5 * rng.next();
        const delta = 0.6 * rng.nextGaussian();
        const pCont = logistic(logit(mU) + delta);
        const trueP = logistic(logit(mU) + trueGamma * delta);
        const yUp = rng.next() < trueP ? 1 : 0;
        const outcome = yUp === 1 ? 'UP' : 'DOWN';
        for (const tau of [240, 180, 120, 60, 30]) {
          rows.push({
            roundId: `r_${r}`,
            utcDay: '2026-12-14',
            targetTauSec: tau,
            flatTier: 'FAR',
            pContUp: pCont,
            mUStar: mU,
            qUp: logistic(logit(mU) + 0.3 * delta),
            pFinalUp: 0.995 * logistic(logit(mU) + 0.3 * delta),
            pFlatHat: 0.005,
            outcome,
            yUp,
            yUpFlat05: yUp,
          });
        }
      }
      return rows;
    };

    const goodFit = fitBayesianMarketFusion(makeDataset(0.75, 400));
    assert.ok(goodFit.converged);
    assert.ok(goodFit.gammaHatUnconstrained > 0.5, `expected gamma > 0.5, got ${goodFit.gammaHatUnconstrained}`);
    assert.ok(goodFit.gammaProbGt010 > 0.95);

    const nullFit = fitBayesianMarketFusion(makeDataset(0.0, 1200));
    assert.ok(nullFit.converged);
    assert.ok(
      nullFit.gammaHatUnconstrained < 0.12,
      `expected gamma near 0, got ${nullFit.gammaHatUnconstrained}`,
    );
    assert.ok(
      nullFit.gammaProbGt010 < 0.25,
      `expected low P(gamma>0.10) under null, got ${nullFit.gammaProbGt010}`,
    );
  });

  it('Clustered bootstrap detects negative deltaLogLoss when model beats market and positive when model is noisy', () => {
    const rng = createRng(99);
    const betterRows: ResolvedCalibrationRow[] = [];
    const worseRows: ResolvedCalibrationRow[] = [];

    for (let r = 0; r < 400; r++) {
      const trueP = 0.2 + 0.6 * rng.next();
      const y = rng.next() < trueP ? 1 : 0;
      const noisyMarket = logistic(logit(trueP) + 0.6 * rng.nextGaussian());
      const noisyModel = logistic(logit(trueP) + 0.8 * rng.nextGaussian());
      const outcome = y === 1 ? 'UP' : 'DOWN';

      for (const tau of [240, 180, 120, 60, 30]) {
        betterRows.push({
          roundId: `b_${r}`,
          utcDay: '2026-12-14',
          targetTauSec: tau,
          flatTier: 'FAR',
          pContUp: trueP,
          mUStar: noisyMarket,
          qUp: trueP,
          pFinalUp: trueP,
          pFlatHat: 0.005,
          outcome,
          yUp: y,
          yUpFlat05: y,
        });
        worseRows.push({
          roundId: `w_${r}`,
          utcDay: '2026-12-14',
          targetTauSec: tau,
          flatTier: 'FAR',
          pContUp: noisyModel,
          mUStar: trueP,
          qUp: noisyModel,
          pFinalUp: noisyModel,
          pFlatHat: 0.005,
          outcome,
          yUp: y,
          yUpFlat05: y,
        });
      }
    }

    const better = evaluateClusteredCalibration(betterRows, { replicates: 500, seed: 7 });
    assert.ok(better.deltaLogLoss.estimate < 0);
    assert.ok(better.deltaLogLoss.ciHigh < 0);

    const worse = evaluateClusteredCalibration(worseRows, { replicates: 500, seed: 7 });
    assert.ok(worse.deltaLogLoss.estimate > 0);
    assert.ok(worse.deltaLogLoss.ciLow > 0);
  });

  it('End-to-end 22-day synthetic simulation populates SQLite, runs walk-forward, and evaluates all gates', () => {
    const store = new StrategyStore(':memory:');
    try {
      const simStartMs = Date.UTC(2026, 11, 15, 0, 0, 0);
      const sim = runSyntheticSimulation(store, {
        days: 22,
        roundsPerDay: 20,
        seed: 20261213,
        startEpochMs: simStartMs,
      });
      assert.equal(sim.daysSimulated, 22);
      assert.equal(sim.totalRounds, 440);

      const report = evaluateDecisionGates(store, {
        bootstrapReplicates: 400,
        bootstrapSeed: 123,
        nowMs: simStartMs + 22 * MS_PER_DAY,
        minRoundsPerValidDay: 20,
      });
      assert.equal(report.elapsedDays, 22);
      assert.equal(report.calibration.roundCount, 440);
      assert.equal(report.calibration.snapshotCount, 440 * 5);
      assert.equal(report.killSwitches.length, 6);
      assert.equal(report.canaryPromotionGates.length, 6);
      assert.ok(report.primaryTriggerCount > 0);
      assert.ok(report.filledPrimaryCount > 0);
      assert.ok(report.exclusionCounterfactuals.length > 0);
      // With genuine market lag in synthetic simulation, gamma should be clearly positive
      assert.ok(report.gammaFit.gammaHatUnconstrained > 0.15);
    } finally {
      store.close();
    }
  });

  it('Kill switches trigger KILL on high sync P95 (>2s) and on 14-day low triggers (<30)', () => {
    const store = new StrategyStore(':memory:');
    try {
      // Seed 15 full valid days (>= MIN_ROUNDS_PER_VALID_DAY rounds/day) and syncLag = 2500ms, zero trades
      const baseStartMs = Date.UTC(2026, 11, 15, 0, 0, 0);
      for (let d = 0; d < 15; d++) {
        const dayStartMs = baseStartMs + d * MS_PER_DAY;
        const utcDay = new Date(dayStartMs).toISOString().slice(0, 10);
        for (let r = 0; r < MIN_ROUNDS_PER_VALID_DAY; r++) {
          const startsAtMs = dayStartMs + r * 300_000;
          const rid = `r_${d}_${r}`;
          store.upsertRound({
            roundId: rid,
            marketId: `m_${d}_${r}`,
            symbol: 'BTCUSDT',
            startsAtMs,
            endsAtMs: startsAtMs + 300_000,
            s0: 100_000,
            feeRateBps: 200,
            delayMs: 0,
            priceFeedProvider: 'CHAINLINK',
            utcDay,
          });
          store.resolveRound(rid, 100_050, 'UP', startsAtMs + 301_000);
        }
        for (let k = 0; k < 10; k++) {
          store.recordSyncTelemetry({
            tsMs: dayStartMs + k * 1000,
            utcDay,
            roundId: `r_${d}_0`,
            binanceTickAgeMs: 100,
            predictBookAgeMs: 2500,
            crossFeedSkewMs: 2500,
            syncLagMs: 2500,
          });
        }
      }

      const report = evaluateDecisionGates(store, {
        bootstrapReplicates: 200,
        nowMs: baseStartMs + 15 * MS_PER_DAY,
      });
      assert.equal(report.verdict, 'KILL');
      const k5 = report.killSwitches.find((k) => k.id === 'K5_LOW_TRIGGERS');
      const k6 = report.killSwitches.find((k) => k.id === 'K6_SYNC_P95');
      assert.equal(k5?.triggeredOrPassed, true);
      assert.equal(k6?.triggeredOrPassed, true);
    } finally {
      store.close();
    }
  });
});
