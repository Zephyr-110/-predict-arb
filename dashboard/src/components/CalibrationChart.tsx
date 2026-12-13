import { useMemo, useState } from 'react';
import type { CalibrationBin } from '../types.ts';
import { fmtNum, fmtPct } from '../utils/format.ts';

interface CalibrationChartProps {
  bins: readonly CalibrationBin[];
  byTau: ReadonlyArray<{
    targetTauSec: number;
    snapshotCount: number;
    modelLogLoss: number;
    marketLogLoss: number;
    deltaLogLoss: number;
  }>;
  viewMode: 'curve' | 'tau';
}

export function CalibrationChart({ bins, byTau, viewMode }: CalibrationChartProps) {
  const [hoverBin, setHoverBin] = useState<number | null>(null);

  const W = 500;
  const H = 228;
  const pad = { top: 14, right: 16, bottom: 28, left: 42 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const xOf = (p: number) => pad.left + p * plotW;
  const yOf = (p: number) => pad.top + (1 - p) * plotH;

  const paths = useMemo(() => {
    if (bins.length === 0) return null;
    const sorted = [...bins].sort((a, b) => a.meanModelProb - b.meanModelProb);
    const modelPath = sorted
      .map((b, i) => `${i === 0 ? 'M' : 'L'} ${xOf(b.meanModelProb).toFixed(2)} ${yOf(b.empiricalFreq).toFixed(2)}`)
      .join(' ');
    const marketSorted = [...bins].sort((a, b) => a.meanMarketProb - b.meanMarketProb);
    const marketPath = marketSorted
      .map((b, i) => `${i === 0 ? 'M' : 'L'} ${xOf(b.meanMarketProb).toFixed(2)} ${yOf(b.empiricalFreq).toFixed(2)}`)
      .join(' ');
    return { sorted, modelPath, marketPath };
  }, [bins]);

  if (viewMode === 'tau') {
    if (byTau.length === 0) {
      return (
        <div className="chart-empty">
          <span>暂无分 τ 校准快照数据（需等待轮次结算后生成）</span>
        </div>
      );
    }
    return (
      <div className="tau-table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>剩余 τ</th>
              <th className="num">快照数</th>
              <th className="num">模型 LL</th>
              <th className="num">市场 LL</th>
              <th className="num">ΔLL (模型-市场)</th>
            </tr>
          </thead>
          <tbody>
            {byTau.map((row) => (
              <tr key={row.targetTauSec}>
                <td className="mono">{row.targetTauSec}s</td>
                <td className="num mono">{row.snapshotCount}</td>
                <td className="num mono">{fmtNum(row.modelLogLoss, 5)}</td>
                <td className="num mono dim">{fmtNum(row.marketLogLoss, 5)}</td>
                <td className="num mono">
                  {row.deltaLogLoss > 0 ? '+' : ''}
                  {fmtNum(row.deltaLogLoss, 5)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (!paths || bins.length === 0) {
    return (
      <div className="chart-empty">
        <span>暂无已结算校准快照，完成首轮结算后绘制模型与市场校准曲线</span>
      </div>
    );
  }

  const active =
    hoverBin !== null && hoverBin >= 0 && hoverBin < paths.sorted.length
      ? paths.sorted[hoverBin]!
      : null;

  const gridVals = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="chart-wrap">
      <div className="chart-legend-row">
        <span className="legend-item">
          <span className="legend-swatch is-model" />
          模型分箱
        </span>
        <span className="legend-item">
          <span className="legend-swatch is-market" />
          市场基线 m_U*
        </span>
        <span className="legend-item">
          <span className="legend-swatch is-diag" />
          完美校准 45°
        </span>
      </div>

      <div className="svg-stage">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="chart-svg"
          role="img"
          aria-label="模型校准曲线对比市场基线"
          onMouseLeave={() => setHoverBin(null)}
        >
          {gridVals.map((v) => (
            <g key={v}>
              <line
                x1={pad.left}
                x2={W - pad.right}
                y1={yOf(v)}
                y2={yOf(v)}
                stroke="rgba(255,255,255,0.05)"
              />
              <line
                y1={pad.top}
                y2={H - pad.bottom}
                x1={xOf(v)}
                x2={xOf(v)}
                stroke="rgba(255,255,255,0.05)"
              />
              <text x={pad.left - 8} y={yOf(v) + 3.5} textAnchor="end" className="axis-label mono">
                {Math.round(v * 100)}%
              </text>
              <text
                x={xOf(v)}
                y={H - pad.bottom + 15}
                textAnchor="middle"
                className="axis-label mono"
              >
                {Math.round(v * 100)}%
              </text>
            </g>
          ))}

          {/* 45-degree perfect calibration diagonal */}
          <line
            x1={xOf(0)}
            y1={yOf(0)}
            x2={xOf(1)}
            y2={yOf(1)}
            stroke="rgba(255,255,255,0.20)"
            strokeDasharray="3 4"
          />

          {/* Market baseline curve (m_U*) */}
          <path
            d={paths.marketPath}
            fill="none"
            stroke="#71717a"
            strokeWidth="1.4"
            strokeDasharray="4 3"
          />

          {/* Model binned calibration curve */}
          <path
            d={paths.modelPath}
            fill="none"
            stroke="#f4f4f5"
            strokeWidth="1.85"
            strokeLinejoin="round"
          />

          {paths.sorted.map((b, i) => {
            const cx = xOf(b.meanModelProb);
            const cy = yOf(b.empiricalFreq);
            const mcx = xOf(b.meanMarketProb);
            const r = Math.min(6.5, Math.max(3, 2.2 + Math.sqrt(b.count) * 0.28));
            const isActive = hoverBin === i;
            return (
              <g
                key={b.binIndex}
                className="cal-node"
                onMouseEnter={() => setHoverBin(i)}
                onClick={() => setHoverBin(isActive ? null : i)}
              >
                <circle
                  cx={mcx}
                  cy={cy}
                  r="2.8"
                  fill="#0b0d11"
                  stroke="#71717a"
                  strokeWidth="1.2"
                />
                <circle
                  cx={cx}
                  cy={cy}
                  r={isActive ? r + 1.8 : r}
                  fill={isActive ? '#ffffff' : '#e4e4e7'}
                  stroke="#0b0d11"
                  strokeWidth="1.5"
                />
                {/* Larger invisible hit area for mobile tap comfort */}
                <circle cx={cx} cy={cy} r="12" fill="transparent" />
              </g>
            );
          })}
        </svg>

        {active && (
          <div
            className="chart-tooltip"
            style={{
              left: `${Math.min(68, Math.max(8, (xOf(active.meanModelProb) / W) * 100))}%`,
            }}
          >
            <div className="tt-row tt-strong">
              <span>分箱 {active.rangeLabel}</span>
              <span className="mono">n={active.count}</span>
            </div>
            <div className="tt-row">
              <span className="dim">模型预测均值</span>
              <span className="mono">{fmtPct(active.meanModelProb, 1)}</span>
            </div>
            <div className="tt-row">
              <span className="dim">市场基线 m_U*</span>
              <span className="mono">{fmtPct(active.meanMarketProb, 1)}</span>
            </div>
            <div className="tt-row tt-strong">
              <span>实际频率</span>
              <span className="mono">{fmtPct(active.empiricalFreq, 1)}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
