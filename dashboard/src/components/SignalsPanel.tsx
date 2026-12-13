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

const MICRO_TABS = [
  { value: 'sizing' as const, label: '拟实盘 $25/$50 & Gas' },
  { value: 'adverse' as const, label: '逆向选择 & 150→500ms' },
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
  const [microTab, setMicroTab] = useState<'sizing' | 'adverse'>('sizing');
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
  const pb = current.postBumpSegment;

  return (
    <section className="panel surface">
      <div className="panel-head">
        <div>
          <h2 className="panel-title">信号账</h2>
          <p className="panel-desc">Taker IOC 模拟成交、拟实盘体量敏感性与最近 50 条记录</p>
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
            <span className="metric-label">成交盈亏累计 (q=1)</span>
            <span className="kpi-val mono">
              {current.equityCurve.length > 0 ? fmtSignedUsd(animCumPnl, 3) : '—'}
            </span>
            <span className="metric-sub mono">{current.equityCurve.length} 笔已结算 · 无硬扣Gas</span>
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
              未买到 5s MO {fmtCents(current.avgUnfilledMarkout5s, true, 2)}
            </span>
          </div>

          <div className="kpi-card">
            <span className="metric-label">5s Markout (成交 / 逆向差)</span>
            <span className="kpi-val mono">
              {fmtCents(animMarkout5s, true, 2)}{' '}
              {current.adverseSelectionGap5s !== null && (
                <span className="kpi-inline-sub">
                  ({fmtCents(current.adverseSelectionGap5s, true, 2)})
                </span>
              )}
            </span>
            <span className="metric-sub mono">
              减速带 {fmtCents(current.avgMarkoutBump, true, 2)} · 15s差{' '}
              {fmtCents(current.adverseSelectionGap15s, true, 2)}
            </span>
          </div>
        </div>

        <EquityCurveChart points={current.equityCurve} />

        {/* P0/P1 Offline Shadow Diagnostics: $25/$50 + Gas vs Adverse Selection & 150->500ms */}
        <div className="table-block">
          <div className="table-block-head">
            <span className="chart-title">
              {microTab === 'sizing'
                ? '拟实盘体量影子（仅赢单/平盘计 Redeem Gas）'
                : '逆向选择对比 & 150ms→500ms 撤单/价差变化段'}
            </span>
            <SegmentedControl
              options={MICRO_TABS}
              value={microTab}
              onChange={setMicroTab}
              ariaLabel="切换微观诊断"
            />
          </div>

          <div key={microTab} className="panel-body-fade">
            {microTab === 'sizing' ? (
              current.sizingShadows.every((s) => s.sampleSignals === 0) ? (
                <div className="table-empty">暂无已结算样本，无法重算 $25 / $50 影子盘</div>
              ) : (
                <div className="tau-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>体量</th>
                        <th className="num">IOC成交率</th>
                        <th className="num">均VWAP</th>
                        <th className="num">均EV (0U)</th>
                        <th className="num">均EV (0.05U)</th>
                        <th className="num">累计 (0.05U)</th>
                        <th className="num">口径</th>
                      </tr>
                    </thead>
                    <tbody>
                      {current.sizingShadows.map((s) => (
                        <tr key={s.notionalUsd}>
                          <td className="mono">${s.notionalUsd}</td>
                          <td className="num mono">{fmtPct(s.avgFillFraction, 1)}</td>
                          <td className="num mono">{fmtNum(s.avgVwapFill, 3)}</td>
                          <td className="num mono">{fmtSignedUsd(s.evUsdPerFilledGas0, 3)}</td>
                          <td className="num mono">{fmtSignedUsd(s.evUsdPerFilledGas005, 3)}</td>
                          <td className="num mono">
                            {s.filledCount > 0 ? fmtSignedUsd(s.totalPnlUsdGas005, 2) : '—'}
                          </td>
                          <td className="num mono dim">
                            {s.exactL2Count === s.sampleSignals && s.sampleSignals > 0
                              ? '精确L2'
                              : s.exactL2Count > 0
                                ? `L2 ${s.exactL2Count}/${s.sampleSignals}`
                                : '首档上界'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : (
              <div className="micro-split-grid">
                <div className="kpi-card">
                  <span className="metric-label">逆向选择对比（成交 vs 未成交反事实）</span>
                  <div className="micro-rows mono">
                    <div className="micro-row">
                      <span className="dim">5s Markout</span>
                      <span>
                        成 {fmtCents(current.avgMarkout5s, true, 2)} / 未{' '}
                        {fmtCents(current.avgUnfilledMarkout5s, true, 2)} / 差{' '}
                        <strong>{fmtCents(current.adverseSelectionGap5s, true, 2)}</strong>
                      </span>
                    </div>
                    <div className="micro-row">
                      <span className="dim">15s Markout</span>
                      <span>
                        成 {fmtCents(current.avgMarkout15s, true, 2)} / 未{' '}
                        {fmtCents(current.avgUnfilledMarkout15s, true, 2)} / 差{' '}
                        <strong>{fmtCents(current.adverseSelectionGap15s, true, 2)}</strong>
                      </span>
                    </div>
                  </div>
                </div>

                <div className="kpi-card">
                  <span className="metric-label">
                    150ms → 500ms 撤单 / 价差变化段 (n={pb.sampleCount || pb.quotePulledEligibleCount})
                  </span>
                  <div className="micro-rows mono">
                    <div className="micro-row">
                      <span className="dim">150→500 撤单率</span>
                      <span>
                        {fmtPct(pb.quotePulledRate, 1)}{' '}
                        <span className="dim">({pb.quotePulledEligibleCount}笔可达)</span>
                      </span>
                    </div>
                    <div className="micro-row">
                      <span className="dim">ΔSpread / ΔAsk / ΔMid</span>
                      <span>
                        {fmtCents(pb.meanSpreadChange, true, 2)} /{' '}
                        {fmtCents(pb.meanAskShift, true, 2)} /{' '}
                        {fmtCents(pb.meanMidDrift, true, 2)}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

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
                    <th>状态</th>
                    <th className="num">5s MO</th>
                    <th className="num">盈亏</th>
                  </tr>
                </thead>
                <tbody>
                  {current.recentSignals.map((sig) => {
                    const isUnfilled = sig.fillStatus === 'UNFILLED';
                    const mo5 = isUnfilled ? sig.unfilledMarkout5s : sig.markout5s;
                    return (
                      <tr
                        key={sig.signalId}
                        title={
                          sig.exclusionReasons.length > 0
                            ? `排除原因: ${sig.exclusionReasons.join(', ')}`
                            : sig.fillSkipReason
                              ? `跳过原因: ${sig.fillSkipReason}`
                              : isUnfilled
                                ? `未成交反事实 5s/15s: ${fmtCents(sig.unfilledMarkout5s, true, 2)} / ${fmtCents(sig.unfilledMarkout15s, true, 2)}`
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
                        <td className={`num mono ${isUnfilled ? 'dim' : ''}`}>
                          {fmtCents(mo5, true, 2)}
                        </td>
                        <td className="num mono">
                          {sig.pnl !== null ? fmtSignedUsd(sig.pnl, 3) : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
