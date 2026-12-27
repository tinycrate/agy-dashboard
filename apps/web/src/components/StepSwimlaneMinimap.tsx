import type { ConversationSummary, StepMinimapItem } from '@agy-dashboard/shared';
import { getModelInfo, getShortModelLabel } from '@agy-dashboard/shared';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatDurationMs } from '../lib/format';
import { useModelCatalog } from '../lib/modelCatalog';

interface StepSwimlaneMinimapProps {
  conversationId?: string;
  minimap: StepMinimapItem[];
  childrenList: ConversationSummary[];
  onJumpToStep: (stepIndex: number, seq?: number) => void;
  activeStepIndex?: number | null;
  activeSeq?: number | null;
  loadedSeqRange?: { min: number; max: number } | null;
  isUpdating?: boolean;
}

interface MinimapSegment {
  item: StepMinimapItem;
  left: number;
  width: number;
}

const MIN_ZOOM_SPAN = 3;
const DRAG_DEADZONE_PX = 6;
const TRACK_HEIGHT_PX = 12;
const TRACK_GAP_PX = 4;

function readThemePalette() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      bg: '#111214',
      fg: '#e8eaed',
      error: '#f87171',
      primary: '#3b82f6',
    };
  }
  const styles = getComputedStyle(document.documentElement);
  return {
    bg: styles.getPropertyValue('--agy-bg').trim() || '#111214',
    fg: styles.getPropertyValue('--agy-fg').trim() || '#e8eaed',
    error: styles.getPropertyValue('--agy-error').trim() || '#f87171',
    primary: styles.getPropertyValue('--agy-primary').trim() || '#3b82f6',
  };
}

function drawRoundedTrackBg(ctx: CanvasRenderingContext2D, y: number, w: number, h: number, color: string) {
  const r = 3;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(0, y, w, h, r);
  ctx.fill();
}

