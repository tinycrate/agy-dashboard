import { parseTimeRange, type PulseRange, type PulseResponse } from '@agy-dashboard/shared';
import {
  AlertTriangle,
  ArrowRight,
  Cpu,
  Network,
  Radio,
  Sparkles,
  Wifi,
  Zap,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ContextGauge } from '../components/ContextGauge';
import { ErrorBanner } from '../components/ErrorBanner';
import { ModelBadge } from '../components/ModelBadge';
import { StatusDot } from '../components/StatusDot';
import { TimeRangePicker } from '../components/TimeRangePicker';
import { TokenBreakdownTooltip } from '../components/TokenBreakdownTooltip';
import { apiFetchSWR, getCached } from '../lib/api';
import { formatRelativeTime, formatReuseMultiplier, formatTokens, formatUptime, formatUsd, hitRateColor } from '../lib/format';
import { useDelayedFlag } from '../lib/useDelayedFlag';

interface PulsePageProps {
  streamVersion: number;
}

const RANGE_STORAGE_KEY = 'agy-pulse-range';

function readInitialRange(param: string | null): PulseRange {
  const fromParam = parseTimeRange(param);
  if (fromParam) return fromParam.range;
  try {
    const fromSaved = parseTimeRange(localStorage.getItem(RANGE_STORAGE_KEY));
    if (fromSaved) return fromSaved.range;
  } catch {
    // ignore
  }
  return '7d';
}

