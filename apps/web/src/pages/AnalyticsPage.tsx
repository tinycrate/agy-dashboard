import type { AnalyticsWindow, UsageAnalyticsResponse, UsageBreakdownItem } from '@agy-dashboard/shared';
import { AlertTriangle } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ModelBadge } from '../components/ModelBadge';
import { apiFetch } from '../lib/api';
import { formatTokens } from '../lib/format';

interface AnalyticsPageProps {
  streamVersion: number;
}

type MetricKey = 'nonCachedAndOutput' | 'outputTokens' | 'totalTokens' | 'turns';

const METRIC_LABELS: Record<MetricKey, string> = {
  nonCachedAndOutput: 'Non-Cached + Output',
  outputTokens: 'Output Only',
  totalTokens: 'Total Tokens',
  turns: 'Turns',
};

function valueOf(item: UsageBreakdownItem, metric: MetricKey): number {
  return item[metric];
}

export function AnalyticsPage({ streamVersion }: AnalyticsPageProps) {
  const [windowKey, setWindowKey] = useState<AnalyticsWindow>('24h');
  const [metric, setMetric] = useState<MetricKey>('nonCachedAndOutput');
  const [data, setData] = useState<UsageAnalyticsResponse | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    apiFetch<UsageAnalyticsResponse>(`/api/analytics?window=${windowKey}`, ctrl.signal)
      .then(setData)
      .catch(() => {});
    return () => ctrl.abort();
  }, [windowKey, streamVersion]);

  const modelTotal = useMemo(() => {
    if (!data) return 0;
    return data.byModel.reduce((acc, m) => acc + valueOf(m, metric), 0);
  }, [data, metric]);

  const chartData = useMemo(() => {
    if (!data) return [];
    return data.timelineBuckets.map((b) => ({
      label: b.label,
      quotaHits: b.quotaHits,
      totalOutput: b.totalOutput,
      totalTokens: b.totalTokens,
      turns: b.turns,
      ...b.byFamily,
    }));
  }, [data]);

  const quotaMarkerLabels = useMemo(() => {
    return (data?.timelineBuckets ?? []).filter((b) => b.quotaHits > 0).map((b) => b.label);
  }, [data]);

  const originTotal = useMemo(() => {
    if (!data) return 0;
    return data.byOrigin.reduce((acc, o) => acc + valueOf(o, metric), 0);
  }, [data, metric]);

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-5">
      {/* Header + Window/Metric Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight">Subscription Usage Analytics</h1>
          <p className="text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
            Track where your 5-hour & weekly quota went across models, projects, subagents, and swarms.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex p-0.5 rounded-lg border" style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}>
            {(['5h', '24h', '7d', 'all'] as const).map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => setWindowKey(w)}
                className="px-3 py-1 rounded-md text-[12px] font-medium cursor-pointer uppercase"
                style={{
                  background: windowKey === w ? 'var(--agy-primary-soft)' : 'transparent',
                  color: windowKey === w ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                }}
              >
                {w}
              </button>
            ))}
          </div>

          <select
            value={metric}
            onChange={(e) => setMetric(e.target.value as MetricKey)}
            className="px-2.5 py-1.5 rounded-lg border text-[12px]"
            style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
          >
            {(Object.keys(METRIC_LABELS) as MetricKey[]).map((k) => (
              <option key={k} value={k}>{METRIC_LABELS[k]}</option>
            ))}
          </select>
        </div>
      </div>

      {!data ? (
        <div className="h-64 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
      ) : (
        <>
          {/* KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Model Turns</div>
              <div className="text-[24px] font-semibold tabular-nums mt-0.5">{data.kpis.turns.toLocaleString()}</div>
              <div className="text-[11px] tabular-nums mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                Total tokens: {formatTokens(data.kpis.totalTokens)}
              </div>
            </div>
            <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Non-Cached + Output</div>
              <div className="text-[24px] font-semibold tabular-nums mt-0.5">{formatTokens(data.kpis.nonCachedAndOutput)}</div>
              <div className="text-[11px] tabular-nums mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                In {formatTokens(data.kpis.inputTokens)} · Out {formatTokens(data.kpis.outputTokens)}
              </div>
            </div>
            <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>KV Cache Hit Rate</div>
              <div className="text-[24px] font-semibold tabular-nums mt-0.5" style={{ color: 'var(--agy-success)' }}>
                {data.kpis.cacheHitPct.toFixed(1)}%
              </div>
              <div className="text-[11px] tabular-nums mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                {formatTokens(data.kpis.cacheReadTokens)} cached read
              </div>
            </div>
            <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Compactions / 429s</div>
              <div
                className="text-[24px] font-semibold tabular-nums mt-0.5"
                style={{ color: data.kpis.quotaHits > 0 ? 'var(--agy-error)' : 'var(--agy-fg)' }}
              >
                {data.kpis.compactions} / {data.kpis.quotaHits}
              </div>
              <div className="text-[11px] mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                CHECKPOINT & quota hits
              </div>
            </div>
          </div>

          {/* Origin Split Bar */}
          {originTotal > 0 && (
            <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
              <div className="flex items-center justify-between text-[13px] font-semibold">
                <span>Spend Split: Main Chats vs Subagents vs Swarms</span>
                <span className="text-[11.5px] font-normal tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
                  {METRIC_LABELS[metric]}
                </span>
              </div>
              <div className="h-3.5 w-full rounded-full overflow-hidden flex" style={{ background: 'var(--agy-elevated)' }}>
                {data.byOrigin.map((o) => {
                  const pct = (valueOf(o, metric) / originTotal) * 100;
                  if (pct <= 0) return null;
                  return (
                    <div
                      key={o.key}
                      style={{ width: `${pct}%`, background: o.color }}
                      title={`${o.label}: ${formatTokens(valueOf(o, metric))} (${pct.toFixed(1)}%)`}
                    />
                  );
                })}
              </div>
              <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[12px] tabular-nums">
                {data.byOrigin.map((o) => {
                  const pct = (valueOf(o, metric) / originTotal) * 100;
                  return (
                    <span key={o.key} className="inline-flex items-center gap-1.5">
                      <span className="w-2.5 h-2.5 rounded-sm" style={{ background: o.color }} />
                      <span>{o.label}</span>
                      <span style={{ color: 'var(--agy-fg-muted)' }}>
                        {formatTokens(valueOf(o, metric))} ({pct.toFixed(1)}%)
                      </span>
                    </span>
                  );
                })}
              </div>
            </section>
          )}

          {/* Breakdown Row: Model Donut + Project Bars */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
              <h2 className="text-[14px] font-semibold">By Model & Effort Tier</h2>
              {data.byModel.length === 0 ? (
                <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>No usage in this window.</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
                  <div className="h-52">
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={data.byModel.map((m) => ({ ...m, val: valueOf(m, metric) }))}
                          dataKey="val"
                          nameKey="label"
                          innerRadius={52}
                          outerRadius={80}
                          paddingAngle={2}
                          isAnimationActive={false}
                        >
                          {data.byModel.map((m) => <Cell key={m.key} fill={m.color} stroke="var(--agy-card)" strokeWidth={2} />)}
                        </Pie>
                        <Tooltip
                          contentStyle={{
                            background: 'var(--agy-elevated)',
                            border: '1px solid var(--agy-border-strong)',
                            borderRadius: 8,
                            fontSize: 12,
                            color: 'var(--agy-fg)',
                          }}
                          formatter={(val: number) => [formatTokens(val), METRIC_LABELS[metric]]}
                        />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                  <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                    {data.byModel.map((m) => {
                      const val = valueOf(m, metric);
                      const pct = modelTotal > 0 ? (val / modelTotal) * 100 : 0;
                      return (
                        <div key={m.key} className="flex items-center justify-between gap-2 text-[12px]">
                          <ModelBadge model={m.key} />
                          <span className="tabular-nums shrink-0" style={{ color: 'var(--agy-fg-2)' }}>
                            {formatTokens(val)} <span style={{ color: 'var(--agy-fg-faint)' }}>({pct.toFixed(0)}%)</span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>

            <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
              <h2 className="text-[14px] font-semibold">By Project</h2>
              {data.byProject.length === 0 ? (
                <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>No project usage in this window.</div>
              ) : (
                <div className="space-y-2.5">
                  {(() => {
                    const maxP = Math.max(1, ...data.byProject.map((p) => valueOf(p, metric)));
                    return data.byProject.map((p) => {
                      const v = valueOf(p, metric);
                      return (
                        <div key={p.key} className="space-y-1">
                          <div className="flex items-center justify-between text-[12.5px]">
                            <span className="font-medium truncate">{p.label}</span>
                            <span className="tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
                              {formatTokens(v)} · {p.turns} turns
                            </span>
                          </div>
                          <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--agy-elevated)' }}>
                            <div className="h-full rounded-full" style={{ width: `${(v / maxP) * 100}%`, background: p.color }} />
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              )}
            </section>
          </div>

          {/* Burn Timeline */}
          <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h2 className="text-[14px] font-semibold">
                Burn Over Time ({windowKey === '5h' || windowKey === '24h' ? 'Hourly UTC' : 'Daily UTC'})
              </h2>
              {quotaMarkerLabels.length > 0 && (
                <span className="inline-flex items-center gap-1 text-[11.5px]" style={{ color: 'var(--agy-error)' }}>
                  <AlertTriangle className="w-3.5 h-3.5" /> Red lines mark 429 / quota hits
                </span>
              )}
            </div>
            {chartData.length === 0 ? (
              <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>No timeline buckets in this window.</div>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartData} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="var(--agy-border)" strokeDasharray="3 3" />
                    <XAxis dataKey="label" tick={{ fill: 'var(--agy-fg-faint)', fontSize: 11 }} tickLine={false} />
                    <YAxis tickFormatter={(v) => formatTokens(v)} tick={{ fill: 'var(--agy-fg-faint)', fontSize: 11 }} tickLine={false} width={52} />
                    <Tooltip
                      contentStyle={{
                        background: 'var(--agy-elevated)',
                        border: '1px solid var(--agy-border-strong)',
                        borderRadius: 8,
                        fontSize: 12,
                        color: 'var(--agy-fg)',
                      }}
                      formatter={(val: number, name: string) => [formatTokens(val), name]}
                    />
                    {quotaMarkerLabels.map((lbl) => (
                      <ReferenceLine key={lbl} x={lbl} stroke="var(--agy-error)" strokeWidth={2} strokeDasharray="3 3" />
                    ))}
                    {metric === 'nonCachedAndOutput'
                      ? data.families.map((fam) => (
                          <Bar key={fam.key} dataKey={fam.key} stackId="a" fill={fam.color} name={fam.label} isAnimationActive={false} />
                        ))
                      : (
                          <Bar
                            dataKey={metric === 'outputTokens' ? 'totalOutput' : metric === 'turns' ? 'turns' : 'totalTokens'}
                            fill="var(--agy-primary)"
                            name={METRIC_LABELS[metric]}
                            isAnimationActive={false}
                          />
                        )}
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </section>

          {/* Top Quota-Heavy Session Trees Leaderboard */}
          <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
            <h2 className="text-[14px] font-semibold">Top Quota-Heavy Sessions (Tree Rollups)</h2>
            {data.topSessions.length === 0 ? (
              <div className="py-8 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>No sessions in this window.</div>
            ) : (
              <div className="table-wrapper responsive-table">
                <table>
                  <thead>
                    <tr className="text-left text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                      <th className="py-2 px-2">Session Tree</th>
                      <th className="py-2 px-2">Project</th>
                      <th className="py-2 px-2 text-right">Turns</th>
                      <th className="py-2 px-2 text-right">Non-Cached+Out</th>
                      <th className="py-2 px-2 text-right">Output</th>
                      <th className="py-2 px-2 text-right">Compact / 429</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
                    {data.topSessions.map((s) => (
                      <tr key={s.conversationId} className="text-[12.5px]">
                        <td className="py-2 px-2">
                          <Link to={`/sessions/${s.conversationId}`} className="font-medium hover:underline" style={{ color: 'var(--agy-primary)' }}>
                            {s.title}
                          </Link>
                          {s.childCount > 0 && (
                            <span className="ml-1.5 text-[10.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                              +{s.childCount} children
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-2" data-label="Project">{s.projectName}</td>
                        <td className="py-2 px-2 text-right tabular-nums" data-label="Turns">{s.turns}</td>
                        <td className="py-2 px-2 text-right tabular-nums font-medium" data-label="Non-Cached+Out">{formatTokens(s.nonCachedAndOutput)}</td>
                        <td className="py-2 px-2 text-right tabular-nums" data-label="Output">{formatTokens(s.outputTokens)}</td>
                        <td className="py-2 px-2 text-right tabular-nums" data-label="Compact / 429" style={{ color: s.quotaHits > 0 ? 'var(--agy-error)' : 'var(--agy-fg-muted)' }}>
                          {s.compactions} / {s.quotaHits}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
