import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateDecisionGates } from '../src/analytics/decisionGates.ts';
import { computeRoundSnapshotWeight, runDailyWalkForwardFreeze } from '../src/analytics/walkForward.ts';
import { EPOCH_START_MS } from '../src/config/epoch.ts';
import { loadRuntimeConfig, STRATEGY_SPEC_V2_1 } from '../src/config/specV21.ts';
import { OrderbookHistoryBuffer, PaperTradingEngine } from '../src/engine/paperRunner.ts';
import { TriggerEngine } from '../src/engine/trigger.ts';
import { BinanceDualFeed, type WsLike } from '../src/feeds/binanceWs.ts';
import { normalizeMarket } from '../src/feeds/predictRest.ts';
import { PredictWsClient } from '../src/feeds/predictWs.ts';
import { normalizeSeparateOrderbooks, normalizeYesOrderbook } from '../src/math/orderbook.ts';
import { computeFullProbabilities, createPriorFusionParams } from '../src/math/probability.ts';
import { StrategyStore } from '../src/storage/store.ts';

class FakeSocket implements WsLike {
  public readyState = 1;
  public closedCount = 0;
  public sent: string[] = [];
  private listeners = new Map<string, Array<(ev: any) => void>>();

  public addEventListener(type: string, listener: (ev: any) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  public emit(type: string, ev: any = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }

  public send(data: string): void {
    this.sent.push(data);
  }

  public close(_code?: number, _reason?: string): void {
    this.closedCount++;
    this.readyState = 3;
    // Simulate async close event firing after watchdog already closed it
    queueMicrotask(() => {
      this.emit('close', { code: 4000, reason: 'closed' });
    });
  }
}

describe('P0 + P1 + P2 Pre-Launch Regression Suite', () => {
  // === P0-1 ===
  it('P0-1: Late oracle print (+5s while spot moves +10bps) aligns to historical 1s spot & does NOT false-trip basis breaker; missing history skips safely', () => {
    const store = new StrategyStore(':memory:');
    try {
      const engine = new PaperTradingEngine(store, { oracleMode: 'BOUNDARY' });
      const baseTs = 1_797_163_800_000;

      // Round 1 before any spot history at baseTs - 10s -> MUST safely skip without fallback to lastSpotPrice
      engine.onSpotTick({ price: 100_000, tsMs: baseTs }, baseTs);
      const skipped = engine.onOraclePrint(100_000, baseTs - 10_000);
      assert.equal(skipped, false);
      assert.equal(engine.basis.getState().initialized, false);
      assert.equal(engine.basis.evaluateBreakers(100_000, 100_000).basisDeviationTripped, false);

      // Feed 6 seconds of spot moving +10 bps from 100_000 -> 100_100
      for (let s = 0; s <= 5; s++) {
        const p = 100_000 + s * 20;
        engine.onSpotTick({ price: p, tsMs: baseTs + s * 1000 }, baseTs + s * 1000);
      }

      // First print at baseTs (spot was 100_000, oracle=100_002 => +0.2 bps)
      assert.equal(engine.onOraclePrint(100_002, baseTs), true);
      // Late print for baseTs + 1000 arrives at baseTs + 5000 when current spot is 100_100 (+10 bps away!)
      // Historical spot at baseTs + 1000 was 100_020; oracle=100_022 => +0.2 bps, NOT -9.8 bps!
      assert.equal(engine.onOraclePrint(100_022, baseTs + 1000), true);

      const br = engine.basis.evaluateBreakers(100_100, 100_100);
      assert.equal(br.basisDeviationTripped, false);
      assert.ok(br.basisInnovationBps < 1, `expected <1bps innovation, got ${br.basisInnovationBps}`);
    } finally {
      store.close();
    }
  });

  it('P0-1: BOUNDARY oracle mode logs basis deviation warning without locking primary orders, whereas LIVE_STREAM blocks', () => {
    const book = normalizeYesOrderbook({
      marketId: 'm_b',
      version: 1,
      updateTimestampMs: 1_700_000_000_000,
      localRecvMs: 1_700_000_000_050,
      asks: [[0.505, 200]],
      bids: [[0.495, 200]],
    });
    const fusion = createPriorFusionParams();
    fusion.gamma = 0.6;
    const prob = computeFullProbabilities({
      st: 100_055,
      s0: 100_000,
      sigmaEff: 0.001,
      sSigma: 0.15,
      remainingSec: 150,
      mU: book.up.mid!,
      mD: book.down.mid!,
      fusion,
    });
    const baseInput = {
      roundId: 'r_b',
      marketId: 'm_b',
      nowMs: 1_700_000_000_100,
      remainingSec: 150,
      book,
      prob,
      breakers: {
        basisDeviationTripped: true,
        perpSpotTripped: false,
        anyTripped: true,
        basisDevBps: 8,
        basisInnovationBps: 8,
        perpSpotSpreadBps: 1,
      },
      coldStart: false,
      tradingOpen: true,
      feeRate: 0.02,
      syncLagMs: 100,
      activeSyncGateMs: 2000,
      sigmaEff: 0.001,
      spotRet10s: 0,
      spotRet30s: 0,
      momentumFirewallEnabled: false,
    };

    const boundaryTrig = new TriggerEngine();
    const resBoundary = boundaryTrig.evaluate({ ...baseInput, oracleMode: 'BOUNDARY' });
    assert.equal(resBoundary.boundaryBasisWarn, true);
    assert.equal(resBoundary.exclusionReasons.includes('BASIS_DEVIATION_BREAKER'), false);
    assert.ok(resBoundary.emittedSignals.some((s) => s.track === 'PRIMARY_500MS'));

    const liveTrig = new TriggerEngine();
    const resLive = liveTrig.evaluate({ ...baseInput, oracleMode: 'LIVE_STREAM' });
    assert.equal(resLive.exclusionReasons.includes('BASIS_DEVIATION_BREAKER'), true);
    assert.equal(resLive.emittedSignals.some((s) => s.track === 'PRIMARY_500MS'), false);
    assert.ok(resLive.emittedSignals.some((s) => s.track === 'SHADOW_EXCLUDED'));
  });

  // === P0-2 ===
  it('P0-2: Quiet orderbook (5s idle) with alive heartbeat keeps syncLagMs < 2000ms and records crossFeedSkewMs separately; uncalibrated clock excluded from syncLagMs', () => {
    const store = new StrategyStore(':memory:');
    try {
      const engine = new PaperTradingEngine(store);
      const t0 = 1_797_163_800_000;
      // Book arrived 5000ms ago with 80ms transit lag
      const book = normalizeYesOrderbook({
        marketId: 'm_sync',
        version: 1,
        updateTimestampMs: t0 - 80,
        localRecvMs: t0,
        asks: [[0.51, 200]],
        bids: [[0.49, 200]],
      });

      // Now is t0 + 5000ms; Binance spot ticked 40ms ago
      const nowMs = t0 + 5000;
      engine.onSpotTick({ price: 100_000, tsMs: nowMs - 40 }, nowMs - 40);
      engine.setPredictClockOffsetMs(0);

      const syncCal = engine.computeSyncMetrics(nowMs, book);
      assert.equal(syncCal.predictClockCalibrated, true);
      assert.ok(syncCal.crossFeedSkewMs >= 4900, 'crossFeedSkewMs should capture 5s idle gap');
      assert.equal(syncCal.syncLagMs, 80, 'syncLagMs must ignore crossFeedSkewMs on quiet book');
      assert.ok(syncCal.syncLagMs < 2000);

      // When Predict clock is NOT calibrated, do NOT silently degrade to binanceTickAgeMs:
      // mark syncSampleValid=false and syncLagMs=null (while logging raw transit lag separately)
      const skewedBook = normalizeYesOrderbook({
        marketId: 'm_sync',
        version: 2,
        updateTimestampMs: t0 - 3500,
        localRecvMs: t0,
        asks: [[0.51, 200]],
        bids: [[0.49, 200]],
      });
      engine.setPredictClockOffsetMs(null);
      const syncUncal = engine.computeSyncMetrics(nowMs, skewedBook);
      assert.equal(syncUncal.predictClockCalibrated, false);
      assert.equal(syncUncal.syncSampleValid, false);
      assert.equal(syncUncal.predictTransitLagMs, 3500);
      assert.equal(syncUncal.syncLagMs, null, 'uncalibrated clock must mark syncLagMs null (not binanceTickAgeMs)');

      // Empty newly-opened book with updateTimestampMs=0 must NEVER inject epoch-1970 lag into syncLagMs
      const zeroTsBook = normalizeYesOrderbook({
        marketId: 'm_sync',
        version: 0,
        updateTimestampMs: 0,
        localRecvMs: t0,
        asks: [[0.51, 200]],
        bids: [[0.49, 200]],
      });
      engine.setPredictClockOffsetMs(0);
      const syncZeroTs = engine.computeSyncMetrics(nowMs, zeroTsBook);
      assert.equal(syncZeroTs.predictTransitLagMs, null);
      assert.equal(syncZeroTs.syncLagMs, 40);
    } finally {
      store.close();
    }
  });

  // === P0-3 ===
  it('P0-3: BinanceDualFeed includeAggTrade switch + 15s watchdog single-reconnect without dual streams', async () => {
    const sockets: FakeSocket[] = [];
    let fakeNow = 1_000_000;

    const feedPaper = new BinanceDualFeed(
      {
        targetSymbol: 'BTCUSDT',
        binanceSpotWsUrl: 'wss://stream.binance.com:9443/stream',
        binancePerpWsUrl: 'wss://fstream.binance.com/ws',
      },
      {
        includeAggTrade: false,
        stallTimeoutMs: 15_000,
        watchdogIntervalMs: 60_000,
        reconnectBaseMs: 10,
        now: () => fakeNow,
        wsFactory: () => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        },
      },
    );
    assert.equal(feedPaper.getSpotWsUrl().includes('@aggTrade'), false);
    assert.equal(feedPaper.getSpotWsUrl().includes('@bookTicker'), true);

    const feedPreflight = new BinanceDualFeed(
      {
        targetSymbol: 'BTCUSDT',
        binanceSpotWsUrl: 'wss://stream.binance.com:9443/stream',
        binancePerpWsUrl: 'wss://fstream.binance.com/ws',
      },
      { includeAggTrade: true },
    );
    assert.equal(feedPreflight.getSpotWsUrl().includes('@aggTrade'), true);

    let spotReconnectEvents = 0;
    feedPaper.on('reconnect', ({ stream }) => {
      if (stream === 'spot') spotReconnectEvents++;
    });

    feedPaper.connect();
    assert.equal(sockets.length, 2); // 1 spot + 1 perp
    const spotSock1 = sockets[0]!;
    spotSock1.emit('open');

    // Advance 16s without bookTicker -> watchdog closes spotSock1 and schedules EXACTLY 1 reconnect
    fakeNow += 16_000;
    feedPaper.checkWatchdog();
    feedPaper.checkWatchdog(); // Second check while timer pending must NOT double-trigger
    await new Promise((r) => setTimeout(r, 35));

    assert.equal(spotSock1.closedCount, 1);
    assert.equal(spotReconnectEvents, 1, 'must trigger single reconnect with zero dual streams');
    // 2 initial + 1 spot reconnect + 1 perp reconnect = 4 total (no extra duplicate!)
    assert.equal(sockets.length, 4);

    feedPaper.close();
  });

  it('P0-3: PredictWsClient drops lower-version orderbook packets and 40s watchdog reconnects single stream cleanly', async () => {
    const sockets: FakeSocket[] = [];
    let fakeNow = 2_000_000;

    const client = new PredictWsClient(
      { predictWsUrl: 'wss://ws.predict.fun/ws', predictApiKey: 'k' },
      {
        stallTimeoutMs: 40_000,
        watchdogIntervalMs: 60_000,
        reconnectBaseMs: 10,
        now: () => fakeNow,
        wsFactory: () => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        },
      },
    );

    const acceptedVersions: number[] = [];
    const droppedVersions: number[] = [];
    let reconnectedCount = 0;

    client.on('orderbook', ({ raw }) => acceptedVersions.push(raw.version));
    client.on('droppedOrderbook', ({ incomingVersion }) => droppedVersions.push(incomingVersion));
    client.on('reconnected', () => reconnectedCount++);

    client.connect();
    client.subscribeMarket('555');
    const sock1 = sockets[0]!;
    sock1.emit('open');

    // Version 10 accepted, out-of-order version 9 dropped, version 11 accepted
    sock1.emit('message', {
      data: JSON.stringify({
        type: 'M',
        topic: 'predictOrderbook/555',
        data: { version: 10, marketId: 555, updateTimestampMs: fakeNow, asks: [[0.55, 100]], bids: [[0.53, 100]] },
      }),
    });
    sock1.emit('message', {
      data: JSON.stringify({
        type: 'M',
        topic: 'predictOrderbook/555',
        data: { version: 9, marketId: 555, updateTimestampMs: fakeNow, asks: [[0.56, 100]], bids: [[0.52, 100]] },
      }),
    });
    sock1.emit('message', {
      data: JSON.stringify({
        type: 'M',
        topic: 'predictOrderbook/555',
        data: { version: 11, marketId: 555, updateTimestampMs: fakeNow, asks: [[0.54, 100]], bids: [[0.52, 100]] },
      }),
    });

    assert.deepEqual(acceptedVersions, [10, 11]);
    assert.deepEqual(droppedVersions, [9]);
    assert.equal(client.droppedOutOfOrderCount, 1);

    // Stall for 41s -> watchdog closes sock1 and opens single replacement sock2
    fakeNow += 41_000;
    client.checkWatchdog();
    client.checkWatchdog();
    await new Promise((r) => setTimeout(r, 35));

    assert.equal(sockets.length, 2, 'watchdog must spawn exactly 1 replacement socket');
    const sock2 = sockets[1]!;
    sock2.emit('open');
    assert.equal(reconnectedCount, 1);

    client.close();
  });

