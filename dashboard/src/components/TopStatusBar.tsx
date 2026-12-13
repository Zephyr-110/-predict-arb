import { useEffect, useState } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber.ts';
import type { DashboardTopBar } from '../types.ts';
import {
  fmtBps,
  fmtCents,
  fmtNum,
  fmtPrice,
  fmtRemaining,
  fmtRoundShort,
} from '../utils/format.ts';

interface TopStatusBarProps {
  topBar: DashboardTopBar;
  specVersion: string;
  pollCycleKey: number;
  refreshing: boolean;
  fetchError: string | null;
  onRefresh: () => void;
}

export function TopStatusBar({
  topBar,
  specVersion,
  pollCycleKey,
  refreshing,
  fetchError,
  onRefresh,
}: TopStatusBarProps) {
  // Smooth local 1s countdown between 5s server polls ONLY when LIVE
  const [liveRemSec, setLiveRemSec] = useState<number | null>(topBar.remainingSec);

  useEffect(() => {
    setLiveRemSec(topBar.remainingSec);
    if (topBar.status !== 'LIVE' || topBar.endsAtMs === null) return;
    const id = window.setInterval(() => {
      setLiveRemSec(Math.max(0, (topBar.endsAtMs! - Date.now()) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [topBar.status, topBar.endsAtMs, topBar.remainingSec]);

  const animDistBps = useAnimatedNumber(topBar.distanceBps, 320);
  const animBasisBps = useAnimatedNumber(topBar.basisEwmaBps, 320);

  const statusMeta =
    fetchError !== null
      ? { cls: 'warn', label: `重连中 · ${fetchError}` }
      : topBar.status === 'LIVE'
        ? { cls: 'ok', label: '实时' }
        : topBar.status === 'STALE'
          ? { cls: 'warn', label: `延迟 ${Math.round(topBar.ageSec ?? 0)}s` }
          : topBar.status === 'OFFLINE'
            ? { cls: 'pending', label: '纸盘离线' }
            : { cls: 'pending', label: '等待数据' };

  const coldStartStatus =
    topBar.coldStart === null
      ? { cls: 'pending', label: '—' }
      : topBar.coldStart
        ? { cls: 'warn', label: `冷启动 ${topBar.coldStartMinutes ?? 0}/60m` }
        : { cls: 'ok', label: '已就绪 60m' };

  const remPct =
    liveRemSec !== null ? Math.min(100, Math.max(0, (liveRemSec / 300) * 100)) : 0;

  return (
    <header className="top-bar surface">
      {/* Subtle 5s refresh sweep indicator along very top hairline */}
      <div className="poll-track" aria-hidden="true">
        <div key={pollCycleKey} className="poll-sweep" />
      </div>

      <div className="top-bar-head">
        <div className="brand-group">
          <span className="brand-title">predict-arb</span>
          <span className="brand-ver mono">v{specVersion}</span>
          <span className={`status-pill is-${statusMeta.cls}`}>
            <span className={`dot is-${statusMeta.cls} ${topBar.status === 'LIVE' ? 'is-pulse' : ''}`} />
            <span>{statusMeta.label}</span>
          </span>
        </div>

        <div className="top-bar-actions">
          {topBar.symbol && <span className="chip mono">{topBar.symbol}</span>}
          {topBar.oracleMode && <span className="chip mono">{topBar.oracleMode}</span>}
          <button
            type="button"
            className={`icon-btn ${refreshing ? 'is-spinning' : ''}`}
            onClick={onRefresh}
            title="立即刷新 (5秒自动轮询)"
            aria-label="立即刷新"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6">
              <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" strokeLinecap="round" />
              <path d="M13.5 2.5v2.8h-2.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      </div>

      {topBar.status === 'EMPTY' ? (
        <div className="top-empty">
          当前 SQLite 无实时心跳记录 — 只读看板已就绪，启动纸盘进程后将每 5 秒自动同步。
        </div>
      ) : (
        <div className="top-metrics-grid">
          <div className="top-metric">
            <span className="metric-label">当前轮次</span>
            <span className="metric-value mono" title={topBar.roundId ?? undefined}>
              {fmtRoundShort(topBar.roundId)}
            </span>
            <span className="metric-sub mono">
              {topBar.marketId ? `#${topBar.marketId}` : '等待新轮次'}
            </span>
          </div>

          <div className="top-metric">
            <span className="metric-label">剩余秒数</span>
            <span className="metric-value mono">{fmtRemaining(liveRemSec)}</span>
            <div className="mini-bar" aria-hidden="true">
              <div className="mini-bar-fill" style={{ width: `${remPct}%` }} />
            </div>
          </div>

          <div className="top-metric">
            <span className="metric-label">现价 vs 判定价</span>
            <span className="metric-value mono">{fmtBps(animDistBps, 2, true)}</span>
            <span className="metric-sub mono">
              {fmtPrice(topBar.st)} / {fmtPrice(topBar.s0)}
            </span>
          </div>

          <div className="top-metric">
            <span className="metric-label">双边 Ask · 价差</span>
            <span className="metric-value mono">
              {fmtNum(topBar.upAsk, 3)} <span className="dim">/</span> {fmtNum(topBar.dnAsk, 3)}
            </span>
            <span className="metric-sub mono">价差 {fmtCents(topBar.spread, false, 1)}</span>
          </div>

          <div className="top-metric">
            <span className="metric-label">σ_fast / σ_slow</span>
            <span className="metric-value mono">
              {fmtNum(topBar.sigmaFast, 5)} <span className="dim">/</span>{' '}
              {fmtNum(topBar.sigmaSlow, 5)}
            </span>
            <span className="metric-sub mono">σ_eff {fmtNum(topBar.sigmaEff, 5)}</span>
          </div>

          <div className="top-metric">
            <span className="metric-label">基差 EWMA</span>
            <span className="metric-value mono">{fmtBps(animBasisBps, 2, true)}</span>
            <span className="metric-sub mono">
              永/现 {fmtBps(topBar.perpSpotSpreadBps, 2, true)}
            </span>
          </div>

          <div className="top-metric">
            <span className="metric-label">冷启动状态</span>
            <span className={`metric-badge is-${coldStartStatus.cls} mono`}>
              <span className={`dot is-${coldStartStatus.cls}`} />
              {coldStartStatus.label}
            </span>
            <span className="metric-sub mono">
              {topBar.coldStart ? '禁主轨仅影子' : '可正常评估'}
            </span>
          </div>
        </div>
      )}
    </header>
  );
}
