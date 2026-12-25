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

interface MinimapTracksProps {
  segments: MinimapSegment[];
  subcallByStep: Map<number, ConversationSummary[]>;
  activeStepIndex: number | null;
  activeSeq: number | null;
  onJump: (stepIndex: number, seq?: number) => void;
  onHover: (item: StepMinimapItem | null) => void;
}

const MIN_ZOOM_SPAN = 3;
const DRAG_DEADZONE_PX = 6;

const MinimapTracks = memo(function MinimapTracks({
  segments,
  subcallByStep,
  activeStepIndex,
  activeSeq,
  onJump,
  onHover,
}: MinimapTracksProps) {
  const hasSubcalls = subcallByStep.size > 0;

  return (
    <>
      {/* Track 1: Input / System / Checkpoint */}
      <span className="col-start-1 row-start-1 text-[10px] font-mono self-center" style={{ color: 'var(--agy-fg-faint)' }}>
        Input
      </span>
      <div className="col-start-2 row-start-1 h-3 relative rounded overflow-hidden" style={{ background: 'var(--agy-bg)' }}>
        {segments.map(({ item, left, width }) => {
          if (item.type !== 'USER_INPUT' && item.type !== 'SYSTEM_MESSAGE' && item.type !== 'CHECKPOINT' && !item.isHandoff) {
            return null;
          }
          const bg =
            item.type === 'USER_INPUT'
              ? '#60a5fa'
              : item.type === 'CHECKPOINT'
                ? '#f59e0b'
                : '#34d399';
          const isActive = activeSeq !== null ? activeSeq === item.seq : activeStepIndex === item.stepIndex;
          return (
            <button
              key={`in-${item.seq}`}
              type="button"
              tabIndex={-1}
              aria-label={`Jump to step ${item.stepIndex}${item.undone ? ' (undone)' : ''}`}
              onClick={() => onJump(item.stepIndex, item.seq)}
              onMouseEnter={() => onHover(item)}
              onMouseLeave={() => onHover(null)}
              className="absolute inset-y-0 cursor-pointer border-0 p-0"
              style={{
                left: `${left}%`,
                width: `${Math.max(0.45, width)}%`,
                background: bg,
                opacity: item.undone ? 0.35 : 1,
                outline: isActive ? '1px solid var(--agy-fg)' : undefined,
              }}
            />
          );
        })}
      </div>

      {/* Track 2: Model responses */}
      <span className="col-start-1 row-start-2 text-[10px] font-mono self-center" style={{ color: 'var(--agy-fg-faint)' }}>
        Model
      </span>
      <div className="col-start-2 row-start-2 h-3 relative rounded overflow-hidden" style={{ background: 'var(--agy-bg)' }}>
        {segments.map(({ item, left, width }) => {
          if (item.type !== 'PLANNER_RESPONSE') return null;
          const color = getModelInfo(item.model).color;
          const isActive = activeSeq !== null ? activeSeq === item.seq : activeStepIndex === item.stepIndex;
          return (
            <button
              key={`md-${item.seq}`}
              type="button"
              tabIndex={-1}
              aria-label={`Jump to step ${item.stepIndex}${item.undone ? ' (undone)' : ''}`}
              onClick={() => onJump(item.stepIndex, item.seq)}
              onMouseEnter={() => onHover(item)}
              onMouseLeave={() => onHover(null)}
              className="absolute inset-y-0 cursor-pointer border-0 p-0"
              style={{
                left: `${left}%`,
                width: `${width}%`,
                background: item.isError ? 'var(--agy-error)' : color,
                opacity: item.undone ? 0.35 : isActive ? 1 : 0.85,
              }}
            />
          );
        })}
      </div>

      {/* Track 3: Tools / Errors */}
      <span className="col-start-1 row-start-3 text-[10px] font-mono self-center" style={{ color: 'var(--agy-fg-faint)' }}>
        Tools
      </span>
      <div className="col-start-2 row-start-3 h-3 relative rounded overflow-hidden" style={{ background: 'var(--agy-bg)' }}>
        {segments.map(({ item, left, width }) => {
          if (item.type !== 'GENERIC' && !item.isError) return null;
          const bg = item.isError
            ? item.exitCode !== null && item.exitCode !== 0 && !item.status.includes('ERROR')
              ? '#f59e0b'
              : 'var(--agy-error)'
            : '#fb923c';
          return (
            <button
              key={`tl-${item.seq}`}
              type="button"
              tabIndex={-1}
              aria-label={`Jump to step ${item.stepIndex}${item.undone ? ' (undone)' : ''}`}
              onClick={() => onJump(item.stepIndex, item.seq)}
              onMouseEnter={() => onHover(item)}
              onMouseLeave={() => onHover(null)}
              className="absolute inset-y-0 cursor-pointer border-0 p-0"
              style={{
                left: `${left}%`,
                width: `${item.isError ? Math.max(0.55, width) : width}%`,
                background: bg,
                opacity: item.undone ? 0.35 : item.isError ? 1 : 0.72,
              }}
            />
          );
        })}
      </div>

      {/* Optional Track 4: Subcalls */}
      {hasSubcalls && (
        <>
          <span className="col-start-1 row-start-4 text-[10px] font-mono self-center" style={{ color: 'var(--agy-fg-faint)' }}>
            Subcalls
          </span>
          <div className="col-start-2 row-start-4 h-3 relative rounded overflow-hidden" style={{ background: 'var(--agy-bg)' }}>
            {segments.map(({ item, left, width }) => {
              const kids = subcallByStep.get(item.stepIndex);
              if (!kids) return null;
              return (
                <button
                  key={`sub-${item.seq}`}
                  type="button"
                  tabIndex={-1}
                  aria-label={`Jump to subcall spawn step ${item.stepIndex}${item.undone ? ' (undone)' : ''}`}
                  onClick={() => onJump(item.stepIndex, item.seq)}
                  onMouseEnter={() => onHover({ ...item, summary: `Spawned ${kids.map((k) => k.title).join(', ')}` })}
                  onMouseLeave={() => onHover(null)}
                  className="absolute inset-y-0 cursor-pointer border-0 p-0"
                  style={{
                    left: `${left}%`,
                    width: `${Math.max(0.8, width)}%`,
                    background: '#c084fc',
                    opacity: item.undone ? 0.35 : 1,
                  }}
                />
              );
            })}
          </div>
        </>
      )}
    </>
  );
});

