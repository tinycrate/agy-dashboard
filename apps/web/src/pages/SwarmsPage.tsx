import type {
  SwarmBoardMessage,
  SwarmBoardResponse,
  SwarmDetail,
  SwarmSummary,
} from '@agy-dashboard/shared';
import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeft,
  Image as ImageIcon,
  Layers,
  MessageSquare,
  Network,
  Search,
  Users,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ContextGauge } from '../components/ContextGauge';
import { ErrorBanner } from '../components/ErrorBanner';
import { LightboxDialog } from '../components/LightboxDialog';
import { MarkdownView } from '../components/MarkdownView';
import { ModelBadge } from '../components/ModelBadge';
import { StatusDot } from '../components/StatusDot';
import { apiFetch, apiFetchSWR, getBasePath, getCached } from '../lib/api';
import { useDelayedFlag } from '../lib/useDelayedFlag';
import { useResizableSidebar } from '../lib/useResizableSidebar';
import { formatRelativeTime, formatShortDateTime } from '../lib/format';

interface SwarmsPageProps {
  streamVersion: number;
}

type SwarmTab = 'overview' | 'roster' | 'board' | 'graph' | 'screenshots';
type SwarmStatusFilter = 'all' | 'active' | 'attention';
type BoardOrder = 'desc' | 'asc';

const BOARD_ORDER_KEY = 'agy-swarm-board-order';
const SWARMS_LAST_ID_KEY = 'agy-swarms-last-id';
const SWARMS_LAST_TAB_KEY = 'agy-swarms-last-tab';
const BOARD_PAGE_LIMIT = 200;

function readSavedSwarmTab(): SwarmTab {
  try {
    const raw = localStorage.getItem(SWARMS_LAST_TAB_KEY);
    if (raw === 'overview' || raw === 'roster' || raw === 'board' || raw === 'graph' || raw === 'screenshots') {
      return raw;
    }
  } catch {
    // ignore
  }
  return 'overview';
}

function saveSwarmTab(next: SwarmTab): void {
  try {
    localStorage.setItem(SWARMS_LAST_TAB_KEY, next);
  } catch {
    // ignore
  }
}

