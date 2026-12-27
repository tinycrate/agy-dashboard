import { getModelInfo } from '@agy-dashboard/shared';
import { type MouseEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { formatTokens, hitRateColor, hitRateSoftBg } from '../lib/format';
import { ModelBadge } from './ModelBadge';

export interface CacheHitBreakdownRow {
  model: string;
  label?: string;
  color?: string;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheHitPct: number;
}

export interface CacheHitSection {
  label: string;
  turns: number;
  cacheHitPct: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  items: CacheHitBreakdownRow[];
}

export interface CacheHitSummary {
  cacheHitPct: number;
  turns: number;
  inputTokens?: number;
  cacheReadTokens?: number;
}

interface CacheHitPopoverProps {
  /** Flat per-model breakdown (standalone session, subagent, or analytics window) */
  items?: CacheHitBreakdownRow[];
  /** Grouped sections (e.g. Parent vs Subagents) for tree rollups */
  sections?: CacheHitSection[];
  /** Overall summary shown in the unified header (auto-derived from rows if omitted) */
  summary?: CacheHitSummary;
  children: ReactNode;
  title?: string;
  subtitle?: string;
  className?: string;
}

function summarizeRows(rows: CacheHitBreakdownRow[]): CacheHitSummary {
  let turns = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  for (const r of rows) {
    turns += r.turns;
    inputTokens += r.inputTokens;
    cacheReadTokens += r.cacheReadTokens;
  }
  const prompt = inputTokens + cacheReadTokens;
  return {
    turns,
    inputTokens,
    cacheReadTokens,
    cacheHitPct: prompt > 0 ? (cacheReadTokens / prompt) * 100 : 0,
  };
}

/**
 * Interactive hover/focus/tap popover showing per-model cache hit rates.
 * Uses native Popover API + CSS Anchor Positioning where supported with viewport-clamped
 * fixed positioning fallback for Firefox/Safari, and stops click propagation so it
 * can be safely placed inside <Link> session list rows.
 */
export function CacheHitPopover({
  items,
  sections,
  summary,
  children,
  title = 'Cache Hit · Session',
  subtitle = 'Excl. compactions',
  className = '',
}: CacheHitPopoverProps) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [fallbackPos, setFallbackPos] = useState<{ top: number; left: number } | null>(null);

  const visibleSections = (sections ?? []).filter((s) => s.items.length > 0);
  const flatItems = items ?? [];
  const totalRowCount =
    visibleSections.length > 0
      ? visibleSections.reduce((acc, s) => acc + s.items.length + 1, 0)
      : flatItems.length;

  const resolvedSummary: CacheHitSummary =
    summary ??
    summarizeRows(
      visibleSections.length > 0
        ? visibleSections.flatMap((s) => s.items)
        : flatItems,
    );

  const supportsAnchor =
    typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area: block-end');

  const positionFallback = () => {
    const el = triggerRef.current;
    if (!el || supportsAnchor) return;
    const rect = el.getBoundingClientRect();
    const popW = 296;
    const estH = Math.min(340, 68 + totalRowCount * 30);
    let left = rect.left;
    if (left + popW > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - popW - 12);
    }
    let top = rect.bottom + 6;
    if (top + estH > window.innerHeight - 12 && rect.top - estH - 6 > 12) {
      top = rect.top - estH - 6;
    }
    setFallbackPos({ top, left });
  };

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const openPopover = () => {
    clearCloseTimer();
    if (totalRowCount === 0) return;
    positionFallback();
    const pop = popRef.current as (HTMLDivElement & { showPopover?: () => void }) | null;
    if (pop?.showPopover) {
      try {
        if (!pop.matches(':popover-open')) pop.showPopover();
      } catch {
        // ignore
      }
    }
    setOpen(true);
  };

  const closePopover = () => {
    clearCloseTimer();
    const pop = popRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (pop?.hidePopover) {
      try {
        if (pop.matches(':popover-open')) pop.hidePopover();
      } catch {
        // ignore
      }
    }
    setOpen(false);
  };

  const scheduleClose = () => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(closePopover, 160);
  };

  useEffect(() => {
    const pop = popRef.current;
    if (!pop) return;
    const onToggle = (e: Event) => {
      const ev = e as Event & { newState?: string };
      if (ev.newState === 'closed') setOpen(false);
      else if (ev.newState === 'open') setOpen(true);
    };
    pop.addEventListener('toggle', onToggle);
    return () => {
      pop.removeEventListener('toggle', onToggle);
      clearCloseTimer();
    };
  }, []);

  if (totalRowCount === 0) {
    return <span className={className}>{children}</span>;
  }

  const handleClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (open) closePopover();
    else openPopover();
  };

  const anchorName = `--hit-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const renderModelRow = (row: CacheHitBreakdownRow) => {
    const info = getModelInfo(row.model);
    return (
      <div key={row.model} className="flex items-center justify-between gap-2.5 text-[11.5px]">
        <div className="min-w-0 flex items-center gap-1.5">
          <ModelBadge model={row.model} />
        </div>
        <div className="flex items-center gap-2 shrink-0 tabular-nums">
          <span
            className="text-[10.5px]"
            style={{ color: 'var(--agy-fg-faint)' }}
            title={`Cached ${formatTokens(row.cacheReadTokens)} / Fresh ${formatTokens(row.inputTokens)}`}
          >
            {row.turns.toLocaleString()}t
          </span>
          <span
            className="px-1.5 py-0.5 rounded font-semibold text-[11px] min-w-[38px] text-center"
            style={{
              background: hitRateSoftBg(row.cacheHitPct),
              color: hitRateColor(row.cacheHitPct),
            }}
            title={`${info.displayName}: ${formatTokens(row.cacheReadTokens)} cached · ${formatTokens(row.inputTokens)} fresh`}
          >
            {row.cacheHitPct.toFixed(0)}%
          </span>
        </div>
      </div>
    );
  };

  const summaryTokenTitle =
    resolvedSummary.cacheReadTokens !== undefined && resolvedSummary.inputTokens !== undefined
      ? `Cached ${formatTokens(resolvedSummary.cacheReadTokens)} · Fresh ${formatTokens(resolvedSummary.inputTokens)}`
      : undefined;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={handleClick}
        onMouseEnter={openPopover}
        onMouseLeave={scheduleClose}
        onFocus={openPopover}
        onBlur={scheduleClose}
        aria-expanded={open}
        aria-controls={id}
        className={`inline-flex items-center gap-1 cursor-pointer underline decoration-dotted underline-offset-2 hover:opacity-90 ${className}`}
        style={
          supportsAnchor
            ? ({ anchorName } as unknown as React.CSSProperties)
            : undefined
        }
      >
        {children}
      </button>

      <div
        ref={popRef}
        id={id}
        role="tooltip"
        {...({ popover: 'auto' } as Record<string, string>)}
        onMouseEnter={clearCloseTimer}
        onMouseLeave={scheduleClose}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        className={`agy-popover ${supportsAnchor ? 'agy-popover-anchored' : ''}`}
        style={
          supportsAnchor
            ? ({ positionAnchor: anchorName, minWidth: 268 } as unknown as React.CSSProperties)
            : {
                position: 'fixed',
                top: fallbackPos?.top ?? 0,
                left: fallbackPos?.left ?? 0,
                margin: 0,
                minWidth: 268,
                zIndex: 60,
                display: open ? 'block' : 'none',
                opacity: open ? 1 : 0,
              }
        }
      >
        {/* Unified header across all scenarios */}
        <div className="flex items-center justify-between gap-2.5">
          <div className="text-[10.5px] font-semibold uppercase tracking-wide" style={{ color: 'var(--agy-fg-muted)' }}>
            {title}
          </div>
          <span
            className="px-1.5 py-0.5 rounded font-semibold text-[11px] tabular-nums shrink-0 min-w-[38px] text-center"
            style={{
              background: hitRateSoftBg(resolvedSummary.cacheHitPct),
              color: hitRateColor(resolvedSummary.cacheHitPct),
            }}
            title={summaryTokenTitle}
          >
            {resolvedSummary.cacheHitPct.toFixed(0)}%
          </span>
        </div>
        <div
          className="text-[10px] tabular-nums mt-1 mb-2 pb-2 border-b flex items-center justify-between gap-2"
          style={{ color: 'var(--agy-fg-faint)', borderColor: 'var(--agy-border)' }}
          title={summaryTokenTitle}
        >
          <span>{subtitle}</span>
          <span>
            {resolvedSummary.turns.toLocaleString()}t
            {resolvedSummary.cacheReadTokens !== undefined && resolvedSummary.cacheReadTokens > 0
              ? ` · ${formatTokens(resolvedSummary.cacheReadTokens)} cached`
              : ''}
          </span>
        </div>

        {/* Grouped sections (Tree: Parent vs Subagents) or flat model rows */}
        {visibleSections.length > 0 ? (
          <div className="space-y-2.5">
            {visibleSections.map((sec, idx) => (
              <div
                key={sec.label}
                className={idx > 0 ? 'pt-2 border-t' : undefined}
                style={idx > 0 ? { borderColor: 'var(--agy-border)' } : undefined}
              >
                <div className="flex items-center justify-between gap-2.5 mb-1.5 text-[10px] tabular-nums">
                  <span className="font-semibold uppercase tracking-wide" style={{ color: 'var(--agy-fg-muted)' }}>
                    {sec.label}
                  </span>
                  <span
                    className="flex items-center gap-2 shrink-0"
                    title={
                      sec.cacheReadTokens !== undefined && sec.inputTokens !== undefined
                        ? `Cached ${formatTokens(sec.cacheReadTokens)} · Fresh ${formatTokens(sec.inputTokens)}`
                        : undefined
                    }
                  >
                    <span style={{ color: 'var(--agy-fg-faint)' }}>{sec.turns.toLocaleString()}t</span>
                    <span
                      className="font-semibold min-w-[38px] text-center"
                      style={{ color: hitRateColor(sec.cacheHitPct) }}
                    >
                      {sec.cacheHitPct.toFixed(0)}%
                    </span>
                  </span>
                </div>
                <div className="space-y-1.5">
                  {sec.items.map(renderModelRow)}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="space-y-1.5">
            {flatItems.map(renderModelRow)}
          </div>
        )}
      </div>
    </>
  );
}