  it('Predict WS drops late retired-market packets without rebuilding its version cache', () => {
    const socket = new FakeSocket();
    const client = new PredictWsClient(
      { predictWsUrl: 'wss://ws.predict.fun/ws', predictApiKey: 'k' },
      { wsFactory: () => socket },
    );
    const received: string[] = [];
    client.on('orderbook', ({ marketId }) => received.push(marketId));
    client.connect();
    socket.emit('open');

    const sendBook = (marketId: string, version: number) => {
      socket.emit('message', {
        data: JSON.stringify({
          topic: `predictOrderbook/${marketId}`,
          data: { version, asks: [[0.55, 100]], bids: [[0.53, 100]] },
        }),
      });
    };

    try {
      for (let i = 0; i < 20; i++) {
        const id = String(i);
        client.subscribeMarket(id);
        sendBook(id, 1);
        assert.deepEqual(client.getSubscribedMarketIds(), [id]);
        assert.equal(client['activeTopics'].size, 4);
        assert.equal(client['lastBookVersion'].size, 1);
        client.unsubscribeMarket(id);
        sendBook(id, 2);
        assert.equal(client['activeTopics'].size, 0);
        assert.equal(client['lastBookVersion'].size, 0);
      }
      assert.deepEqual(received, Array.from({ length: 20 }, (_, i) => String(i)));
    } finally {
      client.close();
    }
  });

