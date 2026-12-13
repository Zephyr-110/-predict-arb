import { runDailyWalkForwardFreeze } from '../analytics/walkForward.ts';
import { STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { normalizeYesOrderbook, type OrderLevel } from '../math/orderbook.ts';
import { clip, createRng, normalCdf } from '../math/stats.ts';
import { StrategyStore, toUtcDay } from '../storage/store.ts';
import { PaperTradingEngine } from './paperRunner.ts';

export interface SyntheticSimOptions {
  days: number;
  roundsPerDay: number;
  seed?: number;
  /** How sluggish/noisy the synthetic market maker is relative to true spot (higher => model has genuine edge) */
  marketLagSec?: number;
  /** Noise added to market maker fair value in logit units */
  marketLogitNoise?: number;
  /** Flat outcome probability injected artificially to exercise Beta(0.5, 99.5) */
  syntheticFlatProb?: number;
  /** Simulated sync lag in ms */
  syncLagMs?: number;
}

/**
 * Deterministic multi-day synthetic replay harness exercising:
 * - 60-minute live 1s spot cold start
 * - Basis EWMA + oracle prints + occasional perp-spot breaker spikes
 * - 5-minute rounds with realistic Predict.fun Yes-axis L2 books & 500ms/800ms book drift
 * - Daily UTC walk-forward parameter freeze
 * - Unconditional {240, 180, 120, 60, 30}s calibration snapshots
 * - All shadow tracks, excluded shadow records, and 5s/15s markouts
 */
export function runSyntheticSimulation(
  store: StrategyStore,
  options: SyntheticSimOptions,
): { totalRounds: number; daysSimulated: number } {
  const rng = createRng(options.seed ?? 20261213);
  const marketLagSec = options.marketLagSec ?? 4;
  const marketLogitNoise = options.marketLogitNoise ?? 0.22;
  const syntheticFlatProb = options.syntheticFlatProb ?? 0.004;
  const syncLagMs = options.syncLagMs ?? 120;

  const startEpochMs = Date.UTC(2026, 11, 14, 0, 0, 0); // 2026-12-14T00:00:00Z
  store.recordRun(`sim_${Date.now()}`, 'BTCUSDT', 'SIM', startEpochMs);

  const engine = new PaperTradingEngine(store, {
    hooks: {
      onUtcDayRollover(newUtcDay, nowMs) {
        const res = runDailyWalkForwardFreeze(store, newUtcDay, nowMs);
        return {
          fusion: res.fusion,
          syncGateMs: res.record.syncGateMs,
          momentumFirewallEnabled: res.record.momentumFirewallEnabled,
        };
      },
    },
  });

  // Base BTC price & per-second volatility (~0.0012 per minute => 0.0012 / sqrt(60) per sec)
  let spotPrice = 95_000;
  let oracleBasis = 0.00005; // +0.5 bps
  let nowMs = startEpochMs - 3660 * 1000; // Start 61 minutes early for full 60m cold start

  // 1. Cold-start warmup: 61 minutes of live 1s spot ticks (NO kline seeding)
  const trueSigmaPerMin = 0.0012;
  const sigmaPerSec = trueSigmaPerMin / Math.sqrt(60);
  const spotHistory: number[] = [];

  for (let sec = 0; sec < 3660; sec++) {
    nowMs += 1000;
    spotPrice *= Math.exp(sigmaPerSec * rng.nextGaussian());
    spotHistory.push(spotPrice);
    if (spotHistory.length > 30) spotHistory.shift();

    engine.onSpotTick({ price: spotPrice, tsMs: nowMs, bid: spotPrice - 0.5, ask: spotPrice + 0.5 }, nowMs);
    engine.onPerpPrice(spotPrice * (1 + 0.0001 * rng.nextGaussian()));

    if (sec % 15 === 0) {
      oracleBasis = 0.9 * oracleBasis + 0.00003 * rng.nextGaussian();
      engine.onOraclePrint(spotPrice * Math.exp(oracleBasis), nowMs);
    }
  }

  let totalRounds = 0;
  let lastFrozenDay = toUtcDay(startEpochMs);
  runDailyWalkForwardFreeze(store, lastFrozenDay, startEpochMs);

  const makeL2Book = (marketId: string, fairUp: number, tsMs: number, wideSpread = false) => {
    const halfSpread = wideSpread ? 0.025 : 0.0075;
    const bestBid = clip(Math.round((fairUp - halfSpread) * 1000) / 1000, 0.02, 0.96);
    const bestAsk = clip(Math.round((fairUp + halfSpread) * 1000) / 1000, bestBid + 0.005, 0.98);
    const asks: OrderLevel[] = [
      [bestAsk, 150],
      [Math.min(0.99, bestAsk + 0.01), 300],
      [Math.min(0.99, bestAsk + 0.02), 500],
    ];
    const bids: OrderLevel[] = [
      [bestBid, 150],
      [Math.max(0.01, bestBid - 0.01), 300],
      [Math.max(0.01, bestBid - 0.02), 500],
    ];
    return normalizeYesOrderbook({
      marketId,
      version: Math.floor(tsMs / 100),
      updateTimestampMs: Math.max(0, tsMs - syncLagMs),
      localRecvMs: tsMs,
      asks,
      bids,
    });
  };

  for (let day = 0; day < options.days; day++) {
    const dayStartMs = startEpochMs + day * 86_400_000;
    const utcDay = toUtcDay(dayStartMs);
    if (utcDay > lastFrozenDay) {
      const res = runDailyWalkForwardFreeze(store, utcDay, dayStartMs);
      engine.setFrozenParams({
        fusion: res.fusion,
        syncGateMs: res.record.syncGateMs,
        momentumFirewallEnabled: res.record.momentumFirewallEnabled,
      });
      lastFrozenDay = utcDay;
    }

    for (let rIdx = 0; rIdx < options.roundsPerDay; rIdx++) {
      const roundStartMs = dayStartMs + rIdx * 300_000;
      const roundEndMs = roundStartMs + 300_000;
      const roundId = `sim_${utcDay}_r${String(rIdx).padStart(3, '0')}`;
      const marketId = `m_${roundId}`;
      const s0 = spotPrice * Math.exp(oracleBasis);

      engine.setActiveRound({
        roundId,
        marketId,
        symbol: 'BTCUSDT',
        startsAtMs: roundStartMs,
        endsAtMs: roundEndMs,
        s0,
        feeRateBps: 200,
        delayMs: 0,
        priceFeedProvider: 'CHAINLINK',
        tradingOpen: true,
      });

      // Occasional per-round mispricing bias to simulate stale/noisy market quotes
      const roundMMBias = marketLogitNoise * rng.nextGaussian();

      // Simulate 300 seconds of the round with sub-second (500ms/800ms) book updates
      for (let sec = 1; sec <= 300; sec++) {
        const tsMs = roundStartMs + sec * 1000;
        const remainingSec = 300 - sec;

        // Regime volatility variation
        const localVolMult = 0.8 + 0.4 * Math.sin((day * 24 + rIdx) * 0.25);
        spotPrice *= Math.exp(sigmaPerSec * localVolMult * rng.nextGaussian());
        spotHistory.push(spotPrice);
        if (spotHistory.length > 30) spotHistory.shift();

        engine.onSpotTick(
          { price: spotPrice, tsMs, bid: spotPrice - 0.5, ask: spotPrice + 0.5 },
          tsMs,
        );

        // Occasional perp-spot dislocation (> 10bps) in ~3% of rounds to exercise exclusion shadow
        const perpDislocation =
          rIdx % 31 === 5 && sec >= 110 && sec <= 150 ? 0.0014 : 0.0001 * rng.nextGaussian();
        engine.onPerpPrice(spotPrice * Math.exp(perpDislocation));

        if (sec % 15 === 0) {
          oracleBasis = 0.92 * oracleBasis + 0.00002 * rng.nextGaussian();
          engine.onOraclePrint(spotPrice * Math.exp(oracleBasis), tsMs);
        }

        // Market maker prices off lagged spot + noise
        const laggedIdx = Math.max(0, spotHistory.length - 1 - marketLagSec);
        const mmSpot = spotHistory[laggedIdx] ?? spotPrice;
        const tauMin = Math.max(remainingSec, 1) / 60;
        const mmZ = Math.log((mmSpot * Math.exp(oracleBasis)) / s0) / (trueSigmaPerMin * Math.sqrt(tauMin));
        const mmLogit = Math.log(clip(normalCdf(mmZ), 0.02, 0.98) / (1 - clip(normalCdf(mmZ), 0.02, 0.98))) + roundMMBias * 0.55;
        const fairUpAtT0 = clip(1 / (1 + Math.exp(-mmLogit)), 0.03, 0.97);

        // Push book at tsMs
        const wideSpread = rIdx % 23 === 7 && sec === 120;
        engine.onOrderbook(makeL2Book(marketId, fairUpAtT0, tsMs, wideSpread));
        engine.onTick(tsMs);

        // Simulate realistic intra-second L2 updates at +500ms & +800ms (MM partially catches up to spot!)
        if (remainingSec >= 10) {
          const trueZ = Math.log((spotPrice * Math.exp(oracleBasis)) / s0) / (trueSigmaPerMin * Math.sqrt(tauMin));
          const trueUp = clip(normalCdf(trueZ), 0.03, 0.97);

          // At +500ms MM catches up 25% of lag
          const fairUp500 = clip(0.75 * fairUpAtT0 + 0.25 * trueUp, 0.03, 0.97);
          engine.onOrderbook(makeL2Book(marketId, fairUp500, tsMs + 500, false));
          engine.processPendingExecutions(tsMs + 500);

          // At +800ms MM catches up 55% of lag
          const fairUp800 = clip(0.45 * fairUpAtT0 + 0.55 * trueUp, 0.03, 0.97);
          engine.onOrderbook(makeL2Book(marketId, fairUp800, tsMs + 800, false));
          engine.processPendingExecutions(tsMs + 800);
        }
      }

      // Resolve round (inject occasional exact flat tie at syntheticFlatProb)
      const endPrice = rng.next() < syntheticFlatProb ? s0 : spotPrice * Math.exp(oracleBasis);
      engine.resolveRound(roundId, endPrice, s0, roundEndMs + 1000);
      totalRounds++;
    }

    // Bridge gap between last round of day and next day so spot stays continuous without cold-start reset
    const lastRoundEndMs = dayStartMs + options.roundsPerDay * 300_000;
    const nextDayStartMs = startEpochMs + (day + 1) * 86_400_000;
    if (day < options.days - 1 && nextDayStartMs > lastRoundEndMs) {
      // Jump cleanly and warm 1m buffer without needing 86k idle seconds:
      // Keep rounds contiguous or run 60m bridge ticks before next day
      const bridgeStart = nextDayStartMs - 60 * 1000;
      for (let s = 1; s <= 60; s++) {
        const ts = bridgeStart + s * 1000;
        spotPrice *= Math.exp(sigmaPerSec * rng.nextGaussian());
        engine.onSpotTick({ price: spotPrice, tsMs: ts, bid: spotPrice - 0.5, ask: spotPrice + 0.5 }, ts);
      }
    }
  }

  return { totalRounds, daysSimulated: options.days };
}

export const DEFAULT_SIM_SPEC_VERSION = STRATEGY_SPEC_V2_1.version;
