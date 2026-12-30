import type { ContextPoint, ModelCacheHitStats } from '@agy-dashboard/shared';
import { getModelInfo, getShortModelLabel } from '@agy-dashboard/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatDurationMs, formatShortDateTimeWithSeconds, formatTokens } from '../lib/format';
import { useModelCatalog } from '../lib/modelCatalog';
import { BAR_CHART_CURSOR, CHART_TOOLTIP_CONTENT_STYLE } from './ChartTooltip';

interface ContextTrajectoryChartProps {
  curve: ContextPoint[];
  softCompactionLimit: number;
  cacheHitByModel: ModelCacheHitStats[];
}

interface EnrichedPoint extends ContextPoint {
  pointKey: string;
  modelLabel: string;
  modelColor: string;
  turnHitPct: number;
  displayCached: number;
  displayFresh: number;
  isSwitch: boolean;
  gapMs: number | null;
  bridgeStatus: string | null;
  reprefillTokens: number;
}

interface BridgeLine {
  x1: string;
  x2: string;
  y: number;
  model: string;
  color: string;
}

type BridgeMode = 'auto' | 'on' | 'off';
type ZoomMode = '60' | '150' | 'all';

export function ContextTrajectoryChart({
  curve,
  softCompactionLimit,
  cacheHitByModel,
}: ContextTrajectoryChartProps) {
  useModelCatalog();
  const [modelFilter, setModelFilter] = useState<string>('all');
  const [bridgeMode, setBridgeMode] = useState<BridgeMode>('auto');
  const [zoom, setZoom] = useState<ZoomMode>(curve.length > 150 ? '150' : 'all');
  const [customRange, setCustomRange] = useState<[number, number] | null>(null);
  const [showScrubber, setShowScrubber] = useState(false);
  const [dragStartIdx, setDragStartIdx] = useState<number | null>(null);
  const [dragCurrentIdx, setDragCurrentIdx] = useState<number | null>(null);
  const dragStartRef = useRef<number | null>(null);
  const dragCurrentRef = useRef<number | null>(null);
  dragStartRef.current = dragStartIdx;
  dragCurrentRef.current = dragCurrentIdx;
  const trackRef = useRef<HTMLDivElement>(null);
  const scrubDragRef = useRef<{
    mode: 'start' | 'end' | 'pan';
    startX: number;
    origStart: number;
    origEnd: number;
    pointerId: number;
  } | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  // Build per-model cache hit lookup & distinct models present in curve
  const modelsInCurve = useMemo(() => {
    const hitMap = new Map<string, number>();
    for (const m of cacheHitByModel) hitMap.set(m.model, m.cacheHitPct);
    const seen = new Set<string>();
    const out: Array<{ model: string; label: string; color: string; hitPct: number | null }> = [];
    for (const p of curve) {
      if (p.isCheckpoint || seen.has(p.model)) continue;
      seen.add(p.model);
      const info = getModelInfo(p.model);
      out.push({
        model: p.model,
        label: getShortModelLabel(p.model),
        color: info.color,
        hitPct: hitMap.has(p.model) ? hitMap.get(p.model)! : null,
      });
    }
    return out;
  }, [curve, cacheHitByModel]);

  const effectiveModelFilter =
    modelFilter !== 'all' && modelsInCurve.some((m) => m.model === modelFilter)
      ? modelFilter
      : 'all';

  const { enriched, allBridges, cps, stepByPointKey, enrichedIdxByKey } = useMemo(() => {
    const lastByModel = new Map<string, { pointKey: string; tsMs: number; prevCtx: number }>();
    const bridgesAcc: BridgeLine[] = [];
    const cpsAcc: string[] = [];
    const labelMap = new Map<string, number>();
    const idxMap = new Map<string, number>();

    const out: EnrichedPoint[] = curve.map((p, i) => {
      const pointKey = String(p.seq ?? i);
      labelMap.set(pointKey, p.stepIndex);
      idxMap.set(pointKey, i);
      const info = getModelInfo(p.model);
      const prevAny = i > 0 ? curve[i - 1]! : null;
      const isSwitch = Boolean(prevAny && !p.isCheckpoint && !prevAny.isCheckpoint && p.model !== prevAny.model);
      const prompt = p.inputTokens + p.cacheReadTokens;
      const turnHitPct = prompt > 0 ? (p.cacheReadTokens / prompt) * 100 : 0;
      const tsMs = Date.parse(p.timestamp);

      let gapMs: number | null = null;
      let bridgeStatus: string | null = null;
      let reprefillTokens = 0;

      if (p.isCheckpoint) {
        cpsAcc.push(pointKey);
        lastByModel.clear();
      } else {
        const prevSame = lastByModel.get(p.model);
        if (prevSame && prevSame.prevCtx > 0 && Number.isFinite(tsMs) && Number.isFinite(prevSame.tsMs)) {
          gapMs = Math.max(0, tsMs - prevSame.tsMs);
          const ratio = p.cacheReadTokens / prevSame.prevCtx;
          const hadGap = prevAny !== null && prevAny.model !== p.model;
          if (ratio >= 0.5) {
            if (hadGap) {
              bridgeStatus = `Cache survived pause (${formatDurationMs(gapMs)})`;
              bridgesAcc.push({
                x1: prevSame.pointKey,
                x2: pointKey,
                y: Math.min(prevSame.prevCtx, p.cacheReadTokens),
                model: p.model,
                color: info.color,
              });
            }
          } else {
            reprefillTokens = Math.max(0, prevSame.prevCtx - p.cacheReadTokens);
            if (gapMs < 60_000) {
              bridgeStatus = `Short-gap cold miss / reroute (${formatDurationMs(gapMs)})`;
            } else if (p.cacheReadTokens > 0) {
              bridgeStatus = `Partial system-only hit after ${formatDurationMs(gapMs)}`;
            } else {
              bridgeStatus = `Cache expired while paused (${formatDurationMs(gapMs)})`;
            }
          }
        }
        if (prompt > 0) {
          lastByModel.set(p.model, { pointKey, tsMs, prevCtx: prompt });
        }
      }

      const matchesFilter = effectiveModelFilter === 'all' || p.model === effectiveModelFilter;
      return {
        ...p,
        pointKey,
        modelLabel: getShortModelLabel(p.model),
        modelColor: info.color,
        turnHitPct,
        displayCached: matchesFilter ? p.cacheReadTokens : 0,
        displayFresh: matchesFilter ? p.inputTokens : 0,
        isSwitch,
        gapMs,
        bridgeStatus,
        reprefillTokens,
      };
    });

    return { enriched: out, allBridges: bridgesAcc, cps: cpsAcc, stepByPointKey: labelMap, enrichedIdxByKey: idxMap };
  }, [curve, effectiveModelFilter]);

  const { points, bridges, checkpoints, visibleStartIdx, visibleEndIdx } = useMemo(() => {
    let start = 0;
    let end = Math.max(0, enriched.length - 1);
    if (customRange !== null && enriched.length > 0) {
      start = Math.max(0, Math.min(enriched.length - 1, customRange[0]));
      end = Math.max(start, Math.min(enriched.length - 1, customRange[1]));
    } else {
      const limit = zoom === '60' ? 60 : zoom === '150' ? 150 : enriched.length;
      start = Math.max(0, enriched.length - limit);
    }
    const sliced = enriched.slice(start, end + 1);
    const visibleKeys = new Set(sliced.map((p) => p.pointKey));
    const visibleBridges = allBridges.filter(
      (b) => visibleKeys.has(b.x1) && visibleKeys.has(b.x2) && (effectiveModelFilter === 'all' || b.model === effectiveModelFilter),
    );
    const visibleCps = cps.filter((k) => visibleKeys.has(k));

    return { points: sliced, bridges: visibleBridges, checkpoints: visibleCps, visibleStartIdx: start, visibleEndIdx: end };
  }, [enriched, allBridges, cps, effectiveModelFilter, zoom, customRange]);

  const maxScrubIdx = Math.max(1, enriched.length - 1);
  const scrubStartPct = enriched.length > 1 ? (visibleStartIdx / maxScrubIdx) * 100 : 0;
  const scrubEndPct = enriched.length > 1 ? (visibleEndIdx / maxScrubIdx) * 100 : 100;

  const clientXToIdx = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el || enriched.length <= 1) return 0;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round(ratio * (enriched.length - 1));
    },
    [enriched.length],
  );

  const handleScrubPointerDown = (e: React.PointerEvent<HTMLDivElement>, forcedMode?: 'start' | 'end' | 'pan') => {
    if (enriched.length <= 1) return;
    e.stopPropagation();
    const el = trackRef.current;
    if (!el) return;
    el.setPointerCapture(e.pointerId);

    let mode: 'start' | 'end' | 'pan' = forcedMode ?? 'pan';
    const curStart = visibleStartIdx;
    const curEnd = visibleEndIdx;
    if (!forcedMode) {
      const idx = clientXToIdx(e.clientX);
      const distStart = Math.abs(idx - curStart);
      const distEnd = Math.abs(idx - curEnd);
      mode = distStart <= distEnd ? 'start' : 'end';
      if (mode === 'start') {
        const nextStart = Math.min(idx, Math.max(0, curEnd - 1));
        setCustomRange([nextStart, Math.max(nextStart + 1, curEnd)]);
      } else {
        const nextEnd = Math.max(idx, Math.min(enriched.length - 1, curStart + 1));
        setCustomRange([Math.min(curStart, nextEnd - 1), nextEnd]);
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
    const el = trackRef.current;
    if (!drag || !el || drag.pointerId !== e.pointerId || enriched.length <= 1) return;
    const maxIdx = enriched.length - 1;
    if (drag.mode === 'pan') {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const span = Math.max(1, drag.origEnd - drag.origStart);
      const deltaIdx = Math.round(((e.clientX - drag.startX) / rect.width) * maxIdx);
      const nextStart = Math.max(0, Math.min(maxIdx - span, drag.origStart + deltaIdx));
      setCustomRange([nextStart, nextStart + span]);
    } else if (drag.mode === 'start') {
      const idx = clientXToIdx(e.clientX);
      const nextStart = Math.max(0, Math.min(drag.origEnd - 1, idx));
      setCustomRange([nextStart, drag.origEnd]);
    } else {
      const idx = clientXToIdx(e.clientX);
      const nextEnd = Math.min(maxIdx, Math.max(drag.origStart + 1, idx));
      setCustomRange([drag.origStart, nextEnd]);
    }
  };

  const handleScrubPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = scrubDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      scrubDragRef.current = null;
      const el = trackRef.current;
      if (el && el.hasPointerCapture(e.pointerId)) {
        el.releasePointerCapture(e.pointerId);
      }
    }
  };

  const commitDrag = useCallback(() => {
    const start = dragStartRef.current;
    const end = dragCurrentRef.current;
    if (start !== null && end !== null) {
      const lo = Math.min(start, end);
      const hi = Math.max(start, end);
      if (hi - lo >= 1) {
        setCustomRange([lo, hi]);
      }
    }
    dragStartRef.current = null;
    dragCurrentRef.current = null;
    setDragStartIdx(null);
    setDragCurrentIdx(null);
  }, []);

  useEffect(() => {
    if (dragStartIdx === null) return;
    window.addEventListener('mouseup', commitDrag);
    return () => window.removeEventListener('mouseup', commitDrag);
  }, [dragStartIdx, commitDrag]);

  const isDraggingSelection =
    dragStartIdx !== null && dragCurrentIdx !== null && dragStartIdx !== dragCurrentIdx;
  const selectionRangeKeys =
    isDraggingSelection && enriched.length > 0
      ? {
          x1: enriched[Math.max(0, Math.min(enriched.length - 1, Math.min(dragStartIdx, dragCurrentIdx)))]!.pointKey,
          x2: enriched[Math.max(0, Math.min(enriched.length - 1, Math.max(dragStartIdx, dragCurrentIdx)))]!.pointKey,
        }
      : null;

  const showBridgesDefault =
    bridgeMode === 'on' || (bridgeMode === 'auto' && bridges.length > 0 && bridges.length <= 8);

  const visibleBridges = useMemo(() => {
    if (bridgeMode === 'off') return [];
    if (hoveredKey !== null) {
      return bridges.filter((b) => b.x2 === hoveredKey || b.x1 === hoveredKey);
    }
    return showBridgesDefault || effectiveModelFilter !== 'all' ? bridges : [];
  }, [bridgeMode, bridges, hoveredKey, showBridgesDefault, effectiveModelFilter]);

  const tightBars = points.length > 100;

  if (curve.length === 0) {
    return (
      <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
        No planner token points recorded yet.
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {/* Header controls: Model filter pills + Bridges + Zoom */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setModelFilter('all')}
            className="px-2 py-0.5 rounded-full text-[11px] font-medium border cursor-pointer"
            style={{
              background: effectiveModelFilter === 'all' ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
              borderColor: effectiveModelFilter === 'all' ? 'var(--agy-primary)' : 'var(--agy-border)',
              color: effectiveModelFilter === 'all' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
            }}
          >
            All ({curve.filter((c) => !c.isCheckpoint).length})
          </button>
          {modelsInCurve.map((m) => {
            const active = effectiveModelFilter === m.model;
            return (
              <button
                key={m.model}
                type="button"
                onClick={() => setModelFilter(active ? 'all' : m.model)}
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border cursor-pointer tabular-nums"
                style={{
                  background: active ? `color-mix(in srgb, ${m.color} 20%, transparent)` : 'var(--agy-bg)',
                  borderColor: active ? m.color : 'var(--agy-border)',
                  color: active ? 'var(--agy-fg)' : 'var(--agy-fg-2)',
                }}
              >
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: m.color }} />
                <span>{m.label}</span>
                {m.hitPct !== null && (
                  <span style={{ color: 'var(--agy-fg-muted)' }}>{m.hitPct.toFixed(0)}%</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
          {bridges.length > 0 && (
            <button
              type="button"
              onClick={() => setBridgeMode((m) => (m === 'on' ? 'off' : m === 'off' ? 'auto' : 'on'))}
              className="px-2 py-0.5 rounded border cursor-pointer"
              style={{
                background: 'var(--agy-bg)',
                borderColor: showBridgesDefault ? 'var(--agy-border-strong)' : 'var(--agy-border)',
                color: 'var(--agy-fg-muted)',
              }}
              title="Toggle verified cache-survival watermark bridges across pauses"
            >
              Bridges: {bridgeMode} ({bridges.length})
            </button>
          )}
          {customRange !== null && points.length > 0 && (
            <button
              type="button"
              onClick={() => setCustomRange(null)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium tabular-nums cursor-pointer"
              style={{
                background: 'var(--agy-primary-soft)',
                borderColor: 'var(--agy-primary)',
                color: 'var(--agy-primary)',
              }}
              title="Clear dragged zoom range"
            >
              <span>
                #{points[0]!.stepIndex}–#{points[points.length - 1]!.stepIndex} ×
              </span>
            </button>
          )}
          {curve.length > 80 && (
            <div className="inline-flex rounded border overflow-hidden" style={{ borderColor: 'var(--agy-border)' }}>
              {([['60', 'Last 60'], ['150', '150'], ['all', 'All']] as const).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => {
                    setCustomRange(null);
                    setZoom(k);
                  }}
                  className="px-2 py-0.5 cursor-pointer"
                  style={{
                    background: customRange === null && zoom === k ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
                    color: customRange === null && zoom === k ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                  }}
                >
                  {lbl}
                </button>
              ))}
            </div>
          )}
          {enriched.length > 10 && (
            <button
              type="button"
              aria-pressed={showScrubber}
              onClick={() => setShowScrubber((v) => !v)}
              className="px-2 py-0.5 rounded border cursor-pointer font-medium"
              style={{
                background: showScrubber ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
                borderColor: showScrubber ? 'var(--agy-primary)' : 'var(--agy-border)',
                color: showScrubber ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
              }}
              title="Toggle touch-friendly dual-handle range scrubber"
            >
              Range
            </button>
          )}
        </div>
      </div>

      <div
        className={`h-64 w-full select-none ${dragStartIdx !== null ? 'cursor-crosshair' : ''}`}
        onDoubleClick={() => {
          if (customRange !== null) setCustomRange(null);
        }}
      >
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={points}
            margin={{ top: 12, right: 12, left: 0, bottom: 0 }}
            barCategoryGap={tightBars ? 0 : '14%'}
            onMouseDown={(state) => {
              const rawKey = state?.activeLabel;
              if (rawKey === undefined || rawKey === null || points.length <= 2) return;
              const idx = enrichedIdxByKey.get(String(rawKey));
              if (idx === undefined) return;
              dragStartRef.current = idx;
              dragCurrentRef.current = idx;
              setDragStartIdx(idx);
              setDragCurrentIdx(idx);
            }}
            onMouseMove={(state) => {
              const key = state?.activeLabel;
              const keyStr = key !== undefined && key !== null ? String(key) : null;
              setHoveredKey(keyStr);
              if (dragStartRef.current !== null && keyStr !== null) {
                const idx = enrichedIdxByKey.get(keyStr);
                if (idx !== undefined) {
                  dragCurrentRef.current = idx;
                  setDragCurrentIdx(idx);
                }
              }
            }}
            onMouseUp={commitDrag}
            onMouseLeave={() => setHoveredKey(null)}
          >
            <CartesianGrid stroke="var(--agy-border)" strokeDasharray="3 3" vertical={false} />
            <XAxis
              dataKey="pointKey"
              tickFormatter={(k) => String(stepByPointKey.get(String(k)) ?? k)}
              tick={{ fill: 'var(--agy-fg-faint)', fontSize: 11 }}
              tickLine={false}
              axisLine={{ stroke: 'var(--agy-border)' }}
            />
            <YAxis
              tickFormatter={(v) => formatTokens(v)}
              tick={{ fill: 'var(--agy-fg-faint)', fontSize: 11 }}
              tickLine={false}
              axisLine={false}
              width={52}
            />
            <Tooltip
              cursor={BAR_CHART_CURSOR}
              content={({ active, payload }) => {
                if (isDraggingSelection || !active || !payload?.length) return null;
                const d = payload[0]?.payload as EnrichedPoint | undefined;
                if (!d) return null;
                const tsLabel = formatShortDateTimeWithSeconds(d.timestamp);
                return (
                  <div style={{ ...CHART_TOOLTIP_CONTENT_STYLE, padding: '8px 10px', maxWidth: 280 }}>
                    <div className={`flex items-center justify-between gap-3 ${tsLabel !== '—' ? 'mb-0.5' : 'mb-1'}`}>
                      <span className="font-semibold" style={{ color: 'var(--agy-fg)' }}>
                        Step #{d.stepIndex} {d.isCheckpoint ? '· COMPACT' : ''}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--agy-fg-2)' }}>
                        <span className="w-2 h-2 rounded-full" style={{ background: d.modelColor }} />
                        {d.modelLabel}
                      </span>
                    </div>
                    {tsLabel !== '—' && (
                      <div className="text-[11px] tabular-nums mb-1" style={{ color: 'var(--agy-fg-faint)' }}>
                        {tsLabel}
                      </div>
                    )}
                    <div className="space-y-0.5 tabular-nums text-[11.5px]">
                      <div style={{ color: 'var(--agy-fg-2)' }}>
                        Cached: <strong style={{ color: 'var(--agy-fg)' }}>{formatTokens(d.cacheReadTokens)}</strong> · Fresh:{' '}
                        <strong style={{ color: 'var(--agy-fg)' }}>{formatTokens(d.inputTokens)}</strong>
                      </div>
                      <div style={{ color: 'var(--agy-fg-2)' }}>
                        Output: {formatTokens(d.outputTokens)} · Turn hit:{' '}
                        <strong style={{ color: 'var(--agy-fg)' }}>{d.turnHitPct.toFixed(1)}%</strong>
                      </div>
                      {d.undone && (
                        <div className="text-[11px] mt-1" style={{ color: '#fbbf24' }}>
                          Undone / rewound turn (tokens still counted in quota)
                        </div>
                      )}
                      {d.isSwitch && (
                        <div className="text-[11px] mt-1" style={{ color: 'var(--agy-info)' }}>
                          Model handoff → {d.modelLabel}
                        </div>
                      )}
                      {d.bridgeStatus && (
                        <div
                          className="text-[11px] mt-0.5"
                          style={{ color: d.reprefillTokens > 0 ? 'var(--agy-warning)' : 'var(--agy-success)' }}
                        >
                          {d.bridgeStatus}
                          {d.reprefillTokens > 0 ? ` · re-prefill ${formatTokens(d.reprefillTokens)}` : ''}
                        </div>
                      )}
                    </div>
                  </div>
                );
              }}
            />
            {selectionRangeKeys && (
              <ReferenceArea
                x1={selectionRangeKeys.x1}
                x2={selectionRangeKeys.x2}
                strokeOpacity={0.6}
                stroke="var(--agy-primary)"
                fill="var(--agy-primary)"
                fillOpacity={0.18}
              />
            )}
            <ReferenceLine
              y={softCompactionLimit}
              stroke="var(--agy-warning)"
              strokeDasharray="4 4"
              label={{ value: 'Compaction', fill: 'var(--agy-warning)', fontSize: 10, position: 'insideTopRight' }}
            />
            {checkpoints.map((cpKey) => (
              <ReferenceLine
                key={`cp-${cpKey}`}
                x={cpKey}
                stroke="var(--agy-error)"
                strokeDasharray="3 3"
                label={{ value: 'Compact', fill: 'var(--agy-error)', fontSize: 10, position: 'top' }}
              />
            ))}
            {visibleBridges.map((b, i) => (
              <ReferenceLine
                key={`br-${i}-${b.x1}-${b.x2}`}
                segment={[
                  { x: b.x1, y: b.y },
                  { x: b.x2, y: b.y },
                ]}
                stroke={b.color}
                strokeOpacity={hoveredKey !== null || effectiveModelFilter !== 'all' ? 0.85 : 0.35}
                strokeWidth={hoveredKey !== null || effectiveModelFilter !== 'all' ? 2 : 1.5}
                strokeDasharray="4 3"
              />
            ))}
            <Bar dataKey="displayCached" stackId="ctx" name="Cached" isAnimationActive={false}>
              {points.map((p) => (
                <Cell
                  key={`c-${p.pointKey}`}
                  fill={p.isCheckpoint ? 'var(--agy-error)' : p.modelColor}
                  fillOpacity={p.undone ? 0.2 : p.isCheckpoint ? 0.18 : 0.36}
                  stroke={p.undone ? p.modelColor : undefined}
                  strokeDasharray={p.undone ? '2 2' : undefined}
                  strokeOpacity={p.undone ? 0.65 : undefined}
                />
              ))}
            </Bar>
            <Bar dataKey="displayFresh" stackId="ctx" name="Fresh" isAnimationActive={false}>
              {points.map((p) => (
                <Cell
                  key={`f-${p.pointKey}`}
                  fill={p.isCheckpoint ? 'var(--agy-error)' : p.modelColor}
                  fillOpacity={p.undone ? 0.3 : p.isCheckpoint ? 0.72 : 0.96}
                  stroke={p.undone ? p.modelColor : undefined}
                  strokeDasharray={p.undone ? '2 2' : undefined}
                  strokeOpacity={p.undone ? 0.85 : undefined}
                />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      {showScrubber && enriched.length > 1 && (
        <div className="flex items-center gap-2.5 px-1">
          <span className="text-[10.5px] font-mono tabular-nums min-w-[2.75rem] text-left shrink-0" style={{ color: 'var(--agy-fg-muted)' }}>
            #{enriched[visibleStartIdx]!.stepIndex}
          </span>
          <div
            ref={trackRef}
            className="relative h-8 flex-1 flex items-center select-none touch-none"
            onPointerDown={(e) => handleScrubPointerDown(e)}
            onPointerMove={handleScrubPointerMove}
            onPointerUp={handleScrubPointerUp}
            onPointerCancel={handleScrubPointerUp}
          >
            {/* Slim full track */}
            <div
              className="w-full h-1.5 rounded-full pointer-events-none"
              style={{ background: 'var(--agy-border-strong)' }}
            />
            {/* Highlighted active range + draggable pan bar */}
            <div
              onPointerDown={(e) => handleScrubPointerDown(e, 'pan')}
              className="absolute h-7 flex items-center cursor-grab active:cursor-grabbing"
              style={{
                left: `${scrubStartPct}%`,
                width: `${Math.max(2, scrubEndPct - scrubStartPct)}%`,
              }}
              title="Drag to pan selected step range"
            >
              <div
                className="w-full h-2 rounded-full pointer-events-none"
                style={{ background: 'var(--agy-primary)', opacity: 0.72 }}
              />
            </div>
            {/* Start thumb handle (28px touch target, 16px visible circle) */}
            <div
              role="slider"
              tabIndex={0}
              aria-label="Range start step"
              aria-valuemin={0}
              aria-valuemax={Math.max(0, visibleEndIdx - 1)}
              aria-valuenow={visibleStartIdx}
              aria-valuetext={`Step ${enriched[visibleStartIdx]!.stepIndex}`}
              onPointerDown={(e) => handleScrubPointerDown(e, 'start')}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') {
                  e.preventDefault();
                  const next = Math.max(0, visibleStartIdx - 1);
                  setCustomRange([next, visibleEndIdx]);
                } else if (e.key === 'ArrowRight') {
                  e.preventDefault();
                  const next = Math.min(visibleEndIdx - 1, visibleStartIdx + 1);
                  setCustomRange([next, visibleEndIdx]);
                }
              }}
              className="absolute w-7 h-7 -translate-x-1/2 flex items-center justify-center cursor-ew-resize focus:outline-none focus-visible:ring-2 rounded-full"
              style={{ left: `${scrubStartPct}%` }}
            >
              <span
                className="w-4 h-4 rounded-full border-2 shadow-sm pointer-events-none"
                style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-primary)' }}
              />
            </div>
            {/* End thumb handle (28px touch target, 16px visible circle) */}
            <div
              role="slider"
              tabIndex={0}
              aria-label="Range end step"
              aria-valuemin={Math.min(enriched.length - 1, visibleStartIdx + 1)}
              aria-valuemax={enriched.length - 1}
              aria-valuenow={visibleEndIdx}
              aria-valuetext={`Step ${enriched[visibleEndIdx]!.stepIndex}`}
              onPointerDown={(e) => handleScrubPointerDown(e, 'end')}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') {
                  e.preventDefault();
                  const next = Math.max(visibleStartIdx + 1, visibleEndIdx - 1);
                  setCustomRange([visibleStartIdx, next]);
                } else if (e.key === 'ArrowRight') {
                  e.preventDefault();
                  const next = Math.min(enriched.length - 1, visibleEndIdx + 1);
                  setCustomRange([visibleStartIdx, next]);
                }
              }}
              className="absolute w-7 h-7 -translate-x-1/2 flex items-center justify-center cursor-ew-resize focus:outline-none focus-visible:ring-2 rounded-full"
              style={{ left: `${scrubEndPct}%` }}
            >
              <span
                className="w-4 h-4 rounded-full border-2 shadow-sm pointer-events-none"
                style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-primary)' }}
              />
            </div>
          </div>
          <span className="text-[10.5px] font-mono tabular-nums min-w-[2.75rem] text-right shrink-0" style={{ color: 'var(--agy-fg-muted)' }}>
            #{enriched[visibleEndIdx]!.stepIndex}
          </span>
        </div>
      )}
      <div className="flex items-center justify-between gap-2 text-[11px] flex-wrap" style={{ color: 'var(--agy-fg-faint)' }}>
        <span>Translucent lower = cached read · Vivid upper = fresh input</span>
        <span className="flex items-center gap-2.5">
          <span className="hidden sm:inline">
            {customRange !== null ? 'Double-click or click preset to reset' : 'Drag chart to zoom'}
          </span>
          <span>Dashed amber = soft compaction (~{formatTokens(softCompactionLimit)})</span>
        </span>
      </div>
    </div>
  );
}
