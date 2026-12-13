# 阿里云盒子部署指南（`predict-arb.zephyr110.com`）

纸盘写入进程与看板只读进程完全独立（零 IPC 耦合，读写分离）：
- `predict-paper.service`：纸盘守护进程，唯一 SQLite WAL 写入方。
- `predict-dashboard.service`：只读看板 HTTP 服务（`127.0.0.1:8787`），以 `DatabaseSync(dbPath, { readOnly: true })` 打开 SQLite 并托管 `dashboard/dist` 静态产物。
- `Caddy`：反代 `predict-arb.zephyr110.com -> 127.0.0.1:8787`，自动申请并续期 HTTPS 证书。

---

## 1. 准备代码与构建前端

```bash
# 确保 Node.js >= 24
node -v

git clone https://github.com/Zephyr-110/-predict-arb.git /opt/predict-arb
cd /opt/predict-arb

cp .env.example .env
# 编辑 .env，填入 PREDICT_API_KEY、确认 DB_PATH 与 JSONL_DIR（与旧库隔离）
nano .env

# 安装看板前端依赖并构建静态包（产物输出至 dashboard/dist）
pnpm --dir dashboard install
npm run dashboard:build
```

## 2. 安装并启动独立 systemd 服务

```bash
sudo cp deploy/systemd/predict-paper.service /etc/systemd/system/
sudo cp deploy/systemd/predict-dashboard.service /etc/systemd/system/
sudo systemctl daemon-reload

# 看板服务可先独立启动（即使无数据库也干净展示空状态）
sudo systemctl enable --now predict-dashboard
sudo systemctl enable --now predict-paper

# 检查状态
sudo systemctl status predict-dashboard predict-paper
curl -s http://127.0.0.1:8787/api/health
```

## 3. 配置 Caddy 自动 HTTPS

确认 DNS `predict-arb.zephyr110.com` A 记录已指向本机公网 IP，且阿里云安全组已放行 `80/tcp` 与 `443/tcp`：

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

访问 `https://predict-arb.zephyr110.com` 即可在桌面端与手机端查看只读看板。

## 4. 隔离验收命令

```bash
# 1) 重启纸盘不影响看板（看板继续返回 200，状态切换为延迟/离线后自动恢复实时）
sudo systemctl restart predict-paper
curl -i http://127.0.0.1:8787/api/health

# 2) 停掉看板不影响纸盘
sudo systemctl stop predict-dashboard
sudo systemctl status predict-paper
sudo systemctl start predict-dashboard
```
