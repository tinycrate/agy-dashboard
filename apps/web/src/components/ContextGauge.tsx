import type { ContextMetrics, ModelCacheHitStats } from '@agy-dashboard/shared';
import type { ReactNode } from 'react';
import { formatTokens } from '../lib/format';
import { CacheHitPopover } from './CacheHitPopover';

interface ContextGaugeProps {
  metrics: ContextMetrics;
  compact?: boolean;
  showCompactionBadge?: boolean;
  cacheHitByModel?: ModelCacheHitStats[];
  footerAction?: ReactNode;
}

export function ContextGauge({
  metrics,
  compact = false,
  showCompactionBadge = false,
  cacheHitByModel,
  footerAction,
}: ContextGaugeProps) {
  const limit = Math.max(1, metrics.contextLimit);
  const justCompacted = Boolean(metrics.justCompacted);

  if (justCompacted) {
    const summaryTok = metrics.lastCheckpointSummaryTokens ?? metrics.currentContextTokens;
    const pct = Math.min(100, (summaryTok / limit) * 100);
    return (
      <div className="w-full min-w-0">
        <div className="flex items-center justify-between gap-2 text-[11.5px] mb-1">
          <span className="tabular-nums font-medium" style={{ color: 'var(--agy-fg-muted)' }}>
            Compacted (~{formatTokens(summaryTok)} summary)
            <span className="hidden sm:inline" style={{ color: 'var(--agy-fg-faint)' }}> · awaiting next turn</span>
          </span>
          <span className="flex items-center gap-1.5 tabular-nums shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
            {showCompactionBadge && metrics.compactionCount > 0 && (
              <span
                className="px-1.5 py-0.5 rounded text-[10px] font-medium"
                style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}
                title="Number of CHECKPOINT compactions"
              >
                {metrics.compactionCount} compact
              </span>
            )}
            <span>~{pct.toFixed(pct >= 10 || pct === 0 ? 0 : 1)}%</span>
          </span>
        </div>
        <div
          className={`relative w-full rounded-full overflow-hidden ${compact ? 'h-1.5' : 'h-2'}`}
          style={{ background: 'var(--agy-elevated)' }}
          role="meter"
          aria-label="Context window recently compacted"
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={summaryTok}
        >
          <div
            className="absolute inset-y-0 left-0 transition-all duration-300"
            style={{ width: `${Math.max(1.5, pct)}%`, background: 'var(--agy-fg-faint)', opacity: 0.55 }}
          />
        </div>
        {!compact && (
          <div className="flex items-center justify-between gap-2 flex-wrap mt-1 text-[10.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            <span>Previous turn summarized · next turn will establish fresh cached prefix</span>
            <span className="inline-flex items-center gap-1.5 shrink-0">
              {cacheHitByModel && cacheHitByModel.length > 0 ? (
                <CacheHitPopover items={cacheHitByModel}>
                  <span>Session Hit {metrics.cacheHitPct.toFixed(0)}%</span>
                </CacheHitPopover>
              ) : (
                <span>Session Hit {metrics.cacheHitPct.toFixed(0)}%</span>
              )}
              {footerAction && (
                <>
                  <span aria-hidden="true">·</span>
                  {footerAction}
                </>
              )}
            </span>
          </div>
        )}
      </div>
    );
  }

  const cachedPct = Math.min(100, (metrics.latestCacheReadTokens / limit) * 100);
  const freshPct = Math.min(100 - cachedPct, (metrics.latestInputTokens / limit) * 100);
  const totalPct = Math.min(100, (metrics.currentContextTokens / limit) * 100);
  const softMarkerPct = Math.min(98, (metrics.softCompactionLimit / limit) * 100);

  const isHot = metrics.currentContextTokens >= metrics.softCompactionLimit * 0.88 || totalPct >= 75;
  const isCritical = metrics.currentContextTokens >= metrics.softCompactionLimit * 1.02 || totalPct >= 92;
  // Bug #8: High-contrast separation between cached (muted emerald/slate tint) and fresh (vivid primary/warning/error)
  const freshColor = isCritical ? 'var(--agy-error)' : isHot ? 'var(--agy-warning)' : '#f59e0b';
  const cachedColor = isCritical
    ? 'rgba(248, 113, 113, 0.42)'
    : isHot
      ? 'rgba(245, 158, 11, 0.35)'
      : 'rgba(52, 211, 153, 0.55)';

  return (
    <div className="w-full min-w-0">
      <div className="flex items-center justify-between gap-2 text-[11.5px] mb-1">
        <span
          className="tabular-nums font-medium"
          style={{ color: isCritical ? 'var(--agy-error)' : isHot ? 'var(--agy-warning)' : 'var(--agy-fg-2)' }}
        >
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
          style={{ width: `${cachedPct}%`, background: cachedColor, borderRight: freshPct > 0 ? '1px solid var(--agy-card)' : undefined }}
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
        <div className="flex items-center justify-between gap-2 flex-wrap mt-1 text-[10.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
          <span>
            Last turn: Cached {formatTokens(metrics.latestCacheReadTokens)} · Fresh {formatTokens(metrics.latestInputTokens)} · Out {formatTokens(metrics.latestOutputTokens)}
            {metrics.latestInputTokens + metrics.latestCacheReadTokens > 0 && (
              <span> ({metrics.latestTurnCacheHitPct.toFixed(0)}% hit)</span>
            )}
          </span>
          <span className="inline-flex items-center gap-1.5 shrink-0">
            {cacheHitByModel && cacheHitByModel.length > 0 ? (
              <CacheHitPopover items={cacheHitByModel}>
                <span style={{ color: 'var(--agy-fg-muted)' }}>Session Hit {metrics.cacheHitPct.toFixed(0)}%</span>
              </CacheHitPopover>
            ) : (
              <span style={{ color: 'var(--agy-fg-muted)' }}>Session Hit {metrics.cacheHitPct.toFixed(0)}%</span>
            )}
            {footerAction && (
              <>
                <span aria-hidden="true">·</span>
                {footerAction}
              </>
            )}
          </span>
        </div>
      )}
    </div>
  );
}
