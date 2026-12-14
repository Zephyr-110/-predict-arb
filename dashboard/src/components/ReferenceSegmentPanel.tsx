import { useState } from 'react';
import type {
  DashboardEpochMeta,
  DashboardReferenceSegment,
  TrackKey,
} from '../types.ts';
import { fmtCents, fmtNum, fmtPct, fmtSignedUsd } from '../utils/format.ts';

interface ReferenceSegmentPanelProps {
  epoch: DashboardEpochMeta;
  referenceSegment: DashboardReferenceSegment;
}

const REF_TRACK_META: ReadonlyArray<{ key: TrackKey; label: string }> = [
  { key: 'PRIMARY_500MS', label: '主轨 500ms' },
  { key: 'SHADOW_LAT_800MS', label: '800ms 影' },
  { key: 'SHADOW_LAT_0MS', label: '0ms 影' },
  { key: 'SHADOW_EXCLUDED', label: '排除影' },
];

export function ReferenceSegmentPanel({
  epoch,
  referenceSegment,
}: ReferenceSegmentPanelProps) {
  // Always collapsed by default so pre-epoch reference stats never compete with clean headline numbers.
  const [expanded, setExpanded] = useState(false);

  const refPrimary = referenceSegment.signalsByTrack.PRIMARY_500MS;
  const cal = referenceSegment.calibration;
  const slip = referenceSegment.slippageShadow;
  const f1 = referenceSegment.fixedNotionalShadow;

  return (
    <section
      className="ref-panel surface"
      aria-label="分界前历史参考段"
    >
      <button
        type="button"
        className="ref-panel-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev: boolean) => !prev)}
      >
        <div className="ref-panel-head-left">
          <span className="status-pill is-warn">
            <span className="dot is-warn" />
            <span>历史参考段 · 绝不混入主口径</span>
          </span>
          <div className="ref-panel-titles">
            <span className="ref-panel-title">
              分界前样本（ts &lt; {epoch.epochStartIso} · deploy {epoch.deployCommit} 之前）
            </span>
            <span className="ref-panel-sub mono">
              {referenceSegment.hasData
                ? `${referenceSegment.observedDays}天 · ${referenceSegment.roundCount}轮 · 主轨触发 ${refPrimary?.triggerCount ?? 0} · 成交 ${refPrimary?.filledCount ?? 0} · 校准 ${cal.roundCount}轮`
                : '分界前暂无历史样本'}
            </span>
          </div>
        </div>
        <span className="ref-panel-caret mono">
          {expanded ? '收起 ▲' : '展开查看 ▼'}
        </span>
      </button>

      {expanded && (
        <div className="ref-panel-body panel-body-fade">
          <div className="slippage-note ref-disclaimer">
            <strong>隔离声明：</strong>
            {referenceSegment.disclaimer} 以下数字仅供对照排查，
            <strong>不计入</strong>上方主看板统计、K1–K6 判死门、金丝雀晋级门及运行天数。
          </div>

          {!referenceSegment.hasData ? (
            <div className="table-empty">当前数据库在分界时间之前无历史记录。</div>
          ) : (
            <>
              <div className="ref-grid-2">
                {/* 1. Reference Tracks Summary */}
                <div className="table-block">
                  <div className="table-block-head">
                    <span className="chart-title">分界前信号账（按轨道）</span>
                    <span className="chart-sub mono">ts &lt; {epoch.epochStartIso}</span>
                  </div>
                  <div className="tau-table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>轨道</th>
                          <th className="num">触发</th>
                          <th className="num">成交</th>
                          <th className="num">未成交</th>
                          <th className="num">累计PnL</th>
                          <th className="num">胜率</th>
                          <th className="num">5s MO</th>
                        </tr>
                      </thead>
                      <tbody>
                        {REF_TRACK_META.map(({ key, label }) => {
                          const t = referenceSegment.signalsByTrack[key];
                          if (!t) return null;
                          return (
                            <tr key={key}>
                              <td className="mono">{label}</td>
                              <td className="num mono">{t.triggerCount}</td>
                              <td className="num mono">{t.filledCount}</td>
                              <td className="num mono">{t.unfilledCount}</td>
                              <td className="num mono">
                                {t.equityCurve.length > 0 ? fmtSignedUsd(t.cumulativePnl, 3) : '—'}
                              </td>
                              <td className="num mono">{fmtPct(t.winRate, 1)}</td>
                              <td className="num mono">{fmtCents(t.avgMarkout5s, true, 2)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* 2. Reference Calibration Summary */}
                <div className="table-block">
                  <div className="table-block-head">
                    <span className="chart-title">分界前校准参考（不参与 K1–K6）</span>
                    <span className="chart-sub mono">
                      {cal.observedDays}天 · {cal.roundCount}轮 · {cal.snapshotCount}快照
                    </span>
                  </div>
                  <div className="kpi-grid-3">
                    <div className="kpi-card">
                      <span className="metric-label">参考 γ</span>
                      <span className="kpi-val mono">{fmtNum(cal.gamma, 3)}</span>
                      <span className="metric-sub mono">
                        {cal.gammaSe !== null
                          ? `SE ±${cal.gammaSe.toFixed(3)} · P(>0.1) ${fmtPct(cal.gammaProbGt010, 1)}`
                          : '无校准轮次'}
                      </span>
                    </div>
                    <div className="kpi-card">
                      <span className="metric-label">参考 α</span>
                      <span className="kpi-val mono">
                        {cal.alpha !== null
                          ? `${cal.alpha >= 0 ? '+' : ''}${cal.alpha.toFixed(4)}`
                          : '—'}
                      </span>
                      <span className="metric-sub mono">
                        {cal.alphaSe !== null ? `SE ±${cal.alphaSe.toFixed(4)}` : '—'}
                      </span>
                    </div>
                    <div className="kpi-card">
                      <span className="metric-label">参考 ΔLL</span>
                      <span className="kpi-val mono">
                        {cal.deltaLogLoss !== null
                          ? `${cal.deltaLogLoss > 0 ? '+' : ''}${cal.deltaLogLoss.toFixed(5)}`
                          : '—'}
                      </span>
                      <span className="metric-sub mono">
                        {cal.modelLogLoss !== null && cal.marketLogLoss !== null
                          ? `${cal.modelLogLoss.toFixed(4)} vs ${cal.marketLogLoss.toFixed(4)}`
                          : '—'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="ref-grid-2">
                {/* 3. Reference Slippage Shadow */}
                <div className="table-block">
                  <div className="table-block-head">
                    <span className="chart-title">分界前滑点影子（离线 L2 · q=1）</span>
                    <span className="chart-sub mono">
                      有效L2 n={slip.eligibleTriggerCount} (已结 {slip.resolvedTriggerCount})
                      {slip.excludedNoL2 > 0 ? ` · 排无L2 ${slip.excludedNoL2}` : ''}
                    </span>
                  </div>
                  {slip.eligibleTriggerCount === 0 ? (
                    <div className="table-empty">
                      分界前无有效 L2 滑点影子样本
                      {slip.excludedNoL2 > 0 ? `（排无 L2 ${slip.excludedNoL2} 笔）` : ''}
                    </div>
                  ) : (
                    <div className="tau-table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>档位</th>
                            <th className="num">成交率</th>
                            <th className="num">每触发EV</th>
                            <th className="num">总盈亏</th>
                            <th className="num">多接单</th>
                            <th className="num">增量盈亏</th>
                          </tr>
                        </thead>
                        <tbody>
                          {slip.groups.map((g) => (
                            <tr key={g.id}>
                              <td className="mono">{g.label}</td>
                              <td className="num mono">{fmtPct(g.fillRate, 1)}</td>
                              <td className="num mono">
                                {g.evPerTrigger !== null ? fmtSignedUsd(g.evPerTrigger, 4) : '—'}
                              </td>
                              <td className="num mono">
                                {g.totalPnl !== null ? fmtSignedUsd(g.totalPnl, 3) : '—'}
                              </td>
                              <td className="num mono">
                                {g.id === 'A_BASELINE' ? '—' : g.incremental.orderCount}
                              </td>
                              <td className="num mono">
                                {g.id === 'A_BASELINE' || g.incremental.orderCount === 0
                                  ? '—'
                                  : fmtSignedUsd(g.incremental.totalPnl, 3)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* 4. Reference Fixed-1U Shadow */}
                <div className="table-block">
                  <div className="table-block-head">
                    <span className="chart-title">分界前固定 1U 影子账（离线 L2 · 零滑点）</span>
                    <span className="chart-sub mono">
                      合格 n={f1.eligibleCount} · 排无L2 {f1.excludedNoL2} · 未吃满 {f1.underfilledCount}
                    </span>
                  </div>
                  {f1.eligibleCount === 0 ? (
                    <div className="table-empty">
                      分界前无已结算且带 L2 的固定 1U 影子样本
                      {f1.excludedNoL2 > 0 ? `（排无 L2 ${f1.excludedNoL2} 笔）` : ''}
                    </div>
                  ) : (
                    <div className="tau-table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>账本口径</th>
                            <th className="num">成交</th>
                            <th className="num">每触发EV</th>
                            <th className="num">总盈亏</th>
                            <th className="num">扣Gas总盈亏</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td className="mono">固定 1U 影子</td>
                            <td className="num mono">
                              {f1.filledCount} / {f1.eligibleCount}
                            </td>
                            <td className="num mono">
                              {f1.evPerTrigger !== null ? fmtSignedUsd(f1.evPerTrigger, 4) : '—'}
                            </td>
                            <td className="num mono">
                              {f1.totalPnl !== null ? fmtSignedUsd(f1.totalPnl, 3) : '—'}
                            </td>
                            <td className="num mono">
                              {f1.totalPnlAfterGas !== null
                                ? fmtSignedUsd(f1.totalPnlAfterGas, 3)
                                : '—'}
                            </td>
                          </tr>
                          <tr>
                            <td className="mono dim">主轨对照 (1份)</td>
                            <td className="num mono dim">
                              {f1.primaryBaseline.filledCount} / {f1.eligibleCount}
                            </td>
                            <td className="num mono dim">
                              {f1.primaryBaseline.evPerTrigger !== null
                                ? fmtSignedUsd(f1.primaryBaseline.evPerTrigger, 4)
                                : '—'}
                            </td>
                            <td className="num mono dim">
                              {f1.primaryBaseline.totalPnl !== null
                                ? fmtSignedUsd(f1.primaryBaseline.totalPnl, 3)
                                : '—'}
                            </td>
                            <td className="num mono dim">—</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
