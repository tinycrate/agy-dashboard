import type {
  ContextCompositionCategoryKey,
  ContextCompositionResponse,
} from '@agy-dashboard/shared';
import { useState } from 'react';
import { formatTokens } from '../lib/format';

interface ContextCompositionBarProps {
  data: ContextCompositionResponse;
  contextLimit?: number;
  softCompactionLimit?: number;
  activeCategory?: ContextCompositionCategoryKey | null;
  onSelectCategory?: (key: ContextCompositionCategoryKey) => void;
  onBrowseAll?: () => void;
}

export function ContextCompositionBar({
  data,
  contextLimit,
  softCompactionLimit,
  activeCategory = null,
  onSelectCategory,
  onBrowseAll,
}: ContextCompositionBarProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  if (data.categories.length === 0) {
    return (
      <div className="text-[11.5px] py-1" style={{ color: 'var(--agy-fg-faint)' }}>
        No active context breakdown available yet.
      </div>
    );
  }

  const usedTotal = Math.max(data.actualContextTokens, data.estimatedTranscriptTokens, 1);
  const windowLimit = contextLimit && contextLimit > 0 ? contextLimit : usedTotal;
  const barScale = Math.max(windowLimit, usedTotal, 1);
  const freeTokens = Math.max(0, windowLimit - data.actualContextTokens);
  const freePctOfWindow = (freeTokens / barScale) * 100;

  const hasReserve =
    Boolean(softCompactionLimit && contextLimit && softCompactionLimit > 0 && softCompactionLimit < contextLimit);
  const reserveLeftPct = hasReserve ? Math.min(100, (softCompactionLimit! / barScale) * 100) : 100;
  const reserveWidthPct = hasReserve ? Math.max(0, 100 - reserveLeftPct) : 0;

  return (
    <div className="space-y-2.5">
      {/* Header row */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="text-[12px] font-semibold" style={{ color: 'var(--agy-fg)' }}>
            Context Composition
          </span>
          <span className="text-[11px]" style={{ color: 'var(--agy-fg-faint)' }}>
            {data.sinceCheckpointStep !== null ? `since checkpoint #${data.sinceCheckpointStep}` : 'since start'}
          </span>
        </div>
        <div className="flex items-center gap-2.5 text-[11px] tabular-nums shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
          <span>~est. chars/4</span>
          {contextLimit && contextLimit > 0 && (
            <span style={{ color: 'var(--agy-fg-muted)' }}>
              <strong style={{ color: 'var(--agy-fg-2)' }}>{formatTokens(data.actualContextTokens)}</strong>
              {' / '}
              {formatTokens(contextLimit)}
            </span>
          )}
          {onBrowseAll && (
            <button
              type="button"
              onClick={onBrowseAll}
              className="font-medium hover:underline cursor-pointer"
              style={{ color: 'var(--agy-primary)' }}
            >
              Browse context →
            </button>
          )}
        </div>
      </div>

      {/* Horizontal stacked bar scaled to 100% of contextLimit */}
      <div
        className="relative h-3 rounded-full overflow-hidden flex gap-px"
        style={{ background: 'var(--agy-bg)' }}
        role="img"
        aria-label="Estimated context window composition breakdown scaled to context limit"
      >
        {/* Subtle hatched Compaction Reserve zone beyond softCompactionLimit */}
        {hasReserve && reserveWidthPct > 0 && (
          <div
            aria-hidden="true"
            title={`Compaction reserve (above ~${formatTokens(softCompactionLimit!)})`}
            className="absolute inset-y-0 right-0 pointer-events-none"
            style={{
              left: `${reserveLeftPct}%`,
              backgroundImage:
                'repeating-linear-gradient(-45deg, transparent, transparent 4px, rgba(245, 158, 11, 0.14) 4px, rgba(245, 158, 11, 0.14) 8px)',
              borderLeft: '1px dashed rgba(245, 158, 11, 0.55)',
            }}
          />
        )}

        {data.categories.map((c) => {
          const isSelected = activeCategory === c.key;
          const isDimmed = (hoveredKey !== null && hoveredKey !== c.key) || (activeCategory !== null && !isSelected && hoveredKey === null);
          const pctOfWindow = (c.estimatedTokens / barScale) * 100;
          const title = `${c.label}: ~${formatTokens(c.estimatedTokens)} · ${c.pct.toFixed(1)}% of used · ${pctOfWindow.toFixed(1)}% of window${
            c.itemCount !== undefined ? ` · ${c.itemCount} item${c.itemCount === 1 ? '' : 's'}` : ''
          }${onSelectCategory ? ` · Click to browse ${c.label}` : ''}`;
          return (
            <div
              key={c.key}
              title={title}
              role={onSelectCategory ? 'button' : undefined}
              tabIndex={onSelectCategory ? 0 : undefined}
              aria-label={onSelectCategory ? `Browse ${c.label}` : undefined}
              aria-pressed={onSelectCategory ? isSelected : undefined}
              onClick={onSelectCategory ? () => onSelectCategory(c.key) : undefined}
              onKeyDown={
                onSelectCategory
                  ? (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectCategory(c.key);
                      }
                    }
                  : undefined
              }
              onMouseEnter={() => setHoveredKey(c.key)}
              onMouseLeave={() => setHoveredKey(null)}
              style={{
                width: `${Math.max(0.35, pctOfWindow)}%`,
                background: c.color,
                opacity: isDimmed ? 0.3 : 1,
                outline: isSelected ? '2px solid var(--agy-fg)' : undefined,
                outlineOffset: isSelected ? '-1px' : undefined,
                transition: 'opacity 140ms ease',
              }}
              className={`relative h-full min-w-[2px] ${onSelectCategory ? 'cursor-pointer' : 'cursor-default'}`}
            />
          );
        })}

        {freeTokens > 0 && (
          <div
            title={`Free Space: ${formatTokens(freeTokens)} · ${freePctOfWindow.toFixed(1)}% of window`}
            onMouseEnter={() => setHoveredKey('free_space')}
            onMouseLeave={() => setHoveredKey(null)}
            className="relative h-full flex-1 cursor-default"
            style={{
              background: hoveredKey === 'free_space' ? 'rgba(148, 163, 184, 0.16)' : 'transparent',
              transition: 'background 140ms ease',
            }}
          />
        )}
      </div>

      {/* Wrapped legend pills in fixed left-to-right KV-prefix order */}
      <div className="flex flex-wrap items-center gap-1.5">
        {data.categories.map((c) => {
          const isSelected = activeCategory === c.key;
          const isActive = hoveredKey === c.key || isSelected;
          const isDimmed =
            (hoveredKey !== null && hoveredKey !== c.key) ||
            (activeCategory !== null && !isSelected && hoveredKey === null);
          const pctOfWindow = (c.estimatedTokens / barScale) * 100;
          const title = `${c.label}: ${c.pct.toFixed(1)}% of used · ${pctOfWindow.toFixed(1)}% of window${
            c.itemCount !== undefined ? ` · ${c.itemCount} item${c.itemCount === 1 ? '' : 's'}` : ''
          }${onSelectCategory ? ` · Click to browse ${c.label}` : ''}`;
          const pillStyle = {
            background: isActive ? `color-mix(in srgb, ${c.color} 18%, transparent)` : 'var(--agy-bg)',
            borderColor: isActive ? c.color : 'var(--agy-border)',
            opacity: isDimmed ? 0.45 : 1,
            transition: 'opacity 140ms ease, border-color 140ms ease, background 140ms ease',
          };
          const inner = (
            <>
              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: c.color }} />
              <span style={{ color: 'var(--agy-fg-2)' }}>{c.label}</span>
              <span className="font-medium" style={{ color: 'var(--agy-fg)' }}>
                ~{formatTokens(c.estimatedTokens)}
              </span>
              <span style={{ color: 'var(--agy-fg-faint)' }}>{c.pct.toFixed(1)}%</span>
            </>
          );
          return onSelectCategory ? (
            <button
              key={c.key}
              type="button"
              title={title}
              aria-pressed={isSelected}
              onClick={() => onSelectCategory(c.key)}
              onMouseEnter={() => setHoveredKey(c.key)}
              onMouseLeave={() => setHoveredKey(null)}
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] tabular-nums cursor-pointer"
              style={pillStyle}
            >
              {inner}
            </button>
          ) : (
            <span
              key={c.key}
              title={title}
              onMouseEnter={() => setHoveredKey(c.key)}
              onMouseLeave={() => setHoveredKey(null)}
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] tabular-nums cursor-default"
              style={pillStyle}
            >
              {inner}
            </span>
          );
        })}

        {freeTokens > 0 && (
          <span
            title={`Free Space: ${formatTokens(freeTokens)} (${freePctOfWindow.toFixed(1)}% of window)`}
            onMouseEnter={() => setHoveredKey('free_space')}
            onMouseLeave={() => setHoveredKey(null)}
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border border-dashed text-[11px] tabular-nums cursor-default"
            style={{
              background: hoveredKey === 'free_space' ? 'rgba(148, 163, 184, 0.14)' : 'transparent',
              borderColor: hoveredKey === 'free_space' ? 'var(--agy-border-strong)' : 'var(--agy-border)',
              opacity: hoveredKey !== null && hoveredKey !== 'free_space' ? 0.45 : 1,
              transition: 'opacity 140ms ease, border-color 140ms ease, background 140ms ease',
            }}
          >
            <span className="w-2 h-2 rounded-full shrink-0 border" style={{ borderColor: 'var(--agy-fg-faint)' }} />
            <span style={{ color: 'var(--agy-fg-muted)' }}>Free Space</span>
            <span className="font-medium" style={{ color: 'var(--agy-fg-2)' }}>
              {formatTokens(freeTokens)}
            </span>
            <span style={{ color: 'var(--agy-fg-faint)' }}>{freePctOfWindow.toFixed(1)}%</span>
          </span>
        )}
      </div>

      {/* Concise 1-line footnote */}
      <div className="text-[11px]" style={{ color: 'var(--agy-fg-faint)' }}>
        Residual covers system prompt, tool schemas, rules
        {data.mediaCount > 0 ? `, & ${data.mediaCount} media` : ''}
      </div>
    </div>
  );
}
