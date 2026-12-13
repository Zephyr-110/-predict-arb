import { useState } from 'react';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber.ts';
import type { DashboardCalibration, SemanticStatus } from '../types.ts';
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
  { value: 'tau' as const, label: '分 τ 拆解' },
];

export function CalibrationPanel({ calibration }: CalibrationPanelProps) {
  const [viewMode, setViewMode] = useState<'curve' | 'tau'>('curve');
  const animGamma = useAnimatedNumber(calibration.gamma, 360);
  const animAlpha = useAnimatedNumber(calibration.alpha, 360);
  const verdictMeta = VERDICT_META[calibration.verdict];

  return (
    <section className="panel surface">
      <div className="panel-head">
        <div>
          <h2 className="panel-title">校准账</h2>
          <p className="panel-desc">
            {calibration.roundCount > 0
              ? `${calibration.elapsedDays} 天 · ${calibration.roundCount} 轮 (${calibration.snapshotCount} 快照) · 平盘 Y=${calibration.flatPayoutPrimary}`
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

      {/* Calibration Curve / Per-tau toggle */}
      <div className="cal-chart-block">
        <div className="table-block-head">
          <span className="chart-title">
            {viewMode === 'curve' ? '概率分箱校准曲线' : '分 τ LogLoss 对比'}
          </span>
          <SegmentedControl
            options={VIEW_OPTIONS}
            value={viewMode}
            onChange={setViewMode}
            ariaLabel="切换校准视图"
          />
        </div>
        <div key={viewMode} className="panel-body-fade">
          <CalibrationChart
            bins={calibration.calibrationBins}
            byTau={calibration.byTau}
            viewMode={viewMode}
          />
        </div>
      </div>

      {/* Six Kill Switches */}
      <div className="kills-block">
        <div className="table-block-head">
          <span className="chart-title">判死门（6 条 · 任一红灯即 KILL）</span>
          <span className="chart-sub mono">绿正常 · 黄接近阈值 · 红判死触发</span>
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
