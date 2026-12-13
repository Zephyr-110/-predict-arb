import { useState } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber.ts';
import type { DashboardTrackSignals, RecentSignalItem, TrackKey } from '../types.ts';
import { fmtCents, fmtNum, fmtPct, fmtSignedUsd, fmtTimeShort } from '../utils/format.ts';
import { EquityCurveChart } from './EquityCurveChart.tsx';
import { SegmentedControl } from './SegmentedControl.tsx';

interface SignalsPanelProps {
  signalsByTrack: Record<string, DashboardTrackSignals>;
}

const TRACK_LABELS: ReadonlyArray<{ value: TrackKey; label: string }> = [
  { value: 'PRIMARY_500MS', label: '主轨 500ms' },
  { value: 'SHADOW_LAT_800MS', label: '800ms 影' },
  { value: 'SHADOW_LAT_0MS', label: '0ms 影' },
  { value: 'SHADOW_EXCLUDED', label: '排除影' },
];

function formatFillStatus(sig: RecentSignalItem): string {
  switch (sig.fillStatus) {
    case 'FILLED':
      return '成交';
    case 'PARTIAL':
      return `部分 ${fmtPct(sig.fillFraction, 0)}`;
    case 'UNFILLED':
      return '未成交';
    case 'MISSING_BOOK':
      return '缺盘口';
    case 'PENDING':
      return '进行中';
  }
}

export function SignalsPanel({ signalsByTrack }: SignalsPanelProps) {
  const [activeTrack, setActiveTrack] = useState<TrackKey>('PRIMARY_500MS');
  const current = signalsByTrack[activeTrack] ?? signalsByTrack.PRIMARY_500MS;

  const animCumPnl = useAnimatedNumber(current ? current.cumulativePnl : null, 340);
  const animMarkout5s = useAnimatedNumber(current ? current.avgMarkout5s : null, 340);

  const tabOptions = TRACK_LABELS.map((item) => ({
    ...item,
    count: signalsByTrack[item.value]?.triggerCount ?? 0,
  }));

  if (!current) return null;

  const effectiveDenom = current.filledCount + current.unfilledCount;
  const fillRate = effectiveDenom > 0 ? current.filledCount / effectiveDenom : null;

  return (
    <section className="panel surface">
      <div className="panel-head">
        <div>
          <h2 className="panel-title">信号账</h2>
          <p className="panel-desc">Taker IOC 模拟成交、盈亏曲线与最近 50 条记录</p>
        </div>
        <SegmentedControl
          options={tabOptions}
          value={activeTrack}
          onChange={setActiveTrack}
          ariaLabel="选择信号轨道"
        />
      </div>

      <div key={activeTrack} className="panel-body-fade">
        <div className="kpi-grid-3">
          <div className="kpi-card">
            <span className="metric-label">触发总数</span>
            <span className="kpi-val mono">{current.triggerCount}</span>
            <span className="metric-sub mono">
              待结 {current.pendingCount} · 缺盘 {current.missingBookCount}
            </span>
          </div>

          <div className="kpi-card">
            <span className="metric-label">成交数</span>
            <span className="kpi-val mono">{current.filledCount}</span>
            <span className="metric-sub mono">有效成交率 {fmtPct(fillRate, 1)}</span>
          </div>

          <div className="kpi-card">
            <span className="metric-label">成交盈亏累计</span>
            <span className="kpi-val mono">
              {current.equityCurve.length > 0 ? fmtSignedUsd(animCumPnl, 3) : '—'}
            </span>
            <span className="metric-sub mono">
              {current.equityCurve.length} 笔已结算
            </span>
          </div>

          <div className="kpi-card">
            <span className="metric-label">胜率</span>
            <span className="kpi-val mono">{fmtPct(current.winRate, 1)}</span>
            <span className="metric-sub mono">
              {current.winCount}胜 / {current.lossCount}负 / {current.flatCount}平
            </span>
          </div>

          <div className="kpi-card">
            <span className="metric-label">未成交 · 方向正确率</span>
            <span className="kpi-val mono">
              {current.unfilledCount}{' '}
              <span className="kpi-inline-sub">
                ({fmtPct(current.unfilledDirectionAccuracy, 1)})
              </span>
            </span>
            <span className="metric-sub mono">
              已结定向样本 {current.unfilledResolvedDirectionalCount}
            </span>
          </div>

          <div className="kpi-card">
            <span className="metric-label">5s Markout 均值</span>
            <span className="kpi-val mono">{fmtCents(animMarkout5s, true, 2)}</span>
            <span className="metric-sub mono">
              减速带 {fmtCents(current.avgMarkoutBump, true, 2)}
            </span>
          </div>
        </div>

        <EquityCurveChart points={current.equityCurve} />

        <div className="table-block">
          <div className="table-block-head">
            <span className="chart-title">最近信号</span>
            <span className="chart-sub mono">
              显示 {current.recentSignals.length} / 最近 50 条
            </span>
          </div>

          {current.recentSignals.length === 0 ? (
            <div className="table-empty">当前轨道暂无触发信号记录</div>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>方向</th>
                    <th className="num">边缘</th>
                    <th className="num">Ask</th>
                    <th>成交状态</th>
                    <th className="num">盈亏</th>
                  </tr>
                </thead>
                <tbody>
                  {current.recentSignals.map((sig) => (
                    <tr
                      key={sig.signalId}
                      title={
                        sig.exclusionReasons.length > 0
                          ? `排除原因: ${sig.exclusionReasons.join(', ')}`
                          : sig.fillSkipReason
                            ? `跳过原因: ${sig.fillSkipReason}`
                            : sig.roundId
                      }
                    >
                      <td className="mono dim">{fmtTimeShort(sig.t0Ms)}</td>
                      <td>
                        <span className="side-tag mono">{sig.side}</span>
                      </td>
                      <td className="num mono">{fmtPct(sig.netEdge, 2, true)}</td>
                      <td className="num mono">{fmtNum(sig.t0Ask, 3)}</td>
                      <td>
                        <span
                          className={`fill-tag mono ${
                            sig.fillStatus === 'FILLED' || sig.fillStatus === 'PARTIAL'
                              ? 'is-solid'
                              : ''
                          }`}
                        >
                          {formatFillStatus(sig)}
                        </span>
                      </td>
                      <td className="num mono">
                        {sig.pnl !== null ? fmtSignedUsd(sig.pnl, 3) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