function readSavedSwarmId(): string | null {
  try {
    const raw = localStorage.getItem(SWARMS_LAST_ID_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function saveSwarmId(id: string): void {
  try {
    localStorage.setItem(SWARMS_LAST_ID_KEY, id);
  } catch {
    // ignore
  }
}

function readInitialBoardOrder(): BoardOrder {
  try {
    return localStorage.getItem(BOARD_ORDER_KEY) === 'asc' ? 'asc' : 'desc';
  } catch {
    return 'desc';
  }
}

function sortSwarmsDesc(a: SwarmSummary, b: SwarmSummary): number {
  const aActive = a.activeCount > 0 ? 1 : 0;
  const bActive = b.activeCount > 0 ? 1 : 0;
  if (aActive !== bActive) return bActive - aActive;
  const aMs = Date.parse(a.lastMessageAt || a.createdAt || '');
  const bMs = Date.parse(b.lastMessageAt || b.createdAt || '');
  return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0);
}

function swarmStatusDot(s: SwarmSummary): 'error' | 'stuck' | 'running' | 'idle' {
  if (s.errorCount > 0) return 'error';
  if (s.stuckCount > 0) return 'stuck';
  if (s.activeCount > 0) return 'running';
  return 'idle';
}

export function SwarmsPage({ streamVersion }: SwarmsPageProps) {
  const { id: routeId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 768px)').matches
      : true,
  );
  const {
    paneRef: sidebarPaneRef,
    width: sidebarWidth,
    isDragging: isResizingSidebar,
    handleProps: sidebarResizeHandleProps,
  } = useResizableSidebar<HTMLElement>({ storageKey: 'agy-swarms-sidebar-w' });
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    setIsDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const listEndpoint = '/api/swarms';
  const [swarms, setSwarms] = useState<SwarmSummary[]>(
    () => getCached<{ swarms: SwarmSummary[] }>(listEndpoint)?.swarms ?? [],
  );
  const [hasLoadedList, setHasLoadedList] = useState(() => Boolean(getCached(listEndpoint)));
  const [listError, setListError] = useState<string | null>(null);
  const [listRetryCount, setListRetryCount] = useState(0);
  const [swarmSearch, setSwarmSearch] = useState('');
  const [swarmStatusFilter, setSwarmStatusFilter] = useState<SwarmStatusFilter>('all');

  const sortedSwarms = useMemo(() => [...swarms].sort(sortSwarmsDesc), [swarms]);
  const filteredSwarms = useMemo(() => {
    const q = swarmSearch.trim().toLowerCase();
    return sortedSwarms.filter((s) => {
      if (swarmStatusFilter === 'active' && s.activeCount <= 0) return false;
      if (swarmStatusFilter === 'attention' && s.stuckCount + s.errorCount <= 0) return false;
      if (q) {
        const hay = `${s.title} ${s.planGoalTitle ?? ''} ${s.id}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sortedSwarms, swarmSearch, swarmStatusFilter]);

  const showListOnMobile = !routeId;
  const savedSwarmId = readSavedSwarmId();
  const fallbackSwarmId =
    savedSwarmId && sortedSwarms.some((s) => s.id === savedSwarmId)
      ? savedSwarmId
      : sortedSwarms[0]?.id;
  const activeId = routeId || (isDesktop ? fallbackSwarmId : undefined);
  const detailEndpoint = activeId ? `/api/swarms/${activeId}` : null;
  const [detail, setDetail] = useState<SwarmDetail | null>(() =>
    detailEndpoint ? getCached<SwarmDetail>(detailEndpoint) : null,
  );
  const [detailLoading, setDetailLoading] = useState<boolean>(
    () => Boolean(detailEndpoint && !getCached<SwarmDetail>(detailEndpoint)),
  );
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailRetryCount, setDetailRetryCount] = useState(0);
  const showDetailColdLoading = useDelayedFlag(detailLoading && detail !== null, 120);

  const [board, setBoard] = useState<SwarmBoardResponse | null>(null);
  const [overviewBoard, setOverviewBoard] = useState<SwarmBoardResponse | null>(null);
  const [olderMessages, setOlderMessages] = useState<SwarmBoardMessage[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const hasLoadedOlderRef = useRef(false);
  hasLoadedOlderRef.current = olderMessages.length > 0;
  const [boardOrder, setBoardOrder] = useState<BoardOrder>(readInitialBoardOrder);
  const [tab, setTab] = useState<SwarmTab>(() => {
    const t = searchParams.get('tab');
    if (t === 'overview' || t === 'roster' || t === 'board' || t === 'graph' || t === 'screenshots') return t;
    if (searchParams.get('msg')) return 'board';
    return readSavedSwarmTab();
  });

  useEffect(() => {
    if (routeId) saveSwarmId(routeId);
  }, [routeId]);

  useEffect(() => {
    saveSwarmTab(tab);
  }, [tab]);
  const [channel, setChannel] = useState('all');
  const [agentFilter, setAgentFilter] = useState('');
  const [boardQuery, setBoardQuery] = useState('');
  const [debouncedBoardQuery, setDebouncedBoardQuery] = useState('');
  const [hoveredNode, setHoveredNode] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; caption: string } | null>(null);
  const [pendingMsgSeq, setPendingMsgSeq] = useState<number | null>(() => {
    const raw = searchParams.get('msg');
    return raw && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : null;
  });
  const [flashMsgSeq, setFlashMsgSeq] = useState<number | null>(null);
  const boardMsgRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const flashMsgTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (flashMsgTimerRef.current !== null) window.clearTimeout(flashMsgTimerRef.current);
    };
  }, []);

  // Sync deep-link ?tab=...&msg=... query params on navigation
  const searchParamsStr = searchParams.toString();
  useEffect(() => {
    const rawMsg = searchParams.get('msg');
    const msgNum = rawMsg && /^\d+$/.test(rawMsg) ? Number.parseInt(rawMsg, 10) : null;
    const t = searchParams.get('tab');
    if (msgNum !== null) {
      setTab('board');
      setChannel('all');
      setAgentFilter('');
      setBoardQuery('');
      setDebouncedBoardQuery('');
      setPendingMsgSeq(msgNum);
    } else if (t === 'overview' || t === 'roster' || t === 'board' || t === 'graph' || t === 'screenshots') {
      setTab(t);
    }
  }, [activeId, searchParamsStr, searchParams]);

  // Reset filters and hover state whenever the active swarm changes (keep prior board mounted while cold-fetching)
  useEffect(() => {
    setChannel('all');
    setAgentFilter('');
    setBoardQuery('');
    setDebouncedBoardQuery('');
    setHoveredNode(null);
    if (activeId) {
      const cachedOverview = getCached<SwarmBoardResponse>(`/api/swarms/${activeId}/board?limit=5`);
      if (cachedOverview) setOverviewBoard(cachedOverview);
      const cachedBoard = getCached<SwarmBoardResponse>(`/api/swarms/${activeId}/board?limit=${BOARD_PAGE_LIMIT}`);
      if (cachedBoard) setBoard(cachedBoard);
    } else {
      setBoard(null);
      setOverviewBoard(null);
    }
    setOlderMessages([]);
    setHasMoreOlder(false);
    setLoadingOlder(false);
  }, [activeId]);

  useEffect(() => {
    setOlderMessages([]);
    setHasMoreOlder(false);
    setLoadingOlder(false);
  }, [channel, agentFilter, debouncedBoardQuery]);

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
        setListError(null);
        setHasLoadedList(true);
        const sorted = [...res.swarms].sort(sortSwarmsDesc);
        if (!routeId && isDesktop && sorted[0]) {
          navigate(`/swarms/${sorted[0].id}`, { replace: true });
        }
      })
      .catch((err) => {
        if (!active) return;
        setListError(String(err));
        setHasLoadedList(true);
      });
    return () => {
      active = false;
    };
  }, [streamVersion, routeId, isDesktop, navigate, listRetryCount]);

  useEffect(() => {
    if (!activeId || !detailEndpoint) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    const cached = getCached<SwarmDetail>(detailEndpoint);
    if (cached) {
      setDetail(cached);
      setDetailError(null);
      setDetailLoading(false);
    } else {
      setDetailError(null);
      setDetailLoading(true);
    }
    let active = true;
    apiFetchSWR<SwarmDetail>(detailEndpoint, streamVersion)
      .then((res) => {
        if (!active) return;
        setDetail(res);
        setDetailError(null);
        setDetailLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setDetailError(String(err));
        if (!cached) setDetail((prev) => prev ?? null);
        setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeId, detailEndpoint, streamVersion, detailRetryCount]);

  // Lightweight live board preview for Overview tab (independent of full board pagination state)
  useEffect(() => {
    if (!activeId || tab !== 'overview' || !detail || detail.headSeq <= 0) return;
    const overviewEndpoint = `/api/swarms/${activeId}/board?limit=5`;
    const cached = getCached<SwarmBoardResponse>(overviewEndpoint);
    if (cached) setOverviewBoard(cached);
    let active = true;
    apiFetchSWR<SwarmBoardResponse>(overviewEndpoint, streamVersion)
      .then((res) => {
        if (active) setOverviewBoard(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeId, tab, detail?.headSeq, streamVersion]);

  useEffect(() => {
    if (!activeId || tab !== 'board') return;
    const params = new URLSearchParams({ limit: String(BOARD_PAGE_LIMIT) });
    if (channel !== 'all') params.set('channel', channel);
    if (agentFilter) params.set('agent', agentFilter);
    const trimmedQ = debouncedBoardQuery.trim();
    if (trimmedQ) params.set('q', trimmedQ);
    const boardEndpoint = `/api/swarms/${activeId}/board?${params.toString()}`;

    const applyBoard = (res: SwarmBoardResponse) => {
      setBoard(res);
      if (!hasLoadedOlderRef.current) {
        setHasMoreOlder(res.messages.length >= BOARD_PAGE_LIMIT && (res.messages[0]?.seq ?? 0) > 1);
      }
    };

    const cached = getCached<SwarmBoardResponse>(boardEndpoint);
    if (cached) applyBoard(cached);
    let active = true;
    apiFetchSWR<SwarmBoardResponse>(boardEndpoint, streamVersion)
      .then((res) => {
        if (active) applyBoard(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeId, tab, channel, agentFilter, debouncedBoardQuery, streamVersion]);

  const mergedMessages = useMemo(() => {
    const bySeq = new Map<number, SwarmBoardMessage>();
    for (const m of olderMessages) bySeq.set(m.seq, m);
    for (const m of board?.messages ?? []) bySeq.set(m.seq, m);
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }, [olderMessages, board]);

  const displayedMessages = useMemo(
    () => (boardOrder === 'desc' ? [...mergedMessages].reverse() : mergedMessages),
    [mergedMessages, boardOrder],
  );

  const memberConvByName = useMemo(() => {
    const map = new Map<string, string>();
    if (!detail) return map;
    if (detail.coordinatorConvId) {
      map.set('coordinator', detail.coordinatorConvId);
    }
    for (const m of detail.members) {
      if (m.name && m.conversationId) {
        map.set(m.name.toLowerCase(), m.conversationId);
      }
    }
    return map;
  }, [detail]);

  // Scroll to and flash deep-linked board message (?msg=<seq>), paging back if needed
  useEffect(() => {
    if (pendingMsgSeq === null || tab !== 'board' || !activeId) return;
    if (mergedMessages.some((m) => m.seq === pendingMsgSeq)) {
      const targetSeq = pendingMsgSeq;
      setPendingMsgSeq(null);
      window.requestAnimationFrame(() => {
        const el = boardMsgRefs.current.get(targetSeq);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.focus({ preventScroll: true });
        }
        setFlashMsgSeq(targetSeq);
        if (flashMsgTimerRef.current !== null) window.clearTimeout(flashMsgTimerRef.current);
        flashMsgTimerRef.current = window.setTimeout(() => setFlashMsgSeq(null), 1450);
      });
      return;
    }
    if (board === null) return;
    if (mergedMessages.length > 0 && pendingMsgSeq < mergedMessages[0]!.seq && hasMoreOlder && !loadingOlder) {
      void loadOlderMessages();
    } else if (!hasMoreOlder) {
      setPendingMsgSeq(null);
    }
  }, [pendingMsgSeq, tab, activeId, mergedMessages, board, hasMoreOlder, loadingOlder]);

  const toggleBoardOrder = () => {
    setBoardOrder((prev) => {
      const next: BoardOrder = prev === 'desc' ? 'asc' : 'desc';
      try {
        localStorage.setItem(BOARD_ORDER_KEY, next);
      } catch {
        // ignore storage failures
      }
      return next;
    });
  };

  const loadOlderMessages = async () => {
    if (!activeId || loadingOlder || mergedMessages.length === 0) return;
    const oldestSeq = mergedMessages[0]!.seq;
    if (oldestSeq <= 1) {
      setHasMoreOlder(false);
      return;
    }
    setLoadingOlder(true);
    try {
      const params = new URLSearchParams({
        limit: String(BOARD_PAGE_LIMIT),
        beforeSeq: String(oldestSeq),
      });
      if (channel !== 'all') params.set('channel', channel);
      if (agentFilter) params.set('agent', agentFilter);
      const trimmedQ = debouncedBoardQuery.trim();
      if (trimmedQ) params.set('q', trimmedQ);
      const res = await apiFetch<SwarmBoardResponse>(`/api/swarms/${activeId}/board?${params.toString()}`);
      if (res.messages.length === 0) {
        setHasMoreOlder(false);
      } else {
        setOlderMessages((prev) => {
          const bySeq = new Map<number, SwarmBoardMessage>();
          for (const m of res.messages) bySeq.set(m.seq, m);
          for (const m of prev) bySeq.set(m.seq, m);
          return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
        });
        setHasMoreOlder(res.messages.length >= BOARD_PAGE_LIMIT && res.messages[0]!.seq > 1);
      }
    } catch {
      // ignore transient error
    } finally {
      setLoadingOlder(false);
    }
  };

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

  if (listError && swarms.length === 0) {
    return (
      <div className="p-4 md:p-6 max-w-4xl mx-auto">
        <ErrorBanner
          message={`Failed to load swarms: ${listError}`}
          onRetry={() => {
            setListError(null);
            setHasLoadedList(false);
            setListRetryCount((c) => c + 1);
          }}
        />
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
    <div className="flex flex-col md:flex-row h-full md:h-dvh md:-mb-6">
      {/* Left Split-Pane Swarm List */}
      <aside
        ref={sidebarPaneRef}
        className={`${showListOnMobile ? 'flex' : 'hidden'} md:flex flex-col ${sidebarWidth !== null && isDesktop ? '' : 'md:w-80 lg:w-96'} md:shrink-0 border-r min-h-0 md:h-dvh`}
        style={{
          background: 'var(--agy-card)',
          borderColor: 'var(--agy-border)',
          width: isDesktop && sidebarWidth !== null ? `${sidebarWidth}px` : undefined,
        }}
      >
        <div className="p-3 border-b space-y-2.5 shrink-0" style={{ borderColor: 'var(--agy-border)' }}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h1 className="text-[16px] font-semibold tracking-tight">Swarms</h1>
              <span
                className="px-1.5 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums"
                style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg-muted)' }}
              >
                {swarms.length}
              </span>
            </div>
          </div>

          <div className="relative">
            <Search
              className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--agy-fg-faint)' }}
            />
            <input
              type="search"
              value={swarmSearch}
              onChange={(e) => setSwarmSearch(e.target.value)}
              placeholder="Filter swarms…"
              aria-label="Filter swarms"
              className="w-full pl-8 pr-2.5 py-1.5 rounded-lg border text-[12.5px]"
              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
            />
          </div>

          <div
            className="inline-flex p-0.5 rounded-lg border"
            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
            role="group"
            aria-label="Filter swarms by status"
          >
            {([
              ['all', 'All'],
              ['active', 'Active'],
              ['attention', 'Attention'],
            ] as const).map(([key, label]) => {
              const active = swarmStatusFilter === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSwarmStatusFilter(key)}
                  className="px-2.5 py-1 rounded-md text-[11.5px] font-medium cursor-pointer transition-colors"
                  style={{
                    background: active ? 'var(--agy-primary-soft)' : 'transparent',
                    color: active ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y" style={{ borderColor: 'var(--agy-border)' }}>
          {filteredSwarms.length === 0 ? (
            <div className="p-6 text-center text-[12.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
              No swarms match the current filter.
            </div>
          ) : (
            filteredSwarms.map((s) => {
              const isSel = s.id === activeId;
              const ts = s.lastMessageAt || s.createdAt;
              return (
                <Link
                  key={s.id}
                  to={`/swarms/${s.id}`}
                  className="block w-full text-left px-3 py-2.5 transition-colors cursor-pointer space-y-1"
                  style={{ background: isSel ? 'var(--agy-primary-soft)' : 'transparent' }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusDot status={swarmStatusDot(s)} />
                    <span className="text-[13px] font-medium truncate flex-1">{s.title}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums pl-4" style={{ color: 'var(--agy-fg-muted)' }}>
                    <span className="truncate">
                      {s.memberCount} agents
                      {s.activeCount > 0 ? ` · ${s.activeCount} active` : ''}
                      {' · '}#{s.headSeq} msgs
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {s.errorCount > 0 && (
                        <span
                          className="px-1.5 py-0.2 rounded-full text-[10px] font-semibold"
                          style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}
                          title={`${s.errorCount} error(s)`}
                        >
                          {s.errorCount} err
                        </span>
                      )}
                      {s.totalUnread > 0 && (
                        <span
                          className="px-1.5 py-0.2 rounded-full text-[10px] font-semibold"
                          style={{ background: 'var(--agy-warning-soft)', color: 'var(--agy-warning)' }}
                          title={`${s.totalUnread} unread message(s)`}
                        >
                          {s.totalUnread}
                        </span>
                      )}
                      {ts && (
                        <span style={{ color: 'var(--agy-fg-faint)' }} title={formatShortDateTime(ts)}>
                          {formatRelativeTime(ts)}
                        </span>
                      )}
                    </div>
                  </div>
                </Link>
              );
            })
          )}
        </div>
      </aside>

      {/* Desktop Sidebar Drag Resize Handle */}
      <div
        {...sidebarResizeHandleProps}
        className="hidden md:flex items-stretch justify-center w-1.5 -ml-[3px] -mr-[3px] z-20 shrink-0 cursor-col-resize select-none group"
      >
        <div
          className={`w-[2px] transition-opacity ${isResizingSidebar ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'}`}
          style={{ background: isResizingSidebar ? 'var(--agy-fg-faint)' : 'var(--agy-border-strong)' }}
        />
      </div>

      {/* Right Detail Pane */}
      <div className={`${showListOnMobile ? 'hidden md:flex' : 'flex'} flex-1 flex-col min-w-0 md:h-dvh md:overflow-y-auto relative`}>
        {showDetailColdLoading && (
          <div className="cold-loading-bar-overlay" role="status" aria-label="Loading swarm">
            <div className="cold-loading-bar" />
          </div>
        )}
        <div className={`p-4 md:p-6 max-w-6xl w-full mx-auto space-y-4 ${showDetailColdLoading ? 'is-revalidating' : ''}`}>
          <div className="md:hidden">
            <Link
              to="/swarms"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[12.5px] font-medium cursor-pointer"
              style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to swarms</span>
            </Link>
          </div>

          {!detail && detailError && (
            <ErrorBanner
              message={`Failed to load swarm: ${detailError}`}
              onRetry={() => {
                setDetailError(null);
                setDetailLoading(true);
                setDetailRetryCount((c) => c + 1);
              }}
            />
          )}

          {!detail && !detailError && (
            <div className="p-12 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
              {activeId ? 'Loading swarm…' : 'Select a swarm from the left panel.'}
            </div>
          )}

          {detail && (
            <>
              <div>
                <h2 className="text-[20px] font-semibold tracking-tight">{detail.title}</h2>
                <p className="text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                  {detail.memberCount} members · #{detail.headSeq} messages
                  {detail.activeCount > 0 ? ` · ${detail.activeCount} active` : ''}
                  {detail.lastMessageAt ? ` · updated ${formatRelativeTime(detail.lastMessageAt)}` : ''}
                </p>
              </div>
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

              {detail.headSeq > 0 && (
                <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-baseline gap-2">
                      <h3 className="text-[13.5px] font-semibold">Latest Board Activity</h3>
                      <span className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                        Latest {Math.min(5, overviewBoard?.messages.length || detail.headSeq)} of {detail.headSeq}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTab('board')}
                      className="text-[11.5px] font-medium hover:underline cursor-pointer"
                      style={{ color: 'var(--agy-primary)' }}
                    >
                      View full board →
                    </button>
                  </div>

                  {!overviewBoard ? (
                    <div className="space-y-2 py-1" aria-label="Loading latest board messages">
                      <div className="h-10 rounded-lg animate-pulse" style={{ background: 'var(--agy-bg)' }} />
                      <div className="h-10 rounded-lg animate-pulse" style={{ background: 'var(--agy-bg)' }} />
                    </div>
                  ) : overviewBoard.messages.length === 0 ? (
                    <div className="text-[12.5px] py-2" style={{ color: 'var(--agy-fg-faint)' }}>
                      No board messages yet.
                    </div>
                  ) : (
                    <div className="divide-y rounded-lg border overflow-hidden" style={{ borderColor: 'var(--agy-border)', background: 'var(--agy-bg)' }}>
                      {[...overviewBoard.messages]
                        .reverse()
                        .slice(0, 5)
                        .map((msg) => (
                          <button
                            key={msg.seq}
                            type="button"
                            onClick={() => setTab('board')}
                            className="w-full text-left px-3 py-2.5 space-y-1 hover:opacity-90 transition-opacity cursor-pointer"
                          >
                            <div className="flex items-center justify-between gap-2 text-[11.5px]">
                              <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                <span
                                  className="font-mono text-[10.5px] px-1.5 py-0.2 rounded"
                                  style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}
                                >
                                  #{msg.seq}
                                </span>
                                <span
                                  className="text-[10.5px] px-1.5 py-0.2 rounded"
                                  style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-2)' }}
                                >
                                  #{msg.channel}
                                </span>
                                <span className="font-mono font-semibold" style={{ color: 'var(--agy-primary)' }}>
                                  @{msg.agent}
                                </span>
                              </div>
                              <span
                                className="text-[10.5px] tabular-nums shrink-0"
                                style={{ color: 'var(--agy-fg-faint)' }}
                                title={formatShortDateTime(msg.time)}
                              >
                                {formatRelativeTime(msg.time)}
                              </span>
                            </div>
                            <p
                              className="text-[12px] leading-snug line-clamp-2 whitespace-pre-wrap break-words"
                              style={{ color: 'var(--agy-fg-2)' }}
                            >
                              {msg.text}
                            </p>
                          </button>
                        ))}
                    </div>
                  )}
                </section>
              )}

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
                <button
                  type="button"
                  onClick={toggleBoardOrder}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[12px] font-medium whitespace-nowrap cursor-pointer"
                  style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
                  title="Toggle message sort order"
                >
                  <ArrowDownUp className="w-3 h-3" />
                  <span>{boardOrder === 'desc' ? 'Newest first' : 'Oldest first'}</span>
                </button>
              </div>

              <div className="space-y-2">
                {!board && <div className="p-6 text-center text-[13px]" style={{ color: 'var(--agy-fg-muted)' }}>Loading board…</div>}
                {board && displayedMessages.length === 0 && (
                  <div className="p-8 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
                    No board messages match the active filter.
                  </div>
                )}
                {boardOrder === 'asc' && hasMoreOlder && displayedMessages.length > 0 && (
                  <button
                    type="button"
                    disabled={loadingOlder}
                    onClick={() => void loadOlderMessages()}
                    className="w-full py-2 rounded-xl border text-[12px] font-medium cursor-pointer disabled:opacity-60"
                    style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-muted)' }}
                  >
                    {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
                  </button>
                )}
                {displayedMessages.map((msg) => {
                  const isFlashing = flashMsgSeq === msg.seq;
                  const senderConvId = memberConvByName.get(msg.agent.toLowerCase()) ?? null;
                  const senderMsgUrl = senderConvId
                    ? `/sessions/${encodeURIComponent(senderConvId)}?tab=messages&boardSeq=${msg.seq}`
                    : null;
                  return (
                  <div
                    key={msg.seq}
                    ref={(el) => {
                      if (el) boardMsgRefs.current.set(msg.seq, el);
                      else boardMsgRefs.current.delete(msg.seq);
                    }}
                    tabIndex={-1}
                    className={`p-3.5 rounded-xl border space-y-2 outline-none ${isFlashing ? 'agy-jump-flash' : ''}`}
                    style={{ background: 'var(--agy-card)' }}
                  >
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
                      {senderMsgUrl ? (
                        <Link
                          to={senderMsgUrl}
                          onClick={(e) => {
                            if (
                              detail &&
                              e.button === 0 &&
                              !e.metaKey &&
                              !e.ctrlKey &&
                              !e.shiftKey &&
                              !e.altKey &&
                              typeof window !== 'undefined'
                            ) {
                              const bp = getBasePath();
                              window.history.replaceState(
                                window.history.state,
                                '',
                                `${bp}/swarms/${encodeURIComponent(detail.id)}?tab=board&msg=${msg.seq}`,
                              );
                            }
                          }}
                          className="text-[11px] tabular-nums hover:underline"
                          style={{ color: 'var(--agy-fg-faint)' }}
                          title={`${formatShortDateTime(msg.time)} · Open #${msg.seq} in @${msg.agent}'s Messages`}
                        >
                          {formatRelativeTime(msg.time)}
                        </Link>
                      ) : (
                        <span className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }} title={formatShortDateTime(msg.time)}>
                          {formatRelativeTime(msg.time)}
                        </span>
                      )}
                    </div>
                    <MarkdownView content={msg.text} compact />
                  </div>
                  );
                })}
                {boardOrder === 'desc' && hasMoreOlder && displayedMessages.length > 0 && (
                  <button
                    type="button"
                    disabled={loadingOlder}
                    onClick={() => void loadOlderMessages()}
                    className="w-full py-2 rounded-xl border text-[12px] font-medium cursor-pointer disabled:opacity-60"
                    style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-muted)' }}
                  >
                    {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
                  </button>
                )}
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
        </div>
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
