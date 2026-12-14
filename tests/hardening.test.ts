import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EPOCH_START_MS } from '../src/config/epoch.ts';
import { readDashboardSnapshot } from '../src/dashboard/reader.ts';
import { createNonReentrantRunner, RateLimitedLogger } from '../src/engine/paperGuards.ts';
import {
  OrderbookHistoryBuffer,
  PaperTradingEngine,
  SpotHistoryBuffer,
  type ActiveRoundContext,
} from '../src/engine/paperRunner.ts';
import { BinanceDualFeed, type WsLike } from '../src/feeds/binanceWs.ts';
import { PredictRoundBoundaryOracleFeed } from '../src/feeds/oracleFeed.ts';
import { PredictRestClient } from '../src/feeds/predictRest.ts';
import { PredictWsClient } from '../src/feeds/predictWs.ts';
import { normalizeYesOrderbook, type OrderLevel } from '../src/math/orderbook.ts';
import { createPriorFusionParams } from '../src/math/probability.ts';
import { StrategyStore } from '../src/storage/store.ts';

class ThrowingFakeSocket implements WsLike {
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

  public close(): void {
    this.readyState = 3;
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
    priceFeedProvider: 'CHAINLINK',
    tradingOpen: true,
  };
}

function warmEngineFor61Min(engine: PaperTradingEngine, endMs: number, basePrice = 100_000): void {
  const startSec = Math.floor(endMs / 1000) - 3660;
  for (let i = 0; i <= 3660; i++) {
    const tsMs = (startSec + i) * 1000;
    const price = basePrice + (i % 2 === 0 ? 5 : -5);
    engine.onSpotTick({ price, tsMs, bid: price - 0.5, ask: price + 0.5 }, tsMs);
  }
}

