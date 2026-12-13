import { createHash } from 'node:crypto';

/**
 * Predict.fun 5分钟盘 策略预注册配置 v2.2-prelaunch
 * 基线：Muse × Gemini 四轮辩论锁定 v2.1 (2026-12-13)
 * Pre-launch 纠错变更 (2026-12-13)：
 *   实盘核对确认 Predict.fun 5m 盘 startPrice == endPrice（平盘）按 50-50 结算（每份赔付 $0.50），
 *   将默认 FLAT_PAYOUT_PRIMARY 由 0.0 修正为 0.5，并使校准目标 yUpFlat05 与盈亏主轨同轨；
 *   同时保留 flatPayoutLockedV21=0.0 作为双轨历史对照列。
 * 参数为预注册先验，未经数据验证，不构成盈利证明。
 */
export const STRATEGY_SPEC_V2_2_PRELAUNCH = Object.freeze({
  version: '2.2-prelaunch',
  baselineVersion: '2.1',
  lockedDate: '2026-12-13',
  sourceRef: 'https://gemini.google.com/app/6abdff6e78d6d34c',
  prelaunchChangeNote:
    '实盘平盘 50-50 纠错：FLAT_PAYOUT_PRIMARY 默认由 0.0 升为 0.5，校准与交易主轨严格同轨。',
  disclaimer: '参数为预注册先验，未经数据验证，不构成盈利证明。',

  round: Object.freeze({
    durationSec: 300,
    evalWindowMinRemainingSec: 90,
    evalWindowMaxRemainingSec: 210,
    evalIntervalMs: 1000,
    calibrationTargetTauSec: Object.freeze([240, 180, 120, 60, 30] as const),
    calibrationSnapshotWeight: 0.2, // 每轮5快照各权1/5
  }),

  basis: Object.freeze({
    halfLifeSec: 60,
    updateOnlyOnNewOraclePrint: true,
    basisDeviationBreakerBps: 5, // |basis - ewma| > 5bps -> LIVE_STREAM 禁单只影子；BOUNDARY 仅打标不锁单
    perpSpotSpreadBreakerBps: 10, // |ln(perp/spot)| > 10bps -> 禁单只影子
    historicalSpotToleranceSec: 1, // onOraclePrint 回溯 oneSecBars 容差 ±1s，缺失即跳过
  }),

  volatility: Object.freeze({
    aggregationSec: 1,
    allowKlineHistorySeed: false, // 禁复制K线种子
    coldStartMinutes: 60, // 冷启动攒满60分钟
    fastReturnIntervalSec: 10,
    fastHalfLifeSec: 180, // 半衰期3分钟
    fastScaleToPerMin: Math.sqrt(6), // √EWMA(r_10s²)·√6
    slowReturnIntervalSec: 60,
    slowWindowMinutes: 60,
    fastVarianceWeight: 0.65,
    slowVarianceWeight: 0.35,
    sigmaEffMin: 0.0003,
    sigmaEffMax: 0.005,
    sSigmaMultiplier: 0.5,
    sSigmaMin: 0.1,
    sSigmaMax: 0.25,
    // Bad tick filter guardrails
    maxSingleTickLogReturn: 0.015, // 1.5% in 1s flagged for confirmation
    maxSingleTickSigmaMultiple: 10,
    maxBookSpreadBps: 50,
  }),

  probability: Object.freeze({
    drift: 0, // 漂移=0，动量不进
    ghNodes: Object.freeze([-Math.sqrt(3), 0, Math.sqrt(3)] as const),
    ghWeights: Object.freeze([1 / 6, 2 / 3, 1 / 6] as const),
    flatPriorMean: 0.005,
    flatPriorAlpha: 0.5, // Beta(0.5, 99.5)
    flatPriorBeta: 99.5,
    flatTierZThreshold: 0.5, // 两档更新: |z| <= 0.5 (NEAR) vs |z| > 0.5 (FAR)
    alphaPriorMean: 0.0,
    alphaPriorStd: 0.1, // N(0, 0.10^2)
    gammaPriorMean: 0.3,
    gammaPriorStd: 0.5, // weakly informative prior (mean 0.30) so 14-day K3 kill switch has statistical power
    gammaMin: 0.0,
    gammaMax: 1.0,
    logitClampEps: 1e-6,
  }),

  trigger: Object.freeze({
    primaryNetEdgeMin: 0.02, // 2.0% 固定
    shadowNetEdgeThresholds: Object.freeze([0.01, 0.03] as const), // 影子 1% / 3%
    maxAbsDeltaLogit: 0.65,
    askMin: 0.15,
    askMax: 0.85,
    maxSpread: 0.03, // <= 3¢
    orderSizeShares: 1, // q = 1
    depthOrderMultiplier: 3, // 3 * q * ask
    depthMinUsd: 25, // $25
    defaultFeeRate: 0.02, // 200 bps
    syncGateMeasureDays: 7, // 同步门先测7天再冻结
    syncGateHardCapMs: 2000, // 绝对上限2秒
    firstTouchLockPerRound: true,
    momentumFirewallMinSamples: 50, // n >= 50
    momentumFirewallMinDiffUsd: 0.01, // 差 >= 1¢
    momentumLookbackSec: 30,
    momentumAdverseZThreshold: 1.5,
  }),

  execution: Object.freeze({
    orderType: 'TAKER_IOC' as const,
    primaryLatencyMs: 500, // Δt=500ms 预注册唯一主轨
    shadowLatenciesMs: Object.freeze([0, 200, 800, 1500] as const),
    markoutHorizonsMs: Object.freeze([5000, 15000] as const),
    flatPayoutPrimaryDefault: 0.5, // v2.2-prelaunch 默认 50-50（实盘平盘规则对齐）
    flatPayoutLockedV21: 0.0, // v2.1 历史对照组
    flatPayoutFiftyFifty: 0.5, // 实盘 50-50 规则
  }),

  decisionGates: Object.freeze({
    kill: Object.freeze({
      calibrationMinDays: 5, // 5天后 ΔLL CI下界 > 0
      markoutFastKillMinTrades: 80, // 80笔成交 markout 快杀
      gammaMinDays: 14, // 14天 γ 后验 P(γ>0.10) < 10%
      gammaThreshold: 0.1,
      gammaMinProb: 0.1,
      evMinTrades: 150, // 150笔 P(EV>0) < 10%
      evMinProb: 0.1,
      triggersMinDays: 14, // 14天触发 < 30
      triggersMinCount: 30,
      syncP95MaxMs: 2000, // 同步 P95 > 2s
    }),
    canaryPromotion: Object.freeze({
      minDays: 21, // >= 21天
      minFilledTrades: 300, // 成交 >= 300
      minEvPositiveProb: 0.9, // P(EV>0) >= 90%
      requirePositiveMarkout: true, // markout > 0
      minShadow800msEv: -0.005, // 800ms轨 EV > -0.005
      minGamma: 0.15, // γ > 0.15
    }),
    bootstrapReplicates: 2000,
    bootstrapSeed: 20261213,
  }),
});

