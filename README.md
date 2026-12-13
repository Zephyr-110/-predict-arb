# Predict.fun 5分钟盘 策略 v2.2-prelaunch 纸盘与校准评估工具

> **基线策略 v2.1**（Muse × Gemini 四轮辩论锁定，2026-12-13）→ **部署前纠错升版 `v2.2-prelaunch`**（2026-12-13：实盘平盘 50-50 纠错 + P0/P1/P2 部署前加固）。  
> **免责声明**：参数为预注册先验，未经数据验证，不构成盈利证明。本项目当前仅实现 **Paper Trading / 影子盘记录 / Walk-Forward 校准 / 判死与金丝雀晋级评估**，不执行实盘下单。

---

## v2.2-prelaunch 关键加固清单（P0 + P1 + P2）

- **P0-1 基差防假熔断**：`SpotVolatilityEngine.getPriceAtMs(tsMs, 1)` 回溯历史秒现货价计算 `bObs`，缺失直接跳过，严禁回退 `lastSpotPrice`；`BOUNDARY` 预言机模式基差超 5bps 仅打标不锁单。
- **P0-2 同步门防误杀**：`crossFeedSkewMs` 移出 `syncLagMs` 单独落盘；启动即调用 `calibrateBinanceClock()` 并每 10 分钟重校；`predictTransitLagMs` 仅在心跳时钟偏移校准后进入同步门。
- **P0-3 WS 看门狗与乱序防护**：Binance 15s / Predict 40s 看门狗主动断连单流重连（防双流）；`BinanceDualFeed` 提供 `includeAggTrade` 开关（`paper`=`false`，`preflight`=`true`）；`PredictWsClient` 执行 `version` 单调递增校验，重连自动清缓存并 REST 对齐盘口。
- **P1-4 平盘 50-50 同轨**：默认 `FLAT_PAYOUT_PRIMARY=0.5`，`StrategyStore.flatPayoutPrimary` 自动透传至 `decisionGates -> evaluateClusteredCalibration(useFlat05Target)`，交易与校准严格同轨。
- **P1-5 减速带拆段**：解析嵌套 `raw.speedBump.{delayMs, isRemovalLocked}`，抓取 `t0 + delayMs` 锚点（`bump_mid`/`bump_ask`/`markout_bump = bumpMid - t0MStar` 去水同口径，`delayMs <= 0` 记 `NULL` 不进均值），报表拆段输出减速带段均值与成交后 5s/15s markout。
- **P1-6 消除未来泄漏与缺盘口口径**：`OrderbookHistoryBuffer.getSnapshotAt` 无 `<= targetMs` 快照时严格返回 `null`；成交时刻无盘口记 `fill_fraction = NULL` 与 `fill_skip_reason = 'MISSING_BOOK_AT_FILL'`，不计入未成交分母。
- **P1-7 `settlementsPending` 开关**：未确认主网非空盘口前默认 `DEDUCT_PENDING_SETTLEMENTS=false`，并打印对比日志（见 [docs/preflight-verification.md](docs/preflight-verification.md)）。
- **P2 性能与一致性**：`sync_telemetry` 内存按分钟聚合写 `sync_telemetry_1m`、prepared statements 缓存、异步 JSONL、`SHADOW_EXCLUDED` 按原因组合去重、`marketChanged` 同步更新 `rounds.s0`、`walkForward` 严格限 `utc_day < targetUtcDay` 且统一轮次权重、老库 `ALTER TABLE ADD COLUMN` 自动兼容。

---

## 运行环境（零第三方依赖）

- **Node.js ≥ 24.0.0**（原生 TypeScript 执行、`WebSocket` + `permessage-deflate`、`node:sqlite`、`node:test`）。

---

## 常用命令

```powershell
# 1. 全量单元测试 + P0/P1/P2 回归测试
npm test

# 2. 离线 22 天多轮次全流程仿真
npm run simulate

# 3. 实盘/测试网部署前核实探针（若走本地代理请设 NODE_USE_ENV_PROXY=1）
$env:NODE_USE_ENV_PROXY="1"
$env:HTTPS_PROXY="http://127.0.0.1:7890"
node src/scripts/preflight.ts --network=testnet --sec=10
# 主网带 Key：先复制 .env.example -> .env 填入 PREDICT_API_KEY
npm run preflight

# 4. 启动实时纸盘（与旧库隔离 DB_PATH / JSONL_DIR）
npm run paper

# 5. 生成校准、减速带拆段与判死/晋级报告
npm run evaluate

# 6. 构建并启动只读前端看板（读写分离，仅读 SQLite，不碰纸盘进程）
pnpm --dir dashboard install
npm run dashboard:build
npm run dashboard
# 阿里云 Caddy 反代 predict-arb.zephyr110.com 详见 deploy/README.md
```

---

## 并行部署核对步骤（24–48h）

1. 在 `.env` 中为新纸盘设置独立的 `DB_PATH=./data/predict_v22_paper.sqlite` 与 `JSONL_DIR=./data/jsonl_v22_paper`（避免污染旧模拟/老库；若需读取老库，启动时会自动通过 `ALTER TABLE ADD COLUMN` 兼容迁移）。
2. 新纸盘与旧模拟并行运行 24–48 小时，重点核对：
   - 每日完整覆盖 288 轮无丢轮；
   - 结算 `outcome` / `Y` 与官方 `endPrice` vs `startPrice` 100% 对齐；
   - 内存无持续爬升、WS 看门狗无双流；
   - 冷启动前 60 分钟零主轨触发。
3. 核对无误后停掉旧模拟，选定干净的 **UTC 00:00** 作为正式统计起点开启全新 DB 记录。
