# Predict.fun 5分钟盘 写脚本前核实报告（v2.1 Pre-Flight Verification）

> 依据 Predict.fun 官方开发者文档（`dev.predict.fun` / `docs.predict.fun`）与平台规则检索整理，并配套自动化实时探针脚本 `src/scripts/preflight.ts` 用于实盘前二次实测验证。

---

## 核实总览

| 核实项 | 文档核实结果 | 与 v2.1 预注册假设的差异 / 风险 | 代码处理方案 |
| :--- | :--- | :--- | :--- |
| **1. 结算源与 S0 / 平盘规则** | 5m/15m 加密涨跌盘底层使用 `ChainlinkUpDownAdapter`（Chainlink Data Streams v3，BTC/USDT 源为 Binance top-of-book mid）或 `CRYPTO_UP_DOWN` 变体（`variantData` 显式返回 `priceFeedProvider` 如 `PYTH`/`CHAINLINK`、`priceFeedId`、`startPrice`、`endPrice`）。连续轮次中上一轮 `endPrice` 自动传递为下一轮 `startPrice` ($S_0$)。 | **⚠️ 重大差异（平盘规则）**：v2.1 预注册假设平盘 $Y=0$（Up/Down 均归零）；但 Predict.fun 公开市场规则写明 **start price == end price 时按 50-50 结算（每份赔付 \$0.50）**。 | 主轨严格保留预注册 v2.1（默认 `FLAT_PAYOUT_PRIMARY=0`），**同时在每笔成交与校准日志中双轨记录 `pnl_flat0` 与 `pnl_flat05`**；`preflight.ts` 自动拉取目标 5m 市场 `variantData` 与规则文案供人工最终确认。 |
| **2. 费用 $p$ 定义** | Maker 0%（且有返佣）；Taker 公式确认：$\text{Raw Fee} = (\text{feeRateBps}/10000)\times \min(p, 1-p)\times \text{shares}$，其中 $p\in[0,1]$ 为成交份价（概率价格）。常见 `feeRateBps=200`（2%）。邀请账号可能有 10% 折扣。 | 与 v2.1 `0.02·min(VWAP, 1-VWAP)` 公式结构一致。需实时核对目标 5m 市场的实际 `feeRateBps` 是否确为 `200`，以及多档扫单跨越 `0.50` 时逐档费与 VWAP 费的细微差别。 | 主轨严格按 v2.1 用 `feeRate * min(VWAP, 1-VWAP)`（不计推荐折扣，保守），同时记录逐档精确费 `levelFee`；若目标市场 `feeRateBps !== 200` 发出强警告。 |
| **3. L2 事件流有无 & 微观结构** | **有官方 WebSocket L2 全量快照流**：`wss://ws.predict.fun/ws`（`x-api-key` 头或 `?apiKey=`），订阅 `predictOrderbook/{marketId}`。强制要求客户端握手携带 `permessage-deflate`（RFC 7692），每 15s 必须原样回显 `heartbeat` 否则断连。盘口按 Yes（Up）轴报价，No（Down）盘口由 `1 - p` 映射。返回 `settlementsPending`（撮合后待链上确认的锁定流动性）。 | **⚠️ 两个重要发现**：<br>1. WS 主题列表中**没有独立预言机实时报价流**（仅盘口/状态/元数据变更），因此 `basis_ewma` 依赖外部预言机适配器（Pyth Hermes SSE / Chainlink Data Streams / 轮次边界 `startPrice`）。<br>2. Up/Down 市场可能配置 **speed bump（`delayMs` / `removalLockedUntil`）**，限制非 post-only 单在延迟窗口内撤单！ | 1. Node 24 原生 `WebSocket` 已实测默认发送 `permessage-deflate` 并支持 `x-api-key` 头；实现自动 15s 心跳回显与重连。<br>2. 同时记录 `asks/bids` 与 `settlementsPending`，实测是否已扣减。<br>3. `preflight.ts` 显式探测 `delayMs`，并与主轨 $\Delta t=500\text{ms}$ 及影子轨（200/800/1500ms）比对。 |
| **4. Binance 现货延迟** | 公共免费 WS 无需 Key：现货 `btcusdt@bookTicker` + `btcusdt@aggTrade`（主用，绝不用永续算 $S_t$ 或 $\sigma$）；永续 `fstream.binance.com/ws/btcusdt@bookTicker`（**仅用于 10bps 基差熔断**）。 | 需实测本机/代理（如 `127.0.0.1:7890`）到 Binance 现货与 Predict.fun WS 的时钟偏移、RTT 及事件延迟，确认 P95 是否满足同步门 2 秒绝对上限。 | `preflight.ts` 内置 15 秒实测探针：通过 Binance `/api/v3/time` 校准时钟偏移，测量现货/永续事件延迟 P50/P95/P99、跨流同步差与 Predict.fun WS 推送延迟。 |

---

## 实盘/Paper 前必跑命令

```powershell
# 1. 复制环境变量并填入 PREDICT_API_KEY（测试网可留空并将 PREDICT_NETWORK=testnet）
Copy-Item .env.example .env

# 2. 若本机通过代理访问外网（例如 127.0.0.1:7890），启用 Node 24 原生代理：
$env:NODE_USE_ENV_PROXY="1"
$env:HTTPS_PROXY="http://127.0.0.1:7890"

# 3. 运行写脚本前/开跑前实时核实探针（默认采样 15 秒）
npm run preflight
```

探针会自动输出 JSON + 终端检查清单，逐项验证：
1. `GET /v1/series?marketVariant=CRYPTO_UP_DOWN` 与 `GET /v1/markets` 返回的 5m 市场 `variantData`（`priceFeedProvider`、`startPrice`、`feeRateBps`、`delayMs`、规则说明中的 Flat 结算条款）；
2. `wss://ws.predict.fun/ws` 的 `permessage-deflate` 握手、`heartbeat` 回显、`predictOrderbook/{marketId}` L2 更新频率与 `settlementsPending` 字段语义；
3. Binance 现货 vs 永续 WebSocket 延迟分布（P50/P95/P99）、时钟偏移与跨流同步差。
