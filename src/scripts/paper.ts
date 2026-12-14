import { runDailyWalkForwardFreeze } from '../analytics/walkForward.ts';
import { loadDotEnv } from '../config/envLoader.ts';
import { computeSpecHash, loadRuntimeConfig, STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { PaperTradingEngine, type ActiveRoundContext } from '../engine/paperRunner.ts';
import {
  expireUnsettledRounds,
  pollUnsettledRounds,
  recoverUnsettledRounds,
} from '../engine/settlementRecovery.ts';
import { BinanceDualFeed, calibrateBinanceClock } from '../feeds/binanceWs.ts';
import {
  PredictRoundBoundaryOracleFeed,
  PythHermesOracleFeed,
  type OracleFeedAdapter,
} from '../feeds/oracleFeed.ts';
import { PredictRestClient, type PredictMarketInfo } from '../feeds/predictRest.ts';
import { PredictWsClient } from '../feeds/predictWs.ts';
import { normalizeYesOrderbook } from '../math/orderbook.ts';
import { StrategyStore, toUtcDay } from '../storage/store.ts';

loadDotEnv();

async function main(): Promise<void> {
  const cfg = loadRuntimeConfig();
  const store = new StrategyStore(cfg.dbPath, {
    jsonlDir: cfg.jsonlDir,
    flatPayoutPrimary: cfg.flatPayoutPrimary,
  });

  const runId = `live_paper_${Date.now()}`;
  store.recordRun(runId, cfg.targetSymbol, 'LIVE_PAPER', Date.now());

  console.log(
    `[PAPER] Starting Predict.fun 5m Strategy v${STRATEGY_SPEC_V2_1.version} (specHash=${computeSpecHash()})`,
  );
  console.log(`[PAPER] ${STRATEGY_SPEC_V2_1.disclaimer}`);
  console.log(
    `[PAPER] Network=${cfg.predictNetwork} Symbol=${cfg.targetSymbol} FlatPrimary=${cfg.flatPayoutPrimary} DeductPending=${cfg.deductPendingSettlements} DB=${cfg.dbPath}`,
  );

  const today = toUtcDay(Date.now());
  const initFrozen = runDailyWalkForwardFreeze(store, today, Date.now());
  console.log(
    `[PAPER] Frozen daily params (${today}): alpha=${initFrozen.fusion.alpha.toFixed(4)}, gamma=${initFrozen.fusion.gamma.toFixed(4)}, syncGate=${initFrozen.record.syncGateMs}ms, momFirewall=${initFrozen.record.momentumFirewallEnabled}`,
  );

  const engine = new PaperTradingEngine(store, {
    flatPayoutPrimary: cfg.flatPayoutPrimary,
    oracleMode: 'BOUNDARY',
    hooks: {
      onUtcDayRollover(newUtcDay, nowMs) {
        const res = runDailyWalkForwardFreeze(store, newUtcDay, nowMs);
        console.log(
          `[WALK-FORWARD] Day ${newUtcDay} frozen: alpha=${res.fusion.alpha.toFixed(4)}, gamma=${res.fusion.gamma.toFixed(4)}, P(γ>0.10)=${((res.record.gammaProbGt010 ?? 0) * 100).toFixed(1)}%, syncGate=${res.record.syncGateMs}ms`,
        );
        return {
          fusion: res.fusion,
          syncGateMs: res.record.syncGateMs,
          momentumFirewallEnabled: res.record.momentumFirewallEnabled,
        };
      },
    },
  });

  // P0-2: Calibrate Binance server clock offset on startup (and refresh every 10 minutes)
  const syncBinanceClock = async (): Promise<void> => {
    try {
      const cal = await calibrateBinanceClock(cfg.binanceSpotRestUrl, 3);
      engine.setBinanceClockOffsetMs(cal.clockOffsetMs);
      console.log(
        `[CLOCK] Binance offset=${cal.clockOffsetMs.toFixed(1)}ms medianRTT=${cal.medianRttMs.toFixed(1)}ms`,
      );
    } catch (err) {
      console.warn(
        `[CLOCK] Binance clock calibration failed (will retry): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  await syncBinanceClock();

  const rest = new PredictRestClient(cfg);
  const predictWs = new PredictWsClient(cfg, {
    orderbookOptions: { deductPendingSettlements: cfg.deductPendingSettlements },
  });
  // P0-3 revision: Paper mode MUST pass includeAggTrade: false
  const binance = new BinanceDualFeed(cfg, { includeAggTrade: false });
  const boundaryOracle = new PredictRoundBoundaryOracleFeed();
  let activeOracle: OracleFeedAdapter = boundaryOracle;
  let pythFeedIdStarted: string | null = null;

  let currentRound: ActiveRoundContext | null = null;
  const unresolvedRounds = new Map<string, ActiveRoundContext>();

  // Recover unsettled rounds (outcome IS NULL within 24h) from SQLite after restart
  recoverUnsettledRounds({
    store,
    targetSymbol: cfg.targetSymbol,
    nowMs: Date.now(),
    unresolvedRounds,
  });

  const attachOracle = (adapter: OracleFeedAdapter): void => {
    adapter.on('print', (p) => {
      const updated = engine.onOraclePrint(p.price, p.oracleTsMs);
      if (!updated) {
        console.log(
          `[ORACLE:${adapter.providerName}] Skipped print ts=${p.oracleTsMs} (no matching historical 1s spot bar or duplicate ts)`,
        );
      }
    });
    adapter.on('error', (err) => {
      console.error(`[ORACLE:${adapter.providerName}] ${err.message}`);
    });
    adapter.start();
  };
  attachOracle(boundaryOracle);

  binance.on('spot', (ev) => {
    if (ev.source === 'bookTicker') {
      engine.onSpotTick(
        { price: ev.price, tsMs: ev.localRecvMs, bid: ev.bid, ask: ev.ask },
        ev.localRecvMs,
      );
    }
  });
  binance.on('perp', (ev) => {
    // Strictly breaker-only
    engine.onPerpPrice(ev.price);
  });
  binance.on('reconnect', ({ stream, reason, attempt }) => {
    engine.recordWsReconnect('binance');
    console.warn(`[BINANCE:${stream}] Watchdog/reconnect triggered (reason=${reason}, attempt=${attempt})`);
  });
  binance.on('error', ({ stream, error }) => {
    console.error(`[BINANCE:${stream}] ${error.message}`);
  });

  predictWs.on('open', () => {
    console.log('[PREDICT-WS] Connected (permessage-deflate active)');
  });
  predictWs.on('heartbeat', () => {
    engine.setPredictClockOffsetMs(predictWs.getClockOffsetMs());
  });
  predictWs.on('reconnectScheduled', ({ reason, attempt }) => {
    engine.recordWsReconnect('predict');
    console.warn(`[PREDICT-WS] Reconnect scheduled (reason=${reason}, attempt=${attempt})`);
  });
  // P0-3: On reconnect, wipe stale book cache and REST-align active orderbooks
  predictWs.on('reconnected', ({ marketIds }) => {
    console.warn(`[PREDICT-WS] Reconnected -> clearing cache & REST-aligning ${marketIds.join(',')}`);
    for (const mid of marketIds) {
      const round = currentRound;
      engine.bookBuffer.clearMarket(mid);
      void rest
        .getOrderbook(mid)
        .then((raw) => {
          if (currentRound !== round) return;
          const book = normalizeYesOrderbook(raw, {
            deductPendingSettlements: cfg.deductPendingSettlements,
          });
          const applied = engine.onRestOrderbook(book);
          if (!applied) {
            console.log(
              `[PREDICT-WS] Ignored stale REST backfill market=${mid} version=${book.version} (newer WS snapshot already present)`,
            );
          }
        })
        .catch((err) => {
          console.warn(
            `[PREDICT-WS] REST align failed for market ${mid}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
  });
  predictWs.on('droppedOrderbook', ({ marketId, incomingVersion, lastVersion }) => {
    console.warn(
      `[PREDICT-WS] Dropped out-of-order book market=${marketId} version=${incomingVersion} < ${lastVersion}`,
    );
  });
  // Item 8: PENDING-CMP log disabled by default; when enabled via LOG_PENDING_CMP=true, throttled to 1/60s
  const logPendingCmpEnabled = (process.env.LOG_PENDING_CMP ?? 'false').toLowerCase() === 'true';
  let lastPendingCmpLogMs = 0;
  let pendingCmpSuppressed = 0;

  predictWs.on('orderbook', ({ book }) => {
    if (logPendingCmpEnabled && book.pendingComparison) {
      const now = Date.now();
      if (now - lastPendingCmpLogMs >= 60_000) {
        const pc = book.pendingComparison;
        console.log(
          `[PENDING-CMP] market=${book.marketId} deducted=${pc.deducted} askLvls=${pc.pendingAskLevels} bidLvls=${pc.pendingBidLevels} rawAsk0=${pc.rawBestAskShares} afterDeductAsk0=${pc.afterDeductBestAskShares} suppressed=${pendingCmpSuppressed}`,
        );
        lastPendingCmpLogMs = now;
        pendingCmpSuppressed = 0;
      } else {
        pendingCmpSuppressed++;
      }
    }
    engine.onOrderbook(book);
  });
  predictWs.on('tradingStatus', ({ marketId, data }) => {
    if (currentRound && currentRound.marketId === marketId) {
      const status = String(data.tradingStatus ?? data.status ?? '').toUpperCase();
      if (status) {
        currentRound.tradingOpen = status === 'OPEN' || status === 'ACTIVE';
      }
    }
  });
  predictWs.on('marketChanged', ({ marketId, data }) => {
    const startPrice = Number(
      (data.variantData as Record<string, unknown> | undefined)?.startPrice ?? data.startPrice,
    );
    if (
      currentRound &&
      currentRound.marketId === marketId &&
      Number.isFinite(startPrice) &&
      startPrice > 0
    ) {
      // P2-2: Sync SQLite rounds.s0 alongside activeRound.s0
      engine.updateActiveRoundS0(marketId, startPrice);
      boundaryOracle.pushRoundBoundaryPrice(marketId, startPrice, currentRound.startsAtMs);
    }
  });
  predictWs.on('error', (err) => {
    console.error(`[PREDICT-WS] ${err.message}`);
  });

  const activateMarket = (m: PredictMarketInfo): void => {
    const now = Date.now();
    const startsAtMs = m.startsAtMs ?? now;
    const endsAtMs = m.endsAtMs ?? startsAtMs + STRATEGY_SPEC_V2_1.round.durationSec * 1000;
    const s0 = m.variantData?.startPrice ?? null;
    if (s0 === null || !Number.isFinite(s0) || s0 <= 0) {
      return;
    }

    if (currentRound && currentRound.marketId === m.id) return;

    if (currentRound) {
      unresolvedRounds.set(currentRound.roundId, currentRound);
      predictWs.unsubscribeMarket(currentRound.marketId);
    }

    const roundId = `${m.id}_${startsAtMs}`;
    unresolvedRounds.delete(roundId);
    const feeRateBps = m.feeRateBps ?? STRATEGY_SPEC_V2_1.trigger.defaultFeeRate * 10000;
    if (feeRateBps !== 200) {
      console.warn(`[WARN] Market ${m.id} feeRateBps=${feeRateBps} differs from default 200!`);
    }

    currentRound = {
      roundId,
      marketId: m.id,
      symbol: cfg.targetSymbol,
      startsAtMs,
      endsAtMs,
      s0,
      feeRateBps,
      delayMs: m.delayMs,
      isRemovalLocked: m.isRemovalLocked,
      priceFeedProvider: m.variantData?.priceFeedProvider ?? 'UNKNOWN',
      tradingOpen: m.tradingStatus === 'OPEN' || m.tradingStatus === 'ACTIVE' || m.status === 'OPEN',
    };

    engine.setActiveRound(currentRound);
    predictWs.subscribeMarket(m.id);
    boundaryOracle.pushRoundBoundaryPrice(m.id, s0, startsAtMs);

    if (
      (cfg.oracleProvider === 'auto' || cfg.oracleProvider === 'pyth-hermes') &&
      m.variantData?.priceFeedProvider?.toUpperCase() === 'PYTH' &&
      m.variantData.priceFeedId &&
      m.variantData.priceFeedId !== pythFeedIdStarted
    ) {
      if (activeOracle !== boundaryOracle) activeOracle.stop();
      pythFeedIdStarted = m.variantData.priceFeedId;
      activeOracle = new PythHermesOracleFeed(m.variantData.priceFeedId, cfg.pythHermesUrl);
      engine.setOracleMode('LIVE_STREAM');
      attachOracle(activeOracle);
      console.log(`[ORACLE] Attached Pyth Hermes SSE feed ${pythFeedIdStarted} (LIVE_STREAM mode)`);
    } else if (activeOracle === boundaryOracle) {
      engine.setOracleMode('BOUNDARY');
    }

    console.log(
      `[ROUND] Active market=${m.id} S0=${s0} ends=${new Date(endsAtMs).toISOString()} provider=${currentRound.priceFeedProvider} mode=${engine.getOracleMode()} feeBps=${feeRateBps} speedBump=${m.delayMs ?? 'none'}ms(locked=${m.isRemovalLocked ?? 'n/a'})`,
    );
  };

  const pollDiscovery = async (): Promise<void> => {
    try {
      const markets = await rest.discoverActive5mMarkets(cfg.targetSymbol, cfg.marketVariant);
      const now = Date.now();
      const live = markets.find(
        (m) =>
          m.endsAtMs !== null &&
          m.endsAtMs > now + 15_000 &&
          (m.startsAtMs === null || m.startsAtMs <= now + 5_000),
      );
      if (live) activateMarket(live);
    } catch (err) {
      console.error(`[DISCOVERY] ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  let settlementPolling = false;
  const pollSettlement = async (): Promise<void> => {
    const state = { store, unresolvedRounds, nowMs: Date.now() };
    if (settlementPolling) {
      expireUnsettledRounds(state);
      return;
    }

    settlementPolling = true;
    try {
      await pollUnsettledRounds({
        ...state,
        fetchMarket: (marketId) => rest.getMarket(marketId),
        onResolved: (roundId, r, endPrice, _outcome, resolvedAtMs) => {
          engine.resolveRound(roundId, endPrice, r.s0, resolvedAtMs, r.endsAtMs);
          boundaryOracle.pushRoundBoundaryPrice(r.marketId, endPrice, r.endsAtMs);
        },
      });
    } finally {
      settlementPolling = false;
    }
  };

  binance.connect();
  predictWs.connect();
  await pollDiscovery();
  await pollSettlement();

  const tickTimer = setInterval(() => {
    const now = Date.now();
    engine.onTick(now);
    if (currentRound && now > currentRound.endsAtMs + 1000) {
      unresolvedRounds.set(currentRound.roundId, currentRound);
      predictWs.unsubscribeMarket(currentRound.marketId);
      currentRound = null;
    }
  }, STRATEGY_SPEC_V2_1.round.evalIntervalMs);

  const pollTimer = setInterval(() => {
    void pollDiscovery().then(pollSettlement);
  }, 5000);

  const clockTimer = setInterval(() => {
    void syncBinanceClock();
  }, 600_000);

  const statusTimer = setInterval(() => {
    const vol = engine.volatility.getSnapshot();
    const b = engine.basis.getState();
    console.log(
      `[HEARTBEAT] coldStart=${vol.coldStart} (${vol.slowReturnCount}/60m) sigmaEff=${vol.sigmaEff.toFixed(5)} sSigma=${vol.sSigma.toFixed(3)} basisEwma=${(b.basisEwma * 1e4).toFixed(2)}bps mode=${engine.getOracleMode()} badTicks=${vol.badTicksFiltered} droppedBooks=${predictWs.droppedOutOfOrderCount}`,
    );
  }, 60_000);

  const memoryTimer = setInterval(() => {
    const { rss, heapUsed } = process.memoryUsage();
    const { marketCount, frameCount } = engine.bookBuffer.getStats();
    console.log(
      `[MEMORY] rssBytes=${rss} heapUsedBytes=${heapUsed} bookMarkets=${marketCount} bookFrames=${frameCount}`,
    );
  }, 600_000);

  const shutdown = (): void => {
    console.log('\n[PAPER] Shutting down cleanly...');
    clearInterval(tickTimer);
    clearInterval(pollTimer);
    clearInterval(clockTimer);
    clearInterval(statusTimer);
    clearInterval(memoryTimer);
    binance.close();
    predictWs.close();
    activeOracle.stop();
    boundaryOracle.stop();
    void store.flushJsonl().finally(() => {
      store.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
