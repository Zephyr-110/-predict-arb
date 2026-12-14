import { useState } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber.ts';
import type { DashboardCalibration, RollingDriftWindow, SemanticStatus } from '../types.ts';
import { fmtNum, fmtPct } from '../utils/format.ts';
import { CalibrationChart } from './CalibrationChart.tsx';
import { SegmentedControl } from './SegmentedControl.tsx';

interface CalibrationPanelProps {
  calibration: DashboardCalibration;
}

const VERDICT_META: Record<
  DashboardCalibration['verdict'],
  { label: string; status: SemanticStatus }
> = {
  KILL: { label: 'KILL · 判死触发', status: 'kill' },
  PROMOTE_CANARY: { label: 'CANARY · 达标晋级', status: 'ok' },
  CONTINUE_PAPER: { label: 'PAPER · 持续观察', status: 'ok' },
  NO_DATA: { label: '无数据', status: 'pending' },
};

const VIEW_OPTIONS = [
  { value: 'curve' as const, label: '校准曲线' },
  { value: 'drift' as const, label: '滚动漂移' },
  { value: 'tau' as const, label: '分 τ 拆解' },
];

function volRatioStatus(ratio: number | null, rounds: number): SemanticStatus {
  if (ratio === null || rounds < 5) return 'pending';
  if (ratio < 0.5 || ratio > 2.0) return 'kill';
  if (ratio < 0.7 || ratio > 1.4) return 'warn';
  return 'ok';
}

function renderDriftCard(w: RollingDriftWindow) {
  const vStat = volRatioStatus(w.volCalibrationRatio, w.volRoundsCount);
  const gStat: SemanticStatus =
    w.gamma === null
      ? 'pending'
      : w.gammaProbGt010 !== null && w.gammaProbGt010 < 0.1
        ? 'kill'
        : w.gamma < 0.15
          ? 'warn'
          : 'ok';
  const llStat: SemanticStatus =
    w.deltaLogLoss === null
      ? 'pending'
      : w.deltaLogLossCiLow !== null && w.deltaLogLossCiLow > 0
        ? 'kill'
        : w.deltaLogLoss > 0
          ? 'warn'
          : 'ok';

  return (
    <div key={w.windowDays} className="kpi-card">
      <div className="kill-head">
        <span className="kill-name">近 {w.windowDays} 天滚动</span>
        <span className="metric-sub mono">
          {w.daysCovered}d · {w.roundCount}轮
        </span>
      </div>
      <div className="micro-rows mono">
        <div className="micro-row">
          <span className="dim">
            <span className={`dot is-${llStat}`} /> 滚动 ΔLL
          </span>
          <span>
            {w.deltaLogLoss !== null
              ? `${w.deltaLogLoss > 0 ? '+' : ''}${w.deltaLogLoss.toFixed(5)}`
              : '—'}
          </span>
        </div>
        <div className="micro-row">
          <span className="dim">
            <span className={`dot is-${gStat}`} /> 滚动 γ
          </span>
          <span>
            {w.gamma !== null ? `${w.gamma.toFixed(3)} ± ${fmtNum(w.gammaSe, 3)}` : '—'}
          </span>
        </div>
        <div className="micro-row">
          <span className="dim">
            <span className={`dot is-${vStat}`} /> 波动率比 (理想1.0)
          </span>
          <span>
            {w.volCalibrationRatio !== null ? w.volCalibrationRatio.toFixed(2) : '—'}{' '}
            <span className="dim">(n={w.volRoundsCount})</span>
          </span>
        </div>
      </div>
    </div>
  );
}

