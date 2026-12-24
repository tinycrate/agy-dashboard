import type {
  AgentMessageItem,
  BrainArtifact,
  ConversationDetail,
  ConversationSummary,
  StepsResponse,
  TaskLogContentResponse,
  TaskLogSummary,
} from '@agy-dashboard/shared';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  FolderGit2,
  Image as ImageIcon,
  Layers,
  Mail,
  Network,
  Terminal,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ContextGauge } from '../components/ContextGauge';
import { LightboxDialog } from '../components/LightboxDialog';
import { MarkdownView } from '../components/MarkdownView';
import { ModelBadge } from '../components/ModelBadge';
import { StatusDot } from '../components/StatusDot';
import { apiFetch, apiUrl } from '../lib/api';
import { formatBytes, formatRelativeTime, formatShortDateTime, formatTokens } from '../lib/format';

interface SessionsPageProps {
  streamVersion: number;
}

type InspectorTab = 'overview' | 'timeline' | 'tasks' | 'messages' | 'files' | 'artifacts';

export function SessionsPage({ streamVersion }: SessionsPageProps) {
  const { id: selectedId } = useParams();
  const navigate = useNavigate();

  const [list, setList] = useState<ConversationSummary[]>([]);
  const [projectFilter, setProjectFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'RUNNING' | 'SWARM'>('all');
  const [searchText, setSearchText] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [tab, setTab] = useState<InspectorTab>('overview');

  // Lazy inspector data (fetched only when tab active)
  const [stepsData, setStepsData] = useState<StepsResponse | null>(null);
  const [stepTypeFilter, setStepTypeFilter] = useState('');
  const [expandedStepFull, setExpandedStepFull] = useState<Record<number, string>>({});
  const [tasks, setTasks] = useState<TaskLogSummary[] | null>(null);
  const [selectedTask, setSelectedTask] = useState<TaskLogContentResponse | null>(null);
  const [messages, setMessages] = useState<AgentMessageItem[] | null>(null);
  const [artifacts, setArtifacts] = useState<BrainArtifact[] | null>(null);
  const [selectedMd, setSelectedMd] = useState<{ name: string; content: string } | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; caption: string } | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    apiFetch<{ conversations: ConversationSummary[] }>('/api/conversations?includeSubagents=true', ctrl.signal)
      .then((res) => setList(res.conversations))
      .catch(() => {});
    return () => ctrl.abort();
  }, [streamVersion]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    const ctrl = new AbortController();
    apiFetch<ConversationDetail>(`/api/conversations/${selectedId}`, ctrl.signal)
      .then(setDetail)
      .catch(() => setDetail(null));
    return () => ctrl.abort();
  }, [selectedId, streamVersion]);

  // Reset lazy tab caches on conversation change
  useEffect(() => {
    setStepsData(null);
    setExpandedStepFull({});
    setTasks(null);
    setSelectedTask(null);
    setMessages(null);
    setArtifacts(null);
    setSelectedMd(null);
    setTab('overview');
  }, [selectedId]);

  // Lazy load active tab
  useEffect(() => {
    if (!selectedId) return;
    const ctrl = new AbortController();
    if (tab === 'timeline') {
      const q = stepTypeFilter ? `&type=${encodeURIComponent(stepTypeFilter)}` : '';
      apiFetch<StepsResponse>(`/api/conversations/${selectedId}/steps?limit=80${q}`, ctrl.signal)
        .then(setStepsData)
        .catch(() => {});
    } else if (tab === 'tasks' && !tasks) {
      apiFetch<{ tasks: TaskLogSummary[] }>(`/api/conversations/${selectedId}/tasks`, ctrl.signal)
        .then((res) => setTasks(res.tasks))
        .catch(() => setTasks([]));
    } else if (tab === 'messages' && !messages) {
      apiFetch<{ messages: AgentMessageItem[] }>(`/api/conversations/${selectedId}/messages`, ctrl.signal)
        .then((res) => setMessages(res.messages))
        .catch(() => setMessages([]));
    } else if (tab === 'artifacts' && !artifacts) {
      apiFetch<{ artifacts: BrainArtifact[] }>(`/api/conversations/${selectedId}/artifacts`, ctrl.signal)
        .then((res) => setArtifacts(res.artifacts))
        .catch(() => setArtifacts([]));
    }
    return () => ctrl.abort();
  }, [selectedId, tab, stepTypeFilter, tasks, messages, artifacts]);

  const byId = useMemo(() => {
    const m = new Map<string, ConversationSummary>();
    for (const c of list) m.set(c.id, c);
    return m;
  }, [list]);

  const projects = useMemo(() => {
    const set = new Set<string>();
    for (const c of list) if (c.projectName) set.add(c.projectName);
    return [...set].sort();
  }, [list]);

  const topLevel = useMemo(() => {
    const ql = searchText.trim().toLowerCase();
    return list.filter((c) => {
      if (c.parentConversationId && byId.has(c.parentConversationId)) return false;
      if (projectFilter !== 'all' && c.projectName !== projectFilter) return false;
      if (statusFilter === 'RUNNING' && c.status !== 'RUNNING') return false;
      if (statusFilter === 'SWARM' && !c.hasSwarm) return false;
      if (ql) {
        const selfMatch =
          c.title.toLowerCase().includes(ql) ||
          c.projectName.toLowerCase().includes(ql) ||
          (c.latestModel?.toLowerCase().includes(ql) ?? false);
        const childMatch = [...c.childIds, ...c.sideQuestionIds].some((cid) => {
          const ch = byId.get(cid);
          return ch && (ch.title.toLowerCase().includes(ql) || (ch.latestModel?.toLowerCase().includes(ql) ?? false));
        });
        if (!selfMatch && !childMatch) return false;
      }
      return true;
    });
  }, [list, byId, projectFilter, statusFilter, searchText]);

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openTaskLog = async (name: string) => {
    if (!selectedId) return;
    const res = await apiFetch<TaskLogContentResponse>(
      `/api/conversations/${selectedId}/tasks/${encodeURIComponent(name)}?tailBytes=65536`,
    );
    setSelectedTask(res);
  };

  const openArtifactMd = async (art: BrainArtifact) => {
    if (!selectedId) return;
    const res = await apiFetch<{ content: string }>(
      `/api/conversations/${selectedId}/artifacts/content?path=${encodeURIComponent(art.relPath)}`,
    );
    setSelectedMd({ name: art.name, content: res.content });
  };

  const loadFullStep = async (stepIndex: number) => {
    if (!selectedId) return;
    const res = await apiFetch<StepsResponse>(
      `/api/conversations/${selectedId}/steps?stepIndex=${stepIndex}&full=true`,
    );
    if (res.steps[0]) {
      setExpandedStepFull((prev) => ({ ...prev, [stepIndex]: res.steps[0]!.content }));
    }
  };

  const showListOnMobile = !selectedId;

  return (
    <div className="flex flex-col md:flex-row h-full md:h-dvh">
      {/* Left Conversation Tree Pane */}
      <div
        className={`${showListOnMobile ? 'flex' : 'hidden'} md:flex flex-col md:w-80 lg:w-96 md:shrink-0 border-r min-h-0 md:h-dvh`}
        style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
      >
        <div className="p-3 border-b space-y-2" style={{ borderColor: 'var(--agy-border)' }}>
          <div className="flex items-center justify-between">
            <h1 className="text-[15px] font-semibold">Sessions</h1>
            <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
              {topLevel.length} trees · {list.length} total
            </span>
          </div>
          <input
            type="search"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Filter sessions or model…"
            className="w-full px-2.5 py-1.5 rounded-lg text-[12.5px] border outline-none"
            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
          />
          <div className="flex items-center gap-1.5">
            <select
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              className="flex-1 min-w-0 px-2 py-1 rounded-md text-[12px] border"
              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
            >
              <option value="all">All projects</option>
              {projects.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'RUNNING' | 'SWARM')}
              className="px-2 py-1 rounded-md text-[12px] border"
              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
            >
              <option value="all">All</option>
              <option value="RUNNING">Running</option>
              <option value="SWARM">Swarms</option>
            </select>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y" style={{ borderColor: 'var(--agy-border)' }}>
          {topLevel.map((c) => {
            const kids = [...c.childIds, ...c.sideQuestionIds]
              .map((cid) => byId.get(cid))
              .filter((x): x is ConversationSummary => Boolean(x));
            const isExp = expanded.has(c.id) || kids.some((k) => k.id === selectedId);
            const isSel = c.id === selectedId;
            return (
              <div key={c.id}>
                <div
                  className="flex items-start gap-1.5 px-2.5 py-2.5 transition-colors cursor-pointer"
                  style={{ background: isSel ? 'var(--agy-primary-soft)' : 'transparent' }}
                  onClick={() => navigate(`/sessions/${c.id}`)}
                >
                  {kids.length > 0 ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleExpand(c.id);
                      }}
                      className="mt-0.5 p-0.5 rounded hover:opacity-80 shrink-0"
                      style={{ color: 'var(--agy-fg-muted)' }}
                      aria-label="Toggle subagents"
                    >
                      {isExp ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    </button>
                  ) : (
                    <span className="w-4.5 shrink-0" />
                  )}

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <StatusDot status={c.status === 'RUNNING' ? 'running' : 'idle'} />
                        <span className="text-[13px] font-medium truncate">{c.title}</span>
                      </div>
                      <span className="text-[10.5px] tabular-nums shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
                        {formatRelativeTime(c.lastModifiedTime)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap mt-1">
                      <ModelBadge model={c.latestModel} />
                      {c.hasSwarm && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded font-medium" style={{ background: 'var(--agy-primary-soft)', color: 'var(--agy-primary)' }}>
                          swarm
                        </span>
                      )}
                      {kids.length > 0 && (
                        <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
                          {kids.length} child{kids.length > 1 ? 'ren' : ''}
                        </span>
                      )}
                      <span className="text-[10.5px] tabular-nums ml-auto" style={{ color: 'var(--agy-fg-faint)' }}>
                        {c.contextMetrics.utilizationPct.toFixed(0)}% ctx
                      </span>
                    </div>
                  </div>
                </div>

                {isExp && kids.length > 0 && (
                  <div className="pl-7 pr-2 pb-1.5 space-y-0.5">
                    {kids.map((k) => {
                      const kSel = k.id === selectedId;
                      return (
                        <button
                          key={k.id}
                          type="button"
                          onClick={() => navigate(`/sessions/${k.id}`)}
                          className="w-full text-left px-2 py-1.5 rounded-md transition-colors cursor-pointer"
                          style={{ background: kSel ? 'var(--agy-primary-soft)' : 'var(--agy-bg)' }}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="flex items-center gap-1.5 min-w-0 text-[12px]">
                              <StatusDot status={k.status === 'RUNNING' ? 'running' : k.killed ? 'killed' : 'idle'} />
                              <span className="truncate font-medium">{k.title}</span>
                            </span>
                            <span className="text-[10px] tabular-nums shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
                              {k.contextMetrics.utilizationPct.toFixed(0)}%
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <ModelBadge model={k.latestModel} />
                            <span className="text-[10px] uppercase" style={{ color: 'var(--agy-fg-faint)' }}>
                              {k.relation === 'side_question' ? 'side' : k.relation === 'swarm_worker' ? 'swarm' : k.subagentTypeName || 'sub'}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Right Detail & Inspector Pane */}
      <div className={`${showListOnMobile ? 'hidden md:flex' : 'flex'} flex-1 flex-col min-w-0 md:h-dvh md:overflow-y-auto`}>
        {!detail ? (
          <div className="flex-1 flex items-center justify-center p-8 text-center">
            <div className="space-y-2 max-w-sm">
              <Layers className="w-8 h-8 mx-auto" style={{ color: 'var(--agy-fg-faint)' }} />
              <div className="text-[14px] font-medium">Select a session</div>
              <p className="text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                Inspect live context window growth, compaction checkpoints, exact subagent models, step traces, task logs, and artifacts.
              </p>
            </div>
          </div>
        ) : (
          <div className="p-4 md:p-6 max-w-5xl w-full mx-auto space-y-4">
            {/* Mobile back button */}
            <button
              type="button"
              onClick={() => navigate('/sessions')}
              className="md:hidden inline-flex items-center gap-1.5 text-[12.5px]"
              style={{ color: 'var(--agy-primary)' }}
            >
              <ArrowLeft className="w-4 h-4" /> Back to sessions
            </button>

            {/* Header */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <StatusDot status={detail.status === 'RUNNING' ? 'running' : detail.killed ? 'killed' : 'idle'} />
                    <h2 className="text-[18px] font-semibold tracking-tight break-words">{detail.title}</h2>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap mt-1 text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>
                    <span>{detail.projectName}</span>
                    <span>·</span>
                    <span className="tabular-nums">{detail.stepCount} steps</span>
                    <span>·</span>
                    <span className="font-mono text-[11px]">{detail.id.slice(0, 8)}</span>
                    {detail.parentConversationId && (
                      <>
                        <span>·</span>
                        <Link to={`/sessions/${detail.parentConversationId}`} style={{ color: 'var(--agy-primary)' }}>
                          Parent ↑
                        </Link>
                      </>
                    )}
                    {detail.swarmId && (
                      <>
                        <span>·</span>
                        <Link to={`/swarms/${detail.swarmId}`} className="inline-flex items-center gap-1" style={{ color: 'var(--agy-primary)' }}>
                          <Network className="w-3 h-3" /> Swarm board
                        </Link>
                      </>
                    )}
                  </div>
                </div>
                <ModelBadge model={detail.latestModel} short={false} />
              </div>

              <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                <ContextGauge metrics={detail.contextMetrics} showCompactionBadge />
              </div>
            </div>

            {/* Tree Rollup Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="p-3 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                <div className="text-[11px]" style={{ color: 'var(--agy-fg-muted)' }}>Session Turns</div>
                <div className="text-[17px] font-semibold tabular-nums mt-0.5">{detail.cumulativeTokens.turns}</div>
              </div>
              <div className="p-3 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                <div className="text-[11px]" style={{ color: 'var(--agy-fg-muted)' }}>Session Non-Cached+Out</div>
                <div className="text-[17px] font-semibold tabular-nums mt-0.5">{formatTokens(detail.cumulativeTokens.nonCachedAndOutput)}</div>
              </div>
              <div className="p-3 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                <div className="text-[11px]" style={{ color: 'var(--agy-fg-muted)' }}>
                  Tree Rollup {detail.children.length + detail.sideQuestions.length > 0 ? `(+${detail.children.length + detail.sideQuestions.length})` : ''}
                </div>
                <div className="text-[17px] font-semibold tabular-nums mt-0.5">{formatTokens(detail.rolledUpTokens.nonCachedAndOutput)}</div>
              </div>
              <div className="p-3 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                <div className="text-[11px]" style={{ color: 'var(--agy-fg-muted)' }}>Errors / 429s</div>
                <div className="text-[17px] font-semibold tabular-nums mt-0.5" style={{ color: detail.quotaHitCount > 0 ? 'var(--agy-error)' : 'var(--agy-fg)' }}>
                  {detail.errorCount} / {detail.quotaHitCount}
                </div>
              </div>
            </div>

            {/* Tabs */}
            <div className="flex items-center gap-1 overflow-x-auto border-b pb-1" style={{ borderColor: 'var(--agy-border)' }}>
              {([
                ['overview', 'Overview', Layers],
                ['timeline', 'Timeline', FileText],
                ['tasks', 'Task Logs', Terminal],
                ['messages', 'Messages', Mail],
                ['files', `Files (${detail.touchedFiles.length})`, FileCode2],
                ['artifacts', 'Artifacts', ImageIcon],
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

            {/* Tab: Overview */}
            {tab === 'overview' && (
              <div className="space-y-4">
                <section className="p-4 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="text-[13.5px] font-semibold">Context Window Trajectory</h3>
                    <span className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                      {detail.contextCurve.length} points · dashed line = soft compaction (~{formatTokens(detail.contextMetrics.softCompactionLimit)})
                    </span>
                  </div>
                  {detail.contextCurve.length === 0 ? (
                    <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
                      No planner token points recorded yet.
                    </div>
                  ) : (
                    <div className="h-64 w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={detail.contextCurve} margin={{ top: 10, right: 12, left: 0, bottom: 0 }}>
                          <CartesianGrid stroke="var(--agy-border)" strokeDasharray="3 3" />
                          <XAxis
                            dataKey="stepIndex"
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
                            contentStyle={{
                              background: 'var(--agy-elevated)',
                              border: '1px solid var(--agy-border-strong)',
                              borderRadius: 8,
                              fontSize: 12,
                              color: 'var(--agy-fg)',
                            }}
                            formatter={(val: number, name: string) => [formatTokens(val), name]}
                            labelFormatter={(idx) => `Step #${idx}`}
                          />
                          <ReferenceLine
                            y={detail.contextMetrics.softCompactionLimit}
                            stroke="var(--agy-warning)"
                            strokeDasharray="4 4"
                            label={{ value: 'Compaction', fill: 'var(--agy-warning)', fontSize: 10, position: 'insideTopRight' }}
                          />
                          {detail.contextCurve
                            .filter((p) => p.isCheckpoint)
                            .map((cp) => (
                              <ReferenceLine
                                key={cp.stepIndex}
                                x={cp.stepIndex}
                                stroke="var(--agy-error)"
                                strokeDasharray="3 3"
                                label={{ value: 'Compact', fill: 'var(--agy-error)', fontSize: 10, position: 'top' }}
                              />
                            ))}
                          <Area
                            type="monotone"
                            dataKey="cacheReadTokens"
                            stackId="1"
                            stroke="#60a5fa"
                            fill="#60a5fa"
                            fillOpacity={0.22}
                            name="Cached"
                            isAnimationActive={false}
                          />
                          <Area
                            type="monotone"
                            dataKey="inputTokens"
                            stackId="1"
                            stroke="#3b82f6"
                            fill="#3b82f6"
                            fillOpacity={0.5}
                            name="Fresh Input"
                            isAnimationActive={false}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                </section>

                {detail.modelsUsed.length > 0 && (
                  <section className="p-4 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                    <h3 className="text-[13.5px] font-semibold mb-2">Models Used</h3>
                    <div className="flex flex-wrap gap-2">
                      {detail.modelsUsed.map((m) => <ModelBadge key={m} model={m} short={false} />)}
                    </div>
                  </section>
                )}

                {(detail.children.length > 0 || detail.sideQuestions.length > 0) && (
                  <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
                    <h3 className="text-[13.5px] font-semibold">
                      Subagents & Side Questions ({detail.children.length + detail.sideQuestions.length})
                    </h3>
                    <div className="table-wrapper responsive-table">
                      <table>
                        <thead>
                          <tr className="text-left text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                            <th className="py-2 px-2">Agent / Title</th>
                            <th className="py-2 px-2">Model</th>
                            <th className="py-2 px-2">Context</th>
                            <th className="py-2 px-2 text-right">Non-Cached+Out</th>
                            <th className="py-2 px-2 text-right">Steps</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
                          {[...detail.children, ...detail.sideQuestions].map((ch) => (
                            <tr key={ch.id} className="text-[12.5px]">
                              <td className="py-2 px-2">
                                <Link to={`/sessions/${ch.id}`} className="flex items-center gap-2 font-medium hover:underline">
                                  <StatusDot status={ch.status === 'RUNNING' ? 'running' : ch.killed ? 'killed' : 'idle'} />
                                  <span className="truncate max-w-[240px]">{ch.title}</span>
                                </Link>
                              </td>
                              <td className="py-2 px-2" data-label="Model"><ModelBadge model={ch.latestModel} /></td>
                              <td className="py-2 px-2 min-w-[140px]" data-label="Context">
                                <ContextGauge metrics={ch.contextMetrics} compact />
                              </td>
                              <td className="py-2 px-2 text-right tabular-nums" data-label="Non-Cached+Out">
                                {formatTokens(ch.cumulativeTokens.nonCachedAndOutput)}
                              </td>
                              <td className="py-2 px-2 text-right tabular-nums" data-label="Steps">
                                {ch.stepCount}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                )}

                {detail.quotaHits.length > 0 && (
                  <section className="p-4 rounded-xl border space-y-2" style={{ background: 'var(--agy-error-soft)', borderColor: 'var(--agy-error)' }}>
                    <h3 className="text-[13.5px] font-semibold flex items-center gap-1.5" style={{ color: 'var(--agy-error)' }}>
                      <AlertTriangle className="w-4 h-4" /> Quota / 429 Hits ({detail.quotaHits.length})
                    </h3>
                    {detail.quotaHits.map((q, i) => (
                      <div key={i} className="text-[12px] font-mono">
                        Step #{q.stepIndex} · {formatShortDateTime(q.timestamp)} — {q.snippet}
                      </div>
                    ))}
                  </section>
                )}
              </div>
            )}

            {/* Tab: On-demand Timeline */}
            {tab === 'timeline' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {['', 'USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT'].map((t) => (
                      <button
                        key={t || 'all'}
                        type="button"
                        onClick={() => setStepTypeFilter(t)}
                        className="px-2.5 py-1 rounded-md text-[11.5px] border cursor-pointer"
                        style={{
                          background: stepTypeFilter === t ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                          borderColor: stepTypeFilter === t ? 'var(--agy-primary)' : 'var(--agy-border)',
                          color: stepTypeFilter === t ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                        }}
                      >
                        {t || 'All'}
                      </button>
                    ))}
                  </div>
                  {stepsData && (
                    <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                      Showing {stepsData.steps.length} of {stepsData.totalSteps} steps (lazy-loaded)
                    </span>
                  )}
                </div>

                {!stepsData ? (
                  <div className="p-6 text-center text-[13px]" style={{ color: 'var(--agy-fg-muted)' }}>Loading steps…</div>
                ) : (
                  <div className="space-y-2">
                    {stepsData.steps.map((s) => (
                      <div key={s.stepIndex} className="step-item-cv p-3 rounded-xl border space-y-2" style={{ background: 'var(--agy-card)' }}>
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-2 text-[12px]">
                            <span className="font-mono text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'var(--agy-elevated)' }}>
                              #{s.stepIndex}
                            </span>
                            <span className="font-semibold">{s.type}</span>
                            {s.model && <ModelBadge model={s.model} />}
                            {s.exitCode !== null && s.exitCode !== 0 && (
                              <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}>
                                exit {s.exitCode}
                              </span>
                            )}
                          </div>
                          <span className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                            {s.inputTokens !== null ? `in ${formatTokens(s.inputTokens)} · cr ${formatTokens(s.cacheReadTokens)} · out ${formatTokens(s.outputTokens)} · ` : ''}
                            {formatShortDateTime(s.createdAt)}
                          </span>
                        </div>

                        {s.thinking && (
                          <details className="text-[12px]">
                            <summary className="cursor-pointer select-none" style={{ color: 'var(--agy-fg-muted)' }}>
                              Thinking trace
                            </summary>
                            <pre className="mt-1.5 p-2.5 rounded-lg overflow-x-auto whitespace-pre-wrap text-[11.5px]" style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg-2)' }}>
                              {s.thinking}
                            </pre>
                          </details>
                        )}

                        {s.toolCalls.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {s.toolCalls.map((tc, i) => (
                              <details key={i} className="text-[11.5px]">
                                <summary className="cursor-pointer px-2 py-0.5 rounded font-mono inline-block" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-2)' }}>
                                  {tc.name}
                                </summary>
                                <pre className="mt-1 p-2 rounded max-w-full overflow-x-auto text-[11px]" style={{ background: 'var(--agy-bg)' }}>
                                  {JSON.stringify(tc.args, null, 2)}
                                </pre>
                              </details>
                            ))}
                          </div>
                        )}

                        {s.error && (
                          <div className="p-2 rounded-lg text-[12px] font-mono" style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}>
                            {s.error}
                          </div>
                        )}

                        {(expandedStepFull[s.stepIndex] ?? s.content) && (
                          <pre className="p-2.5 rounded-lg text-[12px] whitespace-pre-wrap break-words max-h-80 overflow-y-auto" style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg-2)' }}>
                            {expandedStepFull[s.stepIndex] ?? s.content}
                          </pre>
                        )}

                        {s.truncatedFields.includes('content') && !expandedStepFull[s.stepIndex] && (
                          <button
                            type="button"
                            onClick={() => loadFullStep(s.stepIndex)}
                            className="text-[11.5px] cursor-pointer hover:underline"
                            style={{ color: 'var(--agy-primary)' }}
                          >
                            Load full untruncated content
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Tab: Task Logs */}
            {tab === 'tasks' && (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="rounded-xl border divide-y" style={{ background: 'var(--agy-card)' }}>
                  {!tasks && <div className="p-4 text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>Loading…</div>}
                  {tasks?.length === 0 && <div className="p-4 text-[12.5px]" style={{ color: 'var(--agy-fg-faint)' }}>No background task logs.</div>}
                  {tasks?.map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      onClick={() => openTaskLog(t.name)}
                      className="w-full text-left px-3 py-2.5 cursor-pointer"
                      style={{ background: selectedTask?.name === t.name ? 'var(--agy-primary-soft)' : 'transparent' }}
                    >
                      <div className="font-mono text-[12px] font-medium truncate">{t.name}</div>
                      <div className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                        {formatBytes(t.sizeBytes)} · {formatRelativeTime(t.mtime)}
                      </div>
                    </button>
                  ))}
                </div>
                <div className="md:col-span-2 rounded-xl border p-3" style={{ background: 'var(--agy-card)' }}>
                  {!selectedTask ? (
                    <div className="py-12 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
                      Select a task log to tail its last 64 KB.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-[12px]">
                        <span className="font-mono font-medium">{selectedTask.name}</span>
                        <span style={{ color: 'var(--agy-fg-faint)' }}>
                          {selectedTask.truncated ? `Tail of ${formatBytes(selectedTask.sizeBytes)}` : formatBytes(selectedTask.sizeBytes)}
                        </span>
                      </div>
                      <pre className="p-3 rounded-lg text-[11.5px] max-h-[60dvh] overflow-auto whitespace-pre-wrap" style={{ background: 'var(--agy-bg)' }}>
                        {selectedTask.content || '(empty log)'}
                      </pre>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Tab: Messages */}
            {tab === 'messages' && (
              <div className="space-y-2">
                {!messages && <div className="p-4 text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>Loading…</div>}
                {messages?.length === 0 && (
                  <div className="p-8 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
                    No inter-agent messages recorded.
                  </div>
                )}
                {messages?.map((m) => (
                  <div key={m.id} className="p-3.5 rounded-xl border space-y-1.5" style={{ background: 'var(--agy-card)' }}>
                    <div className="flex items-center justify-between gap-2 flex-wrap text-[12px]">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{m.title || `From ${m.sender.slice(0, 8)}`}</span>
                        {m.undelivered && (
                          <span className="px-1.5 py-0.5 rounded text-[10px]" style={{ background: 'var(--agy-warning-soft)', color: 'var(--agy-warning)' }}>
                            undelivered
                          </span>
                        )}
                        {!m.read && !m.undelivered && (
                          <span className="px-1.5 py-0.5 rounded text-[10px]" style={{ background: 'var(--agy-primary-soft)', color: 'var(--agy-primary)' }}>
                            unread
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                        {formatShortDateTime(m.timestamp)}
                      </span>
                    </div>
                    <pre className="p-2.5 rounded-lg text-[12px] whitespace-pre-wrap break-words max-h-60 overflow-y-auto" style={{ background: 'var(--agy-bg)' }}>
                      {m.content}
                    </pre>
                  </div>
                ))}
              </div>
            )}

            {/* Tab: Touched Files */}
            {tab === 'files' && (
              <div className="rounded-xl border divide-y" style={{ background: 'var(--agy-card)' }}>
                {detail.touchedFiles.length === 0 ? (
                  <div className="p-8 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
                    No file edit/write tool calls detected in this transcript.
                  </div>
                ) : (
                  detail.touchedFiles.map((fp) => (
                    <div key={fp} className="flex items-center gap-2 px-3.5 py-2 text-[12.5px] font-mono">
                      <FolderGit2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--agy-fg-faint)' }} />
                      <span className="truncate">{fp}</span>
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Tab: Artifacts */}
            {tab === 'artifacts' && (
              <div className="space-y-4">
                {!artifacts && <div className="p-4 text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>Loading…</div>}
                {artifacts?.length === 0 && (
                  <div className="p-8 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
                    No Markdown or image artifacts in this conversation's brain directory.
                  </div>
                )}

                {artifacts && artifacts.some((a) => a.kind === 'markdown') && (
                  <div className="space-y-2">
                    <h3 className="text-[13px] font-semibold">Documents</h3>
                    <div className="flex flex-wrap gap-2">
                      {artifacts.filter((a) => a.kind === 'markdown').map((a) => (
                        <button
                          key={a.relPath}
                          type="button"
                          onClick={() => openArtifactMd(a)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[12.5px] cursor-pointer"
                          style={{
                            background: selectedMd?.name === a.name ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                            borderColor: 'var(--agy-border)',
                          }}
                        >
                          <FileText className="w-3.5 h-3.5" />
                          <span>{a.name}</span>
                          <span className="text-[10.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                            {formatBytes(a.sizeBytes)}
                          </span>
                        </button>
                      ))}
                    </div>
                    {selectedMd && (
                      <div className="p-5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                        <div className="text-[12px] font-mono mb-3 pb-2 border-b" style={{ color: 'var(--agy-fg-muted)' }}>
                          {selectedMd.name}
                        </div>
                        <MarkdownView content={selectedMd.content} />
                      </div>
                    )}
                  </div>
                )}

                {artifacts && artifacts.some((a) => a.kind === 'image') && (
                  <div className="space-y-2">
                    <h3 className="text-[13px] font-semibold">Images & Screenshots</h3>
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                      {artifacts.filter((a) => a.kind === 'image').map((img) => (
                        <button
                          key={img.relPath}
                          type="button"
                          onClick={() => setLightbox({ src: apiUrl(img.url.replace(/^\/api/, '/api')), caption: img.name })}
                          className="group rounded-xl border overflow-hidden text-left cursor-pointer"
                          style={{ background: 'var(--agy-card)' }}
                        >
                          <div className="aspect-video overflow-hidden" style={{ background: 'var(--agy-bg)' }}>
                            <img
                              src={img.url}
                              alt={img.name}
                              loading="lazy"
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                            />
                          </div>
                          <div className="px-2 py-1.5 text-[11px] truncate" style={{ color: 'var(--agy-fg-muted)' }}>
                            {img.name}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <LightboxDialog
        open={Boolean(lightbox)}
        src={lightbox?.src || ''}
        caption={lightbox?.caption}
        onClose={() => setLightbox(null)}
      />
    </div>
  );
}
