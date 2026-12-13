# Predict.fun 5分钟盘 写脚本前 & 部署前核实报告（v2.2-prelaunch）

> 结合 Predict.fun 官方文档、Muse × Gemini 代码审查及实盘/测试网抓包核对整理（2026-12-13）。

---

## 一、核实总览与 v2.2-prelaunch 预注册纠错

| 核实项 | 实盘/测试网核实结果 | 代码与配置落定方案 |
| :--- | :--- | :--- |
| **1. 结算源 / S0 / 平盘规则** | 测试网实时抓样确认 `variantData`: `priceFeedProvider="CHAINLINK"`、`priceFeedSymbol="BTCUSDT"/"ETHUSDT"`、结算源为 Chainlink Data Streams Binance Top-of-Book mid；轮次起止时间位于 `rewards.schedule[0]` 与 `categorySlug`（如 `eth-updown-5m-1797163800`）。<br>**平盘纠错**：实盘平盘按 **50-50（\$0.50/份）** 结算（非 v2.1 初稿假设的 $Y=0$）。 | 预注册升版为 **`v2.2-prelaunch`**，默认 `FLAT_PAYOUT_PRIMARY=0.5`；`StrategyStore.flatPayoutPrimary` 改为 `public readonly`，`decisionGates` 自动透传 `useFlat05Target = (store.flatPayoutPrimary === 0.5)`，保证校准与盈亏主轨 100% 同轨（同时保留 `pnl_flat0` 对照列）。 |
| **2. 费用 $p$ 定义** | 实时 JSON 确认 `feeRateBps: 200`、`makerFeeBps: 0`、`feeExponent: 1`，Taker 公式为 `0.02 * min(p, 1-p) * shares`。 | 保持 `0.02 * min(VWAP, 1-VWAP)` 保守口径（不计推荐折扣），同步记录逐档费，非 200bps 打告警。 |
| **3. 嵌套 `speedBump`** | 实盘与测试网 JSON 均确认 `speedBump` 为嵌套对象：<br>主网 5m 实测：`{"delayMs": 150, "isRemovalLocked": true}`；<br>测试网 5m 实测：`{"delayMs": 250, "isRemovalLocked": true, "liveDelayMs": null, "liveFrom": null}`。 | `predictRest.ts` 优先解析嵌套 `raw.speedBump.delayMs` 与 `isRemovalLocked` 落盘 `rounds`；`paperRunner.ts` 抓取 `t0 + delayMs` 锚点（`bump_mid`、`bump_ask`、`markout_bump = bumpMid - t0MStar` 去水同口径，`delayMs <= 0` 写 `NULL` 不进均值），评估报表拆段输出减速带段均值与成交后 5s/15s markout。 |
| **4. `settlementsPending`** | 当前仓库未填入主网 `PREDICT_API_KEY`（主网 REST 返回 401），测试网 5m 盘无活跃挂单（orderbook 返回 404），因此**尚未在主网非空盘口中观测到 `settlementsPending` 与 `asks/bids` 的扣减关系**。 | 按 Step 0 审单要求：未实测确认前默认 **`DEDUCT_PENDING_SETTLEMENTS=false`**；`orderbook.ts` 内置 `deductPendingLevels()` 与 `pendingComparison` 对比统计，一旦 WS 收到非空 `settlementsPending` 即打印/落盘对比日志。待带主网 Key 跑通 `npm run preflight` 确认后，若确认未预扣则改 `.env` 为 `DEDUCT_PENDING_SETTLEMENTS=true` 并回填本文档。 |
| **5. 基差 / 同步门 / WS 看门狗** | Binance 现货/永续 WS 通过本地代理实测连通（8s 现货 2073 ticks，P50=308ms / P95=566ms）。实盘需防范：边界预言机晚到引发假熔断、安静盘口 `crossFeedSkewMs` 误杀、断流假活与乱序盘口包。 | 1. `onOraclePrint` 强制用 `volatility.getPriceAtMs(oracleTsMs, 1)` 回溯历史秒现货，缺失直接跳过；`BOUNDARY` 模式基差偏离仅记日志/影子标记不锁单。<br>2. `crossFeedSkewMs` 移出 `syncLagMs` 单独落盘；启动即校准 Binance 时钟偏移；Predict 传输延迟仅在心跳时钟偏移校准后才入同步门。<br>3. Binance 15s / Predict 40s 看门狗 + 单连接防双流；`includeAggTrade` 开关（paper=`false`, preflight=`true`）；Predict WS `version` 单调校验 + 重连清缓存并 REST 对齐盘口。 |

---

## 二、测试网抓包样本（2026-12-13 实测）

```json
{
  "marketId": 5300938,
  "categorySlug": "eth-updown-5m-1797163800",
  "feeRateBps": 200,
  "makerFeeBps": 0,
  "speedBump": {
    "delayMs": 250,
    "isRemovalLocked": true,
    "liveDelayMs": null,
    "liveFrom": null
  },
  "variantData": {
    "type": "CRYPTO_UP_DOWN",
    "priceFeedProvider": "CHAINLINK",
    "priceFeedSymbol": "ETHUSDT",
    "priceFeedId": "0x0003957d726a4079e3fdfb6404a0899cab55aa927d64694a9da6919b1169042b",
    "startPrice": 1470.495,
    "endPrice": null
  }
}
```

---

## 三、带主网 Key 实测确认 `settlementsPending` 的命令

```powershell
Copy-Item .env.example .env
# 在 .env 中填入 PREDICT_API_KEY=<你的主网 Key>
$env:NODE_USE_ENV_PROXY="1"
$env:HTTPS_PROXY="http://127.0.0.1:7890"
npm run preflight
```
