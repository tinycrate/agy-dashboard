import type {
  SwarmBoardResponse,
  SwarmDetail,
  SwarmSummary,
} from '@agy-dashboard/shared';
import {
  AlertTriangle,
  Image as ImageIcon,
  Layers,
  MessageSquare,
  Network,
  Users,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ContextGauge } from '../components/ContextGauge';
import { LightboxDialog } from '../components/LightboxDialog';
import { ModelBadge } from '../components/ModelBadge';
import { StatusDot } from '../components/StatusDot';
import { apiFetch } from '../lib/api';
import { formatRelativeTime, formatShortDateTime } from '../lib/format';

interface SwarmsPageProps {
  streamVersion: number;
}

type SwarmTab = 'overview' | 'roster' | 'board' | 'graph' | 'screenshots';

export function SwarmsPage({ streamVersion }: SwarmsPageProps) {
  const { id: routeId } = useParams();
  const navigate = useNavigate();

  const [swarms, setSwarms] = useState<SwarmSummary[]>([]);
  const [detail, setDetail] = useState<SwarmDetail | null>(null);
  const [board, setBoard] = useState<SwarmBoardResponse | null>(null);
  const [tab, setTab] = useState<SwarmTab>('overview');
  const [channel, setChannel] = useState('all');
  const [agentFilter, setAgentFilter] = useState('');
  const [boardQuery, setBoardQuery] = useState('');
  const [lightbox, setLightbox] = useState<{ src: string; caption: string } | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    apiFetch<{ swarms: SwarmSummary[] }>('/api/swarms', ctrl.signal)
      .then((res) => {
        setSwarms(res.swarms);
        if (!routeId && res.swarms[0]) {
          navigate(`/swarms/${res.swarms[0].id}`, { replace: true });
        }
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [streamVersion, routeId, navigate]);

  const activeId = routeId || swarms[0]?.id;

  useEffect(() => {
    if (!activeId) return;
    const ctrl = new AbortController();
    apiFetch<SwarmDetail>(`/api/swarms/${activeId}`, ctrl.signal)
      .then(setDetail)
      .catch(() => setDetail(null));
    return () => ctrl.abort();
  }, [activeId, streamVersion]);

  useEffect(() => {
    if (!activeId || tab !== 'board') return;
    const ctrl = new AbortController();
    const params = new URLSearchParams({ limit: '200' });
    if (channel !== 'all') params.set('channel', channel);
    if (agentFilter) params.set('agent', agentFilter);
    if (boardQuery.trim()) params.set('q', boardQuery.trim());
    apiFetch<SwarmBoardResponse>(`/api/swarms/${activeId}/board?${params.toString()}`, ctrl.signal)
      .then(setBoard)
      .catch(() => {});
    return () => ctrl.abort();
  }, [activeId, tab, channel, agentFilter, boardQuery, streamVersion]);

  const graphLayout = useMemo(() => {
    if (!detail) return { nodes: [], edges: [] };
    const names = detail.members.map((m) => m.name);
    const cx = 320;
    const cy = 220;
    const r = Math.min(170, 95 + names.length * 7);
    const pos = new Map<string, { x: number; y: number }>();
    const nodes = names.map((name, i) => {
      const angle = (i / Math.max(1, names.length)) * Math.PI * 2 - Math.PI / 2;
      const x = cx + Math.cos(angle) * r;
      const y = cy + Math.sin(angle) * r;
      pos.set(name.toLowerCase(), { x, y });
      return { name, x, y, member: detail.members[i]! };
    });
    const edges = detail.mentionEdges
      .map((e) => {
        const a = pos.get(e.from.toLowerCase());
        const b = pos.get(e.to.toLowerCase());
        if (!a || !b) return null;
        return { ...e, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    return { nodes, edges };
  }, [detail]);

  if (swarms.length === 0) {
    return (
      <div className="p-6 max-w-4xl mx-auto">
        <div className="p-12 rounded-xl border text-center space-y-2" style={{ background: 'var(--agy-card)' }}>
          <Network className="w-8 h-8 mx-auto" style={{ color: 'var(--agy-fg-faint)' }} />
          <h1 className="text-[16px] font-semibold">No native swarms found</h1>
          <p className="text-[13px]" style={{ color: 'var(--agy-fg-muted)' }}>
            Swarms started with <code>/swarm</code> automatically appear here with live roster, board feed, mention graph, and screenshot timeline.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-4">
      {/* Header + Swarm Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight">Swarms</h1>
          {detail && (
            <p className="text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
              {detail.title} · {detail.memberCount} members · #{detail.headSeq} messages
            </p>
          )}
        </div>
        <select
          value={activeId || ''}
          onChange={(e) => navigate(`/swarms/${e.target.value}`)}
          className="px-3 py-1.5 rounded-lg border text-[13px] max-w-full"
          style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
        >
          {swarms.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title} (#{s.headSeq})
            </option>
          ))}
        </select>
      </div>

      {detail && (
        <>
          {/* System Attention Strip */}
          {detail.systemAttention.length > 0 && (
            <div className="space-y-1.5">
              {detail.systemAttention.map((al) => (
                <Link
                  key={al.id}
                  to={al.conversationId ? `/sessions/${al.conversationId}` : '#'}
                  className="flex items-center gap-2.5 px-3.5 py-2 rounded-xl border text-[12.5px]"
                  style={{
                    background: al.severity === 'high' ? 'var(--agy-error-soft)' : 'var(--agy-warning-soft)',
                    borderColor: 'var(--agy-border)',
                  }}
                >
                  <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: al.severity === 'high' ? 'var(--agy-error)' : 'var(--agy-warning)' }} />
                  <span className="font-medium">{al.title}:</span>
                  <span className="truncate" style={{ color: 'var(--agy-fg-muted)' }}>{al.detail}</span>
                </Link>
              ))}
            </div>
          )}

          {/* Sub-tabs */}
          <div className="flex items-center gap-1 overflow-x-auto border-b pb-1" style={{ borderColor: 'var(--agy-border)' }}>
            {([
              ['overview', 'Overview', Layers],
              ['roster', `Roster (${detail.memberCount})`, Users],
              ['board', `Board (#${detail.headSeq})`, MessageSquare],
              ['graph', 'Mention Graph', Network],
              ['screenshots', `Screenshots (${detail.screenshots.length})`, ImageIcon],
            ] as const).map(([key, label, Icon]) => {
              const active = tab === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12.5px] font-medium whitespace-nowrap cursor-pointer"
                  style={{
                    background: active ? 'var(--agy-primary-soft)' : 'transparent',
                    color: active ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                  }}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>

          {/* Overview */}
          {tab === 'overview' && (
            <div className="space-y-4">
              {detail.plan && (
                <div className="p-4 rounded-xl border space-y-1" style={{ background: 'var(--agy-card)' }}>
                  <div className="text-[11px] uppercase tracking-wider font-medium" style={{ color: 'var(--agy-fg-faint)' }}>
                    Goal
                  </div>
                  <h2 className="text-[16px] font-semibold">{detail.plan.goal.title}</h2>
                  <p className="text-[13px]" style={{ color: 'var(--agy-fg-muted)' }}>{detail.plan.goal.line}</p>
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                {[
                  ['Active', detail.activeCount, 'var(--agy-success)'],
                  ['Waiting', detail.waitingCount, 'var(--agy-warning)'],
                  ['Stuck', detail.stuckCount, 'var(--agy-warning)'],
                  ['Errors', detail.errorCount, 'var(--agy-error)'],
                  ['Killed', detail.killedCount, 'var(--agy-fg-faint)'],
                ].map(([label, val, color]) => (
                  <div key={String(label)} className="p-3 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                    <div className="text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>{label}</div>
                    <div className="text-[20px] font-semibold tabular-nums mt-0.5" style={{ color: String(color) }}>{val}</div>
                  </div>
                ))}
              </div>

              {detail.plan && detail.plan.threads.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {detail.plan.threads.map((th) => (
                    <div key={th.id} className="p-4 rounded-xl border space-y-2" style={{ background: 'var(--agy-card)' }}>
                      <h3 className="text-[14px] font-semibold">{th.title}</h3>
                      <p className="text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>{th.goal}</p>
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {th.tasks.map((tName) => {
                          const mem = detail.members.find((m) => m.name === tName);
                          return (
                            <Link
                              key={tName}
                              to={mem?.conversationId ? `/sessions/${mem.conversationId}` : '#'}
                              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11.5px]"
                              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                              title={detail.plan?.tasks[tName]}
                            >
                              <StatusDot status={mem?.state ?? 'waiting'} />
                              <span className="font-mono">@{tName}</span>
                              {mem?.model && <ModelBadge model={mem.model} />}
                            </Link>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Roster */}
          {tab === 'roster' && (
            <div className="rounded-xl border p-2 table-wrapper responsive-table" style={{ background: 'var(--agy-card)' }}>
              <table>
                <thead>
                  <tr className="text-left text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                    <th className="py-2 px-3">Member</th>
                    <th className="py-2 px-3">State</th>
                    <th className="py-2 px-3">Model</th>
                    <th className="py-2 px-3">Context</th>
                    <th className="py-2 px-3 text-right">Unread</th>
                    <th className="py-2 px-3 text-right">Steps</th>
                  </tr>
                </thead>
                <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
                  {detail.members.map((m) => (
                    <tr key={m.name} className="text-[12.5px]">
                      <td className="py-2.5 px-3">
                        <Link
                          to={m.conversationId ? `/sessions/${m.conversationId}` : '#'}
                          className="font-mono font-medium hover:underline"
                          style={{ color: 'var(--agy-primary)' }}
                        >
                          @{m.name}
                        </Link>
                        <div className="text-[11px]" style={{ color: 'var(--agy-fg-faint)' }}>
                          {m.role} · {m.wakeMode}
                        </div>
                      </td>
                      <td className="py-2.5 px-3" data-label="State">
                        <StatusDot status={m.state} label={m.state} />
                      </td>
                      <td className="py-2.5 px-3" data-label="Model">
                        <ModelBadge model={m.model} />
                      </td>
                      <td className="py-2.5 px-3 min-w-[150px]" data-label="Context">
                        {m.contextMetrics ? <ContextGauge metrics={m.contextMetrics} compact /> : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums" data-label="Unread">
                        {m.unreadCount}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums" data-label="Steps">
                        {m.stepCount}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Board Feed */}
          {tab === 'board' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={channel}
                  onChange={(e) => setChannel(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg border text-[12.5px]"
                  style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
                >
                  <option value="all">All channels</option>
                  {detail.channels.map((ch) => (
                    <option key={ch} value={ch}>#{ch}</option>
                  ))}
                </select>
                <select
                  value={agentFilter}
                  onChange={(e) => setAgentFilter(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg border text-[12.5px]"
                  style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
                >
                  <option value="">All agents</option>
                  {detail.members.map((m) => (
                    <option key={m.name} value={m.name}>@{m.name}</option>
                  ))}
                </select>
                <input
                  type="search"
                  value={boardQuery}
                  onChange={(e) => setBoardQuery(e.target.value)}
                  placeholder="Filter board text…"
                  className="flex-1 min-w-[180px] px-2.5 py-1.5 rounded-lg border text-[12.5px]"
                  style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
                />
              </div>

              <div className="space-y-2">
                {!board && <div className="p-6 text-center text-[13px]" style={{ color: 'var(--agy-fg-muted)' }}>Loading board…</div>}
                {board?.messages.map((msg) => (
                  <div key={msg.seq} className="p-3.5 rounded-xl border space-y-1.5" style={{ background: 'var(--agy-card)' }}>
                    <div className="flex items-center justify-between gap-2 text-[12px]">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold" style={{ color: 'var(--agy-primary)' }}>
                          @{msg.agent}
                        </span>
                        <span className="font-mono text-[11px]" style={{ color: 'var(--agy-fg-faint)' }}>
                          #{msg.seq}
                        </span>
                        {msg.channel !== 'main' && (
                          <span className="px-1.5 py-0.5 rounded text-[10px]" style={{ background: 'var(--agy-elevated)' }}>
                            #{msg.channel}
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }} title={formatShortDateTime(msg.time)}>
                        {formatRelativeTime(msg.time)}
                      </span>
                    </div>
                    <pre className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed font-sans" style={{ color: 'var(--agy-fg-2)' }}>
                      {msg.text}
                    </pre>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Mention Graph */}
          {tab === 'graph' && (
            <div className="p-4 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              {graphLayout.nodes.length === 0 ? (
                <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>No members to graph.</div>
              ) : (
                <svg viewBox="0 0 640 440" className="w-full max-w-3xl mx-auto block" role="img" aria-label="Swarm mention interaction graph">
                  <defs>
                    <marker id="arrow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
                      <polygon points="0 0, 8 3, 0 6" fill="var(--agy-fg-faint)" />
                    </marker>
                  </defs>
                  {graphLayout.edges.map((e) => {
                    const mx = (e.x1 + e.x2) / 2;
                    const my = (e.y1 + e.y2) / 2;
                    const strokeW = Math.min(4, 1 + Math.log2(e.count + 1));
                    return (
                      <g key={`${e.from}-${e.to}`}>
                        <line
                          x1={e.x1}
                          y1={e.y1}
                          x2={e.x2}
                          y2={e.y2}
                          stroke="var(--agy-border-strong)"
                          strokeWidth={strokeW}
                          markerEnd="url(#arrow)"
                        />
                        <text
                          x={mx}
                          y={my - 4}
                          textAnchor="middle"
                          fontSize="10"
                          fill="var(--agy-fg-muted)"
                        >
                          {e.count}
                        </text>
                      </g>
                    );
                  })}
                  {graphLayout.nodes.map((n) => {
                    const fill =
                      n.member.state === 'working'
                        ? 'var(--agy-success)'
                        : n.member.state === 'error' || n.member.state === 'quota'
                          ? 'var(--agy-error)'
                          : n.member.state === 'waiting' || n.member.state === 'stuck'
                            ? 'var(--agy-warning)'
                            : 'var(--agy-fg-faint)';
                    return (
                      <g key={n.name}>
                        <circle cx={n.x} cy={n.y} r="18" fill="var(--agy-elevated)" stroke={fill} strokeWidth="2.5" />
                        <text
                          x={n.x}
                          y={n.y + 32}
                          textAnchor="middle"
                          fontSize="11.5"
                          fontFamily="var(--agy-mono)"
                          fill="var(--agy-fg-2)"
                        >
                          @{n.name}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              )}
            </div>
          )}

          {/* Screenshots */}
          {tab === 'screenshots' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {detail.screenshots.length === 0 && (
                <div className="col-span-full p-10 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
                  No worker-flagged screenshots in this swarm board.
                </div>
              )}
              {detail.screenshots.map((sc) => (
                <button
                  key={`${sc.seq}-${sc.path}`}
                  type="button"
                  onClick={() => setLightbox({ src: sc.url, caption: `${sc.caption} (@${sc.agent}, #${sc.seq})` })}
                  className="group rounded-xl border overflow-hidden text-left cursor-pointer"
                  style={{ background: 'var(--agy-card)' }}
                >
                  <div className="aspect-video overflow-hidden" style={{ background: 'var(--agy-bg)' }}>
                    <img
                      src={sc.url}
                      alt={sc.caption}
                      loading="lazy"
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                    />
                  </div>
                  <div className="p-2.5 space-y-0.5">
                    <div className="text-[12.5px] font-medium line-clamp-1">{sc.caption}</div>
                    <div className="text-[11px] font-mono" style={{ color: 'var(--agy-fg-faint)' }}>
                      @{sc.agent} · #{sc.seq} · {formatRelativeTime(sc.time)}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      <LightboxDialog
        open={Boolean(lightbox)}
        src={lightbox?.src || ''}
        caption={lightbox?.caption}
        onClose={() => setLightbox(null)}
      />
    </div>
  );
}