export function StepSwimlaneMinimap({
  conversationId,
  minimap,
  childrenList,
  onJumpToStep,
  activeStepIndex = null,
  activeSeq = null,
  loadedSeqRange = null,
  isUpdating = false,
}: StepSwimlaneMinimapProps) {
  useModelCatalog();
  const [widthMode, setWidthMode] = useState<'steps' | 'duration'>('steps');
  const [hovered, setHovered] = useState<StepMinimapItem | null>(null);
  const [collapsed, setCollapsed] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 768,
  );
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(null);
  const [dragSelection, setDragSelection] = useState<{ leftPct: number; widthPct: number; startIdx: number; endIdx: number } | null>(null);

  const tracksGridRef = useRef<HTMLDivElement>(null);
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

  // Reset zoom when conversation changes
  useEffect(() => {
    setZoomRange(null);
    setDragSelection(null);
    setHovered(null);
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

  const pctToGlobalIdx = useCallback(
    (pct: number): number => {
      if (segments.length === 0) return visibleStartIdx;
      const clamped = Math.max(0, Math.min(100, pct));
      for (let i = 0; i < segments.length; i++) {
        const nextLeft = i < segments.length - 1 ? segments[i + 1]!.left : 100;
        if (clamped <= nextLeft) {
          return visibleStartIdx + i;
        }
      }
      return visibleEndIdx;
    },
    [segments, visibleStartIdx, visibleEndIdx],
  );

  // Mouse drag-to-zoom with 6px deadzone (preserves normal click-to-jump!)
  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || minimap.length < MIN_ZOOM_SPAN) return;
    const el = tracksGridRef.current;
    if (!el) return;
    const gridRect = el.getBoundingClientRect();
    const trackRect = el.querySelector<HTMLElement>('.col-start-2')?.getBoundingClientRect();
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
    if (!drag || drag.pointerId !== e.pointerId) return;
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
    }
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
    }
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

  const hasSubcalls = subcallByStep.size > 0;
  const trackRows = hasSubcalls ? 4 : 3;
  const zoomStartStep = minimap[visibleStartIdx]?.stepIndex ?? 0;
  const zoomEndStep = minimap[visibleEndIdx]?.stepIndex ?? 0;
  const isFullSpan = !zoomRange || (visibleStartIdx === 0 && visibleEndIdx === minimap.length - 1);

  return (
    <div
      className={`p-3 rounded-xl border space-y-2 transition-opacity ${isUpdating ? 'opacity-70' : ''}`}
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
            onDoubleClick={() => {
              if (zoomRange) setZoomRange(null);
            }}
            className={`grid grid-cols-[3.5rem_1fr] gap-x-2 gap-y-1 relative select-none ${dragSelection ? 'cursor-crosshair' : ''}`}
          >
            <MinimapTracks
              segments={segments}
              subcallByStep={subcallByStep}
              activeStepIndex={activeStepIndex}
              activeSeq={activeSeq}
              onJump={handleGuardedJump}
              onHover={setHovered}
            />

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
}
