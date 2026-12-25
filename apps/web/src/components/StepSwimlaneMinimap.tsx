import type { ConversationSummary, StepMinimapItem } from '@agy-dashboard/shared';
import { getModelInfo, getShortModelLabel } from '@agy-dashboard/shared';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useMemo, useState } from 'react';
import { formatDurationMs } from '../lib/format';
import { useModelCatalog } from '../lib/modelCatalog';

interface StepSwimlaneMinimapProps {
  minimap: StepMinimapItem[];
  childrenList: ConversationSummary[];
  onJumpToStep: (stepIndex: number, seq?: number) => void;
  activeStepIndex?: number | null;
  activeSeq?: number | null;
  loadedSeqRange?: { min: number; max: number } | null;
}

export function StepSwimlaneMinimap({
  minimap,
  childrenList,
  onJumpToStep,
  activeStepIndex = null,
  activeSeq = null,
  loadedSeqRange = null,
}: StepSwimlaneMinimapProps) {
  useModelCatalog();
  const [widthMode, setWidthMode] = useState<'steps' | 'duration'>('steps');
  const [hovered, setHovered] = useState<StepMinimapItem | null>(null);
  const [collapsed, setCollapsed] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 768,
  );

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

  const segments = useMemo(() => {
    if (minimap.length === 0) return [];
    const weights = minimap.map((s) =>
      widthMode === 'duration' ? Math.max(400, s.durationMs ?? 800) : 1,
    );
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = 0;
    return minimap.map((s, i) => {
      const w = (weights[i]! / total) * 100;
      const left = cursor;
      cursor += w;
      return { item: s, left, width: Math.max(0.28, w) };
    });
  }, [minimap, widthMode]);

  const bracket = useMemo(() => {
    if (!loadedSeqRange || segments.length === 0) return null;
    let minLeft = Infinity;
    let maxRight = -Infinity;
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
  }, [loadedSeqRange, segments]);

  if (minimap.length === 0) return null;

  const hasSubcalls = subcallByStep.size > 0;
  const trackRows = hasSubcalls ? 4 : 3;

  return (
    <div className="p-3 rounded-xl border space-y-2" style={{ background: 'var(--agy-card)' }}>
      <div className="flex items-center justify-between gap-2 flex-wrap sm:flex-nowrap min-h-[24px] text-[11px]">
        <span className="font-semibold shrink-0" style={{ color: 'var(--agy-fg-2)' }}>
          Step Swimlane Minimap <span className="font-normal" style={{ color: 'var(--agy-fg-faint)' }}>({minimap.length} steps · left = oldest)</span>
        </span>
        <div className="flex items-center gap-2 min-w-0">
          {hovered ? (
            <span className="font-mono text-[10.5px] truncate min-w-0 max-w-[260px]" style={{ color: 'var(--agy-fg-muted)' }}>
              #{hovered.stepIndex} {hovered.type}
              {hovered.model ? ` · ${getShortModelLabel(hovered.model)}` : ''}
              {hovered.durationMs ? ` · ${formatDurationMs(hovered.durationMs)}` : ''}
              {hovered.summary ? ` — ${hovered.summary}` : ''}
              {hovered.undone ? ' · undone' : ''}
            </span>
          ) : (
            <span className="hidden sm:inline shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>Click any block to jump</span>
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

      {!collapsed && <div className="grid grid-cols-[3.5rem_1fr] gap-x-2 gap-y-1 relative">
        {/* Track 1: Input / System / Checkpoint */}
        <span className="col-start-1 row-start-1 text-[10px] font-mono self-center" style={{ color: 'var(--agy-fg-faint)' }}>Input</span>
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
                  onClick={() => onJumpToStep(item.stepIndex, item.seq)}
                  onMouseEnter={() => setHovered(item)}
                  onMouseLeave={() => setHovered(null)}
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

        {/* Track 2: Model responses (colored by which model ran) */}
        <span className="col-start-1 row-start-2 text-[10px] font-mono self-center" style={{ color: 'var(--agy-fg-faint)' }}>Model</span>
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
                  onClick={() => onJumpToStep(item.stepIndex, item.seq)}
                  onMouseEnter={() => setHovered(item)}
                  onMouseLeave={() => setHovered(null)}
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
        <span className="col-start-1 row-start-3 text-[10px] font-mono self-center" style={{ color: 'var(--agy-fg-faint)' }}>Tools</span>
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
                  onClick={() => onJumpToStep(item.stepIndex, item.seq)}
                  onMouseEnter={() => setHovered(item)}
                  onMouseLeave={() => setHovered(null)}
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
            <span className="col-start-1 row-start-4 text-[10px] font-mono self-center" style={{ color: 'var(--agy-fg-faint)' }}>Subcalls</span>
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
                    onClick={() => onJumpToStep(item.stepIndex, item.seq)}
                    onMouseEnter={() => setHovered({ ...item, summary: `Spawned ${kids.map((k) => k.title).join(', ')}` })}
                    onMouseLeave={() => setHovered(null)}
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
      </div>}
    </div>
  );
}
