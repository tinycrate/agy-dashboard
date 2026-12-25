import { type MouseEvent, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatReuseMultiplier, formatTokens, formatUsd } from '../lib/format';

export interface TokenBreakdownTooltipProps {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput?: number;
  totalTokens?: number;
  turns?: number;
  estimatedUsd?: number;
  usdByPool?: { gemini: number; '3p': number };
  align?: 'left' | 'right' | 'center';
  className?: string;
  children: ReactNode;
}

/**
 * Reusable hover/focus/tap token breakdown tooltip (WCAG 1.4.13 compliant):
 * - Dismissible via Escape without moving pointer/focus
 * - Hoverable: pointer can move over the tooltip panel without closing it
 * - Persistent while hovered, focused, or tap-toggled until dismissed
 * - Viewport-clamped fixed positioning so KPI cards near edges never clip
 */
export function TokenBreakdownTooltip({
  inputTokens,
  cacheReadTokens,
  outputTokens,
  nonCachedAndOutput,
  totalTokens,
  turns,
  estimatedUsd,
  usdByPool,
  align = 'left',
  className = '',
  children,
}: TokenBreakdownTooltipProps) {
  const tooltipId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });

  const safeInput = Math.max(0, inputTokens || 0);
  const safeCache = Math.max(0, cacheReadTokens || 0);
  const safeOutput = Math.max(0, outputTokens || 0);
  const nco = nonCachedAndOutput ?? safeInput + safeOutput;
  const total = totalTokens ?? safeInput + safeCache + safeOutput;
  const promptTotal = safeInput + safeCache;
  const cacheHitPct = promptTotal > 0 ? (safeCache / promptTotal) * 100 : 0;
  const multiplier = formatReuseMultiplier(safeInput, safeCache);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openTip = useCallback(() => {
    clearCloseTimer();
    setOpen(true);
  }, [clearCloseTimer]);

  const closeTip = useCallback(() => {
    clearCloseTimer();
    setOpen(false);
    setPinned(false);
  }, [clearCloseTimer]);

  const scheduleClose = useCallback(() => {
    if (pinned) return;
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
    }, 160);
  }, [clearCloseTimer, pinned]);

  // Escape dismissal & outside tap dismissal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeTip();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!triggerRef.current?.contains(target) && !panelRef.current?.contains(target)) {
        closeTip();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, closeTip]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  // Measure & clamp tooltip inside the viewport across desktop and mobile
  useLayoutEffect(() => {
    if (!open) {
      setPos((p) => (p.ready ? { ...p, ready: false } : p));
      return;
    }
    const place = () => {
      const trig = triggerRef.current;
      const panel = panelRef.current;
      if (!trig || !panel) return;
      const tRect = trig.getBoundingClientRect();
      const pRect = panel.getBoundingClientRect();
      const gap = 8;
      const pad = 8;

      let left = tRect.left;
      if (align === 'right') {
        left = tRect.right - pRect.width;
      } else if (align === 'center') {
        left = tRect.left + tRect.width / 2 - pRect.width / 2;
      }
      left = Math.max(pad, Math.min(left, window.innerWidth - pRect.width - pad));

      let top = tRect.bottom + gap;
      if (top + pRect.height > window.innerHeight - pad && tRect.top - pRect.height - gap >= pad) {
        top = tRect.top - pRect.height - gap;
      } else if (top + pRect.height > window.innerHeight - pad) {
        top = Math.max(pad, window.innerHeight - pRect.height - pad);
      }

      setPos({ top: Math.round(top), left: Math.round(left), ready: true });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, align]);

  const handleClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (open && pinned) {
      closeTip();
    } else {
      clearCloseTimer();
      setOpen(true);
      setPinned(true);
    }
  };

  const hasFooter = turns !== undefined || usdByPool !== undefined || estimatedUsd !== undefined;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? tooltipId : undefined}
        onMouseEnter={openTip}
        onMouseLeave={scheduleClose}
        onFocus={openTip}
        onBlur={() => {
          if (!pinned) scheduleClose();
        }}
        onClick={handleClick}
        className={`inline-flex items-baseline gap-1.5 cursor-help border-b border-dotted text-left ${className}`}
        style={{ borderColor: 'var(--agy-border-strong)' }}
      >
        {children}
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={panelRef}
            id={tooltipId}
            role="tooltip"
            onMouseEnter={clearCloseTimer}
            onMouseLeave={scheduleClose}
            className="fixed z-[70] w-[min(272px,calc(100vw-16px))] rounded-xl border p-3 shadow-xl text-[11.5px] space-y-2"
            style={{
              top: pos.top,
              left: pos.left,
              visibility: pos.ready ? 'visible' : 'hidden',
              background: 'var(--agy-elevated)',
              borderColor: 'var(--agy-border-strong)',
              color: 'var(--agy-fg)',
            }}
          >
            {/* Hero row */}
            <div className="flex items-baseline justify-between gap-3">
              <span style={{ color: 'var(--agy-fg-muted)' }}>Total processed</span>
              <span className="text-[14px] font-semibold tabular-nums" style={{ color: 'var(--agy-fg)' }}>
                {formatTokens(total)}
              </span>
            </div>

            {/* Efficiency row */}
            {safeCache > 0 && multiplier && (
              <div className="text-[11px] tabular-nums" style={{ color: 'var(--agy-success)' }}>
                {cacheHitPct.toFixed(1)}% cached · {multiplier} reuse
              </div>
            )}

            <div className="border-t pt-2 space-y-1 tabular-nums" style={{ borderColor: 'var(--agy-border)' }}>
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--agy-fg-muted)' }}>Cached read</span>
                <span className="font-medium" style={{ color: safeCache > 0 ? 'var(--agy-success)' : 'var(--agy-fg-2)' }}>
                  {formatTokens(safeCache)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--agy-fg-muted)' }}>Fresh input</span>
                <span style={{ color: 'var(--agy-fg-2)' }}>{formatTokens(safeInput)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span style={{ color: 'var(--agy-fg-muted)' }}>Output</span>
                <span style={{ color: 'var(--agy-fg-2)' }}>{formatTokens(safeOutput)}</span>
              </div>
              <div className="flex items-center justify-between gap-3 pt-0.5">
                <span style={{ color: 'var(--agy-fg-muted)' }}>Non-Cached + Out</span>
                <span className="font-medium" style={{ color: 'var(--agy-fg)' }}>{formatTokens(nco)}</span>
              </div>
            </div>

            {hasFooter && (
              <div
                className="border-t pt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[10.5px] tabular-nums"
                style={{ borderColor: 'var(--agy-border)', color: 'var(--agy-fg-faint)' }}
              >
                {turns !== undefined && <span>{turns.toLocaleString()} turns</span>}
                {usdByPool ? (
                  <span>
                    Gemini {formatUsd(usdByPool.gemini)} · 3P {formatUsd(usdByPool['3p'])}
                  </span>
                ) : estimatedUsd !== undefined ? (
                  <span>Est. {formatUsd(estimatedUsd)}</span>
                ) : null}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
