import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readDashboardSnapshot } from '../src/dashboard/reader.ts';
import { createDashboardServer } from '../src/dashboard/server.ts';
import { runSyntheticSimulation } from '../src/engine/syntheticSim.ts';
import { StrategyStore } from '../src/storage/store.ts';

describe('Read-Only Dashboard Reader & HTTP Server Isolation', () => {
  it('Returns clean empty state with ZERO fake data when SQLite file does not exist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dash-empty-'));
    try {
      const snap = readDashboardSnapshot({
        dbPath: join(dir, 'nonexistent.sqlite'),
        jsonlDir: join(dir, 'no_logs'),
      });
      assert.equal(snap.hasData, false);
      assert.equal(snap.dbReadable, false);
      assert.equal(snap.topBar.status, 'EMPTY');
      assert.equal(snap.topBar.spotPrice, null);
      assert.equal(snap.signalsByTrack.PRIMARY_500MS!.triggerCount, 0);
      assert.equal(snap.signalsByTrack.PRIMARY_500MS!.recentSignals.length, 0);
      assert.equal(snap.calibration.gamma, null);
      assert.equal(snap.calibration.verdict, 'NO_DATA');
      assert.equal(snap.calibration.killSwitches.length, 6);
      assert.ok(snap.calibration.killSwitches.every((k) => k.status === 'pending'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Reads WAL SQLite strictly read-only alongside active writer and serves /api/dashboard & /api/health', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dash-live-'));
    const dbPath = join(dir, 'paper.sqlite');
    const jsonlDir = join(dir, 'jsonl');
    const store = new StrategyStore(dbPath, { jsonlDir });

    try {
      // Populate realistic multi-day data while writer stays OPEN (simulating live paper process!)
      runSyntheticSimulation(store, { days: 6, roundsPerDay: 12, seed: 777 });
      // Write a fresh live_state heartbeat with current timestamp
      const now = Date.now();
      store.upsertLiveState({
        updatedAtMs: now - 1000,
        processStartedAtMs: now - 7200_000,
        roundId: 'live_r1',
        marketId: '5300990',
        symbol: 'BTCUSDT',
        startsAtMs: now - 120_000,
        endsAtMs: now + 180_000,
        remainingSec: 180,
        s0: 95_000,
        spotPrice: 95_040,
        st: 95_045,
        distanceBps: 4.73,
        upAsk: 0.56,
        dnAsk: 0.45,
        upBid: 0.55,
        dnBid: 0.44,
        spread: 0.01,
        sigmaFast: 0.0011,
        sigmaSlow: 0.0012,
        sigmaEff: 0.00114,
        basisEwmaBps: 0.52,
        basisDevBps: 0.4,
        perpSpotSpreadBps: 1.8,
        coldStart: false,
        coldStartMinutes: 60,
        breakerFlags: [],
        wsReconnectCount: 2,
        predictWsReconnects: 1,
        binanceWsReconnects: 1,
        oracleMode: 'BOUNDARY',
      });
      await store.flushJsonl();
      writeFileSync(join(jsonlDir, 'extra.jsonl'), '{"ok":true}\n');

      const server = createDashboardServer({
        dbPath,
        jsonlDir,
        cacheTtlMs: 0,
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;

      try {
        const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
        assert.equal(healthRes.status, 200);
        const health = (await healthRes.json()) as {
          ok: boolean;
          readOnly: boolean;
          dbReadable: boolean;
          paperAlive: boolean;
        };
        assert.equal(health.ok, true);
        assert.equal(health.readOnly, true);
        assert.equal(health.dbReadable, true);
        assert.equal(health.paperAlive, true);

        const dashRes = await fetch(`http://127.0.0.1:${port}/api/dashboard`);
        assert.equal(dashRes.status, 200);
        const dash = (await dashRes.json()) as ReturnType<typeof readDashboardSnapshot>;

        assert.equal(dash.hasData, true);
        assert.equal(dash.topBar.status, 'LIVE');
        assert.equal(dash.topBar.roundId, 'live_r1');
        assert.equal(dash.topBar.coldStart, false);
        assert.ok(dash.signalsByTrack.PRIMARY_500MS!.triggerCount > 0);
        assert.ok(dash.signalsByTrack.PRIMARY_500MS!.recentSignals.length <= 50);
        assert.ok(dash.calibration.gamma !== null);
        assert.ok(dash.calibration.calibrationBins.length > 0);
        assert.equal(dash.calibration.killSwitches.length, 6);
        assert.equal(dash.health.wsReconnectCount, 2);
        assert.ok(dash.health.dbSizeBytes > 0);
        assert.ok(dash.health.logSizeBytes > 0);
        assert.ok((dash.health.uptimeSec ?? 0) >= 7100);

        // Reject mutating HTTP methods (strict read-only!)
        const postRes = await fetch(`http://127.0.0.1:${port}/api/dashboard`, { method: 'POST' });
        assert.equal(postRes.status, 405);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Serves built static frontend assets with SPA fallback while DB is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dash-static-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>predict-arb</title><div id="root"></div>');
    const server = createDashboardServer({
      dbPath: join(dir, 'missing.sqlite'),
      jsonlDir: join(dir, 'missing_logs'),
      staticDir: dir,
      cacheTtlMs: 0,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const rootRes = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(rootRes.status, 200);
      assert.ok((await rootRes.text()).includes('predict-arb'));

      const spaRes = await fetch(`http://127.0.0.1:${port}/any/subroute`);
      assert.equal(spaRes.status, 200);
      assert.ok((await spaRes.text()).includes('id="root"'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
