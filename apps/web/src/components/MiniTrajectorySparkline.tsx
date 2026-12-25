import type { ContextPoint } from '@agy-dashboard/shared';
import { getModelInfo } from '@agy-dashboard/shared';
import { useMemo } from 'react';

interface MiniTrajectorySparklineProps {
  curve: ContextPoint[];
  softCompactionLimit: number;
  contextLimit: number;
  fallbackModel: string | null;
}

const W = 116;
const H = 30;
const PAD_Y = 3;

/**
 * Lightweight pure-SVG mini stacked trajectory sparkline for subagent rows.
 * Renders up to 60 downsampled turns with zero Recharts overhead.
 */
export function MiniTrajectorySparkline({
  curve,
  softCompactionLimit,
  contextLimit,
  fallbackModel,
}: MiniTrajectorySparklineProps) {
  const { bars, thresholdY, hasThreshold } = useMemo(() => {
    if (curve.length === 0) {
      return { bars: [], thresholdY: 0, hasThreshold: false };
    }
    const maxCtxInCurve = curve.reduce(
      (mx, p) => Math.max(mx, p.inputTokens + p.cacheReadTokens),
      0,
    );
    const soft = softCompactionLimit > 0 ? softCompactionLimit : contextLimit || 500_000;
    const scaleMax = Math.max(soft * 1.1, maxCtxInCurve, 1);
    const innerH = H - PAD_Y * 2;
    const slotW = W / Math.max(curve.length, 1);
    const barW = Math.max(1.2, Math.min(4.5, slotW * 0.78));

    const computedBars = curve.map((p, i) => {
      const cached = Math.max(0, p.cacheReadTokens);
      const fresh = Math.max(0, p.inputTokens);
      const cachedH = (cached / scaleMax) * innerH;
      const freshH = (fresh / scaleMax) * innerH;
      const totalH = cachedH + freshH;
      const x = i * slotW + (slotW - barW) / 2;
      const baseY = H - PAD_Y;
      const cachedY = baseY - cachedH;
      const freshY = cachedY - freshH;
      const color = getModelInfo(p.model || fallbackModel).color;
      return {
        key: `${p.seq ?? p.stepIndex}-${i}`,
        x,
        barW,
        cachedY,
        cachedH,
        freshY,
        freshH,
        totalH,
        baseY,
        color,
        isCheckpoint: p.isCheckpoint,
        undone: Boolean(p.undone),
      };
    });

    const tY = H - PAD_Y - (soft / scaleMax) * innerH;
    return {
      bars: computedBars,
      thresholdY: tY,
      hasThreshold: Number.isFinite(tY) && tY >= 1 && tY <= H - 1,
    };
  }, [curve, softCompactionLimit, contextLimit, fallbackModel]);

  if (curve.length === 0) {
    return (
      <span
        className="inline-flex items-center justify-center rounded border text-[10px] font-mono"
        style={{
          width: W,
          height: H,
          background: 'var(--agy-bg)',
          borderColor: 'var(--agy-border)',
          color: 'var(--agy-fg-faint)',
        }}
      >
        No turns
      </span>
    );
  }

  return (
    <svg
      width={W}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      className="block rounded border"
      style={{
        background: 'var(--agy-bg)',
        borderColor: 'var(--agy-border)',
      }}
      aria-hidden="true"
    >
      {hasThreshold && (
        <line
          x1={0}
          x2={W}
          y1={thresholdY}
          y2={thresholdY}
          stroke="var(--agy-warning)"
          strokeOpacity={0.55}
          strokeWidth={1}
          strokeDasharray="2 2"
        />
      )}
      {bars.map((b) => (
        <g key={b.key} opacity={b.undone ? 0.32 : 1}>
          {b.cachedH > 0.2 && (
            <rect
              x={b.x}
              y={b.cachedY}
              width={b.barW}
              height={Math.max(0.5, b.cachedH)}
              fill={b.isCheckpoint ? 'var(--agy-error)' : b.color}
              fillOpacity={b.isCheckpoint ? 0.2 : 0.38}
            />
          )}
          {b.freshH > 0.2 && (
            <rect
              x={b.x}
              y={b.freshY}
              width={b.barW}
              height={Math.max(0.6, b.freshH)}
              fill={b.isCheckpoint ? 'var(--agy-error)' : b.color}
              fillOpacity={b.isCheckpoint ? 0.8 : 0.95}
            />
          )}
          {b.isCheckpoint && (
            <circle
              cx={b.x + b.barW / 2}
              cy={Math.max(PAD_Y + 1.5, Math.min(H - PAD_Y - 1.5, b.freshY))}
              r={2.2}
              fill="var(--agy-warning)"
            />
          )}
        </g>
      ))}
    </svg>
  );
}
