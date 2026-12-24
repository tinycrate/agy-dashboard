import type { PulseResponse } from '@agy-dashboard/shared';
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
import { Link } from 'react-router-dom';
import { ContextGauge } from '../components/ContextGauge';
import { ModelBadge } from '../components/ModelBadge';
import { StatusDot } from '../components/StatusDot';
import { apiFetch } from '../lib/api';
import { formatRelativeTime, formatTokens, formatUptime } from '../lib/format';

interface PulsePageProps {
  streamVersion: number;
}

export function PulsePage({ streamVersion }: PulsePageProps) {
  const [data, setData] = useState<PulseResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    apiFetch<PulseResponse>('/api/pulse', ctrl.signal)
      .then((res) => {
        setData(res);
        setError(null);
      })
      .catch((err) => {
        if (err.name !== 'AbortError') setError(String(err));
      });
    return () => ctrl.abort();
  }, [streamVersion]);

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

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-5">
      {/* Header */}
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
            {data.transport === 'webrtc' ? 'WebRTC' : data.transport === 'webchannel' ? 'WebChannel' : 'Transport —'}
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
            {data.counts.mainConversations} chats · {data.counts.subagents} subagents
          </div>
        </div>

        <div className="p-3.5 rounded-xl border cq-card" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>5h Quota Burn</span>
            <Flame className="w-3.5 h-3.5" />
          </div>
          <div className="text-[24px] font-semibold tabular-nums leading-tight">
            {formatTokens(data.window5h.nonCachedAndOutput)}
          </div>
          <div className="text-[11.5px] mt-1 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {data.window5h.turns} turns · {data.window5h.cacheHitPct.toFixed(0)}% cached
          </div>
        </div>

        <div className="p-3.5 rounded-xl border cq-card" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>24h Non-Cached + Out</span>
            <Zap className="w-3.5 h-3.5" />
          </div>
          <div className="text-[24px] font-semibold tabular-nums leading-tight">
            {formatTokens(data.window24h.nonCachedAndOutput)}
          </div>
          <div className="text-[11.5px] mt-1 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {data.window24h.compactions} compact · {data.window24h.quotaHits} 429s
          </div>
        </div>

        <div className="p-3.5 rounded-xl border cq-card" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between text-[12px] mb-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <span>Swarms</span>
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
                    <div className="flex items-center gap-2">
                      <StatusDot status="running" />
                      <span className="font-medium text-[13.5px] truncate">{c.title}</span>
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
                No transcript token metrics indexed yet.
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
                    <StatusDot status={c.status === 'RUNNING' ? 'running' : 'idle'} />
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
                No native swarms found.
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