/** Backwards-compatible alias pointing to the active pre-registered spec (v2.2-prelaunch). */
export const STRATEGY_SPEC_V2_1 = STRATEGY_SPEC_V2_2_PRELAUNCH;

export type StrategySpec = typeof STRATEGY_SPEC_V2_2_PRELAUNCH;

export function computeSpecHash(spec: StrategySpec = STRATEGY_SPEC_V2_2_PRELAUNCH): string {
  return createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 16);
}

export interface RuntimeConfig {
  predictNetwork: 'mainnet' | 'testnet';
  predictApiKey: string;
  predictRestUrl: string;
  predictWsUrl: string;
  targetSymbol: string;
  marketSearchQuery: string;
  marketVariant: string;
  binanceSpotRestUrl: string;
  binanceSpotWsUrl: string;
  binancePerpWsUrl: string;
  oracleProvider: 'auto' | 'pyth-hermes' | 'predict-round-boundary' | 'chainlink-ds';
  pythHermesUrl: string;
  flatPayoutPrimary: number;
  deductPendingSettlements: boolean;
  dataDir: string;
  dbPath: string;
  jsonlDir: string;
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const network = env.PREDICT_NETWORK === 'testnet' ? 'testnet' : 'mainnet';
  const defaultRest =
    network === 'testnet' ? 'https://api-testnet.predict.fun' : 'https://api.predict.fun';
  const defaultWs =
    network === 'testnet' ? 'wss://ws-testnet.predict.fun/ws' : 'wss://ws.predict.fun/ws';

  const oracleRaw = env.ORACLE_PROVIDER ?? 'auto';
  const oracleProvider =
    oracleRaw === 'pyth-hermes' ||
    oracleRaw === 'predict-round-boundary' ||
    oracleRaw === 'chainlink-ds'
      ? oracleRaw
      : 'auto';

  const flatPrimaryRaw = Number(
    env.FLAT_PAYOUT_PRIMARY ?? String(STRATEGY_SPEC_V2_2_PRELAUNCH.execution.flatPayoutPrimaryDefault),
  );
  const flatPayoutPrimary =
    Number.isFinite(flatPrimaryRaw) && flatPrimaryRaw >= 0 && flatPrimaryRaw <= 1
      ? flatPrimaryRaw
      : STRATEGY_SPEC_V2_2_PRELAUNCH.execution.flatPayoutPrimaryDefault;

  const deductPendingSettlements =
    (env.DEDUCT_PENDING_SETTLEMENTS ?? 'false').toLowerCase() === 'true';

  return {
    predictNetwork: network,
    predictApiKey: env.PREDICT_API_KEY ?? '',
    predictRestUrl: (env.PREDICT_REST_URL ?? defaultRest).replace(/\/+$/, ''),
    predictWsUrl: env.PREDICT_WS_URL ?? defaultWs,
    targetSymbol: (env.TARGET_SYMBOL ?? 'BTCUSDT').toUpperCase(),
    marketSearchQuery: env.MARKET_SEARCH_QUERY ?? '5m',
    marketVariant: env.MARKET_VARIANT ?? 'CRYPTO_UP_DOWN',
    binanceSpotRestUrl: (env.BINANCE_SPOT_REST_URL ?? 'https://api.binance.com').replace(
      /\/+$/,
      '',
    ),
    binanceSpotWsUrl: env.BINANCE_SPOT_WS_URL ?? 'wss://stream.binance.com:9443/stream',
    binancePerpWsUrl: env.BINANCE_PERP_WS_URL ?? 'wss://fstream.binance.com/ws',
    oracleProvider,
    pythHermesUrl: (env.PYTH_HERMES_URL ?? 'https://hermes.pyth.network').replace(/\/+$/, ''),
    flatPayoutPrimary,
    deductPendingSettlements,
    dataDir: env.DATA_DIR ?? './data',
    dbPath: env.DB_PATH ?? './data/predict_v22_paper.sqlite',
    jsonlDir: env.JSONL_DIR ?? './data/jsonl_v22_paper',
  };
}
