# Predict.fun 5分钟盘 策略 v2.1 纸盘与校准评估工具

> **策略定稿 v2.1**（Muse × Gemini 四轮辩论锁定，2026-12-13）  
> **免责声明**：参数为预注册先验，未经数据验证，不构成盈利证明。本项目当前仅实现 **Paper Trading / 影子盘记录 / Walk-Forward 校准 / 判死与金丝雀晋级评估**，不执行实盘下单。

---

## 写脚本前核实要点（详见 [docs/preflight-verification.md](docs/preflight-verification.md)）

1. **结算源与 S0 / 平盘规则**：
   - Predict.fun 5m 加密涨跌盘使用 `ChainlinkUpDownAdapter`（Chainlink Data Streams）或 `CRYPTO_UP_DOWN` 变体（`variantData` 提供 `priceFeedProvider`、`startPrice`、`endPrice`），连续轮次上一轮 `endPrice` 自动成为下一轮 `S0`。
   - **重要差异提醒**：v2.1 预注册假设平盘 $Y=0$，而 Predict.fun 公开市场规则写明 start price == end price 时 **50-50 结算（每份赔付 \$0.50）**。代码主轨默认严格遵循预注册 $Y_{\text{flat}}=0$，并在数据库与评估报告中**双轨同时记录 `pnl_flat0` 与 `pnl_flat05`**；开跑前请先运行 `npm run preflight` 确认实时目标市场条款。
2. **费用公式**：
   - Maker 0%；Taker $\text{Raw Fee} = (\text{feeRateBps}/10000) \times \min(p, 1-p) \times \text{shares}$，与 v2.1 `0.02·min(VWAP, 1-VWAP)` 一致（实时若 `feeRateBps !== 200` 会打印警告）。
3. **L2 事件流与微观结构**：
   - `wss://ws.predict.fun/ws` 提供 `predictOrderbook/{marketId}` 全量 L2 盘口流，要求 `permessage-deflate` 与每 15s 原样回显 `heartbeat`（Node 24 原生 `WebSocket` 已实测原生支持）。
   - 需通过 `preflight` 关注目标 5m 市场是否启用 **speed bump（`delayMs`）** 及 `settlementsPending`。
   - Predict.fun WS 无独立预言机实时价格流，代码已内置可插拔预言机适配器（Pyth Hermes SSE / 轮次边界 `startPrice`）。
4. **Binance 现货延迟**：
   - 现货 WS（`bookTicker`）作为 $S_t$ 与 $\sigma$ 唯一数据源（禁复制历史 K 线种子）；永续 WS 严格仅用于 `|ln(永续/现货)| > 10bps` 熔断。

---

## 零依赖运行环境

- **Node.js ≥ 24.0.0**（直接利用 Node 24 原生 TypeScript 执行、原生 `WebSocket` + `permessage-deflate`、原生 `node:sqlite` 与 `node:test`，**无需 `npm install` 任何第三方依赖**）。

---

## 常用命令

```powershell
# 1. 运行全量单元测试与集成测试
npm test

# 2. 运行离线 22 天多轮次全流程仿真（含 60m 冷启动、每日 walk-forward、聚类 bootstrap、判死/晋级评估）
npm run simulate

# 3. 实盘/纸盘前实时核实探针（需先配置 .env 中的 PREDICT_API_KEY；若走本地代理请设置 NODE_USE_ENV_PROXY=1）
Copy-Item .env.example .env
npm run preflight

# 4. 启动实时 Paper Trading + 影子盘 + 无条件 5 快照校准采集
npm run paper

# 5. 生成校准与判死/金丝雀晋级评估报告
npm run evaluate
# 或指定数据库 / 输出 JSON / 手动冻结某日 walk-forward 参数：
node src/scripts/evaluate.ts --db=./data/sim_v21.sqlite --json
```

---

## 目录结构

```text
├── docs/preflight-verification.md   # 写脚本前 4 项核实报告
├── src/
│   ├── config/specV21.ts            # v2.1 预注册锁定常量 + SHA-256 specHash + 环境配置
│   ├── math/
│   │   ├── stats.ts                 # Normal CDF / erfc / logit / logistic / PRNG / quantiles
│   │   ├── volatility.ts            # 1s 现货聚合、坏 tick 过滤、60m 冷启动、σ_fast/σ_slow/σ_eff、s_σ
│   │   ├── basis.ts                 # 仅预言机新打印更新的 60s 半衰期基差 EWMA + 5bps/10bps 双熔断
│   │   ├── probability.ts           # 3 点 Gauss-Hermite 混合、两档 Beta(0.5,99.5) 平盘率、去水与市场融合
│   │   └── orderbook.ts             # Yes->Up/Down 映射、cost0、Taker IOC L2 成交仿真与双平盘 PnL
│   ├── feeds/                       # Predict.fun REST/WS、Binance 现货/永续 WS、Pyth/边界预言机适配器
│   ├── storage/store.ts             # Node 24 原生 SQLite + JSONL 审计日志
│   ├── engine/
│   │   ├── trigger.ts               # 90-210s 双边评估、首触锁、全部排除强制影子、动量防火墙打标/激活
│   │   ├── paperRunner.ts           # WS L2 历史重构、Δt=500ms 主轨 + 影子轨、5s/15s markout、5 快照校准
│   │   └── syntheticSim.ts          # 确定性多日合成市场回放器
│   ├── analytics/
│   │   ├── walkForward.ts           # 每日 walk-forward 贝叶斯 MAP (α,γ) + 轮次聚类稳健 SE + 7日同步门冻结
│   │   ├── calibration.ts           # 轮次聚类 Bootstrap LogLoss / Brier vs 市场基线
│   │   └── decisionGates.ts         # 6 条判死门 + 6 条金丝雀晋级门 + Markdown/JSON 报告
│   └── scripts/                     # preflight / paper / evaluate / simulate CLI
└── tests/                           # 数学模型、触发与排除影子、校准与决策门测试套件
```
