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
import { apiFetch, apiFetchSWR, getCached } from '../lib/api';
import { formatRelativeTime, formatShortDateTime } from '../lib/format';

interface SwarmsPageProps {
  streamVersion: number;
}

type SwarmTab = 'overview' | 'roster' | 'board' | 'graph' | 'screenshots';

export function SwarmsPage({ streamVersion }: SwarmsPageProps) {
  const { id: routeId } = useParams();
  const navigate = useNavigate();

  const listEndpoint = '/api/swarms';
  const [swarms, setSwarms] = useState<SwarmSummary[]>(
    () => getCached<{ swarms: SwarmSummary[] }>(listEndpoint)?.swarms ?? [],
  );
  const [hasLoadedList, setHasLoadedList] = useState(() => Boolean(getCached(listEndpoint)));

  const activeId = routeId || swarms[0]?.id;
  const detailEndpoint = activeId ? `/api/swarms/${activeId}` : null;
  const [detail, setDetail] = useState<SwarmDetail | null>(() =>
    detailEndpoint ? getCached<SwarmDetail>(detailEndpoint) : null,
  );

  const [board, setBoard] = useState<SwarmBoardResponse | null>(null);
  const [tab, setTab] = useState<SwarmTab>('overview');
  const [channel, setChannel] = useState('all');
  const [agentFilter, setAgentFilter] = useState('');
  const [boardQuery, setBoardQuery] = useState('');
  const [debouncedBoardQuery, setDebouncedBoardQuery] = useState('');
  const [hoveredNode, setHoveredNode] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; caption: string } | null>(null);

  // Reset filters and hover state whenever the active swarm changes
  useEffect(() => {
    setChannel('all');
    setAgentFilter('');
    setBoardQuery('');
    setDebouncedBoardQuery('');
    setHoveredNode(null);
    setBoard(null);
  }, [activeId]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedBoardQuery(boardQuery), 200);
    return () => window.clearTimeout(timer);
  }, [boardQuery]);

  useEffect(() => {
    let active = true;
    apiFetchSWR<{ swarms: SwarmSummary[] }>(listEndpoint, streamVersion)
      .then((res) => {
        if (!active) return;
        setSwarms(res.swarms);
        setHasLoadedList(true);
        if (!routeId && res.swarms[0]) {
          navigate(`/swarms/${res.swarms[0].id}`, { replace: true });
        }
      })
      .catch(() => {
        if (active) setHasLoadedList(true);
      });
    return () => {
      active = false;
    };
  }, [streamVersion, routeId, navigate]);

  useEffect(() => {
    if (!activeId || !detailEndpoint) return;
    const cached = getCached<SwarmDetail>(detailEndpoint);
    if (cached) setDetail(cached);
    let active = true;
    apiFetchSWR<SwarmDetail>(detailEndpoint, streamVersion)
      .then((res) => {
        if (active) setDetail(res);
      })
      .catch(() => {
        if (active && !cached) setDetail(null);
      });
    return () => {
      active = false;
    };
  }, [activeId, detailEndpoint, streamVersion]);

  useEffect(() => {
    if (!activeId || tab !== 'board') return;
    const params = new URLSearchParams({ limit: '200' });
    if (channel !== 'all') params.set('channel', channel);
    if (agentFilter) params.set('agent', agentFilter);
    const trimmedQ = debouncedBoardQuery.trim();
    if (trimmedQ) params.set('q', trimmedQ);
    const boardEndpoint = `/api/swarms/${activeId}/board?${params.toString()}`;

    if (trimmedQ) {
      const ctrl = new AbortController();
      apiFetch<SwarmBoardResponse>(boardEndpoint, ctrl.signal)
        .then((res) => setBoard(res))
        .catch(() => {});
      return () => ctrl.abort();
    }

    const cached = getCached<SwarmBoardResponse>(boardEndpoint);
    if (cached) setBoard(cached);
    let active = true;
    apiFetchSWR<SwarmBoardResponse>(boardEndpoint, streamVersion)
      .then((res) => {
        if (active) setBoard(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeId, tab, channel, agentFilter, debouncedBoardQuery, streamVersion]);

  // Bug #9 fix: Dynamic viewBox/radius, trimmed edge endpoints (visible arrowheads on circle perimeter), outward radial labels
  const graphLayout = useMemo(() => {
    if (!detail) return { width: 640, height: 480, nodeR: 16, nodes: [], edges: [] };
    const count = detail.members.length;
    const nodeR = count > 14 ? 13 : 16;
    const r = Math.min(240, Math.max(115, 85 + count * 9));
    const padX = 145;
    const padY = 95;
    const cx = r + padX;
    const cy = r + padY;
    const width = (r + padX) * 2;
    const height = (r + padY) * 2;

    const pos = new Map<string, { x: number; y: number; angle: number }>();
    const nodes = detail.members.map((member, i) => {
      const angle = (i / Math.max(1, count)) * Math.PI * 2 - Math.PI / 2;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const x = cx + cos * r;
      const y = cy + sin * r;
      const lx = cx + cos * (r + nodeR + 12);
      const ly = cy + sin * (r + nodeR + 12);
      const textAnchor: 'start' | 'end' | 'middle' =
        Math.abs(cos) < 0.2 ? 'middle' : cos > 0 ? 'start' : 'end';
      pos.set(member.name.toLowerCase(), { x, y, angle });
      return { name: member.name, x, y, lx, ly, textAnchor, member };
    });

    const edges = detail.mentionEdges
      .map((e) => {
        const a = pos.get(e.from.toLowerCase());
        const b = pos.get(e.to.toLowerCase());
        if (!a || !b) return null;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        if (dist < nodeR * 2 + 8) return null;
        const ux = dx / dist;
        const uy = dy / dist;
        // Trim start & end cleanly to circle perimeter so markerEnd arrowhead sits outside the node
        const x1 = a.x + ux * (nodeR + 3);
        const y1 = a.y + uy * (nodeR + 3);
        const x2 = b.x - ux * (nodeR + 9);
        const y2 = b.y - uy * (nodeR + 9);
        const mx = (x1 + x2) / 2;
        const my = (y1 + y2) / 2;
        return { ...e, x1, y1, x2, y2, mx, my };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    return { width, height, nodeR, nodes, edges };
  }, [detail]);

  if (!hasLoadedList && swarms.length === 0) {
    return (
      <div className="p-6 max-w-6xl mx-auto space-y-4">
        <div className="h-20 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
        <div className="h-64 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
      </div>
    );
  }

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
          aria-label="Select swarm"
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
          {/* System Attention Strip (Bug #11: non-interactive span if conversationId empty) */}
          {detail.systemAttention.length > 0 && (
            <div className="space-y-1.5">
              {detail.systemAttention.map((al) => {
                const inner = (
                  <>
                    <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: al.severity === 'high' ? 'var(--agy-error)' : 'var(--agy-warning)' }} />
                    <span className="font-medium">{al.title}:</span>
                    <span className="truncate" style={{ color: 'var(--agy-fg-muted)' }}>{al.detail}</span>
                  </>
                );
                const style = {
                  background: al.severity === 'high' ? 'var(--agy-error-soft)' : 'var(--agy-warning-soft)',
                  borderColor: 'var(--agy-border)',
                };
                return al.conversationId ? (
                  <Link key={al.id} to={`/sessions/${al.conversationId}`} className="flex items-center gap-2.5 px-3.5 py-2 rounded-xl border text-[12.5px]" style={style}>
                    {inner}
                  </Link>
                ) : (
                  <div key={al.id} className="flex items-center gap-2.5 px-3.5 py-2 rounded-xl border text-[12.5px]" style={style}>
                    {inner}
                  </div>
                );
              })}
            </div>
          )}

          {/* Sub-tabs */}
          <div role="tablist" aria-label="Swarm sections" className="border-b pb-0.5" style={{ borderColor: 'var(--agy-border)' }}>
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
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(key)}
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
                          const pillContent = (
                            <>
                              <StatusDot status={mem?.state ?? 'waiting'} />
                              <span className="font-mono">@{tName}</span>
                              {mem?.model && <ModelBadge model={mem.model} />}
                            </>
                          );
                          const pillStyle = { background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' };
                          return mem?.conversationId ? (
                            <Link
                              key={tName}
                              to={`/sessions/${mem.conversationId}`}
                              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11.5px] hover:opacity-90"
                              style={pillStyle}
                              title={detail.plan?.tasks[tName]}
                            >
                              {pillContent}
                            </Link>
                          ) : (
                            <span
                              key={tName}
                              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11.5px]"
                              style={pillStyle}
                              title={detail.plan?.tasks[tName]}
                            >
                              {pillContent}
                            </span>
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
                        {m.conversationId ? (
                          <Link
                            to={`/sessions/${m.conversationId}`}
                            className="font-mono font-medium hover:underline"
                            style={{ color: 'var(--agy-primary)' }}
                          >
                            @{m.name}
                          </Link>
                        ) : (
                          <span className="font-mono font-medium" style={{ color: 'var(--agy-fg-2)' }}>@{m.name}</span>
                        )}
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
                  aria-label="Filter by channel"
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
                  aria-label="Filter by agent"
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
                {board && board.messages.length === 0 && (
                  <div className="p-8 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
                    No board messages match the active filter.
                  </div>
                )}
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

          {/* Mention Graph (Bug #9 fix) */}
          {tab === 'graph' && (
            <div className="p-4 rounded-xl border space-y-2" style={{ background: 'var(--agy-card)' }}>
              <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                <span>Hover a node to highlight connected mentions · click a node to open its session</span>
                {hoveredNode && <span className="font-mono" style={{ color: 'var(--agy-primary)' }}>@{hoveredNode}</span>}
              </div>
              {graphLayout.nodes.length === 0 ? (
                <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>No members to graph.</div>
              ) : (
                <svg
                  viewBox={`0 0 ${graphLayout.width} ${graphLayout.height}`}
                  className="w-full max-w-4xl mx-auto block"
                  role="img"
                  aria-label="Swarm mention interaction graph"
                >
                  <defs>
                    <marker id="swarm-arrow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
                      <polygon points="0 0, 8 3, 0 6" fill="var(--agy-fg-muted)" />
                    </marker>
                    <marker id="swarm-arrow-active" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
                      <polygon points="0 0, 8 3, 0 6" fill="var(--agy-primary)" />
                    </marker>
                  </defs>
                  {graphLayout.edges.map((e) => {
                    const strokeW = Math.min(4, 1 + Math.log2(e.count + 1));
                    const isConnected =
                      hoveredNode !== null &&
                      (e.from.toLowerCase() === hoveredNode.toLowerCase() || e.to.toLowerCase() === hoveredNode.toLowerCase());
                    const dimmed = hoveredNode !== null && !isConnected;
                    return (
                      <g key={`${e.from}-${e.to}`} opacity={dimmed ? 0.14 : isConnected ? 1 : 0.72}>
                        <line
                          x1={e.x1}
                          y1={e.y1}
                          x2={e.x2}
                          y2={e.y2}
                          stroke={isConnected ? 'var(--agy-primary)' : 'var(--agy-border-strong)'}
                          strokeWidth={isConnected ? strokeW + 0.6 : strokeW}
                          markerEnd={isConnected ? 'url(#swarm-arrow-active)' : 'url(#swarm-arrow)'}
                        />
                        {(!hoveredNode || isConnected) && (
                          <text
                            x={e.mx}
                            y={e.my - 3}
                            textAnchor="middle"
                            fontSize="10"
                            fill={isConnected ? 'var(--agy-fg)' : 'var(--agy-fg-faint)'}
                          >
                            {e.count}
                          </text>
                        )}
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
                    const isActive = hoveredNode === n.name;
                    const inner = (
                      <g
                        onMouseEnter={() => setHoveredNode(n.name)}
                        onMouseLeave={() => setHoveredNode(null)}
                        style={{ cursor: n.member.conversationId ? 'pointer' : 'default' }}
                      >
                        <circle
                          cx={n.x}
                          cy={n.y}
                          r={graphLayout.nodeR}
                          fill={isActive ? 'var(--agy-primary-soft)' : 'var(--agy-elevated)'}
                          stroke={isActive ? 'var(--agy-primary)' : fill}
                          strokeWidth={isActive ? 3 : 2.5}
                        />
                        <text
                          x={n.lx}
                          y={n.ly + 4}
                          textAnchor={n.textAnchor}
                          fontSize="11.5"
                          fontFamily="var(--agy-mono)"
                          fill={isActive ? 'var(--agy-fg)' : 'var(--agy-fg-2)'}
                        >
                          @{n.name}
                        </text>
                      </g>
                    );
                    return n.member.conversationId ? (
                      <g key={n.name} onClick={() => navigate(`/sessions/${n.member.conversationId}`)}>
                        {inner}
                      </g>
                    ) : (
                      <g key={n.name}>{inner}</g>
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