  // === P1-4, P1-5, P1-6, P1-7 ===
  it('P1-4/5/6/7: v2.2-prelaunch flat=0.5 alignment, nested speedBump + bump markout, no future book leak & NULL missing fill, pending settlements switch', () => {
    // P1-4: version & default flatPayoutPrimary=0.5
    assert.equal(STRATEGY_SPEC_V2_1.version, '2.2-prelaunch');
    const runtimeCfg = loadRuntimeConfig({});
    assert.equal(runtimeCfg.flatPayoutPrimary, 0.5);
    assert.equal(runtimeCfg.deductPendingSettlements, false);

    // P1-5: nested speedBump + rewards.schedule / slug window parsing
    const parsedMarket = normalizeMarket({
      id: 5300938,
      title: 'ETH Up or Down 5m',
      categorySlug: 'eth-updown-5m-1797163800',
      feeRateBps: 200,
      makerFeeBps: 0,
      speedBump: { delayMs: 150, isRemovalLocked: true, liveDelayMs: null, liveFrom: null },
      variantData: { type: 'CRYPTO_UP_DOWN', priceFeedProvider: 'CHAINLINK', startPrice: 3000 },
    });
    assert.equal(parsedMarket.delayMs, 150);
    assert.equal(parsedMarket.isRemovalLocked, true);
    assert.equal(parsedMarket.startsAtMs, 1797163800 * 1000);
    assert.equal(parsedMarket.endsAtMs, (1797163800 + 300) * 1000);

    // P1-6: OrderbookHistoryBuffer.getSnapshotAt MUST return null (never leak future arr[0])
    const buf = new OrderbookHistoryBuffer();
    const snap1000 = normalizeYesOrderbook({
      marketId: 'm_leak',
      version: 1,
      updateTimestampMs: 1000,
      localRecvMs: 1000,
      asks: [[0.55, 100]],
      bids: [[0.53, 100]],
    });
    buf.push(snap1000);
    assert.equal(buf.getSnapshotAt('m_leak', 999), null, 'must never leak future snapshot');
    assert.equal(buf.getSnapshotAt('m_leak', 1000)?.version, 1);

    // P1-7: settlementsPending comparison & switch
    const rawWithPending = {
      marketId: 'm_p',
      version: 1,
      updateTimestampMs: 1000,
      localRecvMs: 1000,
      asks: [[0.62, 1000]] as const,
      bids: [[0.60, 800]] as const,
      settlementsPending: {
        asks: [[0.62, 300]] as const,
        bids: [] as const,
      },
    };
    const noDeduct = normalizeYesOrderbook(rawWithPending, { deductPendingSettlements: false });
    assert.equal(noDeduct.up.bestAskShares, 1000);
    assert.equal(noDeduct.pendingComparison?.deducted, false);
    assert.equal(noDeduct.pendingComparison?.afterDeductBestAskShares, 700);

    const withDeduct = normalizeYesOrderbook(rawWithPending, { deductPendingSettlements: true });
    assert.equal(withDeduct.up.bestAskShares, 700);
    assert.equal(withDeduct.pendingComparison?.deducted, true);

    // End-to-end check for P1-4 (flat=0.5 alignment), P1-5 (bumpMid/bumpAsk/markoutBump), P1-6 (missing book => NULL fill)
    const store = new StrategyStore(':memory:');
    try {
      assert.equal(store.flatPayoutPrimary, 0.5);
      const engine = new PaperTradingEngine(store);
      const tStart = EPOCH_START_MS + 3_600_000;
      // Warm 61m spot so coldStart = false (sigma_eff floors at 0.0003 => +18 USD gives |deltaLogit| ~ 0.55 <= 0.65)
      let p = 100_000;
      for (let s = -3660; s <= 150; s++) {
        p = s === 150 ? 100_018 : 100_000 + (s % 2 === 0 ? 5 : -5);
        engine.onSpotTick({ price: p, tsMs: tStart + s * 1000, bid: p - 0.5, ask: p + 0.5 }, tStart + s * 1000);
      }
      engine.setFrozenParams({
        fusion: { ...createPriorFusionParams(), gamma: 0.6 },
        syncGateMs: 2000,
        momentumFirewallEnabled: false,
      });
      engine.setPredictClockOffsetMs(0);

      engine.setActiveRound({
        roundId: 'r_bump',
        marketId: 'm_bump',
        symbol: 'BTCUSDT',
        startsAtMs: tStart,
        endsAtMs: tStart + 300_000,
        s0: 100_000,
        feeRateBps: 200,
        delayMs: 150,
        isRemovalLocked: true,
        priceFeedProvider: 'CHAINLINK',
        tradingOpen: true,
      });

      const t0 = tStart + 150_000; // remainingSec = 150s
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_bump',
          version: 1,
          updateTimestampMs: t0 - 50,
          localRecvMs: t0,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t0);

      // Push +150ms bump snapshot where mid moves from 0.500 -> 0.520 (+0.020 bump drift)
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_bump',
          version: 2,
          updateTimestampMs: t0 + 140,
          localRecvMs: t0 + 150,
          asks: [[0.525, 200]],
          bids: [[0.515, 200]],
        }),
      );
      engine.processPendingExecutions(t0 + 150);

      // Simulate reconnect cache clear BEFORE +500ms fill -> bookAtFill becomes NULL!
      engine.bookBuffer.clearMarket('m_bump');
      engine.processPendingExecutions(t0 + 500);
      engine.resolveRound('r_bump', 100_000, 100_000, tStart + 301_000);

      const primaryRow = store.getResolvedTrades('PRIMARY_500MS')[0]!;
      assert.ok(primaryRow, 'primary signal must exist');
      assert.ok(Math.abs((primaryRow.bumpMid ?? 0) - 0.52) < 1e-9);
      assert.ok(Math.abs((primaryRow.bumpAsk ?? 0) - 0.525) < 1e-9);
      assert.ok(Math.abs((primaryRow.markoutBump ?? 0) - 0.02) < 1e-9);
      assert.equal(primaryRow.fillFraction, null, 'missing book at fill must store NULL, not 0');
      assert.equal(primaryRow.fillSkipReason, 'MISSING_BOOK_AT_FILL');
      assert.equal(primaryRow.pnlPrimary, null);

      const report = evaluateDecisionGates(store, { bootstrapReplicates: 100 });
      assert.equal(report.calibrationUsesFlat05, true);
      assert.equal(report.primaryMissingBookCount, 1);
      assert.ok(Math.abs((report.primaryMarkoutBumpMean ?? 0) - 0.02) < 1e-9);
      assert.ok(Number.isNaN(report.tracks[0]!.avgFillFraction), 'NULL fill excluded from unfilled denominator');
    } finally {
      store.close();
    }
  });

  // === P2 ===
  it('P2: Reason-deduped SHADOW_EXCLUDED, marketChanged s0 DB sync, strict walkForward date bound, unified flat weight, and ALTER TABLE DB migration', () => {
    // 1) Reason-deduped SHADOW_EXCLUDED allows two distinct exclusion signatures in the same round
    const trig = new TriggerEngine();
    const fusion = { ...createPriorFusionParams(), gamma: 0.7 };
    const bookWide = normalizeYesOrderbook({
      marketId: 'm_ex',
      version: 1,
      updateTimestampMs: 1000,
      localRecvMs: 1000,
      asks: [[0.52, 200]],
      bids: [[0.48, 200]], // spread 4c > 3c
    });
    const bookTight = normalizeYesOrderbook({
      marketId: 'm_ex',
      version: 2,
      updateTimestampMs: 2000,
      localRecvMs: 2000,
      asks: [[0.505, 200]],
      bids: [[0.495, 200]],
    });
    const prob = computeFullProbabilities({
      st: 100_055,
      s0: 100_000,
      sigmaEff: 0.001,
      sSigma: 0.15,
      remainingSec: 150,
      mU: 0.5,
      mD: 0.5,
      fusion,
    });
    const base = {
      roundId: 'r_dedup',
      marketId: 'm_ex',
      remainingSec: 150,
      prob,
      coldStart: false,
      tradingOpen: true,
      feeRate: 0.02,
      syncLagMs: 50,
      activeSyncGateMs: 2000,
      sigmaEff: 0.001,
      spotRet10s: 0,
      spotRet30s: 0,
      momentumFirewallEnabled: false,
    };

    const d1 = trig.evaluate({
      ...base,
      nowMs: 1000,
      book: bookWide,
      breakers: {
        basisDeviationTripped: false,
        perpSpotTripped: false,
        anyTripped: false,
        basisDevBps: 0,
        basisInnovationBps: 0,
        perpSpotSpreadBps: 0,
      },
    });
    // Repeat identical reason -> deduped (0 signals)
    const d1Repeat = trig.evaluate({
      ...base,
      nowMs: 2000,
      book: bookWide,
      breakers: {
        basisDeviationTripped: false,
        perpSpotTripped: false,
        anyTripped: false,
        basisDevBps: 0,
        basisInnovationBps: 0,
        perpSpotSpreadBps: 0,
      },
    });
    // Different reason (PERP_SPOT_SPREAD_BREAKER) in same round -> emitted!
    const d2 = trig.evaluate({
      ...base,
      nowMs: 3000,
      book: bookTight,
      breakers: {
        basisDeviationTripped: false,
        perpSpotTripped: true,
        anyTripped: true,
        basisDevBps: 0,
        basisInnovationBps: 0,
        perpSpotSpreadBps: 15,
      },
    });

    assert.equal(d1.emittedSignals.length, 1);
    assert.equal(d1Repeat.emittedSignals.length, 0);
    assert.equal(d2.emittedSignals.length, 1);
    assert.deepEqual(d2.emittedSignals[0]!.exclusionReasons, ['PERP_SPOT_SPREAD_BREAKER']);

    // 2) Unified snapshot weight helper
    assert.equal(computeRoundSnapshotWeight(5), 0.2);
    assert.equal(computeRoundSnapshotWeight(3), 0.2);
    assert.equal(computeRoundSnapshotWeight(10), 0.1);

    // 3) Legacy v2.1 DB migration (ALTER TABLE ADD COLUMN) + s0 update + strict walkForward beforeUtcDay
    const dir = mkdtempSync(join(tmpdir(), 'predict-mig-'));
    const dbFile = join(dir, 'legacy.sqlite');
    try {
      const legacy = new DatabaseSync(dbFile);
      legacy.exec(`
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
        CREATE TABLE sync_telemetry (
          id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, utc_day TEXT NOT NULL,
          round_id TEXT, binance_tick_age_ms REAL NOT NULL, predict_book_age_ms REAL NOT NULL,
          cross_feed_skew_ms REAL NOT NULL, sync_lag_ms REAL NOT NULL
        );
        INSERT INTO sync_telemetry (ts_ms, utc_day, round_id, binance_tick_age_ms, predict_book_age_ms, cross_feed_skew_ms, sync_lag_ms)
        VALUES (1000, '2026-12-14', 'r0', 50, 50, 50, 77);
      `);
      legacy.close();

      // Opening via StrategyStore auto-migrates missing columns cleanly!
      const migrated = new StrategyStore(dbFile);
      try {
        const eng = new PaperTradingEngine(migrated);
        eng.setActiveRound({
          roundId: 'r_s0',
          marketId: 'm_s0',
          symbol: 'BTCUSDT',
          startsAtMs: Date.UTC(2026, 11, 14, 0, 0, 0),
          endsAtMs: Date.UTC(2026, 11, 14, 0, 5, 0),
          s0: 99_000,
          feeRateBps: 200,
          delayMs: 150,
          isRemovalLocked: true,
          priceFeedProvider: 'CHAINLINK',
          tradingOpen: true,
        });
        assert.equal(eng.updateActiveRoundS0('m_s0', 99_123.5), true);
        const row = migrated.db
          .prepare('SELECT s0, is_removal_locked FROM rounds WHERE round_id = ?')
          .get('r_s0') as { s0: number; is_removal_locked: number };
        assert.equal(row.s0, 99_123.5);
        assert.equal(row.is_removal_locked, 1);

        // Save a future daily_params row and ensure walkForward for an earlier day ignores it!
        migrated.saveDailyParams({
          utcDay: '2026-12-20',
          frozenAtMs: Date.UTC(2026, 11, 20),
          alpha: 0,
          gamma: 0.5,
          gammaSe: 0.1,
          gammaProbGt010: 0.99,
          flatNearAlpha: 0.5,
          flatNearBeta: 99.5,
          flatFarAlpha: 0.5,
          flatFarBeta: 99.5,
          syncGateMs: 400,
          syncGateFrozen: true,
          momentumFirewallEnabled: true,
          momentumTaggedN: 60,
          momentumDiffUsd: 0.02,
          trainRounds: 100,
        });
        const frozenEarlier = runDailyWalkForwardFreeze(
          migrated,
          '2026-12-15',
          Date.UTC(2026, 11, 15),
        );
        assert.equal(frozenEarlier.record.syncGateFrozen, false, 'must NOT leak future frozen syncGate');
        assert.equal(frozenEarlier.record.momentumFirewallEnabled, false, 'must NOT leak future firewall flag');

        // Verify legacy sync_telemetry sample (77) + new sync_telemetry_1m sample both readable
        migrated.recordSyncTelemetry({
          tsMs: Date.UTC(2026, 11, 14, 0, 1, 5),
          utcDay: '2026-12-14',
          roundId: 'r_s0',
          binanceTickAgeMs: 40,
          predictBookAgeMs: 40,
          crossFeedSkewMs: 40,
          syncLagMs: 88,
        });
        const allSync = migrated.getSyncLagSamples();
        assert.ok(allSync.includes(77));
        assert.ok(allSync.includes(88));
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // === Post-review (c690ea0) Regression Tests ===
  it('Post-review #1: BinanceDualFeed watchdog uses Math.max(lastRecv, connectStart) so newly reconnected socket without messages yet does NOT immediately reconnect again (spot & perp)', async () => {
    const sockets: FakeSocket[] = [];
    let fakeNow = 5_000_000;

    const feed = new BinanceDualFeed(
      {
        targetSymbol: 'BTCUSDT',
        binanceSpotWsUrl: 'wss://stream.binance.com:9443/stream',
        binancePerpWsUrl: 'wss://fstream.binance.com/ws',
      },
      {
        includeAggTrade: false,
        stallTimeoutMs: 15_000,
        watchdogIntervalMs: 60_000,
        reconnectBaseMs: 10,
        now: () => fakeNow,
        wsFactory: () => {
          const s = new FakeSocket();
          sockets.push(s);
          return s;
        },
      },
    );

    let spotReconnects = 0;
    let perpReconnects = 0;
    feed.on('reconnect', ({ stream }) => {
      if (stream === 'spot') spotReconnects++;
      if (stream === 'perp') perpReconnects++;
    });

    feed.connect();
    const spotSock1 = sockets[0]!;
    const perpSock1 = sockets[1]!;
    spotSock1.emit('open');
    perpSock1.emit('open');

    // Step 1: Both streams receive valid messages at fakeNow
    spotSock1.emit('message', {
      data: JSON.stringify({
        stream: 'btcusdt@bookTicker',
        data: { b: '95000.0', a: '95001.0' },
      }),
    });
    perpSock1.emit('message', {
      data: JSON.stringify({ b: '95000.5', a: '95001.5' }),
    });
    assert.equal(feed.lastSpotBookTickerRecvMs, fakeNow);
    assert.equal(feed.lastPerpRecvMs, fakeNow);

    // Step 2: Go silent for 16s -> watchdog closes both & reconnects once each
    fakeNow += 16_000;
    feed.checkWatchdog();
    await new Promise((r) => setTimeout(r, 35));

    assert.equal(spotReconnects, 1);
    assert.equal(perpReconnects, 1);
    assert.equal(sockets.length, 4);

    // New sockets open at fakeNow WITHOUT receiving any messages yet
    const spotSock2 = sockets[2]!;
    const perpSock2 = sockets[3]!;
    spotSock2.emit('open');
    perpSock2.emit('open');

    // Step 3: Check watchdog immediately AND 5s later (still < 15s since connectStart!)
    // MUST NOT reconnect again even though old lastSpotBookTickerRecvMs/lastPerpRecvMs is 21s old!
    feed.checkWatchdog();
    fakeNow += 5_000;
    feed.checkWatchdog();
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(spotReconnects, 1, 'new spot socket without messages yet must NOT re-trigger watchdog');
    assert.equal(perpReconnects, 1, 'new perp socket without messages yet must NOT re-trigger watchdog');
    assert.equal(sockets.length, 4);

    // Step 4: Only after 16s of silence on the NEW socket should watchdog fire again
    fakeNow += 11_000;
    feed.checkWatchdog();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(spotReconnects, 2);
    assert.equal(perpReconnects, 2);

    feed.close();
  });

  it('Post-review #2: REST orderbook backfill compares version first and discards stale snapshot when WS already delivered a newer book', () => {
    const store = new StrategyStore(':memory:');
    try {
      const engine = new PaperTradingEngine(store);
      const wsBookV20 = normalizeYesOrderbook({
        marketId: 'm_rest',
        version: 20,
        updateTimestampMs: 2_000_000_000_000,
        localRecvMs: 2_000_000_000_050,
        asks: [[0.55, 100]],
        bids: [[0.53, 100]],
      });
      engine.onOrderbook(wsBookV20);

      // Lower-version REST response arrives late -> MUST discard
      const staleRestV19 = normalizeYesOrderbook({
        marketId: 'm_rest',
        version: 19,
        updateTimestampMs: 1_999_999_999_000,
        localRecvMs: 2_000_000_000_100,
        asks: [[0.60, 100]],
        bids: [[0.58, 100]],
      });
      assert.equal(engine.onRestOrderbook(staleRestV19), false);
      assert.equal(engine.bookBuffer.getLatest('m_rest')?.version, 20);
      assert.equal(engine.bookBuffer.getLatest('m_rest')?.up.bestAsk, 0.55);

      // Same-version REST response with older/equal timestamp -> MUST discard
      const sameVersionOlder = normalizeYesOrderbook({
        marketId: 'm_rest',
        version: 20,
        updateTimestampMs: 2_000_000_000_000,
        localRecvMs: 2_000_000_000_120,
        asks: [[0.61, 100]],
        bids: [[0.59, 100]],
      });
      assert.equal(engine.onRestOrderbook(sameVersionOlder), false);
      assert.equal(engine.bookBuffer.getLatest('m_rest')?.up.bestAsk, 0.55);

      // Newer-version REST response -> accepted
      const newerRestV21 = normalizeYesOrderbook({
        marketId: 'm_rest',
        version: 21,
        updateTimestampMs: 2_000_000_000_200,
        localRecvMs: 2_000_000_000_220,
        asks: [[0.54, 100]],
        bids: [[0.52, 100]],
      });
      assert.equal(engine.onRestOrderbook(newerRestV21), true);
      assert.equal(engine.bookBuffer.getLatest('m_rest')?.version, 21);
      assert.equal(engine.bookBuffer.getLatest('m_rest')?.up.bestAsk, 0.54);
    } finally {
      store.close();
    }
  });

  it('Post-review #3: markoutBump writes NULL when delayMs<=0 (excluded from mean) and uses de-vigged bumpMid - t0MStar when delayMs>0', () => {
    const store = new StrategyStore(':memory:');
    try {
      const engine = new PaperTradingEngine(store);
      const tStart = EPOCH_START_MS + 3_600_000;
      let p = 100_000;
      for (let s = -3660; s <= 150; s++) {
        p = s === 150 ? 100_018 : 100_000 + (s % 2 === 0 ? 5 : -5);
        engine.onSpotTick(
          { price: p, tsMs: tStart + s * 1000, bid: p - 0.5, ask: p + 0.5 },
          tStart + s * 1000,
        );
      }
      engine.setFrozenParams({
        fusion: { ...createPriorFusionParams(), gamma: 0.7 },
        syncGateMs: 2000,
        momentumFirewallEnabled: false,
      });
      engine.setPredictClockOffsetMs(0);

      // Round 1: delayMs = 0 => markoutBump MUST be NULL (not 0) and excluded from mean
      engine.setActiveRound({
        roundId: 'r_nobump',
        marketId: 'm_nobump',
        symbol: 'BTCUSDT',
        startsAtMs: tStart,
        endsAtMs: tStart + 300_000,
        s0: 100_000,
        feeRateBps: 200,
        delayMs: 0,
        priceFeedProvider: 'CHAINLINK',
        tradingOpen: true,
      });
      const t0 = tStart + 150_000;
      engine.onOrderbook(
        normalizeYesOrderbook({
          marketId: 'm_nobump',
          version: 1,
          updateTimestampMs: t0 - 20,
          localRecvMs: t0,
          asks: [[0.505, 200]],
          bids: [[0.495, 200]],
        }),
      );
      engine.onTick(t0);
      engine.processPendingExecutions(t0 + 500);
      engine.resolveRound('r_nobump', 100_010, 100_000, tStart + 301_000);

      const noBumpRow = store.getResolvedTrades('PRIMARY_500MS').find((r) => r.roundId === 'r_nobump')!;
      assert.ok(noBumpRow);
      assert.equal(noBumpRow.bumpMid, null);
      assert.equal(noBumpRow.bumpAsk, null);
      assert.equal(noBumpRow.markoutBump, null);

      const repNoBump = evaluateDecisionGates(store, { bootstrapReplicates: 50 });
      assert.equal(repNoBump.primaryMarkoutBumpMean, null, 'delayMs<=0 NULL must not pollute bump mean');

      // Round 2: delayMs = 150 with asymmetric vig (upMid=0.52, dnMid=0.50 => t0MStar=0.51 != t0Mid=0.52)
      const tStart2 = tStart + 300_000;
      for (let s = 1; s <= 150; s++) {
        const px = s === 150 ? 100_019 : 100_000 + (s % 2 === 0 ? 5 : -5);
        engine.onSpotTick(
          { price: px, tsMs: tStart2 + s * 1000, bid: px - 0.5, ask: px + 0.5 },
          tStart2 + s * 1000,
        );
      }
      engine.setActiveRound({
        roundId: 'r_vigbump',
        marketId: 'm_vigbump',
        symbol: 'BTCUSDT',
        startsAtMs: tStart2,
        endsAtMs: tStart2 + 300_000,
        s0: 100_000,
        feeRateBps: 200,
        delayMs: 150,
        priceFeedProvider: 'CHAINLINK',
        tradingOpen: true,
      });
      const t0b = tStart2 + 150_000;
      // Separate books with 2% vig: upMid=0.52, dnMid=0.50 => t0MStar = 0.5 + (0.52 - 0.50)/2 = 0.51
      engine.onOrderbook(
        normalizeSeparateOrderbooks({
          marketId: 'm_vigbump',
          version: 1,
          updateTimestampMs: t0b - 20,
          localRecvMs: t0b,
          upAsks: [[0.53, 200]],
          upBids: [[0.51, 200]],
          downAsks: [[0.51, 200]],
          downBids: [[0.49, 200]],
        }),
      );
      engine.onTick(t0b);

      // At t0 + 150ms, de-vigged mU* moves from 0.51 -> 0.53 (upMid=0.54, dnMid=0.48 => mU*=0.53)
      // Expected markoutBump = bumpMid(0.53) - t0MStar(0.51) = +0.02 (NOT 0.53 - 0.52 = +0.01!)
      engine.onOrderbook(
        normalizeSeparateOrderbooks({
          marketId: 'm_vigbump',
          version: 2,
          updateTimestampMs: t0b + 140,
          localRecvMs: t0b + 150,
          upAsks: [[0.55, 200]],
          upBids: [[0.53, 200]],
          downAsks: [[0.49, 200]],
          downBids: [[0.47, 200]],
        }),
      );
      engine.processPendingExecutions(t0b + 500);
      engine.resolveRound('r_vigbump', 100_010, 100_000, tStart2 + 301_000);

      const vigRow = store.getResolvedTrades('PRIMARY_500MS').find((r) => r.roundId === 'r_vigbump')!;
      assert.ok(vigRow);
      assert.ok(Math.abs((vigRow.bumpMid ?? 0) - 0.53) < 1e-9);
      assert.ok(
        Math.abs((vigRow.markoutBump ?? 0) - 0.02) < 1e-9,
        `expected bumpMid(0.53) - t0MStar(0.51) = 0.02, got ${vigRow.markoutBump}`,
      );

      // Mean across both rounds MUST be 0.02 (r_nobump's NULL excluded, not averaged as 0.01!)
      const repBoth = evaluateDecisionGates(store, { bootstrapReplicates: 50 });
      assert.ok(Math.abs((repBoth.primaryMarkoutBumpMean ?? 0) - 0.02) < 1e-9);
    } finally {
      store.close();
    }
  });
});
