import type { PulseRange, PulseResponse } from '@agy-dashboard/shared';
import {
  AlertTriangle,
  ArrowRight,
  Cpu,
  Flame,
  Network,
  Radio,
  Wifi,
  Zap,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ContextGauge } from '../components/ContextGauge';
import { ModelBadge } from '../components/ModelBadge';
import { StatusDot } from '../components/StatusDot';
import { apiFetchSWR, getCached } from '../lib/api';
import { formatDurationMs, formatRelativeTime, formatShortDateTime, formatTokens, formatUptime, formatUsd } from '../lib/format';

interface PulsePageProps {
  streamVersion: number;
}

const VALID_RANGES: PulseRange[] = ['24h', '3d', '7d', '30d', 'all'];
const RANGE_STORAGE_KEY = 'agy-pulse-range';

function readInitialRange(param: string | null): PulseRange {
  if (param && VALID_RANGES.includes(param as PulseRange)) return param as PulseRange;
  try {
    const saved = localStorage.getItem(RANGE_STORAGE_KEY);
    if (saved && VALID_RANGES.includes(saved as PulseRange)) return saved as PulseRange;
  } catch {
    // ignore
  }
  return '7d';
}

export function PulsePage({ streamVersion }: PulsePageProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [range, setRange] = useState<PulseRange>(() => readInitialRange(searchParams.get('range')));
  const endpoint = `/api/pulse?range=${range}`;
  const [data, setData] = useState<PulseResponse | null>(() => getCached<PulseResponse>(endpoint));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const cached = getCached<PulseResponse>(endpoint);
    if (cached) setData(cached);
    let active = true;
    apiFetchSWR<PulseResponse>(endpoint, streamVersion)
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(null);
      })
      .catch((err) => {
        if (!active) return;
        setError(String(err));
      });
    return () => {
      active = false;
    };
  }, [endpoint, streamVersion]);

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
      <div className="p-6 max-w-6xl mx-auto">
        <div className="p-4 rounded-xl border" style={{ background: 'var(--agy-error-soft)', borderColor: 'var(--agy-error)' }}>
          Failed to load pulse telemetry: {error}
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="p-6 max-w-6xl mx-auto space-y-4">
        <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="h-56 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
          <div className="h-56 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
        </div>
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
  const dropRemainingMs = data.velocity5h?.nextDropAt
    ? Math.max(0, Date.parse(data.velocity5h.nextDropAt) - Date.now())
    : null;
  const dropInLabel =
    dropRemainingMs === null
      ? null
      : dropRemainingMs < 60_000
        ? 'soon'
        : `in ${formatDurationMs(dropRemainingMs)}`;

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-5">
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
          <div
            className="inline-flex p-0.5 rounded-lg border"
            style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
            role="group"
            aria-label="Pulse date range"
          >
            {VALID_RANGES.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => changeRange(r)}
                className="px-2.5 py-1 rounded-md text-[11.5px] font-medium cursor-pointer uppercase"
                style={{
                  background: range === r ? 'var(--agy-primary-soft)' : 'transparent',
                  color: range === r ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                }}
              >
                {r === 'all' ? 'All' : r}
              </button>
            ))}
          </div>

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
        <div className="p-3.5 rounded-xl border cq-card" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>Running Now</span>
            <Cpu className="w-3.5 h-3.5" />
          </div>
          <div className="text-[24px] font-semibold tabular-nums leading-tight">{data.counts.runningConversations}</div>
          <div className="text-[11.5px] mt-1 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {data.counts.mainConversations} chats · {data.counts.subagents} subagents ({rangeLabel})
          </div>
        </div>

        <div className="p-3.5 rounded-xl border cq-card" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>5h Quota Burn</span>
            <Flame className="w-3.5 h-3.5" />
          </div>
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="text-[24px] font-semibold tabular-nums leading-tight">
              {formatTokens(data.window5h.nonCachedAndOutput)}
            </span>
            <span className="text-[12.5px] font-medium tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
              {formatUsd(data.window5h.estimatedUsd)}
            </span>
          </div>
          <div className="text-[11px] mt-1 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {data.window5h.turns}t · {data.window5h.cacheHitPct.toFixed(0)}% hit
            {data.velocity5h.burnVelocity15mPerMin > 0
              ? ` · ${formatTokens(data.velocity5h.burnVelocity15mPerMin)}/m`
              : ''}
            {dropInLabel && data.velocity5h.tokensReleasing > 0 && (
              <span
                title={`Rolling 5h quota window: the oldest significant burst (~${formatTokens(data.velocity5h.tokensReleasing)} / ${formatUsd(data.velocity5h.usdReleasing)}) ages out at ${formatShortDateTime(data.velocity5h.nextDropAt)}, freeing capacity.`}
                className="underline decoration-dotted underline-offset-2 cursor-help"
              >
                {' · '}~{formatTokens(data.velocity5h.tokensReleasing)} frees {dropInLabel}
              </span>
            )}
          </div>
        </div>

        <div className="p-3.5 rounded-xl border cq-card" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>{rangeLabel} Non-Cached + Out</span>
            <Zap className="w-3.5 h-3.5" />
          </div>
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="text-[24px] font-semibold tabular-nums leading-tight">
              {formatTokens(data.windowRange.nonCachedAndOutput)}
            </span>
            <span className="text-[12.5px] font-medium tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
              {formatUsd(data.windowRange.estimatedUsd)}
            </span>
          </div>
          <div className="text-[11.5px] mt-1 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {data.windowRange.compactions} compact · {data.windowRange.quotaHits} 429s
          </div>
        </div>

        <div className="p-3.5 rounded-xl border cq-card" style={{ background: 'var(--agy-card)' }}>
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
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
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
                          style={{ background: 'rgba(34, 211, 238, 0.14)', color: '#22d3ee' }}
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
            {data.hotSessions.map((c) => (
              <Link
                key={c.id}
                to={`/sessions/${c.id}`}
                className="block px-4 py-3 transition-colors"
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--agy-hover)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusDot status={c.status === 'RUNNING' ? 'running' : c.killed ? 'killed' : 'idle'} />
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
            ))}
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
  );
}
