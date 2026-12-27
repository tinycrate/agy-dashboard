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

interface CacheHitPopoverProps {
  items: CacheHitBreakdownRow[];
  children: ReactNode;
  title?: string;
  className?: string;
}

/**
 * Interactive hover/focus/tap popover showing per-model cache hit rates.
 * Uses native Popover API + Anchor Positioning where supported with viewport-clamped
 * fixed positioning fallback for Firefox/Safari, and stops click propagation so it
 * can be safely placed inside <Link> session list rows.
 */
export function CacheHitPopover({
  items,
  children,
  title = 'Cache Hit by Model (excl. compactions)',
  className = '',
}: CacheHitPopoverProps) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [fallbackPos, setFallbackPos] = useState<{ top: number; left: number } | null>(null);

  const supportsAnchor =
    typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area: block-end');

  const positionFallback = () => {
    const el = triggerRef.current;
    if (!el || supportsAnchor) return;
    const rect = el.getBoundingClientRect();
    const popW = 280;
    const estH = Math.min(260, 44 + items.length * 36);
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
    if (items.length === 0) return;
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

  if (items.length === 0) {
    return <span className={className}>{children}</span>;
  }

  const handleClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (open) closePopover();
    else openPopover();
  };

  const anchorName = `--hit-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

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
            ? ({ positionAnchor: anchorName, minWidth: 248 } as unknown as React.CSSProperties)
            : {
                position: 'fixed',
                top: fallbackPos?.top ?? 0,
                left: fallbackPos?.left ?? 0,
                margin: 0,
                minWidth: 248,
                zIndex: 60,
                display: open ? 'block' : 'none',
                opacity: open ? 1 : 0,
              }
        }
      >
        <div className="text-[10.5px] font-semibold uppercase tracking-wide mb-2" style={{ color: 'var(--agy-fg-muted)' }}>
          {title}
        </div>
        <div className="space-y-1.5">
          {items.map((row) => {
            const info = getModelInfo(row.model);
            return (
              <div key={row.model} className="flex items-center justify-between gap-2.5 text-[11.5px]">
                <div className="min-w-0 flex items-center gap-1.5">
                  <ModelBadge model={row.model} />
                </div>
                <div className="flex items-center gap-2 shrink-0 tabular-nums">
                  <span className="text-[10.5px]" style={{ color: 'var(--agy-fg-faint)' }} title={`Cached ${formatTokens(row.cacheReadTokens)} / Fresh ${formatTokens(row.inputTokens)}`}>
                    {row.turns.toLocaleString()}t
                  </span>
                  <span
                    className="px-1.5 py-0.5 rounded font-semibold text-[11px]"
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
          })}
        </div>
      </div>
    </>
  );
}
