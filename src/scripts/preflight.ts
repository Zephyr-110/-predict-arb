import { loadDotEnv } from '../config/envLoader.ts';
import { computeSpecHash, loadRuntimeConfig, STRATEGY_SPEC_V2_1 } from '../config/specV21.ts';
import { BinanceDualFeed, calibrateBinanceClock } from '../feeds/binanceWs.ts';
import { PredictRestClient } from '../feeds/predictRest.ts';
import { PredictWsClient } from '../feeds/predictWs.ts';
import { quantile } from '../math/stats.ts';

loadDotEnv();

async function main(): Promise<void> {
  const cfg = loadRuntimeConfig();
  const sampleSec = Number(process.argv.find((a) => a.startsWith('--sec='))?.split('=')[1] ?? '15');

  console.log('======================================================================');
  console.log(`Predict.fun 5m 写脚本前/实盘前核实探针 (Strategy v${STRATEGY_SPEC_V2_1.version}, hash=${computeSpecHash()})`);
  console.log(`Network=${cfg.predictNetwork} | Symbol=${cfg.targetSymbol} | Sample=${sampleSec}s`);
  console.log('======================================================================\n');

  const summary: Record<string, unknown> = {
    network: cfg.predictNetwork,
    symbol: cfg.targetSymbol,
    specHash: computeSpecHash(),
  };

  // --- CHECK 1 & 2: Settlement source, S0/Flat rules, feeRateBps, delayMs ---
  console.log('[1/3] 核实 Predict.fun REST: 结算源 / S0 / 平盘规则 / feeRateBps / delayMs ...');
  const rest = new PredictRestClient(cfg);
  let targetMarketId: string | null = null;

  try {
    const markets = await rest.discoverActive5mMarkets(cfg.targetSymbol, cfg.marketVariant);
    if (markets.length === 0) {
      console.log('  ⚠️ 未找到匹配的活跃 5m 市场（请检查 PREDICT_API_KEY 或 MARKET_VARIANT / 网络代理）。');
      summary.predictRest = { ok: false, active5mCount: 0 };
    } else {
      const m = markets[0]!;
      targetMarketId = m.id;
      const flat5050Mentioned = /50[-/\s]?50|0\.50|equal|tie|flat/i.test(m.rulesText);
      const feeMatchesV21 = m.feeRateBps === 200;

      console.log(`  ✅ 发现 ${markets.length} 个活跃 5m 市场，首条样本:`);
      console.log(`     marketId          = ${m.id}`);
      console.log(`     title             = ${m.title}`);
      console.log(`     status / trading  = ${m.status} / ${m.tradingStatus}`);
      console.log(`     priceFeedProvider = ${m.variantData?.priceFeedProvider ?? 'UNKNOWN'}`);
      console.log(`     priceFeedId       = ${m.variantData?.priceFeedId ?? 'N/A'}`);
      console.log(`     startPrice (S0)   = ${m.variantData?.startPrice ?? 'PENDING'}`);
      console.log(`     feeRateBps        = ${m.feeRateBps ?? 'N/A'} ${feeMatchesV21 ? '(匹配 v2.1 2%)' : '⚠️ 与 v2.1 200bps 不一致！'}`);
      console.log(`     delayMs (speedbump)= ${m.delayMs ?? 'NONE'}`);
      console.log(`     outcomes          = ${JSON.stringify(m.outcomes)}`);
      console.log(`     flat rule hint    = ${flat5050Mentioned ? '⚠️ 规则文案提及平盘/50-50，请人工确认 Flat 赔付是 0 还是 0.5！' : '未检出关键词，请手动核对 rulesText'}`);

      summary.predictRest = {
        ok: true,
        active5mCount: markets.length,
        sampleMarket: {
          id: m.id,
          title: m.title,
          feeRateBps: m.feeRateBps,
          delayMs: m.delayMs,
          outcomes: m.outcomes,
          variantData: m.variantData,
          rulesSnippet: m.rulesText.slice(0, 400),
        },
      };
    }
  } catch (err) {
    console.log(`  ❌ Predict.fun REST 探测失败: ${err instanceof Error ? err.message : String(err)}`);
    summary.predictRest = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  // --- CHECK 3: Predict.fun WS L2 Event Stream ---
  console.log('\n[2/3] 核实 Predict.fun WebSocket L2 盘口流 (permessage-deflate + heartbeat)...');
  let predictBookUpdates = 0;
  let predictHeartbeats = 0;
  let pendingSettlementSeen = false;
  const predictUpdateAgesMs: number[] = [];

  if (targetMarketId) {
    const pws = new PredictWsClient(cfg);
    pws.on('heartbeat', () => {
      predictHeartbeats++;
    });
    pws.on('orderbook', ({ raw }) => {
      predictBookUpdates++;
      predictUpdateAgesMs.push(Math.max(0, raw.localRecvMs - raw.updateTimestampMs));
      if (
        raw.settlementsPending &&
        (raw.settlementsPending.asks.length > 0 || raw.settlementsPending.bids.length > 0)
      ) {
        pendingSettlementSeen = true;
      }
    });
    pws.on('error', (err) => {
      console.log(`  ⚠️ Predict WS error: ${err.message}`);
    });
    pws.connect();
    pws.subscribeMarket(targetMarketId);

    // Run concurrently with Binance probe below
    await runBinanceProbe(cfg, sampleSec, summary);
    pws.close();

    console.log(`  Predict WS 结果 (${sampleSec}s):`);
    console.log(`     L2 快照接收数      = ${predictBookUpdates}`);
    console.log(`     Heartbeat 回显数   = ${predictHeartbeats}`);
    console.log(`     settlementsPending = ${pendingSettlementSeen ? '观测到非空挂起成交' : '采样期为空'}`);
    if (predictUpdateAgesMs.length > 0) {
      console.log(
        `     盘口事件延迟       = P50=${quantile(predictUpdateAgesMs, 0.5).toFixed(1)}ms, P95=${quantile(predictUpdateAgesMs, 0.95).toFixed(1)}ms`,
      );
    }
    summary.predictWs = {
      ok: predictBookUpdates > 0,
      bookUpdates: predictBookUpdates,
      heartbeats: predictHeartbeats,
      pendingSettlementSeen,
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
  console.log(`\n[3/3] 核实 Binance 现货/永续延迟与基差 (${sampleSec}s 实时采样)...`);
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
    console.log(`  ❌ Binance REST 时钟校准失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  const feed = new BinanceDualFeed(cfg);
  const spotEventLags: number[] = [];
  const perpSpotBpsSamples: number[] = [];
  let spotCount = 0;
  let perpCount = 0;
  let lastSpot = 0;

  feed.on('spot', (ev) => {
    spotCount++;
    lastSpot = ev.price;
    if (ev.eventTimeMs !== null) {
      // Clock-offset adjusted transit latency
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
  console.log(`     Spot ticks        = ${spotCount} | Perp ticks = ${perpCount}`);
  console.log(
    `     Spot 传输延迟     = P50=${p50?.toFixed(1) ?? 'N/A'}ms | P95=${p95?.toFixed(1) ?? 'N/A'}ms | P99=${p99?.toFixed(1) ?? 'N/A'}ms`,
  );
  console.log(
    `     |ln(Perp/Spot)|   = max ${maxAbsBps?.toFixed(2) ?? 'N/A'} bps (熔断线 10 bps)`,
  );

  summary.binance = {
    ok: spotCount > 0,
    clockOffsetMs,
    restRttMs,
    spotCount,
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
