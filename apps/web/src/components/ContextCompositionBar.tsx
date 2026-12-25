import type { ContextCompositionResponse } from '@agy-dashboard/shared';
import { useState } from 'react';
import { formatTokens } from '../lib/format';

interface ContextCompositionBarProps {
  data: ContextCompositionResponse;
}

export function ContextCompositionBar({ data }: ContextCompositionBarProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  if (data.categories.length === 0) {
    return (
      <div className="text-[11.5px] py-1" style={{ color: 'var(--agy-fg-faint)' }}>
        No active context breakdown available yet.
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {/* Horizontal stacked bar */}
      <div
        className="h-3 rounded-full overflow-hidden flex gap-px"
        style={{ background: 'var(--agy-bg)' }}
        role="img"
        aria-label="Estimated context window composition breakdown"
      >
        {data.categories.map((c) => {
          const isDimmed = hoveredKey !== null && hoveredKey !== c.key;
          const title = `${c.label}: ~${formatTokens(c.estimatedTokens)} (${c.pct.toFixed(1)}%)${
            c.itemCount !== undefined ? ` · ${c.itemCount} item${c.itemCount === 1 ? '' : 's'}` : ''
          }`;
          return (
            <div
              key={c.key}
              title={title}
              onMouseEnter={() => setHoveredKey(c.key)}
              onMouseLeave={() => setHoveredKey(null)}
              style={{
                width: `${Math.max(0.5, c.pct)}%`,
                background: c.color,
                opacity: isDimmed ? 0.3 : 1,
                transition: 'opacity 140ms ease',
              }}
              className="h-full min-w-[2px] cursor-default"
            />
          );
        })}
      </div>

      {/* Wrapped legend pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        {data.categories.map((c) => {
          const isActive = hoveredKey === c.key;
          const isDimmed = hoveredKey !== null && !isActive;
          const title =
            c.itemCount !== undefined
              ? `${c.label}: ${c.itemCount} item${c.itemCount === 1 ? '' : 's'}`
              : c.label;
          return (
            <span
              key={c.key}
              title={title}
              onMouseEnter={() => setHoveredKey(c.key)}
              onMouseLeave={() => setHoveredKey(null)}
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] tabular-nums cursor-default"
              style={{
                background: isActive ? `color-mix(in srgb, ${c.color} 18%, transparent)` : 'var(--agy-bg)',
                borderColor: isActive ? c.color : 'var(--agy-border)',
                opacity: isDimmed ? 0.45 : 1,
                transition: 'opacity 140ms ease, border-color 140ms ease, background 140ms ease',
              }}
            >
              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: c.color }} />
              <span style={{ color: 'var(--agy-fg-2)' }}>{c.label}</span>
              <span className="font-medium" style={{ color: 'var(--agy-fg)' }}>
                ~{formatTokens(c.estimatedTokens)}
              </span>
              <span style={{ color: 'var(--agy-fg-faint)' }}>{c.pct.toFixed(1)}%</span>
            </span>
          );
        })}
      </div>

      {/* Footnote */}
      <div className="text-[11px]" style={{ color: 'var(--agy-fg-faint)' }}>
        ~est. (chars/4) since{' '}
        {data.sinceCheckpointStep !== null ? `checkpoint #${data.sinceCheckpointStep}` : 'session start'} · residual
        includes system prompt, tool schemas, rules
        {data.mediaCount > 0 ? `, & ${data.mediaCount} media` : ''}
      </div>
    </div>
  );
}
