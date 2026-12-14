import assert from 'node:assert/strict';
import { it } from 'node:test';
import { PaperTradingEngine, type ActiveRoundContext } from '../src/engine/paperRunner.ts';
import { expireUnsettledRounds, pollUnsettledRounds } from '../src/engine/settlementRecovery.ts';
import { normalizeYesOrderbook } from '../src/math/orderbook.ts';
import { createPriorFusionParams } from '../src/math/probability.ts';
import { StrategyStore, toUtcDay } from '../src/storage/store.ts';

const startMs = Date.UTC(2026, 11, 14);

function makeRound(id: string, startsAtMs: number): ActiveRoundContext {
  return {
    roundId: id,
    marketId: id,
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

function addBook(engine: PaperTradingEngine, marketId: string, localRecvMs: number, mid = 0.5) {
  engine.onOrderbook(normalizeYesOrderbook({
    marketId,
    version: localRecvMs,
    updateTimestampMs: localRecvMs,
    localRecvMs,
    asks: [[mid + 0.005, 200]],
    bids: [[mid - 0.005, 200]],
  }));
}

it('Bounds book history and round caches across 320 rotations without settlement', () => {
  const store = new StrategyStore(':memory:');
  try {
    const engine = new PaperTradingEngine(store, { persistLiveState: false });
    for (let i = 0; i < 320; i++) {
      const start = startMs + 300_000 * i;
      const round = makeRound(`m${i}`, start);
      engine.setActiveRound(round);
      for (const offset of [10_000, 29_000, 31_000, 60_000]) {
        addBook(engine, round.marketId, start + offset);
      }
      engine.onSpotTick({ price: round.s0, tsMs: start + 60_000 });
      engine.onTick(start + 60_000);
      assert.deepEqual(engine.bookBuffer.getStats(), { marketCount: 1, frameCount: 3 });
      assert.equal(engine.bookBuffer.getLatest(`m${i - 1}`), null);
      assert.equal(engine.bookBuffer.getSnapshotAt(round.marketId, start + 28_999), null);
      assert.equal(
        engine.bookBuffer.getSnapshotAt(round.marketId, start + 30_000)?.localRecvMs,
        start + 29_000,
      );

      addBook(engine, round.marketId, start + 180_000);
      engine.onSpotTick({ price: round.s0, tsMs: start + 180_000 });
      engine.onTick(start + 180_000);
    }
    assert.equal(engine['capturedCalTaus'].size, 288);
    assert.equal(engine.trigger['roundLocks'].size, 288);
    assert.equal(engine['capturedCalTaus'].has('m0'), false);
    assert.equal(engine.trigger['roundLocks'].has('m0'), false);

    // Cleanup also runs when the last market expires without a replacement.
    engine.onTick(startMs + 320 * 300_000 + 60_001);
    assert.deepEqual(engine.bookBuffer.getStats(), { marketCount: 0, frameCount: 0 });
  } finally {
    store.close();
  }
});

it('Keeps a retired market through the last pending markout and replays exact as-of books', () => {
  const store = new StrategyStore(':memory:');
  try {
    const engine = new PaperTradingEngine(store, { persistLiveState: false });
    const t0 = startMs + 150_000;
    for (let s = -3660; s <= 150; s++) {
      const price = s === 150 ? 100_018 : 100_000 + (s % 2 === 0 ? 5 : -5);
      engine.onSpotTick({ price, tsMs: startMs + s * 1000 });
    }
    engine.setFrozenParams({
      fusion: { ...createPriorFusionParams(), gamma: 0.6 },
      syncGateMs: 2000,
      momentumFirewallEnabled: false,
    });
    engine.setActiveRound(makeRound('old', startMs));
    addBook(engine, 'old', t0);
    engine.onTick(t0);

    // Replace the market while its fill and markouts are still outstanding.
    engine.setActiveRound(makeRound('new', t0 + 100));
    addBook(engine, 'new', t0 + 100);
    engine.onTick(t0 + 100);
    assert.equal(engine.bookBuffer.getStats().marketCount, 2);

    addBook(engine, 'old', t0 + 499, 0.49);
    addBook(engine, 'old', t0 + 501, 0.53);
    engine.onTick(t0 + 501);
    addBook(engine, 'old', t0 + 5499, 0.52);
    addBook(engine, 'old', t0 + 5501, 0.54);
    engine.onTick(t0 + 5501);
    addBook(engine, 'old', t0 + 15499, 0.51);
    addBook(engine, 'old', t0 + 15501, 0.55);
    engine.onTick(t0 + 15501);
    assert.ok(engine.bookBuffer.getLatest('old'), 'the 1500 ms shadow still needs its markout');

    engine.onTick(t0 + 16500);
    assert.equal(engine.bookBuffer.getLatest('old'), null);
    assert.equal(engine.bookBuffer.getStats().marketCount, 1);
    const row = store.db.prepare(`
      SELECT fill_at_ms, fill_fraction, fill_ask, markout_5s_mid, markout_15s_mid
      FROM trade_signals WHERE market_id = 'old' AND track = 'PRIMARY_500MS'
    `).get();
    assert.ok(row);
    assert.equal(row.fill_at_ms, t0 + 500);
    assert.equal(row.fill_fraction, 1);
    assert.equal(row.fill_ask, 0.495);
    assert.ok(Math.abs(Number(row.markout_5s_mid) - 0.52) < 1e-9);
    assert.ok(Math.abs(Number(row.markout_15s_mid) - 0.51) < 1e-9);
  } finally {
    store.close();
  }
});

it('Expires unsettled rounds while REST is stalled and skips a reply for an expired round', async () => {
  const store = new StrategyStore(':memory:');
  try {
    const old = makeRound('old', startMs - 400_000);
    const waiting = makeRound('waiting', startMs - 350_000);
    const unresolvedRounds = new Map([[waiting.roundId, waiting], [old.roundId, old]]);
    for (const round of unresolvedRounds.values()) {
      store.upsertRound({ ...round, utcDay: toUtcDay(round.startsAtMs) });
    }
    const request = Promise.withResolvers<{ variantData: { endPrice: number } }>();
    const fetched: string[] = [];
    const resolved: string[] = [];
    const logger = { info() {}, warn() {}, error() {} };
    const state = { store, unresolvedRounds, nowMs: startMs, maxAgeMs: 60_000, logger };
    const result = pollUnsettledRounds({
      ...state,
      fetchMarket: (marketId) => {
        fetched.push(marketId);
        return request.promise;
      },
      onResolved: (roundId) => resolved.push(roundId),
    });
    assert.deepEqual([...unresolvedRounds.keys()], [waiting.roundId]);
    assert.deepEqual(expireUnsettledRounds({ ...state, nowMs: startMs + 10_001 }), [waiting.roundId]);
    assert.equal(unresolvedRounds.size, 0);

    request.resolve({ variantData: { endPrice: 100_120 } });
    const poll = await result;
    assert.deepEqual(fetched, [waiting.marketId]);
    assert.deepEqual(resolved, []);
    assert.deepEqual(poll.expiredRoundIds, [old.roundId]);
    assert.deepEqual(poll.settledRoundIds, []);
    assert.equal(store.isRoundSettled(waiting.roundId), false);
    assert.deepEqual(store.getUnsettledRounds(), []);
  } finally {
    store.close();
  }
});
