import type { ContextMetrics } from '@agy-dashboard/shared';
import { formatTokens } from '../lib/format';

interface ContextGaugeProps {
  metrics: ContextMetrics;
  compact?: boolean;
  showCompactionBadge?: boolean;
}

export function ContextGauge({ metrics, compact = false, showCompactionBadge = false }: ContextGaugeProps) {
  const limit = Math.max(1, metrics.contextLimit);
  const cachedPct = Math.min(100, (metrics.latestCacheReadTokens / limit) * 100);
  const freshPct = Math.min(100 - cachedPct, (metrics.latestInputTokens / limit) * 100);
  const totalPct = Math.min(100, (metrics.currentContextTokens / limit) * 100);
  const softMarkerPct = Math.min(98, (metrics.softCompactionLimit / limit) * 100);

  const isHot = metrics.currentContextTokens >= metrics.softCompactionLimit * 0.88 || totalPct >= 70;
  const isCritical = metrics.currentContextTokens >= metrics.softCompactionLimit * 1.02 || totalPct >= 88;
  const freshColor = isCritical ? 'var(--agy-error)' : isHot ? 'var(--agy-warning)' : 'var(--agy-primary)';
  const cachedColor = isCritical
    ? 'color-mix(in srgb, var(--agy-error) 52%, transparent)'
    : isHot
      ? 'color-mix(in srgb, var(--agy-warning) 48%, transparent)'
      : 'color-mix(in srgb, var(--agy-primary) 42%, var(--agy-fg-faint))';

  return (
    <div className="w-full min-w-0">
      <div className="flex items-center justify-between gap-2 text-[11.5px] mb-1">
        <span className="tabular-nums font-medium" style={{ color: isCritical ? 'var(--agy-error)' : isHot ? 'var(--agy-warning)' : 'var(--agy-fg-2)' }}>
          {formatTokens(metrics.currentContextTokens)}
          <span style={{ color: 'var(--agy-fg-faint)' }}> / {formatTokens(limit)}</span>
        </span>
        <span className="flex items-center gap-1.5 tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
          {showCompactionBadge && metrics.compactionCount > 0 && (
            <span
              className="px-1.5 py-0.5 rounded text-[10px] font-medium"
              style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}
              title="Number of CHECKPOINT compactions"
            >
              {metrics.compactionCount} compact
            </span>
          )}
          <span>{totalPct.toFixed(totalPct >= 10 || totalPct === 0 ? 0 : 1)}%</span>
        </span>
      </div>

      <div
        className={`relative w-full rounded-full overflow-hidden ${compact ? 'h-1.5' : 'h-2'}`}
        style={{ background: 'var(--agy-elevated)' }}
        role="meter"
        aria-label="Context window usage"
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={metrics.currentContextTokens}
      >
        <div
          className="absolute inset-y-0 left-0 transition-all duration-300"
          style={{ width: `${cachedPct}%`, background: cachedColor }}
          title={`Cached: ${formatTokens(metrics.latestCacheReadTokens)}`}
        />
        <div
          className="absolute inset-y-0 transition-all duration-300"
          style={{ left: `${cachedPct}%`, width: `${freshPct}%`, background: freshColor }}
          title={`Fresh input: ${formatTokens(metrics.latestInputTokens)}`}
        />
        {metrics.softCompactionLimit < limit && (
          <div
            className="absolute inset-y-0 w-px"
            style={{
              left: `${softMarkerPct}%`,
              borderLeft: '1px dashed var(--agy-fg-faint)',
            }}
            title={`Soft compaction marker (~${formatTokens(metrics.softCompactionLimit)})`}
          />
        )}
      </div>

      {!compact && (
        <div className="flex items-center justify-between gap-2 mt-1 text-[10.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
          <span>
            Cached {formatTokens(metrics.latestCacheReadTokens)} · Fresh {formatTokens(metrics.latestInputTokens)} · Out {formatTokens(metrics.latestOutputTokens)}
          </span>
          <span>Hit {metrics.cacheHitPct.toFixed(0)}%</span>
        </div>
      )}
    </div>
  );
}
