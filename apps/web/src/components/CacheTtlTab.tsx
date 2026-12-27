import type { CacheRetentionEvent, CacheTtlInsights } from '@agy-dashboard/shared';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatDurationMs, formatRelativeTime, formatTokens, formatUsd } from '../lib/format';
import {
  BAR_CHART_CURSOR,
  CHART_TOOLTIP_CONTENT_STYLE,
  CHART_TOOLTIP_ITEM_STYLE,
  CHART_TOOLTIP_LABEL_STYLE,
} from './ChartTooltip';
import { ModelBadge } from './ModelBadge';

interface CacheTtlTabProps {
  insights: CacheTtlInsights;
  onJumpToStep?: (conversationId: string, stepIndex: number) => void;
}

const LOG_MIN = Math.log10(60_000); // 1m
const LOG_MAX = Math.log10(6 * 3600_000); // 6h

const RUG_TICKS = [
  { label: '1m', ms: 60_000 },
  { label: '5m', ms: 5 * 60_000 },
  { label: '15m', ms: 15 * 60_000 },
  { label: '30m', ms: 30 * 60_000 },
  { label: '1h', ms: 60 * 60_000 },
  { label: '2h', ms: 2 * 60 * 60_000 },
  { label: '4h+', ms: 4 * 60 * 60_000 },
];

function causeBadge(cause: CacheRetentionEvent['cause']) {
  if (cause === 'idle_ttl') {
    return { label: 'Idle TTL', bg: 'var(--agy-error-soft)', fg: 'var(--agy-error)' };
  }
  if (cause === 'short_gap_reroute') {
    return { label: 'Short-gap <1m', bg: 'var(--agy-warning-soft)', fg: 'var(--agy-warning)' };
  }
  if (cause === 'sys_only_partial') {
    return { label: 'Sys-only partial', bg: 'var(--agy-accent-soft)', fg: 'var(--agy-accent)' };
  }
  return { label: 'Warm', bg: 'var(--agy-success-soft)', fg: 'var(--agy-success)' };
}

