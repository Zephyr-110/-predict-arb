import { useMemo, useState } from 'react';
import type { EquityPoint } from '../types.ts';
import { fmtSignedUsd, fmtTimeShort } from '../utils/format.ts';

interface EquityCurveChartProps {
  points: readonly EquityPoint[];
}

export function EquityCurveChart({ points }: EquityCurveChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const W = 560;
  const H = 180;
  const pad = { top: 14, right: 14, bottom: 24, left: 52 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const geom = useMemo(() => {
    if (points.length === 0) return null;
    const series = [{ idx: 0, cumPnl: 0, pt: null as EquityPoint | null }].concat(
      points.map((pt) => ({ idx: pt.idx, cumPnl: pt.cumPnl, pt })),
    );
    const ys = series.map((s) => s.cumPnl);
    let minY = Math.min(0, ...ys);
    let maxY = Math.max(0, ...ys);
    if (Math.abs(maxY - minY) < 1e-6) {
      minY -= 0.05;
      maxY += 0.05;
    } else {
      const margin = (maxY - minY) * 0.12;
      minY -= margin;
      maxY += margin;
    }

    const xOf = (i: number) =>
      pad.left + (series.length <= 1 ? plotW : (i / (series.length - 1)) * plotW);
    const yOf = (y: number) => pad.top + ((maxY - y) / (maxY - minY)) * plotH;

    const coords = series.map((s, i) => ({
      x: xOf(i),
      y: yOf(s.cumPnl),
      cumPnl: s.cumPnl,
      pt: s.pt,
    }));

    const linePath = coords
      .map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(2)} ${c.y.toFixed(2)}`)
      .join(' ');
    const zeroY = yOf(0);
    const areaPath = `${linePath} L ${coords[coords.length - 1]!.x.toFixed(2)} ${zeroY.toFixed(2)} L ${coords[0]!.x.toFixed(2)} ${zeroY.toFixed(2)} Z`;

    const ticks = [maxY, 0, minY];
    return { coords, linePath, areaPath, zeroY, ticks, yOf };
  }, [points, plotW, plotH]);

  if (!geom || points.length === 0) {
    return (
      <div className="chart-empty">
        <span>暂无已结算成交记录，完成首笔成交结算后绘制累计盈亏曲线</span>
      </div>
    );
  }

  const activeCoord =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < geom.coords.length
      ? geom.coords[hoverIdx]!
      : null;

  const handlePointer = (clientX: number, svgEl: SVGSVGElement) => {
    const rect = svgEl.getBoundingClientRect();
    const relX = ((clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < geom.coords.length; i++) {
      const d = Math.abs(geom.coords[i]!.x - relX);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    setHoverIdx(best);
  };

  return (
    <div className="chart-wrap">
      <div className="chart-header-row">
        <span className="chart-title">累计盈亏曲线</span>
        <span className="chart-sub mono">{points.length} 笔已结算成交</span>
      </div>

      <div className="svg-stage">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="chart-svg"
          role="img"
          aria-label="累计盈亏曲线"
          onMouseMove={(e) => handlePointer(e.clientX, e.currentTarget)}
          onTouchMove={(e) => {
            if (e.touches[0]) handlePointer(e.touches[0].clientX, e.currentTarget);
          }}
          onMouseLeave={() => setHoverIdx(null)}
          onTouchEnd={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id="eqGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#f4f4f5" stopOpacity="0.14" />
              <stop offset="100%" stopColor="#f4f4f5" stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {geom.ticks.map((t, i) => {
            const y = geom.yOf(t);
            const isZero = Math.abs(t) < 1e-9;
            return (
              <g key={i}>
                <line
                  x1={pad.left}
                  x2={W - pad.right}
                  y1={y}
                  y2={y}
                  stroke={isZero ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.05)'}
                  strokeDasharray={isZero ? '3 3' : undefined}
                />
                <text
                  x={pad.left - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  className="axis-label mono"
                >
                  {fmtSignedUsd(t, 2)}
                </text>
              </g>
            );
          })}

          <path d={geom.areaPath} fill="url(#eqGrad)" />
          <path
            d={geom.linePath}
            fill="none"
            stroke="#f4f4f5"
            strokeWidth="1.75"
            strokeLinejoin="round"
            strokeLinecap="round"
          />

          {/* Latest terminal marker */}
          {geom.coords.length > 1 && (
            <circle
              cx={geom.coords[geom.coords.length - 1]!.x}
              cy={geom.coords[geom.coords.length - 1]!.y}
              r="3"
              fill="#f4f4f5"
            />
          )}

          {activeCoord && (
            <g>
              <line
                x1={activeCoord.x}
                x2={activeCoord.x}
                y1={pad.top}
                y2={H - pad.bottom}
                stroke="rgba(255,255,255,0.22)"
                strokeDasharray="2 3"
              />
              <circle
                cx={activeCoord.x}
                cy={activeCoord.y}
                r="4.5"
                fill="#0b0d11"
                stroke="#f4f4f5"
                strokeWidth="2"
              />
            </g>
          )}
        </svg>

        {activeCoord && (
          <div
            className="chart-tooltip"
            style={{
              left: `${Math.min(72, Math.max(8, (activeCoord.x / W) * 100))}%`,
            }}
          >
            {activeCoord.pt ? (
              <>
                <div className="tt-row">
                  <span className="dim">#{activeCoord.pt.idx}</span>
                  <span className="mono">{fmtTimeShort(activeCoord.pt.tsMs)}</span>
                </div>
                <div className="tt-row">
                  <span>
                    {activeCoord.pt.side} → {activeCoord.pt.outcome}
                  </span>
                  <span className="mono">{fmtSignedUsd(activeCoord.pt.pnl, 3)}</span>
                </div>
                <div className="tt-row tt-strong">
                  <span>累计</span>
                  <span className="mono">{fmtSignedUsd(activeCoord.cumPnl, 3)}</span>
                </div>
              </>
            ) : (
              <div className="tt-row tt-strong">
                <span>起点</span>
                <span className="mono">$0.000</span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
