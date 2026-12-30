import { type AnalyticsWindow, parseTimeRange, type UsageAnalyticsResponse, type UsageBreakdownItem } from '@agy-dashboard/shared';
import { AlertTriangle, BarChart3, Calculator, Clock3, Coins } from 'lucide-react';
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
import { CacheHitPopover } from '../components/CacheHitPopover';
import { CacheTtlTab } from '../components/CacheTtlTab';
import {
  BAR_CHART_CURSOR,
  CHART_TOOLTIP_CONTENT_STYLE,
} from '../components/ChartTooltip';
import { ErrorBanner } from '../components/ErrorBanner';
import { ModelBadge } from '../components/ModelBadge';
import { ModelsPricingTab } from '../components/ModelsPricingTab';
import { QuotaCalculatorTab } from '../components/QuotaCalculatorTab';
import { TimeRangePicker } from '../components/TimeRangePicker';
import { TokenBreakdownTooltip } from '../components/TokenBreakdownTooltip';
import { apiFetchSWR, getCached } from '../lib/api';
import {
  formatLocalBucketLabel,
  formatShortDateTime,
  formatTokens,
  formatUsd,
  hitRateColor,
  hitRateSoftBg,
} from '../lib/format';
import { useModelCatalog } from '../lib/modelCatalog';
import { useDelayedFlag } from '../lib/useDelayedFlag';

interface AnalyticsPageProps {
  streamVersion: number;
}

type AnalyticsSubTab = 'usage' | 'cache_ttl' | 'quota_calc' | 'models';
type MetricKey = 'nonCachedAndOutput' | 'estimatedUsd' | 'outputTokens' | 'totalTokens' | 'turns';

const WINDOW_STORAGE_KEY = 'agy-analytics-window';
const METRIC_STORAGE_KEY = 'agy-analytics-metric';

const VALID_METRICS: MetricKey[] = ['nonCachedAndOutput', 'estimatedUsd', 'outputTokens', 'totalTokens', 'turns'];
const SECONDARY_METRICS: MetricKey[] = ['outputTokens', 'totalTokens', 'turns'];

const METRIC_LABELS: Record<MetricKey, string> = {
  nonCachedAndOutput: 'Non-Cached + Output',
  estimatedUsd: 'Est. USD ($)',
  outputTokens: 'Output Only',
  totalTokens: 'Total Tokens',
  turns: 'Turns',
};

function readInitialWindow(): AnalyticsWindow {
  try {
    const parsed = parseTimeRange(localStorage.getItem(WINDOW_STORAGE_KEY));
    if (parsed) return parsed.range;
  } catch {
    // ignore
  }
  return '24h';
}

function readInitialMetric(): MetricKey {
  try {
    const saved = localStorage.getItem(METRIC_STORAGE_KEY) as MetricKey | null;
    if (saved && VALID_METRICS.includes(saved)) return saved;
  } catch {
    // ignore
  }
  return 'nonCachedAndOutput';
}

function MetricQuickToggle({
  metric,
  onChange,
}: {
  metric: MetricKey;
  onChange: (next: MetricKey) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Quick switch tokens or Est. USD"
      className="inline-flex p-0.5 rounded-md border shrink-0"
      style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
    >
      <button
        type="button"
        aria-pressed={metric === 'nonCachedAndOutput'}
        onClick={() => onChange('nonCachedAndOutput')}
        title="Non-Cached + Output tokens"
        className="px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer"
        style={{
          background: metric === 'nonCachedAndOutput' ? 'var(--agy-primary-soft)' : 'transparent',
          color: metric === 'nonCachedAndOutput' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
        }}
      >
        Tokens
      </button>
      <button
        type="button"
        aria-pressed={metric === 'estimatedUsd'}
        onClick={() => onChange('estimatedUsd')}
        title="API-equivalent price-weighted USD"
        className="px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer"
        style={{
          background: metric === 'estimatedUsd' ? 'var(--agy-primary-soft)' : 'transparent',
          color: metric === 'estimatedUsd' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
        }}
      >
        $
      </button>
    </div>
  );
}

function valueOf(item: UsageBreakdownItem, metric: MetricKey): number {
  return item[metric];
}

// Bug #11 fix: Format turns as integer, USD as currency, tokens via formatTokens
function formatMetric(val: number, metric: MetricKey): string {
  if (metric === 'turns') return Math.round(val).toLocaleString();
  if (metric === 'estimatedUsd') return formatUsd(val);
  return formatTokens(val);
}

