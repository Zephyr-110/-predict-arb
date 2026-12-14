import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import v8 from 'node:v8';
import { runDailyWalkForwardFreeze } from '../../src/analytics/walkForward.ts';
import { readDashboardSnapshot } from '../../src/dashboard/reader.ts';
import { createNonReentrantRunner } from '../../src/engine/paperGuards.ts';
import { PaperTradingEngine } from '../../src/engine/paperRunner.ts';
import { BinanceDualFeed, type WsLike } from '../../src/feeds/binanceWs.ts';
import { PredictRoundBoundaryOracleFeed } from '../../src/feeds/oracleFeed.ts';
import { PredictRestClient } from '../../src/feeds/predictRest.ts';
import { PredictWsClient } from '../../src/feeds/predictWs.ts';
import { normalizeYesOrderbook, type OrderLevel } from '../../src/math/orderbook.ts';
import { clip, createRng, normalCdf } from '../../src/math/stats.ts';
import { StrategyStore, toUtcDay } from '../../src/storage/store.ts';

class SoakFakeSocket implements WsLike {
  public readyState = 1;
  private readonly listeners = new Map<string, Array<(ev: any) => void>>();

  public addEventListener(type: string, listener: (ev: any) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  public emit(type: string, ev: any = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  public send(): void {
    // no-op
  }

  public close(): void {
    this.readyState = 3;
  }
}

interface DaySample {
  day: number;
  rounds: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  newSpaceBytes: number;
  rssBytes: number;
  activeResources: number;
  walBytes: number;
  bookMarkets: number;
  bookFrames: number;
  spotTicks: number;
  capturedCalTausSize: number;
  roundLocksSize: number;
  pendingExecutionsLen: number;
  validVolSeconds: number;
  jsonlQueueLen: number;
}

const MIB = 1024 * 1024;

describe('7-Day (2016-Round) Pre-Merge Soak Gate', () => {
  it('Sustains 7 simulated days (2016 rounds) with flat heap (<5MiB day2->day7), rss<280MiB, WAL<32MiB, bounded containers, and UTC daily JSONL rotation', async () => {
    const gcFn = (globalThis as unknown as { gc?: () => void }).gc;
    if (typeof gcFn !== 'function') {
      assert.fail('test:soak must run with `node --expose-gc` so heap delta assertions are deterministic');
    }

    const wallStartMs = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'predict-soak-7d-'));
    const dbPath = join(dir, 'soak.sqlite');
    const jsonlDir = join(dir, 'jsonl');

    const store = new StrategyStore(dbPath, { jsonlDir });
    const startEpochMs = Date.UTC(2026, 11, 14, 0, 0, 0);
    const rng = createRng(20261214);

    // Reusable WS clients (watchdog interval large so fake clock controls reconnects deterministically)
    let wsFakeNow = startEpochMs;
    const predictSockets: SoakFakeSocket[] = [];
    const binanceSockets: SoakFakeSocket[] = [];

    const predictWs = new PredictWsClient(
      { predictWsUrl: 'wss://ws.predict.fun/ws', predictApiKey: 'soak' },
      {
        stallTimeoutMs: 40_000,
        watchdogIntervalMs: 3_600_000,
        reconnectBaseMs: 1,
        now: () => wsFakeNow,
        wsFactory: () => {
          const s = new SoakFakeSocket();
          predictSockets.push(s);
          return s;
        },
      },
    );
    const binanceWs = new BinanceDualFeed(
      {
        targetSymbol: 'BTCUSDT',
        binanceSpotWsUrl: 'wss://stream.binance.com:9443/stream',
        binancePerpWsUrl: 'wss://fstream.binance.com/ws',
      },
      {
        includeAggTrade: false,
        stallTimeoutMs: 15_000,
        watchdogIntervalMs: 3_600_000,
        reconnectBaseMs: 1,
        now: () => wsFakeNow,
        wsFactory: () => {
          const s = new SoakFakeSocket();
          binanceSockets.push(s);
          return s;
        },
      },
    );
    const boundaryOracle = new PredictRoundBoundaryOracleFeed();

    const engine = new PaperTradingEngine(store, {
      symbol: 'BTCUSDT',
      oracleMode: 'BOUNDARY',
      persistLiveState: true,
      enableCheckpointing: true,
      processStartedAtMs: startEpochMs,
      nowMs: startEpochMs,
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
    engine.setBinanceClockOffsetMs(0);
    engine.setPredictClockOffsetMs(0);

    boundaryOracle.on('print', (p) => {
      engine.onOraclePrint(p.price, p.oracleTsMs);
    });
    predictWs.on('orderbook', ({ book }) => {
      engine.onOrderbook(book);
    });
    predictWs.on('reconnectScheduled', () => {
      engine.recordWsReconnect('predict');
    });
    binanceWs.on('reconnect', () => {
      engine.recordWsReconnect('binance');
    });

    // Stubbed REST client to simulate periodic timeouts + 500ms/1500ms backoff without wall-clock sleep
    const restBackoffLog: number[] = [];
    const restClient = new PredictRestClient(
      { predictRestUrl: 'https://api.predict.fun', predictApiKey: 'soak' },
      {
        sleep: async (ms) => {
          restBackoffLog.push(ms);
        },
        fetchFn: (async () => new Response('gateway timeout', { status: 504 })) as typeof fetch,
      },
    );
    const discoveryPoller = createNonReentrantRunner(async () => {
      try {
        await restClient.getMarket('timeout_probe');
      } catch {
        // expected timeout exhaustion during fault injection
      }
    });

    try {
      store.recordRun('soak_7d', 'BTCUSDT', 'LIVE_PAPER', startEpochMs);
      runDailyWalkForwardFreeze(store, toUtcDay(startEpochMs), startEpochMs);

      predictWs.connect();
      binanceWs.connect();
      predictSockets[0]!.emit('open');
      binanceSockets[0]!.emit('open');
      binanceSockets[1]!.emit('open');

      // 61-minute spot warmup so coldStart = false before Day 1 begins
      let spotPrice = 95_000;
      let oracleBasis = 0.00004;
      const trueSigmaPerMin = 0.0012;
      const sigmaPerSec = trueSigmaPerMin / Math.sqrt(60);
      let warmupMs = startEpochMs - 3660 * 1000;

      for (let s = 0; s < 3660; s++) {
        warmupMs += 1000;
        spotPrice *= Math.exp(sigmaPerSec * rng.nextGaussian());
        engine.onSpotTick(
          { price: spotPrice, tsMs: warmupMs, bid: spotPrice - 0.5, ask: spotPrice + 0.5 },
          warmupMs,
        );
        engine.onPerpPrice(spotPrice * (1 + 0.0001 * rng.nextGaussian()), warmupMs);
      }
      assert.equal(engine.volatility.getSnapshot().coldStart, false);

      const makeBook = (marketId: string, fairUp: number, tsMs: number, deep = false) => {
        const halfSpread = 0.0075;
        const bestBid = clip(Math.round((fairUp - halfSpread) * 1000) / 1000, 0.02, 0.96);
        const bestAsk = clip(
          Math.round((fairUp + halfSpread) * 1000) / 1000,
          bestBid + 0.005,
          0.98,
        );
        const levels = deep ? 40 : 6;
        const asks: OrderLevel[] = [];
        const bids: OrderLevel[] = [];
        for (let i = 0; i < levels; i++) {
          const ap = Number(Math.min(0.99, bestAsk + i * 0.005).toFixed(4));
          const bp = Number(Math.max(0.01, bestBid - i * 0.005).toFixed(4));
          if (ap < 1) asks.push([ap, 120 + i * 20]);
          if (bp > 0) bids.push([bp, 120 + i * 20]);
        }
        return normalizeYesOrderbook({
          marketId,
          version: Math.floor(tsMs / 10),
          updateTimestampMs: tsMs - 80,
          localRecvMs: tsMs,
          asks,
          bids,
        });
      };

      // Key seconds inside each 300s round where onTick evaluates calibration taus, triggers, fills & markouts
      const tickSeconds = new Set<number>([
        60, // tau=240
        95, 110, 120, // tau=180 & early trigger window
        140, 150, 156, 166, // mid trigger + 5s/15s markouts
        180, 195, 205, // tau=120 & late trigger window
        240, // tau=60
        270, // tau=30
        299,
      ]);

      const days = 7;
      const roundsPerDay = 288;
      const totalRoundsExpected = days * roundsPerDay; // 2016
      const daySamples: DaySample[] = [];
      const observedUtcDays: string[] = [];
      let completedRounds = 0;
      let prevMarketId: string | null = null;
      let prevEndsAtMs = 0;

      for (let day = 0; day < days; day++) {
        const dayStartMs = startEpochMs + day * 86_400_000;
        const utcDay = toUtcDay(dayStartMs);
        observedUtcDays.push(utcDay);

        for (let rIdx = 0; rIdx < roundsPerDay; rIdx++) {
          const roundStartMs = dayStartMs + rIdx * 300_000;
          const roundEndMs = roundStartMs + 300_000;
          const roundId = `soak_${utcDay}_r${String(rIdx).padStart(3, '0')}`;
          const marketId = `m_${roundId}`;
          const s0 = spotPrice * Math.exp(oracleBasis);

          if (prevMarketId !== null) {
            predictWs.unsubscribeMarket(prevMarketId);
          }
          predictWs.subscribeMarket(marketId);

          engine.setActiveRound({
            roundId,
            marketId,
            symbol: 'BTCUSDT',
            startsAtMs: roundStartMs,
            endsAtMs: roundEndMs,
            s0,
            feeRateBps: 200,
            delayMs: 150,
            isRemovalLocked: true,
            priceFeedProvider: 'CHAINLINK',
            tradingOpen: true,
          });
          // Same-boundary START print (shares timestamp with previous round's END!)
          boundaryOracle.pushRoundBoundaryPrice(marketId, s0, roundStartMs, 'START');

          const roundMMBias = 0.2 * rng.nextGaussian();

          for (let sec = 1; sec <= 300; sec++) {
            const tsMs = roundStartMs + sec * 1000;
            const remainingSec = 300 - sec;
            spotPrice *= Math.exp(sigmaPerSec * rng.nextGaussian());
            engine.onSpotTick(
              { price: spotPrice, tsMs, bid: spotPrice - 0.5, ask: spotPrice + 0.5 },
              tsMs,
            );
            if (sec % 10 === 0) {
              engine.onPerpPrice(spotPrice * (1 + 0.0001 * rng.nextGaussian()), tsMs);
            }

            if (tickSeconds.has(sec)) {
              const tauMin = Math.max(remainingSec, 1) / 60;
              const z = Math.log((spotPrice * Math.exp(oracleBasis)) / s0) / (trueSigmaPerMin * Math.sqrt(tauMin));
              const laggedZ = z * 0.72 + roundMMBias * 0.35;
              const fairUp = clip(normalCdf(laggedZ), 0.05, 0.95);
              engine.onOrderbook(makeBook(marketId, fairUp, tsMs, sec === 150));
              engine.onTick(tsMs);

              if (sec === 120 || sec === 150 || sec === 180) {
                const fairBump = clip(normalCdf(z * 0.8 + roundMMBias * 0.25), 0.05, 0.95);
                engine.onOrderbook(makeBook(marketId, fairBump, tsMs + 150));
                engine.processPendingExecutions(tsMs + 150);

                const fairFill = clip(normalCdf(z * 0.9 + roundMMBias * 0.15), 0.05, 0.95);
                engine.onOrderbook(makeBook(marketId, fairFill, tsMs + 500));
                engine.onSpotTick({ price: spotPrice, tsMs: tsMs + 450 }, tsMs + 450);
                engine.processPendingExecutions(tsMs + 500);
              }
            }
          }

          // Settle round & emit boundary END print
          oracleBasis = 0.92 * oracleBasis + 0.00002 * rng.nextGaussian();
          const endPrice = spotPrice * Math.exp(oracleBasis);
          engine.resolveRound(roundId, endPrice, s0, roundEndMs + 1000, roundEndMs);
          boundaryOracle.pushRoundBoundaryPrice(marketId, endPrice, roundEndMs, 'END');

          // Every 2 rounds (10 simulated minutes): passive WAL checkpoint
          if (completedRounds % 2 === 1) {
            store.checkpointWal('PASSIVE');
          }

          // Yield to async JSONL drain every 48 rounds (4 simulated hours)
          if (rIdx % 48 === 47) {
            await store.flushJsonl();
          }

          // Periodic fault & burst injection (every 72 rounds = 4x/day -> 28x over 7 days)
          if (rIdx % 72 === 36) {
            // 1) High-frequency burst: 2400 deep orderbook frames + 13000 spot ticks
            const burstBase = roundEndMs + 2000;
            for (let b = 0; b < 2400; b++) {
              engine.onOrderbook(makeBook(marketId, 0.5, burstBase + b, b % 20 === 0));
            }
            for (let k = 0; k < 13_000; k++) {
              engine.spotBuffer.push(burstBase + k, spotPrice);
            }
            assert.ok(engine.bookBuffer.getStats().frameCount <= 2000);
            assert.ok(engine.spotBuffer.getStats().tickCount <= 12_000);

            // 2) REST timeout + backoff + non-reentrant discovery
            const beforeBackoffs = restBackoffLog.length;
            await discoveryPoller.run();
            assert.deepEqual(restBackoffLog.slice(beforeBackoffs), [500, 1500]);

            // 3) WS watchdog stall & single-stream reconnect (Predict + Binance)
            wsFakeNow += 50_000;
            const prevPredCount = predictSockets.length;
            const prevBinCount = binanceSockets.length;
            predictWs.checkWatchdog();
            binanceWs.checkWatchdog();
            await new Promise((r) => setTimeout(r, 15));
            assert.equal(predictSockets.length, prevPredCount + 1);
            assert.equal(binanceSockets.length, prevBinCount + 2);
            predictSockets[predictSockets.length - 1]!.emit('open');
            binanceSockets[binanceSockets.length - 2]!.emit('open');
            binanceSockets[binanceSockets.length - 1]!.emit('open');
            engine.bookBuffer.clearMarket(marketId);
          }

          prevMarketId = marketId;
          prevEndsAtMs = roundEndMs;
          completedRounds++;
        }

        // Flush JSONL, run passive WAL checkpoint, and take GC memory sample for the paper process
        await store.flushJsonl();
        store.checkpointWal('PASSIVE');

        gcFn();
        gcFn();
        const mem = process.memoryUsage();
        const newSpaceBytes = v8
          .getHeapSpaceStatistics()
          .filter((s) => s.space_name === 'new_space')
          .reduce((acc, s) => acc + s.space_size, 0);
        const bookStats = engine.bookBuffer.getStats();
        const spotStats = engine.spotBuffer.getStats();
        const volSnap = engine.volatility.getSnapshot();
        const jsonlStats = store.getJsonlStats();
        const activeResources =
          typeof process.getActiveResourcesInfo === 'function'
            ? process.getActiveResourcesInfo().length
            : 0;
        const walBytes = store.getWalSizeBytes();

        const sample: DaySample = {
          day: day + 1,
          rounds: completedRounds,
          heapUsedBytes: mem.heapUsed,
          heapTotalBytes: mem.heapTotal,
          newSpaceBytes,
          rssBytes: mem.rss,
          activeResources,
          walBytes,
          bookMarkets: bookStats.marketCount,
          bookFrames: bookStats.frameCount,
          spotTicks: spotStats.tickCount,
          capturedCalTausSize: engine['capturedCalTaus'].size,
          roundLocksSize: engine.trigger['roundLocks'].size,
          pendingExecutionsLen: engine['pendingExecutions'].length,
          validVolSeconds: volSnap.validSeconds,
          jsonlQueueLen: jsonlStats.queueLength,
        };
        daySamples.push(sample);

        // Hard per-day assertions (keeps original <280MiB absolute RSS ceiling + flat slope check below)
        assert.ok(sample.bookMarkets <= 2, `day ${sample.day}: bookMarkets=${sample.bookMarkets} > 2`);
        assert.ok(sample.bookFrames <= 2000, `day ${sample.day}: bookFrames=${sample.bookFrames} > 2000`);
        assert.ok(sample.spotTicks <= 12_000, `day ${sample.day}: spotTicks=${sample.spotTicks} > 12000`);
        assert.ok(sample.capturedCalTausSize <= 288, `day ${sample.day}: capturedCalTaus=${sample.capturedCalTausSize} > 288`);
        assert.ok(sample.roundLocksSize <= 288, `day ${sample.day}: roundLocks=${sample.roundLocksSize} > 288`);
        assert.ok(sample.validVolSeconds <= 4201, `day ${sample.day}: validVolSeconds=${sample.validVolSeconds} > 4201`);
        assert.ok(sample.jsonlQueueLen <= 1000, `day ${sample.day}: jsonlQueue=${sample.jsonlQueueLen} > 1000`);
        assert.ok(sample.walBytes < 32 * MIB, `day ${sample.day}: walBytes=${sample.walBytes} >= 32MiB`);
        assert.ok(
          sample.rssBytes < 280 * MIB,
          `day ${sample.day}: rss=${(sample.rssBytes / MIB).toFixed(1)}MiB >= 280MiB (heapTotal=${(sample.heapTotalBytes / MIB).toFixed(1)}MiB newSpace=${(sample.newSpaceBytes / MIB).toFixed(1)}MiB heapUsed=${(sample.heapUsedBytes / MIB).toFixed(1)}MiB)`,
        );
      }

      assert.equal(completedRounds, totalRoundsExpected);
      assert.equal(daySamples.length, 7);

      // Day 2 -> Day 7: heapUsed delta < 5 MiB AND RSS slope < 20 MiB (proves flat steady-state memory)
      const day2 = daySamples[1]!;
      const day7 = daySamples[6]!;
      const heapDeltaBytes = day7.heapUsedBytes - day2.heapUsedBytes;
      const rssDeltaBytes = day7.rssBytes - day2.rssBytes;
      assert.ok(
        heapDeltaBytes < 5 * MIB,
        `day2->day7 heapUsed grew by ${(heapDeltaBytes / MIB).toFixed(2)}MiB (limit <5MiB). Samples: ${JSON.stringify(daySamples.map((s) => ({ d: s.day, heapMiB: Number((s.heapUsedBytes / MIB).toFixed(2)), rssMiB: Number((s.rssBytes / MIB).toFixed(2)), res: s.activeResources, walKiB: Math.round(s.walBytes / 1024) })))}`,
      );
      assert.ok(
        rssDeltaBytes < 20 * MIB,
        `day2->day7 rss grew by ${(rssDeltaBytes / MIB).toFixed(2)}MiB (limit <20MiB). Samples: ${JSON.stringify(daySamples.map((s) => ({ d: s.day, rssMiB: Number((s.rssBytes / MIB).toFixed(2)), heapTotalMiB: Number((s.heapTotalBytes / MIB).toFixed(2)), newSpaceMiB: Number((s.newSpaceBytes / MIB).toFixed(2)) })))}`,
      );

      // activeResources must NOT grow monotonically across days 2..7
      const resFromDay2 = daySamples.slice(1).map((s) => s.activeResources);
      const strictlyIncreasing = resFromDay2.every((v, i) => i === 0 || v > resFromDay2[i - 1]!);
      assert.equal(strictlyIncreasing, false, `activeResources grew monotonically: ${resFromDay2.join(',')}`);
      assert.ok(
        day7.activeResources <= day2.activeResources + 2,
        `activeResources drifted upward: day2=${day2.activeResources} day7=${day7.activeResources}`,
      );

      // Verify read-only dashboard reader on the full 7-day DB (separate process in prod; stays <280MiB even in-process)
      const dash = readDashboardSnapshot({
        dbPath,
        jsonlDir,
        nowMs: prevEndsAtMs + 1000,
        bootstrapReplicates: 100,
      });
      assert.equal(dash.dbReadable, true);
      assert.ok(dash.calibration.roundCount >= 2000);
      assert.ok(dash.health.syncSampleCount > 0);
      gcFn();
      const postDashRssBytes = process.memoryUsage().rss;
      assert.ok(
        postDashRssBytes < 280 * MIB,
        `post-dashboard rss=${(postDashRssBytes / MIB).toFixed(1)}MiB >= 280MiB`,
      );

      // Verify UTC daily JSONL rotation across all 7 days
      const jsonlFiles = readdirSync(jsonlDir);
      assert.equal(existsSync(join(jsonlDir, 'calibration_snapshots.jsonl')), false);
      assert.equal(existsSync(join(jsonlDir, 'trade_signals.jsonl')), false);
      for (const utcDay of observedUtcDays) {
        assert.ok(
          jsonlFiles.includes(`calibration_snapshots_${utcDay}.jsonl`),
          `missing daily calibration JSONL for ${utcDay}`,
        );
      }
      const sigDayFiles = jsonlFiles.filter((f) => /^trade_signals_\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
      assert.ok(sigDayFiles.length >= 2, `expected daily rotated trade_signals JSONL files, got ${sigDayFiles.join(',')}`);

      assert.equal(store.getJsonlStats().writeErrorCount, 0);

      // Total soak execution time must stay < 2 minutes
      const elapsedMs = Date.now() - wallStartMs;
      assert.ok(elapsedMs < 120_000, `soak took ${elapsedMs}ms (limit <120000ms)`);

      console.log(
        `[SOAK-SUMMARY] rounds=${completedRounds} elapsedMs=${elapsedMs} day2HeapMiB=${(day2.heapUsedBytes / MIB).toFixed(2)} day7HeapMiB=${(day7.heapUsedBytes / MIB).toFixed(2)} heapDeltaMiB=${(heapDeltaBytes / MIB).toFixed(2)} day2RssMiB=${(day2.rssBytes / MIB).toFixed(2)} day7RssMiB=${(day7.rssBytes / MIB).toFixed(2)} rssDeltaMiB=${(rssDeltaBytes / MIB).toFixed(2)} maxRssMiB=${(Math.max(...daySamples.map((s) => s.rssBytes)) / MIB).toFixed(2)} postDashRssMiB=${(postDashRssBytes / MIB).toFixed(2)} maxNewSpaceMiB=${(Math.max(...daySamples.map((s) => s.newSpaceBytes)) / MIB).toFixed(2)} maxWalKiB=${Math.round(Math.max(...daySamples.map((s) => s.walBytes)) / 1024)} activeResources=[${daySamples.map((s) => s.activeResources).join(',')}]`,
      );
    } finally {
      predictWs.close();
      binanceWs.close();
      boundaryOracle.stop();
      await store.flushJsonl();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
