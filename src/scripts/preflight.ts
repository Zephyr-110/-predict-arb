import { loadDotEnv } from '../config/envLoader.ts';
import { computeSpecHash, loadRuntimeConfig, STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { BinanceDualFeed, calibrateBinanceClock } from '../feeds/binanceWs.ts';
import { PredictRestClient } from '../feeds/predictRest.ts';
import { PredictWsClient } from '../feeds/predictWs.ts';
import { quantile } from '../math/stats.ts';

loadDotEnv();

function getArg(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

async function main(): Promise<void> {
  const networkArg = getArg('--network=');
  if (networkArg === 'testnet' || networkArg === 'mainnet') {
    process.env.PREDICT_NETWORK = networkArg;
  }
  const symbolArg = getArg('--symbol=');
  if (symbolArg) process.env.TARGET_SYMBOL = symbolArg;

  const cfg = loadRuntimeConfig();
  const sampleSec = Number(getArg('--sec=') ?? '15');

  console.log('======================================================================');
  console.log(
    `Predict.fun 5m 写脚本前/部署前核实探针 (Strategy v${STRATEGY_SPEC_V2_1.version}, hash=${computeSpecHash()})`,
  );
  console.log(
    `Network=${cfg.predictNetwork} | Symbol=${cfg.targetSymbol} | Sample=${sampleSec}s | DeductPending=${cfg.deductPendingSettlements}`,
  );
  console.log('======================================================================\n');

  const summary: Record<string, unknown> = {
    network: cfg.predictNetwork,
    symbol: cfg.targetSymbol,
    specVersion: STRATEGY_SPEC_V2_1.version,
    specHash: computeSpecHash(),
    deductPendingSettlements: cfg.deductPendingSettlements,
  };

  // --- CHECK 1 & 2: Settlement source, S0/Flat rules, feeRateBps, nested speedBump ---
  console.log('[1/3] 核实 Predict.fun REST: 结算源 / S0 / 平盘规则 / feeRateBps / 嵌套 speedBump ...');
  const rest = new PredictRestClient(cfg);
  let targetMarketId: string | null = null;

  try {
    let markets = await rest.discoverActive5mMarkets(cfg.targetSymbol, cfg.marketVariant);
    if (markets.length === 0) {
      // Fallback: inspect any active CRYPTO_UP_DOWN market (e.g., ETH 5m or BTC 15m on testnet)
      const fallback = await rest.discoverActive5mMarkets('ETHUSDT', cfg.marketVariant);
      if (fallback.length > 0) {
        console.log(`  ℹ️ 未发现 ${cfg.targetSymbol} 5m 市场，回退抓样 ETH 5m 市场核对 JSON 结构。`);
        markets = fallback;
      }
    }

    if (markets.length === 0) {
      console.log('  ⚠️ 未找到匹配的活跃 5m 市场（请检查 PREDICT_API_KEY 或 --network=testnet / 代理）。');
      summary.predictRest = { ok: false, active5mCount: 0 };
    } else {
      const now = Date.now();
      const picked =
        markets.find(
          (m) => m.startsAtMs !== null && m.endsAtMs !== null && m.startsAtMs <= now && now < m.endsAtMs,
        ) ?? markets[0]!;
      // Fetch full detail endpoint so nested speedBump & variantData are guaranteed complete
      const m = await rest.getMarket(picked.id).catch(() => picked);
      targetMarketId = m.id;
      const flat5050Mentioned = /50[-/\s]?50|0\.50|equal|tie|flat/i.test(m.rulesText);
      const feeMatchesV21 = m.feeRateBps === 200;

      console.log(`  ✅ 发现 ${markets.length} 个活跃 5m 市场，抓样详情:`);
      console.log(`     marketId          = ${m.id}`);
      console.log(`     title / slug      = ${m.title} (${m.categorySlug || m.slug})`);
      console.log(`     window            = ${m.startsAtMs ? new Date(m.startsAtMs).toISOString() : 'N/A'} -> ${m.endsAtMs ? new Date(m.endsAtMs).toISOString() : 'N/A'}`);
      console.log(`     status / trading  = ${m.status} / ${m.tradingStatus}`);
      console.log(`     priceFeedProvider = ${m.variantData?.priceFeedProvider ?? 'UNKNOWN'}`);
      console.log(`     priceFeedId       = ${m.variantData?.priceFeedId ?? 'N/A'}`);
      console.log(`     startPrice (S0)   = ${m.variantData?.startPrice ?? 'PENDING'}`);
      console.log(
        `     feeRateBps / maker= ${m.feeRateBps ?? 'N/A'} / ${m.makerFeeBps ?? 'N/A'} ${feeMatchesV21 ? '(匹配 200bps)' : '⚠️ 非 200bps！'}`,
      );
      console.log(
        `     speedBump (raw)   = ${JSON.stringify(m.speedBump)} (delayMs=${m.delayMs ?? 'NONE'}, isRemovalLocked=${m.isRemovalLocked ?? 'N/A'})`,
      );
      console.log(`     outcomes          = ${JSON.stringify(m.outcomes)}`);
      console.log(
        `     flat rule hint    = ${flat5050Mentioned ? '检出平盘/相等条款，请核对 rulesSnippet' : '未检出关键词'}`,
      );

      let restOrderbookSample: unknown = null;
      try {
        const ob = await rest.getOrderbook(m.id);
        restOrderbookSample = {
          version: ob.version,
          updateTimestampMs: ob.updateTimestampMs,
          topAsks: ob.asks.slice(0, 3),
          topBids: ob.bids.slice(0, 3),
          settlementsPending: ob.settlementsPending ?? null,
        };
        console.log(`     REST orderbook    = ${JSON.stringify(restOrderbookSample)}`);
      } catch (obErr) {
        restOrderbookSample = { error: obErr instanceof Error ? obErr.message : String(obErr) };
        console.log(`     REST orderbook    = ${(restOrderbookSample as { error: string }).error}`);
      }

      summary.predictRest = {
        ok: true,
        active5mCount: markets.length,
        sampleMarket: {
          id: m.id,
          title: m.title,
          categorySlug: m.categorySlug,
          startsAtIso: m.startsAtMs ? new Date(m.startsAtMs).toISOString() : null,
          endsAtIso: m.endsAtMs ? new Date(m.endsAtMs).toISOString() : null,
          feeRateBps: m.feeRateBps,
          makerFeeBps: m.makerFeeBps,
          speedBumpRaw: m.raw.speedBump ?? null,
          delayMs: m.delayMs,
          isRemovalLocked: m.isRemovalLocked,
          outcomes: m.outcomes,
          variantData: m.variantData,
          rulesSnippet: m.rulesText.slice(0, 400),
          restOrderbookSample,
        },
      };
    }
  } catch (err) {
    console.log(`  ❌ Predict.fun REST 探测失败: ${err instanceof Error ? err.message : String(err)}`);
    summary.predictRest = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  // --- CHECK 3: Predict.fun WS L2 Event Stream ---
  console.log('\n[2/3] 核实 Predict.fun WebSocket L2 盘口流 (permessage-deflate + heartbeat + settlementsPending)...');
  let predictBookUpdates = 0;
  let predictHeartbeats = 0;
  let pendingSettlementSeen = false;
  let rawPendingSample: unknown = null;
  let pendingComparisonSample: unknown = null;
  const predictUpdateAgesMs: number[] = [];

  if (targetMarketId) {
    const pws = new PredictWsClient(cfg, {
      orderbookOptions: { deductPendingSettlements: cfg.deductPendingSettlements },
    });
    pws.on('heartbeat', () => {
      predictHeartbeats++;
    });
    pws.on('orderbook', ({ raw, book }) => {
      predictBookUpdates++;
      if (raw.updateTimestampMs > 1_000_000_000_000) {
        const offset = pws.getClockOffsetMs();
        const transitMs =
          offset !== null
            ? Math.max(0, raw.localRecvMs + offset - raw.updateTimestampMs)
            : Math.max(0, raw.localRecvMs - raw.updateTimestampMs);
        predictUpdateAgesMs.push(transitMs);
      }

      if (
        raw.settlementsPending &&
        (raw.settlementsPending.asks.length > 0 || raw.settlementsPending.bids.length > 0)
      ) {
        pendingSettlementSeen = true;
        if (!rawPendingSample) {
          rawPendingSample = {
            version: raw.version,
            topAsks: raw.asks.slice(0, 3),
            topBids: raw.bids.slice(0, 3),
            settlementsPending: raw.settlementsPending,
          };
          pendingComparisonSample = book.pendingComparison;
        }
      }
    });
    pws.on('error', (err) => {
      console.log(`  ⚠️ Predict WS error: ${err.message}`);
    });
    pws.connect();
    pws.subscribeMarket(targetMarketId);

    await runBinanceProbe(cfg, sampleSec, summary);
    const clockOffsetMs = pws.getClockOffsetMs();
    pws.close();

    console.log(`  Predict WS 结果 (${sampleSec}s):`);
    console.log(`     L2 快照接收数      = ${predictBookUpdates}`);
    console.log(`     Heartbeat 回显数   = ${predictHeartbeats} (clockOffset=${clockOffsetMs?.toFixed(1) ?? 'N/A'}ms)`);
    console.log(`     settlementsPending = ${pendingSettlementSeen ? JSON.stringify(rawPendingSample) : '采样期为空'}`);
    if (predictUpdateAgesMs.length > 0) {
      console.log(
        `     盘口传输延迟       = P50=${quantile(predictUpdateAgesMs, 0.5).toFixed(1)}ms, P95=${quantile(predictUpdateAgesMs, 0.95).toFixed(1)}ms`,
      );
    }
    summary.predictWs = {
      ok: predictBookUpdates > 0 || predictHeartbeats > 0,
      bookUpdates: predictBookUpdates,
      heartbeats: predictHeartbeats,
      clockOffsetMs,
      pendingSettlementSeen,
      rawPendingSample,
      pendingComparisonSample,
      lagP50Ms: predictUpdateAgesMs.length > 0 ? quantile(predictUpdateAgesMs, 0.5) : null,
      lagP95Ms: predictUpdateAgesMs.length > 0 ? quantile(predictUpdateAgesMs, 0.95) : null,
    };
  } else {
    console.log('  ⏭️ 跳过 Predict WS（未获取到活跃 marketId）。');
    await runBinanceProbe(cfg, sampleSec, summary);
  }

  console.log('\n======================================================================');
  console.log('完整 JSON 探针摘要:');
  console.log(JSON.stringify(summary, null, 2));
}

async function runBinanceProbe(
  cfg: ReturnType<typeof loadRuntimeConfig>,
  sampleSec: number,
  summary: Record<string, unknown>,
): Promise<void> {
  console.log(`\n[3/3] 核实 Binance 现货/永续延迟与基差 (${sampleSec}s 实时采样, includeAggTrade=true)...`);
  let clockOffsetMs = 0;
  let restRttMs: number | null = null;
  try {
    const cal = await calibrateBinanceClock(cfg.binanceSpotRestUrl, 3);
    clockOffsetMs = cal.clockOffsetMs;
    restRttMs = cal.medianRttMs;
    console.log(
      `  ✅ 时钟校准 (/api/v3/time): clockOffset=${clockOffsetMs.toFixed(1)}ms, medianRTT=${restRttMs.toFixed(1)}ms`,
    );
  } catch (err) {
    console.log(
      `  ❌ Binance REST 时钟校准失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // P0-3 revision: preflight explicitly enables includeAggTrade=true to measure `E` latency
  const feed = new BinanceDualFeed(cfg, { includeAggTrade: true });
  const spotEventLags: number[] = [];
  const perpSpotBpsSamples: number[] = [];
  let spotBookTickerCount = 0;
  let spotAggTradeCount = 0;
  let perpCount = 0;
  let lastSpot = 0;

  feed.on('spot', (ev) => {
    if (ev.source === 'bookTicker') {
      spotBookTickerCount++;
      lastSpot = ev.price;
    } else {
      spotAggTradeCount++;
    }
    if (ev.eventTimeMs !== null) {
      const adjustedLocalMs = ev.localRecvMs + clockOffsetMs;
      spotEventLags.push(Math.max(0, adjustedLocalMs - ev.eventTimeMs));
    }
  });
  feed.on('perp', (ev) => {
    perpCount++;
    if (lastSpot > 0) {
      perpSpotBpsSamples.push(Math.log(ev.price / lastSpot) * 1e4);
    }
  });
  feed.on('error', ({ stream, error }) => {
    console.log(`  ⚠️ Binance ${stream} WS error: ${error.message}`);
  });

  feed.connect();
  await new Promise((r) => setTimeout(r, sampleSec * 1000));
  feed.close();

  const p50 = spotEventLags.length > 0 ? quantile(spotEventLags, 0.5) : null;
  const p95 = spotEventLags.length > 0 ? quantile(spotEventLags, 0.95) : null;
  const p99 = spotEventLags.length > 0 ? quantile(spotEventLags, 0.99) : null;
  const maxAbsBps =
    perpSpotBpsSamples.length > 0
      ? Math.max(...perpSpotBpsSamples.map((x) => Math.abs(x)))
      : null;

  console.log(`  Binance WS 结果 (${sampleSec}s):`);
  console.log(
    `     Spot bookTicker   = ${spotBookTickerCount} | aggTrade = ${spotAggTradeCount} | Perp = ${perpCount}`,
  );
  console.log(
    `     Spot 传输延迟     = P50=${p50?.toFixed(1) ?? 'N/A'}ms | P95=${p95?.toFixed(1) ?? 'N/A'}ms | P99=${p99?.toFixed(1) ?? 'N/A'}ms`,
  );
  console.log(
    `     |ln(Perp/Spot)|   = max ${maxAbsBps?.toFixed(2) ?? 'N/A'} bps (熔断线 10 bps)`,
  );

  summary.binance = {
    ok: spotBookTickerCount > 0,
    clockOffsetMs,
    restRttMs,
    spotBookTickerCount,
    spotAggTradeCount,
    perpCount,
    spotLagP50Ms: p50,
    spotLagP95Ms: p95,
    spotLagP99Ms: p99,
    maxAbsPerpSpotBps: maxAbsBps,
  };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