export function CacheTtlTab({ insights, onJumpToStep }: CacheTtlTabProps) {
  const [viewMode, setViewMode] = useState<'all' | 'gemini' | 'claude' | 'by_model'>('all');
  const [eventTab, setEventTab] = useState<'evictions' | 'warm'>('evictions');
  const [hoveredDot, setHoveredDot] = useState<CacheRetentionEvent | null>(null);

  const survivalData = useMemo(() => {
    if (viewMode === 'by_model') {
      return [];
    }
    return insights.bucketsByProvider[viewMode].map((b) => ({
      label: b.label,
      survivalPct: b.survivalPct ?? 0,
      hasData: b.total > 0,
      total: b.total,
      warm: b.warm,
    }));
  }, [insights, viewMode]);

  const { kpis } = insights;
  const totalEvictions = kpis.evictionsIdleTtl + kpis.evictionsShortGap + kpis.evictionsSysOnlyPartial;

  const rugDots = useMemo(() => {
    return insights.rugEvents.map((ev, i) => {
      const clamped = Math.max(60_000, Math.min(6 * 3600_000, ev.gapMs));
      const xPct = ((Math.log10(clamped) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * 100;
      const lane = ev.provider === 'gemini' ? 32 : ev.provider === 'claude' ? 68 : 50;
      // Deterministic tiny vertical jitter so dense clusters stay readable
      const jitter = ((i * 37) % 19) - 9;
      return { ev, xPct: Math.max(1, Math.min(99, xPct)), yPct: lane + jitter };
    });
  }, [insights.rugEvents]);

  return (
    <div className="space-y-4">
      {/* 4-KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
          <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Longest Warm Hit</div>
          {kpis.longestWarmHit ? (
            <>
              <Link
                to={`/sessions/${kpis.longestWarmHit.conversationId}?tab=timeline&step=${kpis.longestWarmHit.stepIndex}`}
                onClick={(e) => {
                  if (onJumpToStep) {
                    e.preventDefault();
                    onJumpToStep(kpis.longestWarmHit!.conversationId, kpis.longestWarmHit!.stepIndex);
                  }
                }}
                className="text-[24px] font-semibold tabular-nums mt-0.5 block hover:underline"
                style={{ color: 'var(--agy-success)' }}
              >
                {formatDurationMs(kpis.longestWarmHit.gapMs)}
              </Link>
              <div className="text-[11px] truncate mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                {kpis.longestWarmHit.conversationTitle} #{kpis.longestWarmHit.stepIndex}
              </div>
            </>
          ) : (
            <div className="text-[24px] font-semibold tabular-nums mt-0.5">—</div>
          )}
        </div>

        <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
          <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Cache Evictions</div>
          <div className="text-[24px] font-semibold tabular-nums mt-0.5">{totalEvictions}</div>
          <div className="text-[11px] tabular-nums mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
            {kpis.evictionsIdleTtl} idle · {kpis.evictionsShortGap} &lt;1m · {kpis.evictionsSysOnlyPartial} partial
          </div>
        </div>

        <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
          <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Re-Prefill Cost</div>
          <div className="text-[24px] font-semibold tabular-nums mt-0.5">{formatTokens(kpis.reprefillTokens)}</div>
          <div className="text-[11px] tabular-nums mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
            ~{formatUsd(kpis.reprefillUsd)} est. API-equiv.
          </div>
        </div>

        <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
          <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Observed Safe Window</div>
          <div className="text-[13.5px] font-semibold leading-snug mt-1.5" style={{ color: 'var(--agy-fg)' }}>
            {kpis.safeWindowSummary}
          </div>
          <div className="text-[10.5px] mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
            Excludes turn 1, switches &amp; compactions
          </div>
        </div>
      </div>

      {/* Survival Curve */}
      <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[14px] font-semibold">Cache Survival by Idle Gap</h2>
          <div
            role="group"
            aria-label="Filter cache survival by provider"
            className="inline-flex p-0.5 rounded-lg border text-[11.5px]"
            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
          >
            {([
              ['all', 'All'],
              ['gemini', 'Gemini'],
              ['claude', 'Claude'],
              ['by_model', 'By Model'],
            ] as const).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                aria-pressed={viewMode === k}
                onClick={() => setViewMode(k)}
                className="px-2.5 py-1 rounded-md cursor-pointer font-medium"
                style={{
                  background: viewMode === k ? 'var(--agy-primary-soft)' : 'transparent',
                  color: viewMode === k ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {viewMode === 'by_model' ? (
          <div className="table-wrapper">
            <table>
              <thead>
                <tr className="text-[11px] text-left" style={{ color: 'var(--agy-fg-muted)' }}>
                  <th className="py-2 px-2">Model</th>
                  {insights.bucketsByProvider.all.map((b) => (
                    <th key={b.key} className="py-2 px-2 text-center">{b.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
                {insights.bucketsByModel.map((m) => (
                  <tr key={m.model} className="text-[11.5px]">
                    <td className="py-2 px-2"><ModelBadge model={m.model} /></td>
                    {m.buckets.map((b) => {
                      const pct = b.survivalPct;
                      const bg =
                        pct === null
                          ? 'transparent'
                          : pct >= 80
                            ? 'var(--agy-success-soft)'
                            : pct >= 50
                              ? 'var(--agy-warning-soft)'
                              : 'var(--agy-error-soft)';
                      const fg =
                        pct === null
                          ? 'var(--agy-fg-faint)'
                          : pct >= 80
                            ? 'var(--agy-success)'
                            : pct >= 50
                              ? 'var(--agy-warning)'
                              : 'var(--agy-error)';
                      return (
                        <td key={b.key} className="py-2 px-2 text-center tabular-nums">
                          {pct === null ? (
                            <span style={{ color: 'var(--agy-fg-faint)' }}>—</span>
                          ) : (
                            <span className="inline-block px-1.5 py-0.5 rounded font-medium" style={{ background: bg, color: fg }} title={`${b.warm}/${b.total} warm`}>
                              {Math.round(pct)}% <span className="text-[10px] opacity-80">({b.total})</span>
                            </span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="h-56 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={survivalData} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
                <CartesianGrid stroke="var(--agy-border)" strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="label" tick={{ fill: 'var(--agy-fg-faint)', fontSize: 11 }} tickLine={false} />
                <YAxis
                  domain={[0, 100]}
                  tickFormatter={(v) => `${v}%`}
                  tick={{ fill: 'var(--agy-fg-faint)', fontSize: 11 }}
                  tickLine={false}
                  width={42}
                />
                <Tooltip
                  cursor={BAR_CHART_CURSOR}
                  contentStyle={CHART_TOOLTIP_CONTENT_STYLE}
                  itemStyle={CHART_TOOLTIP_ITEM_STYLE}
                  labelStyle={CHART_TOOLTIP_LABEL_STYLE}
                  formatter={(_v: number, _n: string, item: { payload?: { survivalPct: number; warm: number; total: number; hasData: boolean } }) => {
                    const p = item?.payload;
                    if (!p?.hasData) return ['No samples', 'Survival'];
                    return [`${p.survivalPct.toFixed(1)}% (${p.warm}/${p.total} warm)`, 'Survival'];
                  }}
                />
                <Bar dataKey="survivalPct" name="Survival %" radius={[4, 4, 0, 0]} isAnimationActive={false}>
                  {survivalData.map((d) => (
                    <Cell
                      key={d.label}
                      fill={
                        !d.hasData
                          ? 'var(--agy-elevated)'
                          : d.survivalPct >= 80
                            ? 'var(--agy-success)'
                            : d.survivalPct >= 50
                              ? 'var(--agy-warning)'
                              : 'var(--agy-error)'
                      }
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </section>

      {/* Log-Scale Dot Strip / Rug Plot (>= 1m gaps) */}
      <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <h2 className="text-[14px] font-semibold">Idle-Gap Retention Rug Plot (≥ 1m gaps)</h2>
          <div className="text-[11px]" style={{ color: 'var(--agy-fg-muted)' }}>
            {hoveredDot ? (
              <span className="font-mono">
                {hoveredDot.provider} · {formatDurationMs(hoveredDot.gapMs)} · {hoveredDot.outcome} · {hoveredDot.conversationTitle.slice(0, 28)} #{hoveredDot.stepIndex}
              </span>
            ) : (
              <span>Emerald = warm hit · Amber = partial · Red = full miss</span>
            )}
          </div>
        </div>

        <div className="relative h-28 rounded-lg border" style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}>
          <span className="absolute left-2 top-3 text-[10px] font-mono" style={{ color: 'var(--agy-fg-faint)' }}>Gemini</span>
          <span className="absolute left-2 bottom-7 text-[10px] font-mono" style={{ color: 'var(--agy-fg-faint)' }}>Claude</span>
          <div className="absolute inset-x-0 top-1/2 border-t border-dashed" style={{ borderColor: 'var(--agy-border)' }} />

          <div className="absolute inset-y-0" style={{ left: '48px', right: '12px' }}>
            {RUG_TICKS.map((t) => {
              const xPct = ((Math.log10(t.ms) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * 100;
              return (
                <div
                  key={t.label}
                  className="absolute top-0 bottom-5 border-l"
                  style={{ left: `${xPct}%`, borderColor: 'var(--agy-border)' }}
                >
                  <span className="absolute bottom-[-18px] -translate-x-1/2 text-[10px] font-mono" style={{ color: 'var(--agy-fg-faint)' }}>
                    {t.label}
                  </span>
                </div>
              );
            })}

            {rugDots.map(({ ev, xPct, yPct }, idx) => {
              const fill =
                ev.outcome === 'warm'
                  ? 'var(--agy-success)'
                  : ev.outcome === 'partial'
                    ? 'var(--agy-warning)'
                    : 'var(--agy-error)';
              return (
                <Link
                  key={`${ev.conversationId}-${ev.stepIndex}-${idx}`}
                  to={`/sessions/${ev.conversationId}?tab=timeline&step=${ev.stepIndex}`}
                  tabIndex={-1}
                  onClick={(e) => {
                    if (onJumpToStep) {
                      e.preventDefault();
                      onJumpToStep(ev.conversationId, ev.stepIndex);
                    }
                  }}
                  onMouseEnter={() => setHoveredDot(ev)}
                  onMouseLeave={() => setHoveredDot(null)}
                  className="absolute w-2.5 h-2.5 rounded-full -translate-x-1/2 -translate-y-1/2 transition-transform hover:scale-150"
                  style={{
                    left: `${xPct}%`,
                    top: `${yPct * 0.8}%`,
                    background: fill,
                    opacity: ev.outcome === 'warm' ? 0.78 : 0.92,
                  }}
                  aria-label={`${ev.model} ${ev.outcome} after ${formatDurationMs(ev.gapMs)}`}
                />
              );
            })}
            {rugDots.length === 0 && (
              <div className="absolute inset-0 flex items-center justify-center text-[12.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                No repeat turns with ≥ 1m gap in this window.
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Two-Tab Event Table */}
      <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
        <div role="tablist" aria-label="Cache retention events" className="border-b pb-0.5" style={{ borderColor: 'var(--agy-border)' }}>
          <button
            type="button"
            role="tab"
            aria-selected={eventTab === 'evictions'}
            onClick={() => setEventTab('evictions')}
            className="px-3 py-1.5 text-[12.5px] font-medium cursor-pointer"
            style={{ color: eventTab === 'evictions' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)' }}
          >
            Evictions ({insights.recentEvictions.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={eventTab === 'warm'}
            onClick={() => setEventTab('warm')}
            className="px-3 py-1.5 text-[12.5px] font-medium cursor-pointer"
            style={{ color: eventTab === 'warm' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)' }}
          >
            Longest Warm Hits ({insights.longestWarmHits.length})
          </button>
        </div>

        <div className="table-wrapper responsive-table">
          <table>
            <thead>
              <tr className="text-left text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                <th className="py-2 px-2">Session / Step</th>
                <th className="py-2 px-2">Model</th>
                <th className="py-2 px-2 text-right">Idle Gap</th>
                <th className="py-2 px-2">Cause</th>
                <th className="py-2 px-2 text-right">
                  {eventTab === 'evictions' ? 'Re-prefill' : 'Reused Cache'}
                </th>
                <th className="py-2 px-2 text-right">When</th>
              </tr>
            </thead>
            <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
              {(eventTab === 'evictions' ? insights.recentEvictions : insights.longestWarmHits).map((ev, i) => {
                const badge = causeBadge(ev.cause);
                return (
                  <tr key={`${ev.conversationId}-${ev.stepIndex}-${i}`} className="text-[12px]">
                    <td className="py-2 px-2">
                      <Link
                        to={`/sessions/${ev.conversationId}?tab=timeline&step=${ev.stepIndex}`}
                        onClick={(e) => {
                          if (onJumpToStep) {
                            e.preventDefault();
                            onJumpToStep(ev.conversationId, ev.stepIndex);
                          }
                        }}
                        className="font-medium hover:underline"
                        style={{ color: 'var(--agy-primary)' }}
                      >
                        {ev.conversationTitle}
                      </Link>
                      <span className="ml-1.5 font-mono text-[10.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                        #{ev.stepIndex}
                      </span>
                    </td>
                    <td className="py-2 px-2" data-label="Model"><ModelBadge model={ev.model} /></td>
                    <td className="py-2 px-2 text-right tabular-nums" data-label="Idle Gap">{formatDurationMs(ev.gapMs)}</td>
                    <td className="py-2 px-2" data-label="Cause">
                      <span className="px-1.5 py-0.5 rounded text-[11px] font-medium" style={{ background: badge.bg, color: badge.fg }}>
                        {badge.label}
                      </span>
                    </td>
                    <td className="py-2 px-2 text-right tabular-nums" data-label={eventTab === 'evictions' ? 'Re-prefill' : 'Reused Cache'}>
                      {eventTab === 'evictions' ? formatTokens(ev.reprefillTokens) : formatTokens(ev.cacheReadTokens)}
                    </td>
                    <td className="py-2 px-2 text-right tabular-nums" data-label="When" style={{ color: 'var(--agy-fg-faint)' }}>
                      {formatRelativeTime(ev.timestamp)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {(eventTab === 'evictions' ? insights.recentEvictions : insights.longestWarmHits).length === 0 && (
            <div className="py-8 text-center text-[12.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
              No events recorded in this window.
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