export function PulsePage({ streamVersion }: PulsePageProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [range, setRange] = useState<PulseRange>(() => readInitialRange(searchParams.get('range')));
  const endpoint = `/api/pulse?range=${encodeURIComponent(range)}`;
  const [data, setData] = useState<PulseResponse | null>(() => getCached<PulseResponse>(endpoint));
  const [loading, setLoading] = useState<boolean>(() => !getCached<PulseResponse>(endpoint));
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const showInitialSkeleton = useDelayedFlag(loading && !data, 120);
  const showColdLoading = useDelayedFlag(loading && data !== null, 120);

  useEffect(() => {
    const parsedParam = parseTimeRange(searchParams.get('range'));
    if (parsedParam && parsedParam.range !== range) {
      setRange(parsedParam.range);
    }
  }, [searchParams, range]);

  useEffect(() => {
    const cached = getCached<PulseResponse>(endpoint);
    if (cached) {
      setData(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    let active = true;
    apiFetchSWR<PulseResponse>(endpoint, streamVersion)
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
  }, [endpoint, streamVersion, retryCount]);

  const changeRange = (next: PulseRange) => {
    setRange(next);
    try {
      localStorage.setItem(RANGE_STORAGE_KEY, next);
    } catch {
      // ignore
    }
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('range', next);
    setSearchParams(nextParams, { replace: true });
  };

  if (error && !data) {
    return (
      <div className="p-4 md:p-6 2xl:px-8 agy-page-shell">
        <ErrorBanner
          message={`Failed to load pulse telemetry: ${error}`}
          onRetry={() => {
            setError(null);
            setLoading(true);
            setRetryCount((c) => c + 1);
          }}
        />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="p-4 md:p-6 2xl:px-8 agy-page-shell space-y-4 min-h-[360px]">
        {showInitialSkeleton && (
          <>
            <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="h-56 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
              <div className="h-56 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
            </div>
          </>
        )}
      </div>
    );
  }

  const transportColor =
    data.transport === 'webrtc'
      ? 'var(--agy-success)'
      : data.transport === 'webchannel'
        ? 'var(--agy-warning)'
        : 'var(--agy-fg-muted)';

  const transportLabel =
    data.transport === 'webrtc'
      ? 'WebRTC'
      : data.transport === 'webchannel'
        ? 'WebChannel'
        : data.transport === 'idle'
          ? 'Idle'
          : 'Transport —';

  const rangeLabel = range === 'all' ? 'All-Time' : range.toUpperCase();
  const wr = data.windowRange;
  const hasCachePrompt = wr.turns > 0 && wr.inputTokens + wr.cacheReadTokens > 0;
  const cacheMultiplier = hasCachePrompt ? formatReuseMultiplier(wr.inputTokens, wr.cacheReadTokens) : null;

  return (
    <div className="relative">
      {showColdLoading && (
        <div className="cold-loading-bar-overlay" role="status" aria-label="Loading pulse telemetry">
          <div className="cold-loading-bar" />
        </div>
      )}
      <div className={`p-4 md:p-6 2xl:px-8 agy-page-shell space-y-5 ${showColdLoading ? 'is-revalidating' : ''}`}>
      {/* Header + Page-wide Date Range Selector */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight">Pulse</h1>
          <p className="text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
            {data.daemon.hostname ? `${data.daemon.hostname} · ` : ''}
            {data.daemon.version ? `agy v${data.daemon.version} · ` : ''}
            Read-only telemetry companion
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <TimeRangePicker value={range} onChange={changeRange} ariaLabel="Pulse date range" />

          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-medium border"
            style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
          >
            <StatusDot status={data.daemon.online ? 'live' : 'error'} />
            {data.daemon.online ? `Daemon up ${formatUptime(data.daemon.uptimeSec)}` : 'Daemon offline'}
          </span>
          <span
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-medium border"
            style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: transportColor }}
          >
            {data.transport === 'webrtc' ? <Wifi className="w-3.5 h-3.5" /> : <Radio className="w-3.5 h-3.5" />}
            {transportLabel}
            {data.activeMeshSessions > 0 ? ` · ${data.activeMeshSessions}` : ''}
          </span>
        </div>
      </div>

      {/* Attention Strip */}
      {data.alerts.length > 0 && (
        <div className="space-y-2">
          {data.alerts.map((al) => {
            const bg =
              al.severity === 'high'
                ? 'var(--agy-error-soft)'
                : al.severity === 'med'
                  ? 'var(--agy-warning-soft)'
                  : 'var(--agy-elevated)';
            const fg =
              al.severity === 'high'
                ? 'var(--agy-error)'
                : al.severity === 'med'
                  ? 'var(--agy-warning)'
                  : 'var(--agy-fg-2)';
            return (
              <Link
                key={al.id}
                to={al.href}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border transition-opacity hover:opacity-90"
                style={{ background: bg, borderColor: 'var(--agy-border)' }}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: fg }} />
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium truncate" style={{ color: fg }}>{al.title}</div>
                    <div className="text-[11.5px] truncate" style={{ color: 'var(--agy-fg-muted)' }}>{al.detail}</div>
                  </div>
                </div>
                <ArrowRight className="w-4 h-4 shrink-0" style={{ color: fg }} />
              </Link>
            );
          })}
        </div>
      )}

      {/* Golden Signal KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="p-3.5 rounded-xl border cq-card flex flex-col" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>Running Now</span>
            <Cpu className="w-3.5 h-3.5" />
          </div>
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="text-[24px] font-semibold tabular-nums leading-tight">{data.counts.runningConversations}</span>
            {data.counts.runningConversations > 0 &&
              (data.velocity5h.burnVelocity15mPerMin > 0 || data.velocity5h.burnVelocity15mOutputPerMin > 0) && (
                <span
                  className="text-[11px] font-semibold px-1.5 py-0.5 rounded tabular-nums"
                  style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-2)' }}
                  title={`15m rolling pace: ${formatTokens(data.velocity5h.burnVelocity15mPerMin)} non-cached+out/min · ${formatTokens(data.velocity5h.burnVelocity15mOutputPerMin)} output/min · Est. ${formatUsd(data.velocity5h.burnVelocity15mUsdPerHr)}/hr`}
                >
                  {formatTokens(data.velocity5h.burnVelocity15mPerMin)}/m · {formatTokens(data.velocity5h.burnVelocity15mOutputPerMin)}/m output
                </span>
              )}
          </div>
          <div className="text-[11.5px] mt-1 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {data.counts.mainConversations} chats · {data.counts.subagents} subagents ({rangeLabel})
          </div>
        </div>

        <div className="p-3.5 rounded-xl border cq-card flex flex-col" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>Cache Savings ({rangeLabel})</span>
            <Sparkles className="w-3.5 h-3.5" />
          </div>
          <div className="flex items-baseline gap-2 flex-wrap">
            {hasCachePrompt ? (
              <TokenBreakdownTooltip
                inputTokens={wr.inputTokens}
                cacheReadTokens={wr.cacheReadTokens}
                outputTokens={wr.outputTokens}
                nonCachedAndOutput={wr.nonCachedAndOutput}
                totalTokens={wr.totalTokens}
                turns={wr.turns}
                estimatedUsd={wr.estimatedUsd}
                usdByPool={wr.usdByPool}
              >
                <span
                  className="text-[24px] font-semibold tabular-nums leading-tight"
                  style={{ color: hitRateColor(wr.cacheHitPct) }}
                >
                  {wr.cacheHitPct.toFixed(1)}%
                </span>
                {cacheMultiplier && (
                  <span
                    className="text-[11px] font-semibold px-1.5 py-0.5 rounded tabular-nums"
                    style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-2)' }}
                  >
                    {cacheMultiplier}
                  </span>
                )}
              </TokenBreakdownTooltip>
            ) : (
              <span className="text-[24px] font-semibold tabular-nums leading-tight" style={{ color: 'var(--agy-fg-faint)' }}>
                —
              </span>
            )}
          </div>
          <div className="text-[11.5px] mt-1 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {hasCachePrompt
              ? `${formatTokens(wr.cacheReadTokens)} cached of ${formatTokens(wr.totalTokens)} total`
              : 'No model turns in range'}
          </div>
        </div>

        <div className="p-3.5 rounded-xl border cq-card flex flex-col" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>{rangeLabel} Non-Cached + Out</span>
            <Zap className="w-3.5 h-3.5" />
          </div>
          <div className="flex items-baseline gap-2 flex-wrap">
            <TokenBreakdownTooltip
              inputTokens={wr.inputTokens}
              cacheReadTokens={wr.cacheReadTokens}
              outputTokens={wr.outputTokens}
              nonCachedAndOutput={wr.nonCachedAndOutput}
              totalTokens={wr.totalTokens}
              turns={wr.turns}
              estimatedUsd={wr.estimatedUsd}
              usdByPool={wr.usdByPool}
              align="right"
            >
              <span className="text-[24px] font-semibold tabular-nums leading-tight">
                {formatTokens(wr.nonCachedAndOutput)}
              </span>
              {wr.totalTokens > 0 && (
                <span className="text-[13px] font-medium tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                  / {formatTokens(wr.totalTokens)}
                </span>
              )}
            </TokenBreakdownTooltip>
          </div>
          <div className="text-[11.5px] mt-1 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {wr.turns.toLocaleString()}t · {wr.compactions} compact · {wr.quotaHits} 429s
          </div>
        </div>

        <div className="p-3.5 rounded-xl border cq-card flex flex-col" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>Swarms ({rangeLabel})</span>
            <Network className="w-3.5 h-3.5" />
          </div>
          <div className="text-[24px] font-semibold tabular-nums leading-tight">{data.counts.swarms}</div>
          <div className="text-[11.5px] mt-1 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {data.counts.activeSwarms} with active/waiting workers
          </div>
        </div>
      </div>

      {/* Active Sessions */}
      {data.activeSessions.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold">Active Sessions</h2>
            <Link to="/sessions" className="text-[12px]" style={{ color: 'var(--agy-primary)' }}>
              View all →
            </Link>
          </div>
          <div className="agy-grid-cards-wide">
            {data.activeSessions.map((c) => (
              <Link
                key={c.id}
                to={`/sessions/${c.id}`}
                className="p-3.5 rounded-xl border transition-colors hover:opacity-95 space-y-2.5"
                style={{ background: 'var(--agy-card)' }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <StatusDot status={c.stalled ? 'stuck' : 'running'} />
                      <span className="font-medium text-[13.5px] truncate">{c.title}</span>
                      {c.isMultiModel && (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                          style={{ background: 'var(--agy-info-soft)', color: 'var(--agy-info)' }}
                        >
                          {c.modelsUsed.some((m) => /orchestrator|worker/i.test(m)) ? 'Orchestrator' : 'Multi-model'}
                        </span>
                      )}
                      {c.stalled && (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                          style={{ background: 'var(--agy-warning-soft)', color: 'var(--agy-warning)' }}
                        >
                          Stalled {Math.max(1, Math.round((c.stalledForSec ?? 0) / 60))}m
                        </span>
                      )}
                    </div>
                    <div className="text-[11.5px] mt-0.5 truncate" style={{ color: 'var(--agy-fg-muted)' }}>
                      {c.projectName} · {c.stepCount} steps
                      {c.childIds.length > 0 ? ` · ${c.childIds.length} subagents` : ''}
                    </div>
                  </div>
                  <ModelBadge model={c.latestModel} />
                </div>
                <ContextGauge metrics={c.contextMetrics} compact showCompactionBadge />
                {c.latestActivity && (
                  <div className="text-[11.5px] truncate font-mono" style={{ color: 'var(--agy-fg-muted)' }}>
                    {c.latestActivity}
                  </div>
                )}
              </Link>
            ))}
          </div>
        </section>
      )}

      {/* Hot Context Windows & Swarms */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <section className="lg:col-span-2 space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold">Largest Context Windows</h2>
            <Link to="/sessions" className="text-[12px]" style={{ color: 'var(--agy-primary)' }}>
              All sessions →
            </Link>
          </div>
          <div className="rounded-xl border divide-y" style={{ background: 'var(--agy-card)' }}>
            {data.hotSessions.length === 0 && (
              <div className="p-6 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
                No active context windows in the {rangeLabel} range.
              </div>
            )}
            {data.hotSessions.map((c) => {
              const runningSubCount =
                c.status !== 'RUNNING' && !c.killed
                  ? data.activeSessions.filter(
                      (a) =>
                        a.id !== c.id &&
                        a.status === 'RUNNING' &&
                        (a.parentConversationId === c.id || a.rootConversationId === c.id),
                    ).length
                  : 0;
              return (
              <Link
                key={c.id}
                to={`/sessions/${c.id}`}
                className="block px-4 py-3 transition-colors"
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--agy-hover)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusDot
                      status={
                        c.status === 'RUNNING'
                          ? 'running'
                          : c.killed
                            ? 'killed'
                            : runningSubCount > 0
                              ? 'delegating'
                              : 'idle'
                      }
                      title={
                        runningSubCount > 0
                          ? `Idle · ${runningSubCount} subagent${runningSubCount === 1 ? '' : 's'} running`
                          : undefined
                      }
                    />
                    <span className="font-medium text-[13px] truncate">{c.title}</span>
                    {c.relation !== 'main' && (
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded uppercase shrink-0"
                        style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}
                      >
                        {c.relation === 'swarm_worker' ? 'swarm' : c.relation === 'side_question' ? 'side' : 'sub'}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <ModelBadge model={c.latestModel} />
                    <span className="text-[11px] tabular-nums hidden sm:inline" style={{ color: 'var(--agy-fg-faint)' }}>
                      {formatRelativeTime(c.lastModifiedTime)}
                    </span>
                  </div>
                </div>
                <ContextGauge metrics={c.contextMetrics} compact showCompactionBadge />
              </Link>
              );
            })}
          </div>
        </section>

        <section className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold">Swarms</h2>
            <Link to="/swarms" className="text-[12px]" style={{ color: 'var(--agy-primary)' }}>
              Open board →
            </Link>
          </div>
          <div className="space-y-2.5">
            {data.recentSwarms.length === 0 && (
              <div className="p-6 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
                No native swarms in the {rangeLabel} range.
              </div>
            )}
            {data.recentSwarms.map((sw) => (
              <Link
                key={sw.id}
                to={`/swarms/${sw.id}`}
                className="block p-3.5 rounded-xl border transition-opacity hover:opacity-90"
                style={{ background: 'var(--agy-card)' }}
              >
                <div className="flex items-start justify-between gap-2 mb-1">
                  <span className="font-medium text-[13px] leading-snug">{sw.title}</span>
                  <span className="text-[11px] tabular-nums shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
                    #{sw.headSeq}
                  </span>
                </div>
                {sw.planGoalTitle && (
                  <div className="text-[11.5px] mb-2 truncate" style={{ color: 'var(--agy-fg-muted)' }}>
                    {sw.planGoalTitle}
                  </div>
                )}
                <div className="flex items-center gap-2 flex-wrap text-[11px] tabular-nums">
                  <span style={{ color: 'var(--agy-success)' }}>{sw.activeCount} active</span>
                  <span style={{ color: 'var(--agy-warning)' }}>{sw.waitingCount} wait</span>
                  {sw.stuckCount > 0 && <span style={{ color: 'var(--agy-warning)' }}>{sw.stuckCount} stuck</span>}
                  {sw.errorCount > 0 && <span style={{ color: 'var(--agy-error)' }}>{sw.errorCount} err</span>}
                  <span style={{ color: 'var(--agy-fg-faint)' }}>{sw.killedCount} killed</span>
                </div>
              </Link>
            ))}
          </div>
        </section>
      </div>
      </div>
    </div>
  );
}