describe('Hardening Work Order — Targeted Regression Suite', () => {
  it('1.1/1.2: Bounds OrderbookHistoryBuffer (maxFrames, bid trimming, pendingMarketIds trim) & SpotHistoryBuffer (maxTicks)', () => {
    const buf = new OrderbookHistoryBuffer(180_000, 2000);
    const baseMs = Date.UTC(2026, 11, 14, 0, 0, 0);
    const deepBids: OrderLevel[] = Array.from({ length: 40 }, (_, i) => [
      Number((0.495 - i * 0.005).toFixed(4)),
      50,
    ]);
    const deepAsks: OrderLevel[] = Array.from({ length: 40 }, (_, i) => [
      Number((0.505 + i * 0.005).toFixed(4)),
      50,
    ]);

    for (let i = 0; i < 2500; i++) {
      buf.push(
        normalizeYesOrderbook({
          marketId: 'm_burst',
          version: i + 1,
          updateTimestampMs: baseMs + i * 10,
          localRecvMs: baseMs + i * 10,
          asks: deepAsks,
          bids: deepBids,
        }),
      );
    }

    assert.equal(buf.getStats().frameCount, 2000);
    const latest = buf.getLatest('m_burst')!;
    assert.equal(latest.up.bestBid, 0.495);
    assert.equal(latest.up.bestAsk, 0.505);
    assert.equal(latest.up.bids.length, 0, 'deep bids must be trimmed in stored history');
    assert.equal(latest.down.bids.length, 0, 'deep down bids must be trimmed in stored history');
    assert.ok(latest.up.asks.length <= 10, 'stored history asks must be capped');
    assert.equal(buf.getSnapshotAt('m_burst', baseMs + 499 * 10), null);
    assert.equal(buf.getSnapshotAt('m_burst', baseMs + 500 * 10)?.version, 501);

    // SpotHistoryBuffer hard cap at 12000 ticks
    const spotBuf = new SpotHistoryBuffer(60_000, 12_000);
    for (let i = 0; i < 15_000; i++) {
      spotBuf.push(baseMs + i, 100_000 + i * 0.01);
    }
    assert.equal(spotBuf.getStats().tickCount, 12_000);
    assert.equal(spotBuf.getLatestInRange(baseMs, baseMs + 2_999), null);
    assert.equal(spotBuf.getLatestInRange(baseMs + 14_000, baseMs + 14_999), 100_000 + 14_999 * 0.01);

    // onTick trims pendingMarketIds as well as activeMarketId
    const store = new StrategyStore(':memory:');
    try {
      const engine = new PaperTradingEngine(store, { persistLiveState: false });
      const t0 = baseMs + 150_000;
      warmEngineFor61Min(engine, t0 - 1000);
      engine.onSpotTick({ price: 100_018, tsMs: t0, bid: 100_017.5, ask: 100_018.5 }, t0);
      engine.setFrozenParams({
        fusion: { ...createPriorFusionParams(), gamma: 0.6 },
        syncGateMs: 2000,
        momentumFirewallEnabled: false,
      });
      const rOld = makeRound('r_old', baseMs);
      engine.setActiveRound(rOld);
      // Push frames far earlier than t0 - 30s on rOld, plus frame at t0
      for (const dt of [10_000, 50_000, 100_000, 125_000, 150_000]) {
        engine.onOrderbook(
          normalizeYesOrderbook({
            marketId: rOld.marketId,
            version: dt,
            updateTimestampMs: baseMs + dt,
            localRecvMs: baseMs + dt,
            asks: [[0.505, 200]],
            bids: [[0.495, 200]],
          }),
        );
      }
      engine.onTick(t0); // emits pending executions on rOld

      // Rotate to new active round while rOld still has pending markouts
      const rNew = makeRound('r_new', t0 + 1000);
      engine.setActiveRound(rNew);
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: rNew.marketId,
          version: 1,
          updateTimestampMs: t0 + 1000,
          localRecvMs: t0 + 1000,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      // Push a frame at t0 + 500 on rOld (after cutoff t0 + 1000 - 30_000 = baseMs + 121_000)
      // and verify frames strictly before the cutoff predecessor (baseMs + 100_000) were trimmed!
      engine.onTick(t0 + 1000);
      assert.equal(engine.bookBuffer.getSnapshotAt(rOld.marketId, baseMs + 50_000), null);
      assert.equal(engine.bookBuffer.getSnapshotAt(rOld.marketId, baseMs + 100_000)?.localRecvMs, baseMs + 100_000);

      // Advance to t0 + 6000 (cutoff = baseMs + 126_000 -> predecessor is baseMs + 125_000, so 100_000 is trimmed!)
      engine.onTick(t0 + 6000);
      assert.equal(engine.bookBuffer.getSnapshotAt(rOld.marketId, baseMs + 100_000), null);
      assert.equal(engine.bookBuffer.getSnapshotAt(rOld.marketId, baseMs + 125_000)?.localRecvMs, baseMs + 125_000);
      assert.equal(engine.bookBuffer.getSnapshotAt(rOld.marketId, t0)?.localRecvMs, t0);
    } finally {
      store.close();
    }
  });

  it('1.3: pollDiscovery is non-reentrant and PredictRestClient retries with 500ms/1500ms backoff', async () => {
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const poller = createNonReentrantRunner(async () => {
      calls++;
      await gate.promise;
    });

    const p1 = poller.run();
    assert.equal(poller.isRunning(), true);
    const p2 = await poller.run();
    const p3 = await poller.run();
    assert.equal(p2.executed, false);
    assert.equal(p3.executed, false);
    assert.equal(calls, 1);

    gate.resolve();
    const r1 = await p1;
    assert.equal(r1.executed, true);
    assert.equal(poller.isRunning(), false);

    // Lock also releases on error
    const failing = createNonReentrantRunner(async () => {
      throw new Error('boom');
    });
    await assert.rejects(() => failing.run(), /boom/);
    assert.equal(failing.isRunning(), false);

    // Exponential backoff 500ms / 1500ms on retryable 503
    const sleeps: number[] = [];
    let attempts = 0;
    const client = new PredictRestClient(
      { predictRestUrl: 'https://api.predict.fun', predictApiKey: 'test' },
      {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        fetchFn: (async () => {
          attempts++;
          return new Response('unavailable', { status: 503 });
        }) as typeof fetch,
      },
    );
    await assert.rejects(() => client.getMarket('123'), /retryable \(503\)/);
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [500, 1500]);

    // 404 fails immediately without sleeping
    const sleeps404: number[] = [];
    let attempts404 = 0;
    const client404 = new PredictRestClient(
      { predictRestUrl: 'https://api.predict.fun', predictApiKey: 'test' },
      {
        sleep: async (ms) => {
          sleeps404.push(ms);
        },
        fetchFn: (async () => {
          attempts404++;
          return new Response('not found', { status: 404 });
        }) as typeof fetch,
      },
    );
    await assert.rejects(() => client404.getMarket('missing'), /failed \(404\)/);
    assert.equal(attempts404, 1);
    assert.deepEqual(sleeps404, []);
  });

  it('1.4 & 1.6: SQLite journal_size_limit=32MB, WAL checkpoint, JSONL daily split/cap/error logging, and reader 14d pre-aggregated sync_telemetry_1m', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hardening-store-'));
    const dbPath = join(dir, 'paper.sqlite');
    const jsonlDir = join(dir, 'jsonl');
    const warnings: string[] = [];
    const writeGate = Promise.withResolvers<void>();
    let failWrites = false;

    const store = new StrategyStore(dbPath, {
      jsonlDir,
      maxJsonlQueueSize: 5,
      jsonlWarnIntervalMs: 60_000,
      logger: {
        warn: (m) => warnings.push(m),
        error: (m) => warnings.push(m),
      },
      appendFileFn: async (p, data, enc) => {
        await writeGate.promise;
        if (failWrites) throw new Error('ENOSPC simulated');
        const { appendFile } = await import('node:fs/promises');
        await appendFile(p, data, enc);
      },
    });

    try {
      const limitRow = store.db.prepare('PRAGMA journal_size_limit').get() as {
        journal_size_limit: number;
      };
      assert.equal(Number(limitRow.journal_size_limit), 32 * 1024 * 1024);

      // Push 8 signals across 2 UTC days while writer is blocked -> first item starts draining,
      // next 5 fill queue, last 2 drop with rate-limited warning!
      for (let i = 0; i < 8; i++) {
        const utcDay = i < 4 ? '2026-12-14' : '2026-12-15';
        store.insertTradeSignal({
          signalId: `r_${i}_PRIMARY_500MS`,
          roundId: `r_${i}`,
          marketId: `m_${i}`,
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
          t0Ms: Date.UTC(2026, 11, i < 4 ? 14 : 15, 0, i),
          remainingSec: 150,
          side: 'UP',
          qShares: 1,
          t0Bid: 0.49,
          t0Ask: 0.51,
          t0Mid: 0.5,
          t0MStar: 0.5,
          t0Spread: 0.02,
          t0DepthUsd: 100,
          t0VwapAsk: 0.51,
          t0Cost0: 0.52,
          pFinal: 0.56,
          netEdge: 0.04,
          deltaLogit: 0.2,
          syncLagMs: 80,
        });
      }

      assert.ok(store.getJsonlStats().droppedCount >= 2, 'must drop overflow above queue cap');
      assert.ok(
        warnings.some((w) => w.includes('Pending write queue full')),
        'must emit rate-limited warning on queue overflow',
      );

      // Unblock writer and verify UTC-day rotated files
      writeGate.resolve();
      await store.flushJsonl();
      const files = readdirSync(jsonlDir).sort();
      assert.ok(files.includes('trade_signals_2026-12-14.jsonl'));
      assert.ok(files.includes('trade_signals_2026-12-15.jsonl'));
      assert.equal(existsSync(join(jsonlDir, 'trade_signals.jsonl')), false);
      const day1Lines = readFileSync(join(jsonlDir, 'trade_signals_2026-12-14.jsonl'), 'utf8')
        .trim()
        .split('\n');
      assert.ok(day1Lines.length >= 1);

      // Disk write error must NOT be silently swallowed
      failWrites = true;
      store.insertTradeSignal({
        signalId: `r_err_PRIMARY_500MS`,
        roundId: `r_err`,
        marketId: `m_err`,
        utcDay: '2026-12-16',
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
        t0Ms: Date.UTC(2026, 11, 16, 0, 0),
        remainingSec: 150,
        side: 'UP',
        qShares: 1,
        t0Bid: 0.49,
        t0Ask: 0.51,
        t0Mid: 0.5,
        t0MStar: 0.5,
        t0Spread: 0.02,
        t0DepthUsd: 100,
        t0VwapAsk: 0.51,
        t0Cost0: 0.52,
        pFinal: 0.56,
        netEdge: 0.04,
        deltaLogit: 0.2,
        syncLagMs: 80,
      });
      await store.flushJsonl();
      assert.equal(store.getJsonlStats().writeErrorCount, 1);
      assert.ok(warnings.some((w) => w.includes('ENOSPC simulated')));

      // Verify WAL checkpoint & size helper
      const ckpt = store.checkpointWal('PASSIVE');
      assert.equal(typeof ckpt.checkpointed, 'number');
      assert.ok(store.getWalSizeBytes() >= 0);

      // 1.6: Dashboard reader uses pre-aggregated 1m columns over recent 14 days (zero JSON.parse)
      const dayLatestMs = Date.UTC(2026, 11, 20, 12, 0, 0);
      const dayOldMs = dayLatestMs - 20 * 86_400_000; // 20 days ago -> outside 14d window
      // Intentionally put INVALID JSON in samples_ms_json to prove reader does NOT JSON.parse it!
      store.db
        .prepare(
          `INSERT INTO sync_telemetry_1m (
             minute_ts_ms, utc_day, sample_count,
             sync_p50_ms, sync_p95_ms, sync_p99_ms, sync_max_ms,
             binance_age_p95_ms, predict_transit_p95_ms, cross_skew_p95_ms, samples_ms_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(dayOldMs, '2026-11-30', 120, 9999, 9999, 9999, 9999, 50, 50, 50, 'NOT_VALID_JSON');
      store.db
        .prepare(
          `INSERT INTO sync_telemetry_1m (
             minute_ts_ms, utc_day, sample_count,
             sync_p50_ms, sync_p95_ms, sync_p99_ms, sync_max_ms,
             binance_age_p95_ms, predict_transit_p95_ms, cross_skew_p95_ms, samples_ms_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(dayLatestMs, '2026-12-20', 120, 60, 140, 210, 250, 40, 80, 100, 'NOT_VALID_JSON');

      const dash = readDashboardSnapshot({ dbPath, jsonlDir, nowMs: dayLatestMs });
      assert.equal(dash.health.syncSampleCount, 120, 'must exclude >14d sync_telemetry_1m rows');
      assert.equal(dash.health.syncP50Ms, 60);
      assert.equal(dash.health.syncP95Ms, 140);
      assert.equal(dash.health.syncP99Ms, 210);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2.1: Same-round restart restores roundLocks and uses deterministic signalId + INSERT OR IGNORE (no duplicates, no overwrites)', () => {
    const store = new StrategyStore(':memory:');
    try {
      const startMs = Date.UTC(2026, 11, 14, 1, 0, 0);
      const t0 = startMs + 150_000;
      const round = makeRound('r_restart', startMs);

      const engine1 = new PaperTradingEngine(store, {
        persistLiveState: false,
        enableCheckpointing: false,
        nowMs: t0,
      });
      warmEngineFor61Min(engine1, t0 - 1000);
      engine1.onSpotTick({ price: 100_018, tsMs: t0, bid: 100_017.5, ask: 100_018.5 }, t0);
      engine1.setFrozenParams({
        fusion: { ...createPriorFusionParams(), gamma: 0.6 },
        syncGateMs: 2000,
        momentumFirewallEnabled: false,
      });
      engine1.setActiveRound(round);
      engine1.onOrderbook(
        normalizeYesOrderbook({
          marketId: round.marketId,
          version: 1,
          updateTimestampMs: t0,
          localRecvMs: t0,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine1.onTick(t0);

      // Complete +500ms fill before restart
      engine1.onOrderbook(
        normalizeYesOrderbook({
          marketId: round.marketId,
          version: 2,
          updateTimestampMs: t0 + 500,
          localRecvMs: t0 + 500,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine1.onSpotTick({ price: 100_019, tsMs: t0 + 400 }, t0 + 400);
      engine1.processPendingExecutions(t0 + 500);

      const beforeRow = store.db
        .prepare(
          `SELECT signal_id, t0_ms, fill_fraction, vwap_fill, cost_fill, fill_spot_price
           FROM trade_signals WHERE round_id = ? AND track = 'PRIMARY_500MS'`,
        )
        .get(round.roundId) as Record<string, unknown>;
      assert.equal(beforeRow.signal_id, 'r_restart_PRIMARY_500MS');
      assert.equal(beforeRow.fill_fraction, 1);
      assert.equal(beforeRow.vwap_fill, 0.505);
      assert.equal(beforeRow.fill_spot_price, 100_019);

      // Simulate mid-round restart: brand-new PaperTradingEngine on SAME SQLite store!
      const engine2 = new PaperTradingEngine(store, {
        persistLiveState: false,
        enableCheckpointing: false,
        nowMs: t0 + 5_000,
      });
      warmEngineFor61Min(engine2, t0 + 4_000);
      engine2.onSpotTick(
        { price: 100_018, tsMs: t0 + 5_000, bid: 100_017.5, ask: 100_018.5 },
        t0 + 5_000,
      );
      engine2.setFrozenParams({
        fusion: { ...createPriorFusionParams(), gamma: 0.6 },
        syncGateMs: 2000,
        momentumFirewallEnabled: false,
      });
      engine2.setActiveRound(round);
      engine2.onOrderbook(
        normalizeYesOrderbook({
          marketId: round.marketId,
          version: 3,
          updateTimestampMs: t0 + 5_000,
          localRecvMs: t0 + 5_000,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine2.onTick(t0 + 5_000);

      // Count must still be 1 and original fill fields must be completely untouched!
      const rows = store.db
        .prepare(
          `SELECT signal_id, t0_ms, fill_fraction, vwap_fill, cost_fill, fill_spot_price
           FROM trade_signals WHERE round_id = ? AND track = 'PRIMARY_500MS'`,
        )
        .all(round.roundId) as Array<Record<string, unknown>>;
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0], beforeRow);

      // Direct duplicate insert via store.insertTradeSignal also ignored (INSERT OR IGNORE)
      const insertedAgain = store.insertTradeSignal({
        signalId: 'r_restart_PRIMARY_500MS',
        roundId: round.roundId,
        marketId: round.marketId,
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
        t0Ms: t0 + 9999,
        remainingSec: 140,
        side: 'DOWN',
        qShares: 1,
        t0Bid: 0.4,
        t0Ask: 0.42,
        t0Mid: 0.41,
        t0MStar: 0.41,
        t0Spread: 0.02,
        t0DepthUsd: 100,
        t0VwapAsk: 0.42,
        t0Cost0: 0.43,
        pFinal: 0.6,
        netEdge: 0.17,
        deltaLogit: 0.3,
        syncLagMs: 10,
      });
      assert.equal(insertedAgain, false);
      const afterDirect = store.db
        .prepare(
          `SELECT signal_id, t0_ms, fill_fraction, vwap_fill, cost_fill, fill_spot_price
           FROM trade_signals WHERE round_id = ? AND track = 'PRIMARY_500MS'`,
        )
        .get(round.roundId) as Record<string, unknown>;
      assert.deepEqual(afterDirect, beforeRow);
    } finally {
      store.close();
    }
  });

  it('2.2: Stale perp price (>30s) degrades to null with PERP_FEED_STALE flag instead of permanently locking orders', () => {
    const store = new StrategyStore(':memory:');
    const warns: string[] = [];
    try {
      const startMs = Date.UTC(2026, 11, 14, 2, 0, 0);
      const t0 = startMs + 120_000;
      const engine = new PaperTradingEngine(store, {
        persistLiveState: true,
        enableCheckpointing: false,
        nowMs: t0,
        logger: { warn: (m) => warns.push(m), error: (m) => warns.push(m) },
      });
      warmEngineFor61Min(engine, t0 - 1000);
      engine.setFrozenParams({
        fusion: { ...createPriorFusionParams(), gamma: 0.6 },
        syncGateMs: 2000,
        momentumFirewallEnabled: false,
      });
      const round = makeRound('r_perp', startMs);
      engine.setActiveRound(round);

      // Perp arrives at t0 with +20bps spread -> trips PERP_SPOT_SPREAD_BREAKER while fresh (<=30s)
      engine.onSpotTick({ price: 100_018, tsMs: t0, bid: 100_017.5, ask: 100_018.5 }, t0);
      engine.onPerpPrice(100_220, t0);
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: round.marketId,
          version: 1,
          updateTimestampMs: t0,
          localRecvMs: t0,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t0);

      // Still fresh at +25s -> blocked by PERP_SPOT_SPREAD_BREAKER
      const t25 = t0 + 25_000;
      engine.onSpotTick({ price: 100_018, tsMs: t25, bid: 100_017.5, ask: 100_018.5 }, t25);
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: round.marketId,
          version: 2,
          updateTimestampMs: t25,
          localRecvMs: t25,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t25);
      const countAt25 = (
        store.db
          .prepare(`SELECT COUNT(*) AS c FROM trade_signals WHERE round_id = ? AND track = 'PRIMARY_500MS'`)
          .get(round.roundId) as { c: number }
      ).c;
      assert.equal(countAt25, 0, 'fresh perp dislocation must block primary');

      // At +31s without new perp tick (>30s) -> perp treated as null, PERP_FEED_STALE flagged, primary UNLOCKED!
      const t31 = t0 + 31_000;
      engine.onSpotTick({ price: 100_018, tsMs: t31, bid: 100_017.5, ask: 100_018.5 }, t31);
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: round.marketId,
          version: 3,
          updateTimestampMs: t31,
          localRecvMs: t31,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t31);

      const liveRow = store.db.prepare('SELECT breaker_flags_json, perp_spot_spread_bps FROM live_state WHERE id = 1').get() as {
        breaker_flags_json: string;
        perp_spot_spread_bps: number | null;
      };
      const flags = JSON.parse(liveRow.breaker_flags_json) as string[];
      assert.ok(flags.includes('PERP_FEED_STALE'), 'must flag PERP_FEED_STALE in live_state');
      assert.equal(flags.includes('PERP_SPOT_SPREAD_BREAKER'), false);
      assert.equal(liveRow.perp_spot_spread_bps, null);
      assert.ok(warns.some((w) => w.includes('stale')));

      const countAt31 = (
        store.db
          .prepare(`SELECT COUNT(*) AS c FROM trade_signals WHERE round_id = ? AND track = 'PRIMARY_500MS'`)
          .get(round.roundId) as { c: number }
      ).c;
      assert.equal(countAt31, 1, 'stale perp (>30s) must NOT lock primary orders');

      // Fresh perp resumes -> PERP_FEED_STALE clears immediately
      engine.onPerpPrice(100_018, t31 + 1000);
      assert.equal(engine.getEffectivePerpState(t31 + 1000).perpStale, false);
      assert.equal(engine.getEffectivePerpState(t31 + 1000).perpPrice, 100_018);
    } finally {
      store.close();
    }
  });

  it('2.3 & 2.4: PredictRoundBoundaryOracleFeed emits same-boundary START/END independently & WS handlers catch listener errors', () => {
    const oracle = new PredictRoundBoundaryOracleFeed();
    const prints: Array<{ feedId: string; price: number; ts: number; kind?: string }> = [];
    oracle.on('print', (p) => {
      prints.push({ feedId: p.feedId, price: p.price, ts: p.oracleTsMs, kind: p.boundaryKind });
    });

    const boundaryT = Date.UTC(2026, 11, 14, 0, 5, 0);
    // Order 1: next round START arrives BEFORE previous round END at identical boundaryT
    assert.equal(oracle.pushRoundBoundaryPrice('m_next', 100_050, boundaryT, 'START'), true);
    assert.equal(oracle.pushRoundBoundaryPrice('m_prev', 100_040, boundaryT, 'END'), true);
    // Same feedId START & END at same boundaryT also both accepted
    assert.equal(oracle.pushRoundBoundaryPrice('m_same', 100_010, boundaryT, 'START'), true);
    assert.equal(oracle.pushRoundBoundaryPrice('m_same', 100_020, boundaryT, 'END'), true);
    // Exact duplicate (feedId, kind, ts) is deduplicated
    assert.equal(oracle.pushRoundBoundaryPrice('m_prev', 100_040, boundaryT, 'END'), false);
    assert.equal(oracle.pushRoundBoundaryPrice('m_next', 100_050, boundaryT, 'START'), false);

    assert.equal(prints.length, 4);
    assert.deepEqual(
      prints.map((p) => `${p.feedId}:${p.kind}`),
      ['m_next:START', 'm_prev:END', 'm_same:START', 'm_same:END'],
    );

    // WS try/catch isolation: throwing listener emits error instead of crashing
    const bSock = new ThrowingFakeSocket();
    const binance = new BinanceDualFeed(
      { targetSymbol: 'BTCUSDT', binanceSpotWsUrl: 'wss://x', binancePerpWsUrl: 'wss://y' },
      { wsFactory: () => bSock, watchdogIntervalMs: 60_000 },
    );
    const bErrors: string[] = [];
    binance.on('error', ({ error }) => bErrors.push(error.message));
    binance.on('spot', () => {
      throw new Error('spot listener crash');
    });
    binance.connect();
    bSock.emit('message', { data: JSON.stringify({ b: '100', a: '101' }) });
    assert.ok(bErrors.includes('spot listener crash'));
    binance.close();

    const pSock = new ThrowingFakeSocket();
    const predictWs = new PredictWsClient(
      { predictWsUrl: 'wss://x', predictApiKey: 'k' },
      { wsFactory: () => pSock, watchdogIntervalMs: 60_000 },
    );
    const pErrors: string[] = [];
    predictWs.on('error', (err) => pErrors.push(err.message));
    predictWs.on('heartbeat', () => {
      throw new Error('heartbeat listener crash');
    });
    predictWs.connect();
    pSock.emit('message', { data: JSON.stringify({ topic: 'heartbeat', data: Date.now() }) });
    assert.ok(pErrors.includes('heartbeat listener crash'));
    predictWs.close();

    // RateLimitedLogger sanity
    let now = 1000;
    const logs: string[] = [];
    const rl = new RateLimitedLogger({
      intervalMs: 10_000,
      now: () => now,
      sink: { warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    });
    assert.equal(rl.warn('k', 'msg1'), true);
    assert.equal(rl.warn('k', 'msg2'), false);
    assert.equal(rl.warn('k', 'msg3'), false);
    now += 10_000;
    assert.equal(rl.warn('k', 'msg4'), true);
    assert.equal(logs.length, 2);
    assert.ok(logs[1]!.includes('suppressed=2'));
  });

  it('3: Engine state checkpoint restores vol & basis on gap<=30s (resets anchors without bridging) and enforces full cold start on gap>30s', () => {
    const store = new StrategyStore(':memory:');
    try {
      const tSave = EPOCH_START_MS + 3_600_000;
      const engine0 = new PaperTradingEngine(store, {
        symbol: 'BTCUSDT',
        persistLiveState: true,
        enableCheckpointing: true,
        nowMs: tSave - 3_700_000,
      });

      warmEngineFor61Min(engine0, tSave);
      assert.equal(engine0.onOraclePrint(100_008, tSave - 10_000), true);
      assert.equal(engine0.onOraclePrint(100_009, tSave), true);

      const snapBefore = engine0.volatility.getSnapshot();
      const basisBefore = engine0.basis.getState();
      assert.equal(snapBefore.coldStart, false);
      assert.equal(snapBefore.slowReturnCount, 60);
      assert.equal(basisBefore.initialized, true);

      assert.equal(engine0.saveStateCheckpoint(tSave), true);

      // Case A: Restart gap = 10s (<= 30s) -> restores vol & basis, coldStart=false, volRestored=true
      const tRestart10 = tSave + 10_000;
      const engine10 = new PaperTradingEngine(store, {
        symbol: 'BTCUSDT',
        persistLiveState: true,
        enableCheckpointing: true,
        nowMs: tRestart10,
      });
      assert.equal(engine10.volRestoredFromCheckpoint, true);
      assert.equal(engine10.checkpointGapSec, 10);
      const snap10 = engine10.volatility.getSnapshot();
      assert.equal(snap10.coldStart, false);
      assert.equal(snap10.slowReturnCount, 60);
      assert.equal(snap10.fastReturnCount, snapBefore.fastReturnCount);
      assert.ok(Math.abs(snap10.sigmaEff - snapBefore.sigmaEff) < 1e-12);
      assert.equal(engine10.basis.getState().initialized, true);
      assert.ok(Math.abs(engine10.basis.getState().basisEwma - basisBefore.basisEwma) < 1e-12);

      // First post-restart tick even with gap=2s MUST NOT bridge missing seconds or add return!
      const fastCountBeforeTick = snap10.fastReturnCount;
      const validSecBeforeTick = snap10.validSeconds;
      const tRestart2 = tSave + 2_000;
      const engine2 = new PaperTradingEngine(store, {
        symbol: 'BTCUSDT',
        persistLiveState: true,
        enableCheckpointing: true,
        nowMs: tRestart2,
      });
      engine2.onSpotTick({ price: 100_120, tsMs: tRestart2, bid: 100_119.5, ask: 100_120.5 }, tRestart2);
      // Bar at tSave + 1s must NOT have been bridged!
      assert.equal(engine2.volatility.getPriceAtMs(tSave + 1_000, 0), null);
      assert.equal(engine2.volatility.getPriceAtMs(tRestart2, 0), 100_120);
      assert.equal(engine2.volatility.getSnapshot().fastReturnCount, fastCountBeforeTick);
      assert.equal(engine2.volatility.getSnapshot().validSeconds, validSecBeforeTick + 1);

      // Live state & runs record vol_restored_from_checkpoint and checkpoint_gap_sec
      engine10.writeLiveStateSnapshot(tRestart10);
      store.recordRun('run_restored', 'BTCUSDT', 'LIVE_PAPER', tRestart10, {
        volRestoredFromCheckpoint: engine10.volRestoredFromCheckpoint,
        checkpointGapSec: engine10.checkpointGapSec,
      });
      const liveRec = store.db
        .prepare('SELECT vol_restored_from_checkpoint, checkpoint_gap_sec FROM live_state WHERE id = 1')
        .get() as { vol_restored_from_checkpoint: number; checkpoint_gap_sec: number };
      assert.equal(liveRec.vol_restored_from_checkpoint, 1);
      assert.equal(liveRec.checkpoint_gap_sec, 10);
      const runRec = store.db
        .prepare('SELECT vol_restored_from_checkpoint, checkpoint_gap_sec FROM runs WHERE run_id = ?')
        .get('run_restored') as { vol_restored_from_checkpoint: number; checkpoint_gap_sec: number };
      assert.equal(runRec.vol_restored_from_checkpoint, 1);
      assert.equal(runRec.checkpoint_gap_sec, 10);

      // Case B: Exact boundary gap = 30s -> still restores
      const engine30 = new PaperTradingEngine(store, {
        symbol: 'BTCUSDT',
        persistLiveState: true,
        enableCheckpointing: true,
        nowMs: tSave + 30_000,
      });
      assert.equal(engine30.volRestoredFromCheckpoint, true);
      assert.equal(engine30.volatility.getSnapshot().coldStart, false);

      // Case C: gap = 31s (> 30s) -> full cold start, vol & basis NOT restored
      const engine31 = new PaperTradingEngine(store, {
        symbol: 'BTCUSDT',
        persistLiveState: true,
        enableCheckpointing: true,
        nowMs: tSave + 31_000,
      });
      assert.equal(engine31.volRestoredFromCheckpoint, false);
      assert.equal(engine31.checkpointGapSec, 31);
      assert.equal(engine31.volatility.getSnapshot().coldStart, true);
      assert.equal(engine31.volatility.getSnapshot().slowReturnCount, 0);
      assert.equal(engine31.basis.getState().initialized, false);

      // Case D: gap = 35s -> full cold start
      const engine35 = new PaperTradingEngine(store, {
        symbol: 'BTCUSDT',
        persistLiveState: true,
        enableCheckpointing: true,
        nowMs: tSave + 35_000,
      });
      assert.equal(engine35.volRestoredFromCheckpoint, false);
      assert.equal(engine35.checkpointGapSec, 35);
      assert.equal(engine35.volatility.getSnapshot().coldStart, true);

      // Case E: Different symbol -> full cold start even when gap <= 30s
      const engineEth = new PaperTradingEngine(store, {
        symbol: 'ETHUSDT',
        persistLiveState: true,
        enableCheckpointing: true,
        nowMs: tSave + 5_000,
      });
      assert.equal(engineEth.volRestoredFromCheckpoint, false);
      assert.equal(engineEth.volatility.getSnapshot().coldStart, true);
    } finally {
      store.close();
    }
  });
});
