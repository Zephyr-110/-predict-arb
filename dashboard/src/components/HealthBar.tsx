import type { DashboardHealth } from '../types.ts';
import { fmtBps, fmtBytes, fmtDuration, fmtNum } from '../utils/format.ts';

interface HealthBarProps {
  health: DashboardHealth;
  lastUpdatedAt: number | null;
}

export function HealthBar({ health, lastUpdatedAt }: HealthBarProps) {
  const uptimeStatus = health.paperAlive ? 'ok' : 'pending';
  const reconnectStatus =
    health.wsReconnectCount === null
      ? 'pending'
      : health.wsReconnectCount === 0
        ? 'ok'
        : health.wsReconnectCount >= 10
          ? 'warn'
          : 'ok';

  const occ = health.capitalOccupancy;

  return (
    <footer className="health-bar surface" aria-label="系统健康账">
      <div className="health-item">
        <span className="metric-label">进程运行时长</span>
        <span className="health-val mono">
          <span className={`dot is-${uptimeStatus}`} />
          {health.paperAlive ? fmtDuration(health.uptimeSec) : '纸盘未运行'}
        </span>
      </div>

      <div
        className="health-item"
        title={
          health.syncWarning
            ? `${health.syncWarning}（有效n=${health.syncSampleCount}, 不可信n=${health.syncInvalidSampleCount}）；全干净段精确 K6 裁决请以 npm run evaluate 为准`
            : `近14天1m聚合近似值（有效n=${health.syncSampleCount}${health.syncInvalidSampleCount > 0 ? `, 不可信n=${health.syncInvalidSampleCount}` : ''}）；全干净段精确 K6 裁决请以 npm run evaluate 为准`
        }
      >
        <span className="metric-label">同步延迟 P95 (14d近似)</span>
        <span className="health-val mono">
          <span className={`dot is-${health.syncStatus}`} />
          {health.syncP95Ms !== null
            ? `${health.syncP95Ms.toFixed(0)} ms`
            : health.syncWarning !== null
              ? '未校准'
              : '—'}
          {health.syncWarning !== null ? (
            <span className="dim">
              {' '}
              (不可信{health.syncInvalidSampleCount > 0 ? ` n=${health.syncInvalidSampleCount}` : ''})
            </span>
          ) : (
            health.syncP50Ms !== null && (
              <span className="dim"> (P50 {health.syncP50Ms.toFixed(0)})</span>
            )
          )}
        </span>
      </div>

      <div className="health-item">
        <span className="metric-label">WS 重连次数</span>
        <span className="health-val mono">
          <span className={`dot is-${reconnectStatus}`} />
          {health.wsReconnectCount !== null ? health.wsReconnectCount : '—'}
          {health.predictWsReconnects !== null && health.binanceWsReconnects !== null && (
            <span className="dim">
              {' '}
              (P:{health.predictWsReconnects} / B:{health.binanceWsReconnects})
            </span>
          )}
        </span>
      </div>

      <div className="health-item">
        <span className="metric-label">熔断状态</span>
        <span className="health-val mono">
          <span className={`dot is-${health.breakerStatus}`} />
          {health.breakerLabel}
        </span>
      </div>

      <div
        className="health-item"
        title={`结算基差残差来源: ${health.settlementBasisResidualSource} (n=${health.settlementBasisResidualCount})`}
      >
        <span className="metric-label">结算基差残差 (均 / |P95|)</span>
        <span className="health-val mono">
          <span className={`dot is-${health.settlementBasisResidualStatus}`} />
          {health.settlementBasisResidualCount > 0 ? (
            <>
              {fmtBps(health.settlementBasisResidualMeanBps, 2, true)}
              <span className="dim">
                {' '}
                / {fmtNum(health.settlementBasisResidualP95Bps, 2)}
              </span>
            </>
          ) : (
            '—'
          )}
        </span>
      </div>

      <div
        className="health-item"
        title={`锁定P95=${fmtNum(occ.p95LockSec, 0)}s | 峰值并发 $25=${occ.peakConcurrentUsdAt25}U / $50=${occ.peakConcurrentUsdAt50}U`}
      >
        <span className="metric-label">资金占用 (锁定 / 峰值 / 周转)</span>
        <span className="health-val mono">
          {occ.meanLockSec !== null ? (
            <>
              {Math.round(occ.meanLockSec)}s
              <span className="dim">
                {' '}
                · 并发{occ.peakConcurrentPositions} · {Math.round(occ.theoreticalMaxDailyTurnover ?? 0)}x/d
              </span>
            </>
          ) : (
            '—'
          )}
        </span>
      </div>

      <div className="health-item">
        <span className="metric-label">日志大小</span>
        <span className="health-val mono">{fmtBytes(health.logSizeBytes)}</span>
      </div>

      <div className="health-item">
        <span className="metric-label">数据库大小</span>
        <span className="health-val mono">
          {fmtBytes(health.dbSizeBytes)}
          {lastUpdatedAt && (
            <span className="dim">
              {' '}
              · {new Date(lastUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false })}
            </span>
          )}
        </span>
      </div>
    </footer>
  );
}
