import { useState } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber.ts';
import type {
  DashboardTrackSignals,
  FixedNotionalShadowReport,
  RecentSignalItem,
  SlippageShadowReport,
  TrackKey,
} from '../types.ts';
import { fmtCents, fmtNum, fmtPct, fmtSignedUsd, fmtTimeShort } from '../utils/format.ts';
import { EquityCurveChart } from './EquityCurveChart.tsx';
import { SegmentedControl } from './SegmentedControl.tsx';

interface SignalsPanelProps {
  signalsByTrack: Record<string, DashboardTrackSignals>;
  slippageShadow: SlippageShadowReport;
  fixedNotionalShadow: FixedNotionalShadowReport;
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

export function SignalsPanel({
  signalsByTrack,
  slippageShadow,
  fixedNotionalShadow,
}: SignalsPanelProps) {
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

        {activeTrack === 'PRIMARY_500MS' && (
          <div className="table-block slippage-block">
            <div className="table-block-head">
              <span className="chart-title">滑点影子（主轨 500ms 离线 L2 重演 · q=1）</span>
              <span className="chart-sub mono">
                有效 L2 n={slippageShadow.eligibleTriggerCount}
                {slippageShadow.eligibleTriggerCount > 0
                  ? `（已结 ${slippageShadow.resolvedTriggerCount}${
                      slippageShadow.unsettledTriggerCount > 0
                        ? ` / 待结 ${slippageShadow.unsettledTriggerCount}`
                        : ''
                    }）`
                  : ''}
                {slippageShadow.excludedNoL2 > 0
                  ? ` · 排无L2 ${slippageShadow.excludedNoL2}`
                  : ''}
              </span>
            </div>

            <div className="tau-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>档位</th>
                    <th className="num">触发数</th>
                    <th className="num">成交率</th>
                    <th className="num">均价 / 含费</th>
                    <th className="num" title="含未成交计0，分母为全部已结触发">
                      每触发期望
                    </th>
                    <th className="num">总盈亏</th>
                  </tr>
                </thead>
                <tbody>
                  {slippageShadow.groups.map((g) => (
                    <tr key={g.id} title={g.rule}>
                      <td className="mono">{g.label}</td>
                      <td className="num mono">
                        {g.triggerCount}
                        {g.unsettledTriggerCount > 0 && (
                          <span className="dim"> (结{g.resolvedTriggerCount})</span>
                        )}
                      </td>
                      <td className="num mono">{fmtPct(g.fillRate, 1)}</td>
                      <td className="num mono">
                        {g.avgFillPrice !== null && g.avgCostFill !== null
                          ? `${fmtNum(g.avgFillPrice, 3)} / ${fmtNum(g.avgCostFill, 3)}`
                          : '—'}
                      </td>
                      <td className="num mono">
                        {g.evPerTrigger !== null ? fmtSignedUsd(g.evPerTrigger, 4) : '—'}
                      </td>
                      <td className="num mono">
                        {g.totalPnl !== null ? fmtSignedUsd(g.totalPnl, 3) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="tau-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th title="主轨没成交或部分成交、放宽限价后多成交的子集">
                      增量子集（多接的单）
                    </th>
                    <th className="num">增量单数</th>
                    <th className="num">增量盈亏</th>
                    <th className="num" title="增量盈亏 ÷ 全部已结主轨触发">
                      增量每触发EV
                    </th>
                    <th className="num" title="5s 中间价 − 影子含费成本">
                      增量 5s MO
                    </th>
                    <th className="num" title="15s 中间价 − 影子含费成本">
                      增量 15s MO
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {slippageShadow.groups
                    .filter((g) => g.id !== 'A_BASELINE')
                    .map((g) => {
                      const inc = g.incremental;
                      const hasInc = inc.orderCount > 0;
                      return (
                        <tr
                          key={`${g.id}_inc`}
                          title={`${g.label} 相对 A 基线多成交 ${inc.extraShares.toFixed(2)} 份（已结 ${inc.resolvedOrderCount} 单）`}
                        >
                          <td className="mono">{g.label} 多接</td>
                          <td className="num mono">
                            {inc.orderCount}
                            {hasInc && inc.resolvedOrderCount < inc.orderCount && (
                              <span className="dim"> (结{inc.resolvedOrderCount})</span>
                            )}
                          </td>
                          <td className="num mono">
                            {hasInc && inc.totalPnl !== null
                              ? fmtSignedUsd(inc.totalPnl, 3)
                              : '—'}
                          </td>
                          <td className="num mono">
                            {hasInc && inc.evPerTrigger !== null
                              ? fmtSignedUsd(inc.evPerTrigger, 4)
                              : '—'}
                          </td>
                          <td
                            className="num mono"
                            title={
                              inc.markout5sCount > 0
                                ? `5s markout 有效样本 n=${inc.markout5sCount}`
                                : undefined
                            }
                          >
                            {inc.markout5s !== null ? fmtCents(inc.markout5s, true, 2) : '—'}
                          </td>
                          <td
                            className="num mono"
                            title={
                              inc.markout15sCount > 0
                                ? `15s markout 有效样本 n=${inc.markout15sCount}`
                                : undefined
                            }
                          >
                            {inc.markout15s !== null ? fmtCents(inc.markout15s, true, 2) : '—'}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>

            <div className="slippage-note">
              <span>
                <strong>每触发期望</strong> = 总盈亏 ÷ 全部已结触发（未成交计 0，平盘 Y=
                {slippageShadow.flatPayoutPrimary}）；<strong>多接的单</strong> =
                主轨未成交或部分成交、放宽后多买到的单，5s/15s MO = 后续中间价 − 影子含费成本
                （正偏捡漏，负偏接毒单）。
              </span>
              {slippageShadow.eligibleTriggerCount === 0 ? (
                <span className="mono dim">
                  {' '}
                  暂无带完整 L2 卖盘的主轨触发记录
                  {slippageShadow.excludedNoL2 > 0
                    ? `（已排除无 L2 旧行 ${slippageShadow.excludedNoL2} 笔，不以首档冒充）`
                    : ''}
                  。
                </span>
              ) : slippageShadow.resolvedTriggerCount < 30 ? (
                <span className="mono dim">
                  {' '}
                  当前已结样本 n={slippageShadow.resolvedTriggerCount} 偏小，暂仅供参考。
                </span>
              ) : null}
            </div>
          </div>
        )}

        {activeTrack === 'PRIMARY_500MS' && (
          <div className="table-block fixed1u-block">
            <div className="table-block-head">
              <span className="chart-title">固定 1U 影子账（离线 L2 重放 · 零滑点）</span>
              <span className="chart-sub mono">
                合格 n={fixedNotionalShadow.eligibleCount} · 排无L2{' '}
                {fixedNotionalShadow.excludedNoL2} · 未吃满 {fixedNotionalShadow.underfilledCount}
              </span>
            </div>

            {fixedNotionalShadow.eligibleCount === 0 ? (
              <div className="table-empty">
                暂无已结算且带完整 L2 卖盘的主轨样本
                {fixedNotionalShadow.excludedNoL2 > 0
                  ? `（已排除无 L2 旧行 ${fixedNotionalShadow.excludedNoL2} 笔，不以成交价假装深度）`
                  : ''}
                ，完成带 L2 轮次结算后自动回算固定 1U 影子账。
              </div>
            ) : (
              <>
                <div className="tau-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>账本口径（同一样本）</th>
                        <th className="num">成交笔数</th>
                        <th className="num">未吃满</th>
                        <th className="num" title="总盈亏 ÷ 全部合格样本（含未成交的 0）">
                          每触发期望
                        </th>
                        <th className="num">总盈亏</th>
                        <th className="num" title="每笔成交再扣 0.01U，未成交不扣">
                          扣 Gas 版总盈亏
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        title={
                          fixedNotionalShadow.avgSharesPerFill !== null
                            ? `均买 ${fmtNum(fixedNotionalShadow.avgSharesPerFill, 2)} 份/笔 · 均花 ${fmtNum(fixedNotionalShadow.avgNotionalPerFill, 2)}U · 扣 Gas 每触发EV ${fmtSignedUsd(fixedNotionalShadow.evPerTriggerAfterGas, 4)}`
                            : '限价=t0_ask，沿 L2 吃满 1U 票面花费（费用外计）'
                        }
                      >
                        <td className="mono">固定 1U 影子</td>
                        <td className="num mono">
                          {fixedNotionalShadow.filledCount} / {fixedNotionalShadow.eligibleCount}
                        </td>
                        <td className="num mono">{fixedNotionalShadow.underfilledCount}</td>
                        <td className="num mono">
                          {fixedNotionalShadow.evPerTrigger !== null
                            ? fmtSignedUsd(fixedNotionalShadow.evPerTrigger, 4)
                            : '—'}
                        </td>
                        <td className="num mono">
                          {fixedNotionalShadow.totalPnl !== null
                            ? fmtSignedUsd(fixedNotionalShadow.totalPnl, 3)
                            : '—'}
                        </td>
                        <td className="num mono">
                          {fixedNotionalShadow.totalPnlAfterGas !== null
                            ? fmtSignedUsd(fixedNotionalShadow.totalPnlAfterGas, 3)
                            : '—'}
                        </td>
                      </tr>
                      <tr title="同一样本主轨固定 1 份对照（请比每触发期望，而非总账大小）">
                        <td className="mono dim">主轨对照 (固定 1 份)</td>
                        <td className="num mono dim">
                          {fixedNotionalShadow.primaryBaseline.filledCount} /{' '}
                          {fixedNotionalShadow.eligibleCount}
                        </td>
                        <td className="num mono dim">—</td>
                        <td className="num mono dim">
                          {fixedNotionalShadow.primaryBaseline.evPerTrigger !== null
                            ? fmtSignedUsd(fixedNotionalShadow.primaryBaseline.evPerTrigger, 4)
                            : '—'}
                        </td>
                        <td className="num mono dim">
                          {fixedNotionalShadow.primaryBaseline.totalPnl !== null
                            ? fmtSignedUsd(fixedNotionalShadow.primaryBaseline.totalPnl, 3)
                            : '—'}
                        </td>
                        <td className="num mono dim">—</td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div className="slippage-note">
                  <span>
                    这本账回答「<strong>真钱每笔花 1U 时能赚多少</strong>」（1U
                    为票面花费、费用外计，平局赔 {fixedNotionalShadow.flatPayoutPrimary}U，扣 Gas
                    版每笔成交扣 {fixedNotionalShadow.gasPerFilledUsd}U、未成交不扣）；与主轨并排对照时，
                    <strong>比的是每触发期望，不是总账大小</strong>。样本小的时候数字只看方向
                    {fixedNotionalShadow.eligibleCount < 30
                      ? `（当前 n=${fixedNotionalShadow.eligibleCount}）`
                      : ''}
                    。
                  </span>
                </div>
              </>
            )}
          </div>
        )}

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