export const StepSwimlaneMinimap = memo(function StepSwimlaneMinimap({
  conversationId,
  minimap,
  childrenList,
  onJumpToStep,
  activeStepIndex = null,
  activeSeq = null,
  loadedSeqRange = null,
  isUpdating = false,
}: StepSwimlaneMinimapProps) {
  const { version: catalogVersion } = useModelCatalog();
  const [widthMode, setWidthMode] = useState<'steps' | 'duration'>('steps');
  const [hovered, setHovered] = useState<StepMinimapItem | null>(null);
  const [collapsed, setCollapsed] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 768,
  );
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(null);
  const [dragSelection, setDragSelection] = useState<{ leftPct: number; widthPct: number; startIdx: number; endIdx: number } | null>(null);
  const [canvasWidth, setCanvasWidth] = useState(0);
  const [themeTick, setThemeTick] = useState(0);
  const [focusedLocalIdx, setFocusedLocalIdx] = useState<number | null>(null);

  const tracksGridRef = useRef<HTMLDivElement>(null);
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scrubTrackRef = useRef<HTMLDivElement>(null);
  const suppressClickUntilRef = useRef(0);
  const onJumpRef = useRef(onJumpToStep);
  onJumpRef.current = onJumpToStep;

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    curX: number;
    active: boolean;
    rectLeft: number;
    rectWidth: number;
  } | null>(null);

  const scrubDragRef = useRef<{
    mode: 'start' | 'end' | 'pan';
    startX: number;
    origStart: number;
    origEnd: number;
    pointerId: number;
  } | null>(null);

  // Observe light/dark theme changes via <meta name="color-scheme">
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (!meta) return;
    const mo = new MutationObserver(() => setThemeTick((t) => t + 1));
    mo.observe(meta, { attributes: true, attributeFilter: ['content'] });
    return () => mo.disconnect();
  }, []);

  // Responsive canvas width tracking
  useEffect(() => {
    if (collapsed) return;
    const el = canvasWrapRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.floor(el.getBoundingClientRect().width);
      if (w > 0) setCanvasWidth(w);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [collapsed, minimap.length]);

  // Reset zoom when conversation changes
  useEffect(() => {
    setZoomRange(null);
    setDragSelection(null);
    setHovered(null);
    setFocusedLocalIdx(null);
  }, [conversationId]);

  // Clamp active zoom if minimap length changes for same conversation
  useEffect(() => {
    if (!zoomRange) return;
    if (minimap.length < MIN_ZOOM_SPAN) {
      setZoomRange(null);
      return;
    }
    const maxIdx = minimap.length - 1;
    const clampedStart = Math.max(0, Math.min(maxIdx - (MIN_ZOOM_SPAN - 1), zoomRange[0]));
    const clampedEnd = Math.max(clampedStart + (MIN_ZOOM_SPAN - 1), Math.min(maxIdx, zoomRange[1]));
    if (clampedStart !== zoomRange[0] || clampedEnd !== zoomRange[1]) {
      setZoomRange([clampedStart, clampedEnd]);
    }
  }, [minimap.length, zoomRange]);

  const handleGuardedJump = useCallback((stepIndex: number, seq?: number) => {
    if (Date.now() < suppressClickUntilRef.current) return;
    onJumpRef.current(stepIndex, seq);
  }, []);

  const subcallByStep = useMemo(() => {
    const m = new Map<number, ConversationSummary[]>();
    for (const c of childrenList) {
      if (c.spawnStepIndex === null || c.spawnStepIndex === undefined) continue;
      const arr = m.get(c.spawnStepIndex) ?? [];
      arr.push(c);
      m.set(c.spawnStepIndex, arr);
    }
    return m;
  }, [childrenList]);

  const hasSubcalls = subcallByStep.size > 0;
  const trackRows = hasSubcalls ? 4 : 3;
  const totalCanvasHeight = trackRows * TRACK_HEIGHT_PX + (trackRows - 1) * TRACK_GAP_PX;

  const visibleStartIdx = zoomRange ? Math.max(0, Math.min(minimap.length - 1, zoomRange[0])) : 0;
  const visibleEndIdx = zoomRange
    ? Math.max(visibleStartIdx, Math.min(minimap.length - 1, zoomRange[1]))
    : Math.max(0, minimap.length - 1);

  const visibleItems = useMemo(
    () => (zoomRange ? minimap.slice(visibleStartIdx, visibleEndIdx + 1) : minimap),
    [minimap, zoomRange, visibleStartIdx, visibleEndIdx],
  );

  const segments = useMemo<MinimapSegment[]>(() => {
    if (visibleItems.length === 0) return [];
    const weights = visibleItems.map((s) =>
      widthMode === 'duration' ? Math.max(400, s.durationMs ?? 800) : 1,
    );
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = 0;
    return visibleItems.map((s, i) => {
      const w = (weights[i]! / total) * 100;
      const left = cursor;
      cursor += w;
      return { item: s, left, width: Math.max(0.28, w) };
    });
  }, [visibleItems, widthMode]);

  // Draw DPR-aware canvas tracks (replaces 1,500+ individual <button> DOM nodes)
  useEffect(() => {
    if (collapsed || canvasWidth <= 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(canvasWidth * dpr));
    canvas.height = Math.max(1, Math.round(totalCanvasHeight * dpr));
    canvas.style.width = `${canvasWidth}px`;
    canvas.style.height = `${totalCanvasHeight}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvasWidth, totalCanvasHeight);

    const palette = readThemePalette();
    const rowY = (row: number) => row * (TRACK_HEIGHT_PX + TRACK_GAP_PX);

    for (let r = 0; r < trackRows; r += 1) {
      drawRoundedTrackBg(ctx, rowY(r), canvasWidth, TRACK_HEIGHT_PX, palette.bg);
    }

    const toX = (pct: number) => (pct / 100) * canvasWidth;
    const toW = (pct: number, minPct: number, minPx: number) =>
      Math.max(minPx, (Math.max(minPct, pct) / 100) * canvasWidth);

    // Track 1: Input / System / Checkpoint
    const y0 = rowY(0);
    for (const { item, left, width } of segments) {
      if (item.type !== 'USER_INPUT' && item.type !== 'SYSTEM_MESSAGE' && item.type !== 'CHECKPOINT' && !item.isHandoff) {
        continue;
      }
      const x = toX(left);
      const w = toW(width, 0.45, 2);
      ctx.globalAlpha = item.undone ? 0.35 : 1;
      ctx.fillStyle =
        item.type === 'USER_INPUT'
          ? '#60a5fa'
          : item.type === 'CHECKPOINT'
            ? '#f59e0b'
            : '#34d399';
      ctx.fillRect(x, y0, w, TRACK_HEIGHT_PX);
      const isActive = activeSeq !== null ? activeSeq === item.seq : activeStepIndex === item.stepIndex;
      if (isActive) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = palette.fg;
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y0 + 0.5, Math.max(1, w - 1), TRACK_HEIGHT_PX - 1);
      }
    }

    // Track 2: Model responses
    const y1 = rowY(1);
    for (const { item, left, width } of segments) {
      if (item.type !== 'PLANNER_RESPONSE') continue;
      const x = toX(left);
      const w = toW(width, 0.28, 1);
      const isActive = activeSeq !== null ? activeSeq === item.seq : activeStepIndex === item.stepIndex;
      ctx.globalAlpha = item.undone ? 0.35 : isActive ? 1 : 0.85;
      ctx.fillStyle = item.isError ? palette.error : getModelInfo(item.model).color;
      ctx.fillRect(x, y1, w, TRACK_HEIGHT_PX);
    }

    // Track 3: Tools / Errors
    const y2 = rowY(2);
    for (const { item, left, width } of segments) {
      if (item.type !== 'GENERIC' && !item.isError) continue;
      const x = toX(left);
      const w = item.isError ? toW(width, 0.55, 2.5) : toW(width, 0.28, 1);
      ctx.globalAlpha = item.undone ? 0.35 : item.isError ? 1 : 0.72;
      ctx.fillStyle = item.isError
        ? item.exitCode !== null && item.exitCode !== 0 && !item.status.includes('ERROR')
          ? '#f59e0b'
          : palette.error
        : '#fb923c';
      ctx.fillRect(x, y2, w, TRACK_HEIGHT_PX);
    }

    // Optional Track 4: Subcalls
    if (hasSubcalls) {
      const y3 = rowY(3);
      ctx.fillStyle = '#c084fc';
      for (const { item, left, width } of segments) {
        if (!subcallByStep.has(item.stepIndex)) continue;
        const x = toX(left);
        const w = toW(width, 0.8, 3);
        ctx.globalAlpha = item.undone ? 0.35 : 1;
        ctx.fillRect(x, y3, w, TRACK_HEIGHT_PX);
      }
    }

    // Keyboard-focused marker
    if (focusedLocalIdx !== null && segments[focusedLocalIdx]) {
      const seg = segments[focusedLocalIdx]!;
      const x = toX(seg.left);
      const w = Math.max(2, toW(seg.width, 0.4, 2));
      ctx.globalAlpha = 1;
      ctx.strokeStyle = palette.fg;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x, 0.5, w, totalCanvasHeight - 1);
    }

    ctx.globalAlpha = 1;
  }, [
    collapsed,
    canvasWidth,
    totalCanvasHeight,
    trackRows,
    segments,
    hasSubcalls,
    subcallByStep,
    activeStepIndex,
    activeSeq,
    focusedLocalIdx,
    themeTick,
    catalogVersion,
  ]);

  // Clamped loaded-window viewport bracket overlay
  const bracket = useMemo(() => {
    if (!loadedSeqRange || segments.length === 0 || visibleItems.length === 0) return null;
    const firstSeq = visibleItems[0]!.seq;
    const lastSeq = visibleItems[visibleItems.length - 1]!.seq;
    if (loadedSeqRange.max < firstSeq || loadedSeqRange.min > lastSeq) return null;

    let minLeft = loadedSeqRange.min < firstSeq ? 0 : Infinity;
    let maxRight = loadedSeqRange.max > lastSeq ? 100 : -Infinity;
    for (const seg of segments) {
      const s = seg.item.seq;
      if (s >= loadedSeqRange.min && s <= loadedSeqRange.max) {
        if (seg.left < minLeft) minLeft = seg.left;
        const right = seg.left + seg.width;
        if (right > maxRight) maxRight = right;
      }
    }
    if (!Number.isFinite(minLeft) || !Number.isFinite(maxRight)) return null;
    const left = Math.max(0, Math.min(100, minLeft));
    const width = Math.max(0.8, Math.min(100 - left, maxRight - left));
    return { left, width };
  }, [loadedSeqRange, segments, visibleItems]);

  // Binary search pct -> local segment index
  const pctToLocalIdx = useCallback(
    (pct: number): number => {
      if (segments.length === 0) return 0;
      const clamped = Math.max(0, Math.min(100, pct));
      let lo = 0;
      let hi = segments.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const nextLeft = mid < segments.length - 1 ? segments[mid + 1]!.left : 100;
        if (clamped <= nextLeft) {
          hi = mid;
        } else {
          lo = mid + 1;
        }
      }
      return lo;
    },
    [segments],
  );

  const pctToGlobalIdx = useCallback(
    (pct: number): number => visibleStartIdx + pctToLocalIdx(pct),
    [visibleStartIdx, pctToLocalIdx],
  );

  const hitTestSegment = useCallback(
    (clientX: number, clientY: number): StepMinimapItem | null => {
      const el = canvasWrapRef.current;
      if (!el || segments.length === 0) return null;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const pct = ((clientX - rect.left) / rect.width) * 100;
      const localIdx = pctToLocalIdx(pct);
      const seg = segments[localIdx];
      if (!seg) return null;

      if (hasSubcalls) {
        const subRowTop = 3 * (TRACK_HEIGHT_PX + TRACK_GAP_PX);
        if (clientY - rect.top >= subRowTop) {
          const kids = subcallByStep.get(seg.item.stepIndex);
          if (kids && kids.length > 0) {
            return { ...seg.item, summary: `Spawned ${kids.map((k) => k.title).join(', ')}` };
          }
        }
      }
      return seg.item;
    },
    [segments, pctToLocalIdx, hasSubcalls, subcallByStep],
  );

  // Mouse drag-to-zoom with 6px deadzone (preserves normal click-to-jump!)
  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || minimap.length < MIN_ZOOM_SPAN) return;
    const trackRect = canvasWrapRef.current?.getBoundingClientRect();
    const el = tracksGridRef.current;
    if (!el) return;
    const gridRect = el.getBoundingClientRect();
    const trackLeft = trackRect ? trackRect.left : gridRect.left + 56;
    const trackWidth = trackRect ? trackRect.width : gridRect.width - 56;
    if (trackWidth <= 0) return;

    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      curX: e.clientX,
      active: false,
      rectLeft: trackLeft,
      rectWidth: trackWidth,
    };
  };

  const handleTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      drag.curX = e.clientX;
      if (!drag.active && Math.abs(e.clientX - drag.startX) >= DRAG_DEADZONE_PX) {
        drag.active = true;
        tracksGridRef.current?.setPointerCapture(e.pointerId);
      }
      if (drag.active) {
        const p1 = Math.max(0, Math.min(100, ((drag.startX - drag.rectLeft) / drag.rectWidth) * 100));
        const p2 = Math.max(0, Math.min(100, ((drag.curX - drag.rectLeft) / drag.rectWidth) * 100));
        const loPct = Math.min(p1, p2);
        const hiPct = Math.max(p1, p2);
        const startIdx = pctToGlobalIdx(loPct);
        const endIdx = pctToGlobalIdx(hiPct);
        setDragSelection({
          leftPct: loPct,
          widthPct: Math.max(0.5, hiPct - loPct),
          startIdx: Math.min(startIdx, endIdx),
          endIdx: Math.max(startIdx, endIdx),
        });
        return;
      }
    }
    setHovered(hitTestSegment(e.clientX, e.clientY));
  };

  const handleTrackPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (drag.active) {
      if (tracksGridRef.current?.hasPointerCapture(e.pointerId)) {
        tracksGridRef.current.releasePointerCapture(e.pointerId);
      }
      suppressClickUntilRef.current = Date.now() + 250;
      const p1 = Math.max(0, Math.min(100, ((drag.startX - drag.rectLeft) / drag.rectWidth) * 100));
      const p2 = Math.max(0, Math.min(100, ((drag.curX - drag.rectLeft) / drag.rectWidth) * 100));
      const loPct = Math.min(p1, p2);
      const hiPct = Math.max(p1, p2);
      const rawLo = pctToGlobalIdx(loPct);
      const rawHi = pctToGlobalIdx(hiPct);
      let lo = Math.min(rawLo, rawHi);
      let hi = Math.max(rawLo, rawHi);
      if (hi - lo < MIN_ZOOM_SPAN - 1) {
        hi = Math.min(minimap.length - 1, lo + (MIN_ZOOM_SPAN - 1));
        lo = Math.max(0, hi - (MIN_ZOOM_SPAN - 1));
      }
      setZoomRange([lo, hi]);
      setDragSelection(null);
      return;
    }

    const hit = hitTestSegment(e.clientX, e.clientY);
    if (hit) handleGuardedJump(hit.stepIndex, hit.seq);
  };

  const handleTrackPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (drag.active && tracksGridRef.current?.hasPointerCapture(e.pointerId)) {
      tracksGridRef.current.releasePointerCapture(e.pointerId);
    }
    setDragSelection(null);
  };

  const handleCanvasKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (segments.length === 0) return;
    const cur = focusedLocalIdx ?? Math.max(0, segments.length - 1);
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = Math.max(0, cur - 1);
      setFocusedLocalIdx(next);
      setHovered(segments[next]!.item);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = Math.min(segments.length - 1, cur + 1);
      setFocusedLocalIdx(next);
      setHovered(segments[next]!.item);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setFocusedLocalIdx(0);
      setHovered(segments[0]!.item);
    } else if (e.key === 'End') {
      e.preventDefault();
      const next = segments.length - 1;
      setFocusedLocalIdx(next);
      setHovered(segments[next]!.item);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const item = segments[cur]?.item;
      if (item) handleGuardedJump(item.stepIndex, item.seq);
    }
  };

  // Mobile/touch dual-handle Range scrubber
  const maxScrubIdx = Math.max(1, minimap.length - 1);
  const scrubStartPct = minimap.length > 1 ? (visibleStartIdx / maxScrubIdx) * 100 : 0;
  const scrubEndPct = minimap.length > 1 ? (visibleEndIdx / maxScrubIdx) * 100 : 100;

  const clientXToIdx = useCallback(
    (clientX: number): number => {
      const el = scrubTrackRef.current;
      if (!el || minimap.length <= 1) return 0;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round(ratio * (minimap.length - 1));
    },
    [minimap.length],
  );

  const handleScrubPointerDown = (e: React.PointerEvent<HTMLDivElement>, forcedMode?: 'start' | 'end' | 'pan') => {
    if (minimap.length < MIN_ZOOM_SPAN) return;
    e.stopPropagation();
    const el = scrubTrackRef.current;
    if (!el) return;
    el.setPointerCapture(e.pointerId);

    const minSpan = MIN_ZOOM_SPAN - 1;
    let mode: 'start' | 'end' | 'pan' = forcedMode ?? 'pan';
    const curStart = visibleStartIdx;
    const curEnd = visibleEndIdx;
    if (!forcedMode) {
      const idx = clientXToIdx(e.clientX);
      const distStart = Math.abs(idx - curStart);
      const distEnd = Math.abs(idx - curEnd);
      mode = distStart <= distEnd ? 'start' : 'end';
      if (mode === 'start') {
        const nextStart = Math.min(idx, Math.max(0, curEnd - minSpan));
        setZoomRange([nextStart, Math.max(nextStart + minSpan, curEnd)]);
      } else {
        const nextEnd = Math.max(idx, Math.min(minimap.length - 1, curStart + minSpan));
        setZoomRange([Math.min(curStart, nextEnd - minSpan), nextEnd]);
      }
    }

    scrubDragRef.current = {
      mode,
      startX: e.clientX,
      origStart: curStart,
      origEnd: curEnd,
      pointerId: e.pointerId,
    };
  };

  const handleScrubPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = scrubDragRef.current;
    const el = scrubTrackRef.current;
    if (!drag || !el || drag.pointerId !== e.pointerId || minimap.length < MIN_ZOOM_SPAN) return;
    const maxIdx = minimap.length - 1;
    const minSpan = MIN_ZOOM_SPAN - 1;
    if (drag.mode === 'pan') {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const span = Math.max(minSpan, drag.origEnd - drag.origStart);
      const deltaIdx = Math.round(((e.clientX - drag.startX) / rect.width) * maxIdx);
      const nextStart = Math.max(0, Math.min(maxIdx - span, drag.origStart + deltaIdx));
      setZoomRange([nextStart, nextStart + span]);
    } else if (drag.mode === 'start') {
      const idx = clientXToIdx(e.clientX);
      const nextStart = Math.max(0, Math.min(drag.origEnd - minSpan, idx));
      setZoomRange([nextStart, drag.origEnd]);
    } else {
      const idx = clientXToIdx(e.clientX);
      const nextEnd = Math.min(maxIdx, Math.max(drag.origStart + minSpan, idx));
      setZoomRange([drag.origStart, nextEnd]);
    }
  };

  const handleScrubPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = scrubDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      scrubDragRef.current = null;
      const el = scrubTrackRef.current;
      if (el && el.hasPointerCapture(e.pointerId)) {
        el.releasePointerCapture(e.pointerId);
      }
    }
  };

  if (minimap.length === 0) return null;

  const zoomStartStep = minimap[visibleStartIdx]?.stepIndex ?? 0;
  const zoomEndStep = minimap[visibleEndIdx]?.stepIndex ?? 0;
  const isFullSpan = !zoomRange || (visibleStartIdx === 0 && visibleEndIdx === minimap.length - 1);

  return (
    <div
      className={`p-3 rounded-xl border space-y-2 ${isUpdating ? 'is-revalidating' : ''}`}
      style={{ background: 'var(--agy-card)' }}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap sm:flex-nowrap min-h-[24px] text-[11px]">
        <span className="font-semibold shrink-0" style={{ color: 'var(--agy-fg-2)' }}>
          Step Swimlane Minimap{' '}
          <span className="font-normal" style={{ color: 'var(--agy-fg-faint)' }}>
            ({minimap.length} steps · left = oldest)
          </span>
        </span>
        <div className="flex items-center gap-2 min-w-0">
          {dragSelection ? (
            <span className="font-mono text-[10.5px] shrink-0" style={{ color: 'var(--agy-primary)' }}>
              #{minimap[dragSelection.startIdx]?.stepIndex}–#{minimap[dragSelection.endIdx]?.stepIndex} (
              {dragSelection.endIdx - dragSelection.startIdx + 1} steps)
            </span>
          ) : hovered ? (
            <span className="font-mono text-[10.5px] truncate min-w-0 max-w-[260px]" style={{ color: 'var(--agy-fg-muted)' }}>
              #{hovered.stepIndex} {hovered.type}
              {hovered.model ? ` · ${getShortModelLabel(hovered.model)}` : ''}
              {hovered.durationMs ? ` · ${formatDurationMs(hovered.durationMs)}` : ''}
              {hovered.summary ? ` — ${hovered.summary}` : ''}
              {hovered.undone ? ' · undone' : ''}
            </span>
          ) : (
            <span className="hidden sm:inline shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
              Click to jump · drag to zoom
            </span>
          )}
          {!isFullSpan && (
            <button
              type="button"
              onClick={() => setZoomRange(null)}
              title="Click to reset Swimlane zoom"
              className="px-2 py-0.5 rounded-full border font-mono text-[10.5px] tabular-nums shrink-0 cursor-pointer"
              style={{
                background: 'var(--agy-primary-soft)',
                borderColor: 'var(--agy-primary)',
                color: 'var(--agy-primary)',
              }}
            >
              #{zoomStartStep}–#{zoomEndStep} ×
            </button>
          )}
          <div className="inline-flex rounded border overflow-hidden shrink-0" style={{ borderColor: 'var(--agy-border)' }}>
            <button
              type="button"
              onClick={() => setWidthMode('steps')}
              className="px-2 py-0.5 cursor-pointer"
              style={{
                background: widthMode === 'steps' ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
                color: widthMode === 'steps' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
              }}
            >
              Steps
            </button>
            <button
              type="button"
              onClick={() => setWidthMode('duration')}
              className="px-2 py-0.5 cursor-pointer"
              style={{
                background: widthMode === 'duration' ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
                color: widthMode === 'duration' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
              }}
            >
              Duration
            </button>
          </div>
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="p-0.5 rounded border cursor-pointer"
            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-muted)' }}
            aria-label={collapsed ? 'Expand minimap tracks' : 'Collapse minimap tracks'}
            title={collapsed ? 'Expand minimap tracks' : 'Collapse minimap tracks'}
          >
            {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <>
          <div
            ref={tracksGridRef}
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={handleTrackPointerUp}
            onPointerCancel={handleTrackPointerCancel}
            onPointerLeave={() => {
              if (!dragRef.current?.active) setHovered(null);
            }}
            onDoubleClick={() => {
              if (zoomRange) setZoomRange(null);
            }}
            className={`grid grid-cols-[3.5rem_1fr] gap-x-2 gap-y-1 relative select-none ${dragSelection ? 'cursor-crosshair' : 'cursor-pointer'}`}
          >
            {/* Track labels */}
            <span className="col-start-1 row-start-1 text-[10px] font-mono self-center leading-3 h-3" style={{ color: 'var(--agy-fg-faint)' }}>
              Input
            </span>
            <span className="col-start-1 row-start-2 text-[10px] font-mono self-center leading-3 h-3" style={{ color: 'var(--agy-fg-faint)' }}>
              Model
            </span>
            <span className="col-start-1 row-start-3 text-[10px] font-mono self-center leading-3 h-3" style={{ color: 'var(--agy-fg-faint)' }}>
              Tools
            </span>
            {hasSubcalls && (
              <span className="col-start-1 row-start-4 text-[10px] font-mono self-center leading-3 h-3" style={{ color: 'var(--agy-fg-faint)' }}>
                Subcalls
              </span>
            )}

            {/* DPR-aware canvas track renderer */}
            <div
              ref={canvasWrapRef}
              tabIndex={0}
              role="group"
              aria-label={`Step swimlane minimap with ${minimap.length} steps. Use Left and Right arrow keys to browse steps, Home and End for edges, Enter to jump.`}
              onKeyDown={handleCanvasKeyDown}
              onFocus={() => {
                if (focusedLocalIdx === null && segments.length > 0) {
                  const idx = segments.length - 1;
                  setFocusedLocalIdx(idx);
                  setHovered(segments[idx]!.item);
                }
              }}
              onBlur={() => setFocusedLocalIdx(null)}
              className="col-start-2 row-start-1 relative rounded focus:outline-none focus-visible:ring-2"
              style={{ gridRowEnd: trackRows + 1, height: `${totalCanvasHeight}px` }}
            >
              <canvas
                ref={canvasRef}
                className="block w-full h-full rounded"
                aria-hidden="true"
              />
            </div>

            {/* Loaded sliding-window viewport bracket overlay */}
            {bracket && (
              <div
                aria-hidden="true"
                className="col-start-2 row-start-1 pointer-events-none relative"
                style={{ gridRowEnd: trackRows + 1 }}
              >
                <div
                  className="absolute -inset-y-0.5 rounded-sm"
                  style={{
                    left: `${bracket.left}%`,
                    width: `${bracket.width}%`,
                    background: 'rgba(138, 180, 248, 0.14)',
                    border: '1px solid rgba(138, 180, 248, 0.45)',
                  }}
                />
              </div>
            )}

            {/* Mouse drag-to-zoom selection overlay */}
            {dragSelection && (
              <div
                aria-hidden="true"
                className="col-start-2 row-start-1 pointer-events-none relative"
                style={{ gridRowEnd: trackRows + 1 }}
              >
                <div
                  className="absolute -inset-y-0.5 rounded-sm"
                  style={{
                    left: `${dragSelection.leftPct}%`,
                    width: `${dragSelection.widthPct}%`,
                    background: 'rgba(138, 180, 248, 0.24)',
                    border: '1px solid var(--agy-primary)',
                  }}
                />
              </div>
            )}
          </div>

          {/* Touch-friendly dual-handle Range scrubber */}
          {minimap.length > 20 && (
            <div className="flex items-center gap-2 pt-0.5">
              <span className="text-[10px] font-mono tabular-nums min-w-[2.5rem] text-left shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
                #{zoomStartStep}
              </span>
              <div
                ref={scrubTrackRef}
                className="relative h-6 flex-1 flex items-center select-none touch-none"
                onPointerDown={(e) => handleScrubPointerDown(e)}
                onPointerMove={handleScrubPointerMove}
                onPointerUp={handleScrubPointerUp}
                onPointerCancel={handleScrubPointerUp}
              >
                <div className="w-full h-1 rounded-full pointer-events-none" style={{ background: 'var(--agy-border-strong)' }} />
                <div
                  onPointerDown={(e) => handleScrubPointerDown(e, 'pan')}
                  className="absolute h-6 flex items-center cursor-grab active:cursor-grabbing"
                  style={{
                    left: `${scrubStartPct}%`,
                    width: `${Math.max(2, scrubEndPct - scrubStartPct)}%`,
                  }}
                  title="Drag to pan visible step range"
                >
                  <div className="w-full h-1.5 rounded-full pointer-events-none" style={{ background: 'var(--agy-primary)', opacity: 0.72 }} />
                </div>
                <div
                  role="slider"
                  tabIndex={0}
                  aria-label="Swimlane zoom start step"
                  aria-valuemin={0}
                  aria-valuemax={Math.max(0, visibleEndIdx - (MIN_ZOOM_SPAN - 1))}
                  aria-valuenow={visibleStartIdx}
                  aria-valuetext={`Step ${zoomStartStep}`}
                  onPointerDown={(e) => handleScrubPointerDown(e, 'start')}
                  onKeyDown={(e) => {
                    const minSpan = MIN_ZOOM_SPAN - 1;
                    if (e.key === 'ArrowLeft') {
                      e.preventDefault();
                      setZoomRange([Math.max(0, visibleStartIdx - 1), visibleEndIdx]);
                    } else if (e.key === 'ArrowRight') {
                      e.preventDefault();
                      setZoomRange([Math.min(visibleEndIdx - minSpan, visibleStartIdx + 1), visibleEndIdx]);
                    }
                  }}
                  className="absolute w-6 h-6 -translate-x-1/2 flex items-center justify-center cursor-ew-resize focus:outline-none focus-visible:ring-2 rounded-full"
                  style={{ left: `${scrubStartPct}%` }}
                >
                  <span
                    className="w-3.5 h-3.5 rounded-full border-2 shadow-sm pointer-events-none"
                    style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-primary)' }}
                  />
                </div>
                <div
                  role="slider"
                  tabIndex={0}
                  aria-label="Swimlane zoom end step"
                  aria-valuemin={Math.min(minimap.length - 1, visibleStartIdx + (MIN_ZOOM_SPAN - 1))}
                  aria-valuemax={minimap.length - 1}
                  aria-valuenow={visibleEndIdx}
                  aria-valuetext={`Step ${zoomEndStep}`}
                  onPointerDown={(e) => handleScrubPointerDown(e, 'end')}
                  onKeyDown={(e) => {
                    const minSpan = MIN_ZOOM_SPAN - 1;
                    if (e.key === 'ArrowLeft') {
                      e.preventDefault();
                      setZoomRange([visibleStartIdx, Math.max(visibleStartIdx + minSpan, visibleEndIdx - 1)]);
                    } else if (e.key === 'ArrowRight') {
                      e.preventDefault();
                      setZoomRange([visibleStartIdx, Math.min(minimap.length - 1, visibleEndIdx + 1)]);
                    }
                  }}
                  className="absolute w-6 h-6 -translate-x-1/2 flex items-center justify-center cursor-ew-resize focus:outline-none focus-visible:ring-2 rounded-full"
                  style={{ left: `${scrubEndPct}%` }}
                >
                  <span
                    className="w-3.5 h-3.5 rounded-full border-2 shadow-sm pointer-events-none"
                    style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-primary)' }}
                  />
                </div>
              </div>
              <span className="text-[10px] font-mono tabular-nums min-w-[2.5rem] text-right shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
                #{zoomEndStep}
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
});