const ANALYTICS_SUBTAB_KEY = 'agy-analytics-subtab';
const VALID_ANALYTICS_SUBTABS = new Set<AnalyticsSubTab>(['usage', 'cache_ttl', 'quota_calc', 'models']);

function readInitialSubTab(): AnalyticsSubTab {
  try {
    const saved = localStorage.getItem(ANALYTICS_SUBTAB_KEY) as AnalyticsSubTab | null;
    if (saved && VALID_ANALYTICS_SUBTABS.has(saved)) return saved;
  } catch {
    // ignore
  }
  return 'usage';
}

export function AnalyticsPage({ streamVersion }: AnalyticsPageProps) {
  const { version: catalogVersion } = useModelCatalog();
  const [subTab, setSubTab] = useState<AnalyticsSubTab>(readInitialSubTab);
  const changeSubTab = (next: AnalyticsSubTab) => {
    setSubTab(next);
    try {
      localStorage.setItem(ANALYTICS_SUBTAB_KEY, next);
    } catch {
      // ignore
    }
  };
  const [windowKey, setWindowKey] = useState<AnalyticsWindow>(readInitialWindow);
  const [metric, setMetric] = useState<MetricKey>(readInitialMetric);
  const [hoveredModelKey, setHoveredModelKey] = useState<string | null>(null);
  const [hoveredFamilyKey, setHoveredFamilyKey] = useState<string | null>(null);

  const tzOffsetMin = useMemo(() => new Date().getTimezoneOffset(), []);
  const endpoint = `/api/analytics?window=${encodeURIComponent(windowKey)}&tzOffsetMin=${tzOffsetMin}`;
  const [data, setData] = useState<UsageAnalyticsResponse | null>(() => getCached<UsageAnalyticsResponse>(endpoint));
  const [loading, setLoading] = useState<boolean>(() => !getCached<UsageAnalyticsResponse>(endpoint));
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const showInitialSkeleton = useDelayedFlag(loading && !data, 120);
  const showColdLoading = useDelayedFlag(loading && data !== null, 120);

  useEffect(() => {
    const cached = getCached<UsageAnalyticsResponse>(endpoint);
    if (cached) {
      setData(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    let active = true;
    apiFetchSWR<UsageAnalyticsResponse>(endpoint, streamVersion + catalogVersion)
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(String(err));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [endpoint, streamVersion, catalogVersion, retryCount]);

  const changeWindow = (next: AnalyticsWindow) => {
    setWindowKey(next);
    try {
      localStorage.setItem(WINDOW_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  };

  const changeMetric = (next: MetricKey) => {
    setMetric(next);
    try {
      localStorage.setItem(METRIC_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  };

  const sortedModels = useMemo(() => {
    if (!data) return [];
    return [...data.byModel].sort(
      (a, b) =>
        valueOf(b, metric) - valueOf(a, metric) ||
        b.estimatedUsd - a.estimatedUsd ||
        b.nonCachedAndOutput - a.nonCachedAndOutput,
    );
  }, [data, metric]);

  const sortedProjects = useMemo(() => {
    if (!data) return [];
    return [...data.byProject].sort(
      (a, b) =>
        valueOf(b, metric) - valueOf(a, metric) ||
        b.estimatedUsd - a.estimatedUsd ||
        b.nonCachedAndOutput - a.nonCachedAndOutput,
    );
  }, [data, metric]);

  const modelTotal = useMemo(() => {
    return sortedModels.reduce((acc, m) => acc + valueOf(m, metric), 0);
  }, [sortedModels, metric]);

  const projectTotal = useMemo(() => {
    return sortedProjects.reduce((acc, p) => acc + valueOf(p, metric), 0);
  }, [sortedProjects, metric]);

  const maxProjectVal = useMemo(() => {
    return sortedProjects.reduce((mx, p) => Math.max(mx, valueOf(p, metric)), 0);
  }, [sortedProjects, metric]);

  const parsedWindow = useMemo(
    () => parseTimeRange(windowKey) ?? parseTimeRange('7d')!,
    [windowKey],
  );
  const bucketGranularity: 'subhour' | 'hour' | 'day' =
    parsedWindow.durationMs !== null && parsedWindow.durationMs <= 6 * 3_600_000
      ? 'subhour'
      : parsedWindow.durationMs !== null && parsedWindow.durationMs <= 48 * 3_600_000
        ? 'hour'
        : 'day';
  const bucketIntervalLabel =
    parsedWindow.durationMs !== null && parsedWindow.durationMs <= 1 * 3_600_000
      ? '5m · Local'
      : parsedWindow.durationMs !== null && parsedWindow.durationMs <= 2 * 3_600_000
        ? '10m · Local'
        : parsedWindow.durationMs !== null && parsedWindow.durationMs <= 6 * 3_600_000
          ? '15m · Local'
          : bucketGranularity === 'hour'
            ? 'Hourly · Local'
            : 'Daily · Local';
  const includeDateInLabel =
    parsedWindow.durationMs !== null &&
    parsedWindow.durationMs > 24 * 3_600_000 &&
    bucketGranularity === 'hour';
  const showVelocityBanner =
    parsedWindow.durationMs !== null && parsedWindow.durationMs <= 24 * 3_600_000;

  const chartData = useMemo(() => {
    if (!data) return [];
    return data.timelineBuckets.map((b) => ({
      bucketKey: b.bucketKey,
      label: formatLocalBucketLabel(b.bucketKey, bucketGranularity, includeDateInLabel),
      quotaHits: b.quotaHits,
      totalOutput: b.totalOutput,
      totalTokens: b.totalTokens,
      totalUsd: b.totalUsd,
      turns: b.turns,
      ...(metric === 'estimatedUsd' ? b.byFamilyUsd : b.byFamily),
    }));
  }, [data, bucketGranularity, includeDateInLabel, metric]);

  const quotaMarkerKeys = useMemo(() => {
    return (data?.timelineBuckets ?? [])
      .filter((b) => b.quotaHits > 0)
      .map((b) => b.bucketKey);
  }, [data]);

  const sortedTopSessions = useMemo(() => {
    if (!data) return [];
    return [...data.topSessions].sort((a, b) => {
      const av = a[metric];
      const bv = b[metric];
      return bv - av || b.estimatedUsd - a.estimatedUsd || b.nonCachedAndOutput - a.nonCachedAndOutput;
    });
  }, [data, metric]);

  const originTotal = useMemo(() => {
    if (!data) return 0;
    return data.byOrigin.reduce((acc, o) => acc + valueOf(o, metric), 0);
  }, [data, metric]);

  const cacheHitItems = useMemo(() => {
    return (data?.byModel ?? []).map((m) => ({
      model: m.key,
      label: m.label,
      color: m.color,
      turns: m.turns,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheHitPct: m.cacheHitPct,
    }));
  }, [data]);

  return (
    <div className="p-4 md:p-6 2xl:px-8 agy-page-shell space-y-5">
      {/* Header + Window/Metric Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight">Subscription Usage Analytics</h1>
          <p className="text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
            Track quota burn, cache retention TTL, API-equivalent USD, and model pricing.
          </p>
        </div>

        {(subTab === 'usage' || subTab === 'cache_ttl') && (
          <div className="flex items-center gap-2 flex-wrap">
            <TimeRangePicker value={windowKey} onChange={changeWindow} ariaLabel="Analytics time window" />

            {subTab === 'usage' && (
              <div className="flex items-center gap-1.5">
                <div
                  role="group"
                  aria-label="Chart metric"
                  className="inline-flex p-0.5 rounded-lg border"
                  style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
                >
                  <button
                    type="button"
                    aria-pressed={metric === 'nonCachedAndOutput'}
                    onClick={() => changeMetric('nonCachedAndOutput')}
                    title="Non-Cached + Output tokens"
                    className="px-2.5 py-1 rounded-md text-[12px] font-medium cursor-pointer whitespace-nowrap"
                    style={{
                      background: metric === 'nonCachedAndOutput' ? 'var(--agy-primary-soft)' : 'transparent',
                      color: metric === 'nonCachedAndOutput' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                    }}
                  >
                    Tokens
                  </button>
                  <button
                    type="button"
                    aria-pressed={metric === 'estimatedUsd'}
                    onClick={() => changeMetric('estimatedUsd')}
                    title="API-equivalent price-weighted USD (better proxy for quota weight)"
                    className="px-2.5 py-1 rounded-md text-[12px] font-medium cursor-pointer whitespace-nowrap"
                    style={{
                      background: metric === 'estimatedUsd' ? 'var(--agy-primary-soft)' : 'transparent',
                      color: metric === 'estimatedUsd' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                    }}
                  >
                    Est. USD
                  </button>
                </div>

                <select
                  aria-label="Additional metrics"
                  value={SECONDARY_METRICS.includes(metric) ? metric : ''}
                  onChange={(e) => {
                    if (e.target.value) changeMetric(e.target.value as MetricKey);
                  }}
                  className="px-2 py-1 rounded-lg border text-[12px]"
                  style={{
                    background: 'var(--agy-card)',
                    borderColor: SECONDARY_METRICS.includes(metric) ? 'var(--agy-primary)' : 'var(--agy-border)',
                    color: SECONDARY_METRICS.includes(metric) ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                  }}
                >
                  <option value="">More</option>
                  {SECONDARY_METRICS.map((k) => (
                    <option key={k} value={k}>{METRIC_LABELS[k]}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Accessible Sub-Tabs (FR #11: keeps Shell 5-item nav bar intact) */}
      <div role="tablist" aria-label="Analytics sections" className="border-b pb-0.5" style={{ borderColor: 'var(--agy-border)' }}>
        {([
          ['usage', 'Usage', BarChart3],
          ['cache_ttl', 'Cache TTL', Clock3],
          ['quota_calc', 'Quota Calculator', Calculator],
          ['models', 'Models & Pricing', Coins],
        ] as const).map(([key, label, Icon]) => {
          const active = subTab === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => changeSubTab(key)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-t-lg text-[12.5px] font-medium whitespace-nowrap cursor-pointer"
              style={{
                color: active ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
              }}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {subTab === 'quota_calc' && <QuotaCalculatorTab />}
      {subTab === 'models' && <ModelsPricingTab />}

      {(subTab === 'usage' || subTab === 'cache_ttl') && error && !data && (
        <ErrorBanner
          message={`Failed to load analytics: ${error}`}
          onRetry={() => {
            setError(null);
            setLoading(true);
            setRetryCount((c) => c + 1);
          }}
        />
      )}

      {(subTab === 'usage' || subTab === 'cache_ttl') && !error && !data && (
        <div className="min-h-[256px]">
          {showInitialSkeleton && (
            <div className="h-64 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
          )}
        </div>
      )}

      {(subTab === 'usage' || subTab === 'cache_ttl') && data && (
        <div className="relative">
          {showColdLoading && (
            <div className="cold-loading-bar-overlay" role="status" aria-label="Loading analytics">
              <div className="cold-loading-bar" />
            </div>
          )}
          <div className={`space-y-5 ${showColdLoading ? 'is-revalidating' : ''}`}>
            {subTab === 'cache_ttl' && <CacheTtlTab insights={data.cacheTtl} />}

            {subTab === 'usage' && (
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
              <div className="flex items-baseline gap-2 flex-wrap mt-0.5">
                <TokenBreakdownTooltip
                  inputTokens={data.kpis.inputTokens}
                  cacheReadTokens={data.kpis.cacheReadTokens}
                  outputTokens={data.kpis.outputTokens}
                  nonCachedAndOutput={data.kpis.nonCachedAndOutput}
                  totalTokens={data.kpis.totalTokens}
                  turns={data.kpis.turns}
                  estimatedUsd={data.kpis.estimatedUsd}
                  usdByPool={data.kpis.usdByPool}
                >
                  <span className="text-[24px] font-semibold tabular-nums">{formatTokens(data.kpis.nonCachedAndOutput)}</span>
                  <span className="text-[12px] font-medium tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
                    {formatUsd(data.kpis.estimatedUsd)}
                  </span>
                </TokenBreakdownTooltip>
              </div>
              <div className="text-[11px] tabular-nums mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                Gemini {formatUsd(data.kpis.usdByPool.gemini)} · 3P {formatUsd(data.kpis.usdByPool['3p'])}
              </div>
            </div>

            {/* FR #5: Interactive KV Cache Hit Rate KPI card popover */}
            <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>KV Cache Hit Rate</div>
              <div className="mt-0.5">
                <CacheHitPopover
                  items={cacheHitItems}
                  title="Cache Hit · Window"
                  summary={{
                    cacheHitPct: data.kpis.cacheHitPct,
                    turns: data.kpis.turns,
                    inputTokens: data.kpis.inputTokens,
                    cacheReadTokens: data.kpis.cacheReadTokens,
                  }}
                >
                  <span className="text-[24px] font-semibold tabular-nums" style={{ color: hitRateColor(data.kpis.cacheHitPct) }}>
                    {data.kpis.cacheHitPct.toFixed(1)}%
                  </span>
                </CacheHitPopover>
              </div>
              <div className="text-[11px] tabular-nums mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                {formatTokens(data.kpis.cacheReadTokens)} cached · tap/hover for models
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
                CHECKPOINT &amp; quota hits
              </div>
            </div>
          </div>

          {/* 15m Burn Velocity & Window Baseline Pace Banner */}
          {showVelocityBanner && data.velocity && (
            <div className="px-4 py-2.5 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-[12px]" style={{ background: 'var(--agy-card)' }}>
              <span
                className="tabular-nums"
                style={{ color: 'var(--agy-fg-2)' }}
                title={`15m rolling pace: ${formatTokens(data.velocity.burnVelocity15mPerMin)} non-cached+out/min · ${formatTokens(data.velocity.burnVelocity15mOutputPerMin)} output/min · Est. ${formatUsd(data.velocity.burnVelocity15mUsdPerHr)}/hr`}
              >
                <strong>15m burn velocity:</strong> {formatTokens(data.velocity.burnVelocity15mPerMin)}/min · {formatTokens(data.velocity.burnVelocity15mOutputPerMin)}/min output ({formatUsd(data.velocity.burnVelocity15mUsdPerHr)}/hr)
              </span>
              {(() => {
                const winMins = parsedWindow.durationMs ? Math.max(1, parsedWindow.durationMs / 60_000) : null;
                if (!winMins || data.kpis.turns === 0) {
                  return <span style={{ color: 'var(--agy-fg-faint)' }}>No turns in {parsedWindow.label} window</span>;
                }
                const avgNonCachedPerMin = Math.round(data.kpis.nonCachedAndOutput / winMins);
                const avgOutputPerMin = Math.round(data.kpis.outputTokens / winMins);
                const avgPerTurn = Math.round(data.kpis.nonCachedAndOutput / data.kpis.turns);
                return (
                  <span
                    className="tabular-nums"
                    style={{ color: 'var(--agy-fg-muted)' }}
                    title={`Average across ${parsedWindow.label}: ${formatTokens(avgNonCachedPerMin)} non-cached+out/min · ${formatTokens(avgOutputPerMin)} output/min · ${formatTokens(avgPerTurn)} non-cached+out/turn`}
                  >
                    <strong>{parsedWindow.label} avg:</strong> {formatTokens(avgNonCachedPerMin)}/min · {formatTokens(avgOutputPerMin)}/min output · {formatTokens(avgPerTurn)}/turn
                  </span>
                );
              })()}
            </div>
          )}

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
                      title={`${o.label}: ${formatMetric(valueOf(o, metric), metric)} (${pct.toFixed(1)}%)`}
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
                        {formatMetric(valueOf(o, metric), metric)} ({pct.toFixed(1)}%)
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
              <h2 className="text-[14px] font-semibold">By Model &amp; Effort Tier</h2>
              {sortedModels.length === 0 ? (
                <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>No usage in this window.</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-center">
                  <div className="h-52 sm:col-span-5">
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={sortedModels.map((m) => ({ ...m, val: valueOf(m, metric) }))}
                          dataKey="val"
                          nameKey="label"
                          innerRadius={48}
                          outerRadius={76}
                          paddingAngle={2}
                          isAnimationActive={false}
                          onMouseEnter={(_entry, idx) => setHoveredModelKey(sortedModels[idx]?.key ?? null)}
                          onMouseLeave={() => setHoveredModelKey(null)}
                        >
                          {sortedModels.map((m) => (
                            <Cell
                              key={m.key}
                              fill={m.color}
                              fillOpacity={hoveredModelKey && hoveredModelKey !== m.key ? 0.35 : 1}
                              stroke="var(--agy-card)"
                              strokeWidth={hoveredModelKey === m.key ? 3 : 2}
                            />
                          ))}
                        </Pie>
                        <Tooltip
                          content={({ active, payload }) => {
                            if (!active || !payload?.length) return null;
                            const entry = payload[0]?.payload as (UsageBreakdownItem & { val: number }) | undefined;
                            if (!entry) return null;
                            const share = modelTotal > 0 ? (entry.val / modelTotal) * 100 : 0;
                            const poolLabel = entry.quotaPool === '3p' ? '3P pool' : 'Gemini pool';
                            return (
                              <div style={{ ...CHART_TOOLTIP_CONTENT_STYLE, padding: '8px 10px', maxWidth: 260 }}>
                                <div className="flex items-center gap-2 font-semibold mb-1" style={{ color: 'var(--agy-fg)' }}>
                                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: entry.color }} />
                                  <span className="truncate">{entry.label}</span>
                                </div>
                                <div className="text-[11.5px] tabular-nums space-y-0.5" style={{ color: 'var(--agy-fg-2)' }}>
                                  <div>
                                    {METRIC_LABELS[metric]}:{' '}
                                    <strong style={{ color: 'var(--agy-fg)' }}>{formatMetric(entry.val, metric)}</strong>{' '}
                                    <span style={{ color: 'var(--agy-fg-muted)' }}>({share.toFixed(1)}%)</span>
                                  </div>
                                  <div style={{ color: 'var(--agy-fg-muted)' }}>
                                    {metric === 'estimatedUsd'
                                      ? `Non-Cached + Out: ${formatTokens(entry.nonCachedAndOutput)}`
                                      : `Est. USD: ${formatUsd(entry.estimatedUsd)}`}
                                    {' · '}
                                    {poolLabel}
                                  </div>
                                  <div style={{ color: 'var(--agy-fg-muted)' }}>
                                    {entry.turns.toLocaleString()} turns ·{' '}
                                    <span style={{ color: hitRateColor(entry.cacheHitPct) }}>
                                      {entry.cacheHitPct.toFixed(1)}% hit
                                    </span>
                                  </div>
                                </div>
                              </div>
                            );
                          }}
                        />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                  <div className="sm:col-span-7 space-y-1.5 max-h-60 overflow-y-auto pr-1">
                    {sortedModels.map((m) => {
                      const val = valueOf(m, metric);
                      const pct = modelTotal > 0 ? (val / modelTotal) * 100 : 0;
                      const isHovered = hoveredModelKey === m.key;
                      const dimmed = hoveredModelKey !== null && !isHovered;
                      return (
                        <div
                          key={m.key}
                          onMouseEnter={() => setHoveredModelKey(m.key)}
                          onMouseLeave={() => setHoveredModelKey(null)}
                          className="space-y-0.5 text-[11.5px] px-2 py-1 rounded-md border-l-2 transition-colors"
                          style={{
                            background: isHovered ? 'var(--agy-hover)' : 'transparent',
                            borderLeftColor: isHovered ? m.color : 'transparent',
                            opacity: dimmed ? 0.45 : 1,
                          }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <ModelBadge model={m.key} />
                            <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] font-semibold"
                                style={{ background: hitRateSoftBg(m.cacheHitPct), color: hitRateColor(m.cacheHitPct) }}
                                title="Per-model KV cache hit rate (excl. compactions)"
                              >
                                {m.cacheHitPct.toFixed(0)}% hit
                              </span>
                              <span style={{ color: 'var(--agy-fg-2)' }}>
                                {formatMetric(val, metric)}{' '}
                                <span style={{ color: 'var(--agy-fg-faint)' }}>({pct.toFixed(0)}%)</span>
                              </span>
                            </div>
                          </div>
                          <div className="h-1 rounded-full overflow-hidden" style={{ background: 'var(--agy-elevated)' }}>
                            <div className="h-full" style={{ width: `${m.cacheHitPct}%`, background: hitRateColor(m.cacheHitPct), opacity: 0.7 }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>

            <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[14px] font-semibold">By Project</h2>
                <MetricQuickToggle metric={metric} onChange={changeMetric} />
              </div>
              {sortedProjects.length === 0 ? (
                <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>No project usage in this window.</div>
              ) : (
                <div className="space-y-2.5">
                  {sortedProjects.map((p) => {
                    const v = valueOf(p, metric);
                    const pct = projectTotal > 0 ? (v / projectTotal) * 100 : 0;
                    const widthPct = maxProjectVal > 0 ? (v / maxProjectVal) * 100 : 0;
                    const companion =
                      metric === 'estimatedUsd'
                        ? `${formatTokens(p.nonCachedAndOutput)} tok`
                        : formatUsd(p.estimatedUsd);
                    return (
                      <div
                        key={p.key}
                        className="space-y-1"
                        title={`Gemini ${formatUsd(p.estimatedUsdGemini)} · 3P ${formatUsd(p.estimatedUsd3p)} · ${p.cacheHitPct.toFixed(1)}% cache hit`}
                      >
                        <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                          <span className="font-medium truncate">{p.label}</span>
                          <span className="tabular-nums shrink-0 text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                            <strong className="font-medium" style={{ color: 'var(--agy-fg)' }}>
                              {formatMetric(v, metric)}
                            </strong>{' '}
                            <span style={{ color: 'var(--agy-fg-faint)' }}>({pct.toFixed(0)}%)</span>
                            {' · '}
                            {companion}
                            {' · '}
                            {p.turns.toLocaleString()}t
                          </span>
                        </div>
                        <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--agy-elevated)' }}>
                          <div className="h-full rounded-full" style={{ width: `${widthPct}%`, background: p.color }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          {/* Burn Timeline (Bug #7 tooltip + cursor, Bug #10 local timezone) */}
          <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-3 flex-wrap">
                <h2 className="text-[14px] font-semibold">
                  Burn Over Time ({bucketIntervalLabel})
                </h2>
                <MetricQuickToggle metric={metric} onChange={changeMetric} />
              </div>
              {quotaMarkerKeys.length > 0 && (
                <span className="inline-flex items-center gap-1 text-[11.5px]" style={{ color: 'var(--agy-error)' }}>
                  <AlertTriangle className="w-3.5 h-3.5" /> Red lines mark 429 / quota hits
                </span>
              )}
            </div>
            {(metric === 'nonCachedAndOutput' || metric === 'estimatedUsd') && data.families.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                {data.families.map((fam) => {
                  const active = hoveredFamilyKey === fam.key;
                  const dimmed = hoveredFamilyKey !== null && !active;
                  return (
                    <button
                      key={fam.key}
                      type="button"
                      onMouseEnter={() => setHoveredFamilyKey(fam.key)}
                      onMouseLeave={() => setHoveredFamilyKey(null)}
                      onFocus={() => setHoveredFamilyKey(fam.key)}
                      onBlur={() => setHoveredFamilyKey(null)}
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border cursor-default transition-opacity"
                      style={{
                        background: active ? `color-mix(in srgb, ${fam.color} 16%, transparent)` : 'var(--agy-bg)',
                        borderColor: active ? fam.color : 'var(--agy-border)',
                        color: 'var(--agy-fg-2)',
                        opacity: dimmed ? 0.45 : 1,
                      }}
                    >
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: fam.color }} />
                      <span>{fam.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {chartData.length === 0 ? (
              <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>No timeline buckets in this window.</div>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartData} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="var(--agy-border)" strokeDasharray="3 3" vertical={false} />
                    <XAxis
                      dataKey="bucketKey"
                      tickFormatter={(k) => formatLocalBucketLabel(String(k), bucketGranularity, includeDateInLabel)}
                      tick={{ fill: 'var(--agy-fg-faint)', fontSize: 11 }}
                      tickLine={false}
                    />
                    <YAxis
                      tickFormatter={(v) => formatMetric(v, metric)}
                      tick={{ fill: 'var(--agy-fg-faint)', fontSize: 11 }}
                      tickLine={false}
                      width={58}
                    />
                    <Tooltip
                      cursor={BAR_CHART_CURSOR}
                      content={({ active, payload, label }) => {
                        if (!active || !payload?.length) return null;
                        const row = payload[0]?.payload as { quotaHits?: number } | undefined;
                        const nonZero = payload
                          .filter((p) => Number(p.value ?? 0) > 0)
                          .sort((a, b) => Number(b.value ?? 0) - Number(a.value ?? 0));
                        const total = nonZero.reduce((acc, p) => acc + Number(p.value ?? 0), 0);
                        return (
                          <div style={{ ...CHART_TOOLTIP_CONTENT_STYLE, padding: '8px 10px', minWidth: 190, maxWidth: 280 }}>
                            <div className="flex items-center justify-between gap-3 mb-1.5 pb-1 border-b" style={{ borderColor: 'var(--agy-border)' }}>
                              <span className="font-semibold" style={{ color: 'var(--agy-fg)' }}>
                                {formatLocalBucketLabel(String(label), bucketGranularity, includeDateInLabel)}
                              </span>
                              {row?.quotaHits ? (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-medium" style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}>
                                  {row.quotaHits}× 429
                                </span>
                              ) : null}
                            </div>
                            {nonZero.length === 0 ? (
                              <div className="text-[11.5px]" style={{ color: 'var(--agy-fg-faint)' }}>No activity</div>
                            ) : (
                              <div className="space-y-1 text-[11.5px] tabular-nums">
                                {nonZero.map((p) => (
                                  <div key={String(p.dataKey)} className="flex items-center justify-between gap-3">
                                    <span className="inline-flex items-center gap-1.5 min-w-0">
                                      <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: p.color || 'var(--agy-primary)' }} />
                                      <span className="truncate" style={{ color: 'var(--agy-fg-2)' }}>{p.name}</span>
                                    </span>
                                    <strong style={{ color: 'var(--agy-fg)' }}>{formatMetric(Number(p.value ?? 0), metric)}</strong>
                                  </div>
                                ))}
                                {nonZero.length > 1 && (
                                  <div className="flex items-center justify-between gap-3 pt-1 mt-1 border-t" style={{ borderColor: 'var(--agy-border)' }}>
                                    <span style={{ color: 'var(--agy-fg-muted)' }}>Total</span>
                                    <strong style={{ color: 'var(--agy-fg)' }}>{formatMetric(total, metric)}</strong>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      }}
                    />
                    {quotaMarkerKeys.map((bk) => (
                      <ReferenceLine key={bk} x={bk} stroke="var(--agy-error)" strokeWidth={2} strokeDasharray="3 3" />
                    ))}
                    {metric === 'nonCachedAndOutput' || metric === 'estimatedUsd'
                      ? data.families.map((fam) => (
                          <Bar
                            key={fam.key}
                            dataKey={fam.key}
                            stackId="a"
                            fill={fam.color}
                            fillOpacity={hoveredFamilyKey && hoveredFamilyKey !== fam.key ? 0.25 : 1}
                            name={fam.label}
                            isAnimationActive={false}
                          />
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

          {/* Enhanced 429 / Quota Event Log */}
          {data.quotaHitEvents.length > 0 && (
            <section className="p-4 rounded-xl border space-y-2" style={{ background: 'var(--agy-error-soft)', borderColor: 'var(--agy-error)' }}>
              <div className="flex items-center justify-between flex-wrap gap-2">
                <h2 className="text-[13.5px] font-semibold flex items-center gap-1.5" style={{ color: 'var(--agy-error)' }}>
                  <AlertTriangle className="w-4 h-4" /> Quota / 429 Events ({data.quotaHitEvents.length})
                </h2>
                <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--agy-fg-2)' }}>
                  Window burn: {formatTokens(data.kpis.nonCachedAndOutput)} · {formatUsd(data.kpis.estimatedUsd)}
                </span>
              </div>
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {data.quotaHitEvents.slice(0, 20).map((q, i) => {
                  const cooldownMatch = /retry.{0,20}?(\d+\s*(?:s|sec|seconds|m|min|minutes))/i.exec(q.snippet);
                  return (
                    <div key={`${q.conversationId}-${q.stepIndex}-${i}`} className="text-[11.5px] font-mono flex items-start justify-between gap-2">
                      <span className="min-w-0 break-words">
                        {q.conversationId !== 'cli-log' ? (
                          <Link to={`/sessions/${q.conversationId}?tab=timeline&step=${q.stepIndex}`} className="underline mr-1.5" style={{ color: 'var(--agy-fg)' }}>
                            {q.conversationTitle} #{q.stepIndex}
                          </Link>
                        ) : (
                          <strong className="mr-1.5">[cli.log]</strong>
                        )}
                        {q.snippet}
                        {cooldownMatch?.[1] && (
                          <span className="ml-1.5 px-1 py-0.5 rounded text-[10px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-warning)' }}>
                            cooldown {cooldownMatch[1]}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
                        {formatShortDateTime(q.timestamp)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Top Quota-Heavy Session Trees Leaderboard (price-weighted USD + pools) */}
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
                      <th className="py-2 px-2 text-right">Est. USD</th>
                      <th className="py-2 px-2 text-right">Hit %</th>
                      <th className="py-2 px-2 text-right">Compact / 429</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
                    {sortedTopSessions.map((s) => (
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
                        <td className="py-2 px-2 text-right tabular-nums" data-label="Turns">{s.turns.toLocaleString()}</td>
                        <td
                          className={`py-2 px-2 text-right tabular-nums ${metric === 'nonCachedAndOutput' ? 'font-semibold' : ''}`}
                          style={{ color: metric === 'nonCachedAndOutput' ? 'var(--agy-fg)' : 'var(--agy-fg-2)' }}
                          data-label="Non-Cached+Out"
                        >
                          {formatTokens(s.nonCachedAndOutput)}
                        </td>
                        <td
                          className={`py-2 px-2 text-right tabular-nums ${metric === 'estimatedUsd' ? 'font-semibold' : ''}`}
                          style={{ color: metric === 'estimatedUsd' ? 'var(--agy-fg)' : 'var(--agy-fg-2)' }}
                          data-label="Est. USD"
                          title={`Gemini ${formatUsd(s.estimatedUsdGemini)} · 3P ${formatUsd(s.estimatedUsd3p)}`}
                        >
                          {formatUsd(s.estimatedUsd)}
                        </td>
                        <td className="py-2 px-2 text-right tabular-nums" data-label="Hit %">
                          <span style={{ color: hitRateColor(s.cacheHitPct) }}>{s.cacheHitPct.toFixed(0)}%</span>
                        </td>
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
        </div>
      )}
    </div>
  );
}
