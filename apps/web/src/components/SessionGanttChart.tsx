import type { ConversationSummary } from '@agy-dashboard/shared';
import { getModelInfo } from '@agy-dashboard/shared';
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { formatDurationMs, parseTimestampMs } from '../lib/format';
import { useModelCatalog } from '../lib/modelCatalog';
import { ModelBadge } from './ModelBadge';
import { StatusDot } from './StatusDot';

interface SessionGanttChartProps {
  parent: ConversationSummary;
  childrenList: ConversationSummary[];
}

export function SessionGanttChart({ parent, childrenList }: SessionGanttChartProps) {
  useModelCatalog();

  const layout = useMemo(() => {
    const items = [parent, ...childrenList];
    const spans = items.map((c) => {
      const startMs = parseTimestampMs(c.firstStepAt) || parseTimestampMs(c.lastModifiedTime);
      const endMs = parseTimestampMs(c.lastStepAt) || parseTimestampMs(c.lastModifiedTime) || startMs;
      const safeStart = Number.isFinite(startMs) ? startMs : 0;
      const safeEnd = Number.isFinite(endMs) ? Math.max(safeStart, endMs) : safeStart;
      return { conv: c, startMs: safeStart, endMs: safeEnd };
    }).filter((s) => s.startMs > 0);

    if (spans.length === 0) return null;
    const minMs = Math.min(...spans.map((s) => s.startMs));
    const maxMs = Math.max(...spans.map((s) => s.endMs));
    const totalMs = Math.max(10_000, maxMs - minMs);

    return { minMs, maxMs, totalMs, spans };
  }, [parent, childrenList]);

  if (!layout || childrenList.length === 0) return null;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--agy-fg-faint)' }}>
        <span>Execution Gantt ({formatDurationMs(layout.totalMs)} span)</span>
        <span>Color = latest model · red tick = errors / 429</span>
      </div>
      <div className="space-y-1.5">
        {layout.spans.map(({ conv, startMs, endMs }) => {
          const isParent = conv.id === parent.id;
          const leftPct = ((startMs - layout.minMs) / layout.totalMs) * 100;
          const widthPct = Math.max(1.8, ((endMs - startMs) / layout.totalMs) * 100);
          const color = getModelInfo(conv.latestModel).color;
          const durLabel = formatDurationMs(endMs - startMs);

          return (
            <div key={conv.id} className="grid grid-cols-12 items-center gap-2 text-[11.5px]">
              <div className="col-span-5 sm:col-span-4 min-w-0 flex items-center gap-1.5">
                <StatusDot status={conv.status === 'RUNNING' ? 'running' : conv.killed ? 'killed' : 'idle'} />
                <Link
                  to={`/sessions/${conv.id}`}
                  className={`truncate hover:underline ${isParent ? 'font-semibold' : ''}`}
                  style={{ color: isParent ? 'var(--agy-fg)' : 'var(--agy-fg-2)' }}
                  title={conv.title}
                >
                  {isParent ? 'Parent · ' : ''}{conv.title}
                </Link>
              </div>
              <div className="col-span-5 sm:col-span-6 relative h-5 rounded overflow-hidden" style={{ background: 'var(--agy-bg)' }}>
                <Link
                  to={`/sessions/${conv.id}`}
                  className="absolute top-1 bottom-1 rounded transition-opacity hover:opacity-100"
                  style={{
                    left: `${leftPct}%`,
                    width: `${Math.min(100 - leftPct, widthPct)}%`,
                    background: color,
                    opacity: conv.killed ? 0.55 : 0.88,
                  }}
                  title={`${conv.title} (${durLabel}, ${conv.stepCount} steps${conv.errorCount > 0 ? `, ${conv.errorCount} err` : ''})`}
                />
                {(conv.errorCount > 0 || conv.quotaHitCount > 0) && (
                  <span
                    className="absolute top-0 bottom-0 w-0.5"
                    style={{
                      left: `${Math.min(99.5, leftPct + Math.min(100 - leftPct, widthPct))}%`,
                      background: 'var(--agy-error)',
                    }}
                    title={`${conv.errorCount} error(s) / ${conv.quotaHitCount} 429(s)`}
                  />
                )}
              </div>
              <div className="col-span-2 flex items-center justify-end gap-1.5 shrink-0">
                <span className="hidden lg:inline"><ModelBadge model={conv.latestModel} /></span>
                <span className="tabular-nums text-[10.5px]" style={{ color: 'var(--agy-fg-faint)' }}>{durLabel}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