export function CalibrationPanel({ calibration }: CalibrationPanelProps) {
  const [viewMode, setViewMode] = useState<'curve' | 'drift' | 'tau'>('curve');
  const animGamma = useAnimatedNumber(calibration.gamma, 360);
  const animAlpha = useAnimatedNumber(calibration.alpha, 360);
  const verdictMeta = VERDICT_META[calibration.verdict];
  const drift = calibration.rollingDrift;

  return (
    <section className="panel surface">
      <div className="panel-head">
        <div>
          <h2 className="panel-title">校准账</h2>
          <p className="panel-desc">
            {calibration.roundCount > 0
              ? `${calibration.elapsedDays} 天 · ${calibration.roundCount} 轮 · 平盘 Y=${calibration.flatPayoutPrimary} · 7d 波动率比 ${fmtNum(drift.d7.volCalibrationRatio, 2)}`
              : '等待轮次结算生成无条件 5 快照校准统计'}
          </p>
        </div>

        <span className={`status-pill is-${verdictMeta.status}`}>
          <span className={`dot is-${verdictMeta.status}`} />
          <span>{verdictMeta.label}</span>
        </span>
      </div>

      {/* Hero Gamma + Alpha + LogLoss row */}
      <div className="cal-hero-grid">
        <div className="gamma-hero-card">
          <div className="gamma-hero-top">
            <span className="metric-label">γ 市场融合增量</span>
            <span className={`dot is-${calibration.gammaStatus}`} />
          </div>
          <div className="gamma-big mono">
            {animGamma !== null ? animGamma.toFixed(3) : '—'}
          </div>
          <div className="metric-sub mono">
            {calibration.gammaSe !== null
              ? `SE ±${calibration.gammaSe.toFixed(3)} · P(γ>0.10) ${fmtPct(calibration.gammaProbGt010, 1)}`
              : 'γ≈0 表示模型相对市场无增量'}
          </div>
        </div>

        <div className="cal-side-stack">
          <div className="kpi-card">
            <span className="metric-label">α 截距偏置</span>
            <span className="kpi-val mono">
              {animAlpha !== null
                ? `${animAlpha >= 0 ? '+' : ''}${animAlpha.toFixed(4)}`
                : '—'}
            </span>
            <span className="metric-sub mono">
              {calibration.alphaSe !== null
                ? `SE ±${calibration.alphaSe.toFixed(4)} · 冻结 γ=${fmtNum(calibration.gammaFrozen, 3)}`
                : '先验 N(0, 0.10²)'}
            </span>
          </div>

          <div className="kpi-card">
            <span className="metric-label">LogLoss 模型 vs 市场</span>
            <span className="kpi-val mono">
              {fmtNum(calibration.modelLogLoss, 4)}{' '}
              <span className="dim">vs</span>{' '}
              <span className="dim">{fmtNum(calibration.marketLogLoss, 4)}</span>
            </span>
            <span className="metric-sub mono">
              ΔLL{' '}
              {calibration.deltaLogLoss !== null
                ? `${calibration.deltaLogLoss > 0 ? '+' : ''}${calibration.deltaLogLoss.toFixed(5)}`
                : '—'}{' '}
              {calibration.deltaLogLossCiLow !== null && calibration.deltaLogLossCiHigh !== null
                ? `[${calibration.deltaLogLossCiLow.toFixed(4)}, ${calibration.deltaLogLossCiHigh.toFixed(4)}]`
                : ''}
            </span>
          </div>
        </div>
      </div>

      {/* Calibration Curve / Rolling Drift / Per-tau toggle */}
      <div className="cal-chart-block">
        <div className="table-block-head">
          <span className="chart-title">
            {viewMode === 'curve'
              ? '概率分箱校准曲线'
              : viewMode === 'drift'
                ? '近 3天 / 7天 滚动漂移监控'
                : '分 τ LogLoss 对比'}
          </span>
          <SegmentedControl
            options={VIEW_OPTIONS}
            value={viewMode}
            onChange={setViewMode}
            ariaLabel="切换校准视图"
          />
        </div>
        <div key={viewMode} className="panel-body-fade">
          {viewMode === 'drift' ? (
            drift.d3.roundCount === 0 && drift.d7.roundCount === 0 ? (
              <div className="chart-empty">
                <span>暂无已结算轮次，无法计算 3天/7天 滚动 ΔLL、γ 与波动率校准比</span>
              </div>
            ) : (
              <div className="drift-wrap">
                <div className="micro-split-grid">
                  {renderDriftCard(drift.d3)}
                  {renderDriftCard(drift.d7)}
                </div>
                <div className="drift-foot mono">
                  全周期波动率校准比 [r_5m² / (σ_eff²×5)]：
                  <strong>{fmtNum(drift.allTimeVolRatio, 2)}</strong>（理想 1.00，样本 n=
                  {drift.allTimeVolRounds} 轮）
                </div>
              </div>
            )
          ) : (
            <CalibrationChart
              bins={calibration.calibrationBins}
              byTau={calibration.byTau}
              viewMode={viewMode}
            />
          )}
        </div>
      </div>

      {/* Six Kill Switches */}
      <div className="kills-block">
        <div className="table-block-head">
          <span className="chart-title">判死门（6 条 · 任一红灯即 KILL）</span>
          <span className="chart-sub mono">绿正常 · 黄接近阈值 · 红判死触发 · K6 为14d近似，最终裁决以 evaluate 为准</span>
        </div>

        <div className="kills-grid">
          {calibration.killSwitches.map((ks) => (
            <div key={ks.id} className={`kill-card is-${ks.status}`} title={ks.rule}>
              <div className="kill-head">
                <span className="kill-name">{ks.shortName}</span>
                <span className={`dot is-${ks.status}`} />
              </div>
              <div className="kill-val-row">
                <span className="kill-val mono">{ks.valueText}</span>
                <span className="kill-thresh mono dim">{ks.thresholdText}</span>
              </div>
              <div className="kill-detail mono">{ks.detail}</div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
