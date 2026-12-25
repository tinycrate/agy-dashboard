import type {
  AgentMessageItem,
  BrainArtifact,
  ConversationDetail,
  ConversationSummary,
  StepItem,
  StepMinimapItem,
  StepsResponse,
  TaskLogContentResponse,
  TaskLogSummary,
} from '@agy-dashboard/shared';
import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileCode2,
  FileText,
  FolderGit2,
  Image as ImageIcon,
  Layers,
  Mail,
  Network,
  Terminal,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { CacheHitPopover } from '../components/CacheHitPopover';
import { ContextGauge } from '../components/ContextGauge';
import { ContextTrajectoryChart } from '../components/ContextTrajectoryChart';
import { LightboxDialog } from '../components/LightboxDialog';
import { MarkdownView } from '../components/MarkdownView';
import { ModelBadge } from '../components/ModelBadge';
import { SessionGanttChart } from '../components/SessionGanttChart';
import { StatusDot } from '../components/StatusDot';
import { StepSwimlaneMinimap } from '../components/StepSwimlaneMinimap';
import { apiFetch, apiFetchSWR, getCached } from '../lib/api';
import {
  formatBytes,
  formatRelativeTime,
  formatShortDateTime,
  formatTokens,
  formatUsd,
  hitRateColor,
  hitRateSoftBg,
} from '../lib/format';

interface SessionsPageProps {
  streamVersion: number;
}

type InspectorTab = 'overview' | 'timeline' | 'tasks' | 'messages' | 'files' | 'artifacts';
type TimelineOrder = 'desc' | 'asc';

const TIMELINE_ORDER_KEY = 'agy-timeline-order';
const TIMELINE_COMPACT_KEY = 'agy-timeline-compact';
const STEP_CHUNK_SIZE = 60;
const STEP_MAX_WINDOW = 240;

interface TimelineWindow {
  steps: StepItem[];
  startOffset: number;
  totalSteps: number;
  order: TimelineOrder;
  queryKey: string;
}

interface JumpRequest {
  offset: number;
  targetStep: number | null;
  seq: number;
  scrollEdge?: 'top' | 'bottom';
}

function dedupeByStepIndex(items: StepItem[]): StepItem[] {
  const seen = new Set<number>();
  const out: StepItem[] = [];
  for (const s of items) {
    if (seen.has(s.stepIndex)) continue;
    seen.add(s.stepIndex);
    out.push(s);
  }
  return out;
}

function readSavedOrder(): TimelineOrder {
  try {
    return localStorage.getItem(TIMELINE_ORDER_KEY) === 'asc' ? 'asc' : 'desc';
  } catch {
    return 'desc';
  }
}

function readSavedCompact(): boolean {
  try {
    return localStorage.getItem(TIMELINE_COMPACT_KEY) === 'true';
  } catch {
    return false;
  }
}

function formatCompactArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return '';
  const summary = args.toolSummary ?? args.Path ?? args.CommandLine ?? args.query;
  if (typeof summary === 'string') return summary.replace(/^"|"$/g, '').slice(0, 60);
  const first = Object.entries(args)[0];
  return first ? `${first[0]}=${String(first[1]).slice(0, 40)}` : '';
}

/**
 * Programmatically scrolls the single active scroller to an exact offset
 * and resolves on scrollend, 120ms scroll-idle debounce, or 900ms safety cap.
 */
function scrollToPositionAsync(
  scroller: HTMLElement | null,
  top: number,
  behavior: ScrollBehavior,
): Promise<void> {
  const target: HTMLElement | Window = scroller ?? window;
  target.scrollTo({ top, behavior });
  if (behavior === 'instant') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let idleId = 0;
    let maxId = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(idleId);
      window.clearTimeout(maxId);
      target.removeEventListener('scrollend', finish);
      target.removeEventListener('scroll', onScroll);
      resolve();
    };
    const onScroll = () => {
      window.clearTimeout(idleId);
      idleId = window.setTimeout(finish, 120);
    };
    target.addEventListener('scrollend', finish, { once: true });
    target.addEventListener('scroll', onScroll, { passive: true });
    idleId = window.setTimeout(finish, 120);
    maxId = window.setTimeout(finish, 900);
  });
}

export function SessionsPage({ streamVersion }: SessionsPageProps) {
  const { id: selectedId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const listEndpoint = '/api/conversations?includeSubagents=true';
  const [list, setList] = useState<ConversationSummary[]>(
    () => getCached<{ conversations: ConversationSummary[] }>(listEndpoint)?.conversations ?? [],
  );
  const [listLoaded, setListLoaded] = useState(() => Boolean(getCached(listEndpoint)));
  const [projectFilter, setProjectFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'RUNNING' | 'SWARM'>('all');
  const [searchText, setSearchText] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const detailEndpoint = selectedId ? `/api/conversations/${selectedId}` : null;
  const [detail, setDetail] = useState<ConversationDetail | null>(() =>
    detailEndpoint ? getCached<ConversationDetail>(detailEndpoint) : null,
  );
  const [detailLoaded, setDetailLoaded] = useState(() => Boolean(detailEndpoint && getCached(detailEndpoint)));

  const initialTabParam = searchParams.get('tab') as InspectorTab | null;
  const [tab, setTab] = useState<InspectorTab>(() =>
    initialTabParam && ['overview', 'timeline', 'tasks', 'messages', 'files', 'artifacts'].includes(initialTabParam)
      ? initialTabParam
      : 'overview',
  );

  // Lazy inspector states (Sliding-window Timeline, errorsOnly, search, order, compact, minimap)
  const [timelineWindow, setTimelineWindow] = useState<TimelineWindow | null>(null);
  const [loadingInitial, setLoadingInitial] = useState(false);
  const [loadingAbove, setLoadingAbove] = useState(false);
  const [loadingBelow, setLoadingBelow] = useState(false);
  const [pendingNewSteps, setPendingNewSteps] = useState(0);
  const [jumpRequest, setJumpRequest] = useState<JumpRequest | null>(null);
  const [minimap, setMinimap] = useState<StepMinimapItem[]>([]);
  const [stepTypeFilter, setStepTypeFilter] = useState('');
  const [errorsOnly, setErrorsOnly] = useState(() => searchParams.get('errorsOnly') === '1' || searchParams.get('errorsOnly') === 'true');
  const [stepSearch, setStepSearch] = useState('');
  const [debouncedStepSearch, setDebouncedStepSearch] = useState('');
  const [stepOrder, setStepOrder] = useState<TimelineOrder>(readSavedOrder);
  const [compactMode, setCompactMode] = useState<boolean>(readSavedCompact);
  const [expandedCompactSteps, setExpandedCompactSteps] = useState<Set<number>>(() => new Set());
  const [highlightedStep, setHighlightedStep] = useState<number | null>(() => {
    const s = searchParams.get('step');
    return s !== null && /^\d+$/.test(s) ? Number.parseInt(s, 10) : null;
  });
  const [jumpFlash, setJumpFlash] = useState<{ stepIndex: number; seq: number } | null>(null);
  const [expandedStepFull, setExpandedStepFull] = useState<Record<number, string>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [isDesktopViewport, setIsDesktopViewport] = useState(
    () => (typeof window !== 'undefined' ? window.innerWidth >= 768 : true),
  );

  const [tasks, setTasks] = useState<TaskLogSummary[] | null>(null);
  const [selectedTask, setSelectedTask] = useState<TaskLogContentResponse | null>(null);
  const [messages, setMessages] = useState<AgentMessageItem[] | null>(null);
  const [artifacts, setArtifacts] = useState<BrainArtifact[] | null>(null);
  const [selectedMd, setSelectedMd] = useState<{ name: string; content: string } | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; caption: string } | null>(null);
  const [errorsOpen, setErrorsOpen] = useState(false);

  const pendingScrollStepRef = useRef<number | null>(highlightedStep);
  const lastAutoOffsetStepRef = useRef<number | null>(null);
  const lastLiveTabFetchRef = useRef<{ key: string; stepCount: number; streamVersion: number } | null>(null);
  const rightPaneRef = useRef<HTMLDivElement>(null);
  const pinnedHeaderRef = useRef<HTMLDivElement>(null);
  const bottomSentinelRef = useRef<HTMLDivElement>(null);
  const scrollTokenRef = useRef(0);
  const flashTimerRef = useRef<number | null>(null);
  const scrollAnchorRef = useRef<{ stepIndex: number; topBefore: number } | null>(null);
  const autoLoadUnlockAtRef = useRef<number>(0);
  const fetchGenRef = useRef<number>(0);
  const jumpSeqRef = useRef<number>(0);
  const minimapRef = useRef<StepMinimapItem[]>([]);
  const timelineWindowRef = useRef<TimelineWindow | null>(null);
  const loadingAboveRef = useRef(false);
  const loadingBelowRef = useRef(false);
  const loadingInitialRef = useRef(false);
  const pendingEdgeScrollRef = useRef<'top' | 'bottom' | null>(null);
  const isJumpScrollingRef = useRef(false);

  minimapRef.current = minimap;
  timelineWindowRef.current = timelineWindow;
  loadingAboveRef.current = loadingAbove;
  loadingBelowRef.current = loadingBelow;
  loadingInitialRef.current = loadingInitial;

  const queryKey = `${selectedId ?? ''}|${stepOrder}|${stepTypeFilter}|${errorsOnly ? '1' : '0'}|${debouncedStepSearch.trim()}`;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const onChange = () => setIsDesktopViewport(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedStepSearch(stepSearch), 200);
    return () => window.clearTimeout(timer);
  }, [stepSearch]);

  const [stickyPadPx, setStickyPadPx] = useState(220);

  // Measure pinned header height so scroll-padding-top & scroll-margin-top keep jumped cards un-obscured
  useEffect(() => {
    const el = pinnedHeaderRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) setStickyPadPx(h + 12);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [detail?.id, tab, minimap.length]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, []);

  const getTimelineScroller = useCallback((): HTMLElement | null => {
    const el = rightPaneRef.current;
    if (el && el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto') {
      return el;
    }
    return null;
  }, []);

  const captureVisibleAnchor = useCallback(
    (steps: StepItem[], preferBottom = false): { stepIndex: number; topBefore: number } | null => {
      if (steps.length === 0) return null;
      const scroller = getTimelineScroller();
      const scrollerTop = scroller ? scroller.getBoundingClientRect().top : 0;
      const viewTop = scrollerTop + stickyPadPx;
      const viewBottom = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight;
      const midY = (viewTop + viewBottom) / 2;

      if (preferBottom) {
        for (let i = steps.length - 1; i >= 0; i--) {
          const s = steps[i]!;
          const el = document.getElementById(`step-${s.stepIndex}`);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.top <= viewBottom && r.bottom >= midY) {
            return { stepIndex: s.stepIndex, topBefore: r.top };
          }
        }
        // Fallback: last visible step near bottom
        for (let i = steps.length - 1; i >= 0; i--) {
          const s = steps[i]!;
          const el = document.getElementById(`step-${s.stepIndex}`);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.bottom >= viewTop && r.top <= viewBottom) {
            return { stepIndex: s.stepIndex, topBefore: r.top };
          }
        }
      } else {
        for (let i = 0; i < steps.length; i++) {
          const s = steps[i]!;
          const el = document.getElementById(`step-${s.stepIndex}`);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.bottom > viewTop && r.top <= viewBottom) {
            return { stepIndex: s.stepIndex, topBefore: r.top };
          }
        }
      }

      const fallbackStep = preferBottom ? steps[steps.length - 1] : steps[0];
      if (!fallbackStep) return null;
      const fbEl = document.getElementById(`step-${fallbackStep.stepIndex}`);
      return fbEl ? { stepIndex: fallbackStep.stepIndex, topBefore: fbEl.getBoundingClientRect().top } : null;
    },
    [getTimelineScroller, stickyPadPx],
  );

  // Restore scroll anchor synchronously before paint whenever timelineWindow changes via prepend/trim
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    scrollAnchorRef.current = null;
    const el = document.getElementById(`step-${anchor.stepIndex}`);
    if (!el) return;
    const delta = el.getBoundingClientRect().top - anchor.topBefore;
    if (Math.abs(delta) > 0.5) {
      const scroller = getTimelineScroller();
      if (scroller) {
        scroller.scrollTop += delta;
      } else {
        window.scrollBy(0, delta);
      }
    }
  }, [timelineWindow, getTimelineScroller]);

  const computeDesiredCardTop = useCallback(
    (scroller: HTMLElement | null): number => {
      const stickyH = pinnedHeaderRef.current
        ? Math.ceil(pinnedHeaderRef.current.getBoundingClientRect().height)
        : stickyPadPx;
      if (scroller) {
        return scroller.getBoundingClientRect().top + stickyH + 12;
      }
      const hdr = document.querySelector('header');
      const hdrH = hdr ? Math.ceil(hdr.getBoundingClientRect().height) : 53;
      return hdrH + stickyH + 12;
    },
    [stickyPadPx],
  );

  const scrollAndFlashStep = useCallback(async (stepIndex: number) => {
    const el = document.getElementById(`step-${stepIndex}`);
    if (!el) return;
    const token = ++scrollTokenRef.current;
    const scroller = getTimelineScroller();

    isJumpScrollingRef.current = true;
    autoLoadUnlockAtRef.current = Date.now() + 2000;
    setHighlightedStep(stepIndex);
    setJumpFlash(null);

    try {
      const desiredTop = computeDesiredCardTop(scroller);
      const currentScrollTop = scroller ? scroller.scrollTop : window.scrollY;
      const targetTop = Math.max(0, currentScrollTop + (el.getBoundingClientRect().top - desiredTop));

      await scrollToPositionAsync(scroller, targetTop, 'smooth');
      if (token !== scrollTokenRef.current) return;

      // Post-scroll precision verification & instant snap if residual > 2px
      const refreshedEl = document.getElementById(`step-${stepIndex}`);
      if (!refreshedEl) return;
      const finalDesiredTop = computeDesiredCardTop(scroller);
      const residual = refreshedEl.getBoundingClientRect().top - finalDesiredTop;
      if (Math.abs(residual) > 2) {
        if (scroller) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop + residual);
        } else {
          window.scrollBy({ top: residual, behavior: 'instant' });
        }
      }

      refreshedEl.focus({ preventScroll: true });
      refreshedEl.classList.remove('step-jump-flash');
      void refreshedEl.offsetWidth;
      setJumpFlash({ stepIndex, seq: token });
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => {
        setJumpFlash((cur) => (cur?.seq === token ? null : cur));
      }, 1800);
    } finally {
      if (token === scrollTokenRef.current) {
        isJumpScrollingRef.current = false;
        autoLoadUnlockAtRef.current = Date.now() + 300;
      }
    }
  }, [getTimelineScroller, computeDesiredCardTop]);

  // Complete pending cross-tab jump once the Timeline tab mounts the target step
  useEffect(() => {
    if (tab !== 'timeline') return;
    const target = pendingScrollStepRef.current;
    if (target === null || !timelineWindow) return;
    if (!timelineWindow.steps.some((s) => s.stepIndex === target)) return;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        if (pendingScrollStepRef.current === target) {
          pendingScrollStepRef.current = null;
          lastAutoOffsetStepRef.current = null;
          void scrollAndFlashStep(target);
        }
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [tab, timelineWindow, scrollAndFlashStep]);

  useEffect(() => {
    let active = true;
    apiFetchSWR<{ conversations: ConversationSummary[] }>(listEndpoint, streamVersion)
      .then((res) => {
        if (!active) return;
        setList(res.conversations);
        setListLoaded(true);
      })
      .catch(() => {
        if (active) setListLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [streamVersion]);

  useEffect(() => {
    if (!selectedId || !detailEndpoint) {
      setDetail(null);
      setDetailLoaded(false);
      return;
    }
    const cached = getCached<ConversationDetail>(detailEndpoint);
    if (cached) {
      setDetail(cached);
      setDetailLoaded(true);
    } else {
      setDetailLoaded(false);
    }
    let active = true;
    apiFetchSWR<ConversationDetail>(detailEndpoint, streamVersion)
      .then((res) => {
        if (!active) return;
        setDetail(res);
        setDetailLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setDetail(null);
        setDetailLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [selectedId, detailEndpoint, streamVersion]);

  // Reset lazy tab caches on conversation change AND apply deep-link searchParams even if selectedId is unchanged
  const prevSelectedRef = useRef<string | undefined>(selectedId);
  const searchParamsStr = searchParams.toString();
  const prevLinkKeyRef = useRef<string>(`${selectedId ?? ''}?${searchParamsStr}`);
  useEffect(() => {
    const convChanged = prevSelectedRef.current !== selectedId;
    const linkKey = `${selectedId ?? ''}?${searchParamsStr}`;
    const linkChanged = prevLinkKeyRef.current !== linkKey;

    if (!convChanged && !linkChanged) return;
    prevSelectedRef.current = selectedId;
    prevLinkKeyRef.current = linkKey;

    if (convChanged) {
      fetchGenRef.current += 1;
      scrollAnchorRef.current = null;
      pendingEdgeScrollRef.current = null;
      setTimelineWindow(null);
      setLoadingInitial(false);
      setLoadingAbove(false);
      setLoadingBelow(false);
      setPendingNewSteps(0);
      setJumpRequest(null);
      setMinimap([]);
      setExpandedStepFull({});
      setExpandedCompactSteps(new Set());
      setTasks(null);
      setSelectedTask(null);
      setMessages(null);
      setArtifacts(null);
      setSelectedMd(null);
      setErrorsOpen(false);
      setActionError(null);
      setStepSearch('');
      setDebouncedStepSearch('');
      lastAutoOffsetStepRef.current = null;
      lastLiveTabFetchRef.current = null;
      autoLoadUnlockAtRef.current = Date.now() + 350;
    }

    const paramTab = searchParams.get('tab') as InspectorTab | null;
    if (paramTab && ['overview', 'timeline', 'tasks', 'messages', 'files', 'artifacts'].includes(paramTab)) {
      setTab(paramTab);
    } else if (convChanged) {
      setTab('overview');
    }
    const pStep = searchParams.get('step');
    const stepNum = pStep !== null && /^\d+$/.test(pStep) ? Number.parseInt(pStep, 10) : null;
    if (convChanged || stepNum !== null) {
      setHighlightedStep(stepNum);
      pendingScrollStepRef.current = stepNum;
      lastAutoOffsetStepRef.current = null;
      if (!convChanged && stepNum !== null) {
        const curWin = timelineWindowRef.current;
        const alreadyMounted =
          curWin &&
          curWin.queryKey === `${selectedId ?? ''}|${stepOrder}|${stepTypeFilter}|${errorsOnly ? '1' : '0'}|${debouncedStepSearch.trim()}` &&
          curWin.steps.some((s) => s.stepIndex === stepNum);
        if (alreadyMounted) {
          pendingScrollStepRef.current = null;
          window.requestAnimationFrame(() => {
            void scrollAndFlashStep(stepNum);
          });
        } else if (minimapRef.current.length > 0) {
          const idxAsc = minimapRef.current.findIndex((m) => m.stepIndex === stepNum);
          if (idxAsc >= 0) {
            const posInOrder = stepOrder === 'desc' ? minimapRef.current.length - 1 - idxAsc : idxAsc;
            const centeredOffset = Math.max(0, posInOrder - 20);
            autoLoadUnlockAtRef.current = Date.now() + 600;
            setStepTypeFilter('');
            setStepSearch('');
            setDebouncedStepSearch('');
            setErrorsOnly(false);
            setJumpRequest({ offset: centeredOffset, targetStep: stepNum, seq: ++jumpSeqRef.current });
          }
        }
      }
    }
    const hasErrorsParam = searchParams.has('errorsOnly');
    if (convChanged || hasErrorsParam) {
      setErrorsOnly(searchParams.get('errorsOnly') === '1' || searchParams.get('errorsOnly') === 'true');
    }
  }, [selectedId, searchParamsStr, searchParams, stepOrder, stepTypeFilter, errorsOnly, debouncedStepSearch, scrollAndFlashStep]);

  // Live SSE trigger for active tab when session is RUNNING or stepCount changed
  const [liveRefreshTick, setLiveRefreshTick] = useState(0);
  useEffect(() => {
    if (!selectedId || !detail || tab === 'overview' || tab === 'files') return;
    const key = `${selectedId}:${tab}`;
    const prev = lastLiveTabFetchRef.current;
    if (!prev || prev.key !== key) {
      lastLiveTabFetchRef.current = { key, stepCount: detail.stepCount, streamVersion };
      return;
    }
    if (streamVersion !== prev.streamVersion && (detail.status === 'RUNNING' || detail.stepCount !== prev.stepCount)) {
      lastLiveTabFetchRef.current = { key, stepCount: detail.stepCount, streamVersion };
      setLiveRefreshTick((t) => t + 1);
    }
  }, [selectedId, detail?.status, detail?.stepCount, tab, streamVersion]);

  // Initial / filter / sort / jump Timeline load (explicit offset & limit, keeps prior window visible to avoid flicker)
  useEffect(() => {
    if (!selectedId || tab !== 'timeline') return;
    const ctrl = new AbortController();
    const myGen = ++fetchGenRef.current;
    const isJump = jumpRequest !== null && jumpRequest.seq > 0;
    const reqOffset = isJump ? jumpRequest.offset : 0;
    const wantMinimap = minimapRef.current.length === 0;

    setLoadingInitial(true);
    setLoadingAbove(false);
    setLoadingBelow(false);
    autoLoadUnlockAtRef.current = Date.now() + (isJump ? 600 : 350);

    const params = new URLSearchParams({
      offset: String(reqOffset),
      limit: String(STEP_CHUNK_SIZE),
      order: stepOrder,
      includeMinimap: wantMinimap ? 'true' : 'false',
    });
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) params.set('errorsOnly', 'true');
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    apiFetch<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || myGen !== fetchGenRef.current) return;
        const nextMinimap = res.minimap && res.minimap.length > 0 ? res.minimap : minimapRef.current;
        if (res.minimap && res.minimap.length > 0) setMinimap(res.minimap);

        const nextWindow: TimelineWindow = {
          steps: dedupeByStepIndex(res.steps),
          startOffset: res.offset,
          totalSteps: res.totalSteps,
          order: stepOrder,
          queryKey,
        };
        scrollAnchorRef.current = null;
        setTimelineWindow(nextWindow);
        setLoadingInitial(false);
        setPendingNewSteps(0);

        const edgeDir = pendingEdgeScrollRef.current;
        pendingEdgeScrollRef.current = null;
        if (edgeDir === 'top') {
          window.requestAnimationFrame(() => {
            const scroller = getTimelineScroller();
            if (scroller) scroller.scrollTo({ top: 0, behavior: 'smooth' });
            else window.scrollTo({ top: 0, behavior: 'smooth' });
          });
        } else if (edgeDir === 'bottom') {
          window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
              const last = nextWindow.steps[nextWindow.steps.length - 1];
              if (last) {
                const el = document.getElementById(`step-${last.stepIndex}`);
                el?.scrollIntoView({ behavior: 'smooth', block: 'end' });
              }
            });
          });
        }

        if (pendingScrollStepRef.current !== null) {
          const target = pendingScrollStepRef.current;
          const visible = nextWindow.steps.some((s) => s.stepIndex === target);
          if (visible) {
            pendingScrollStepRef.current = null;
            lastAutoOffsetStepRef.current = null;
            window.requestAnimationFrame(() => {
              window.requestAnimationFrame(() => {
                void scrollAndFlashStep(target);
              });
            });
          } else if (nextMinimap.length > 0 && lastAutoOffsetStepRef.current !== target) {
            const idxAsc = nextMinimap.findIndex((m) => m.stepIndex === target);
            if (idxAsc >= 0) {
              lastAutoOffsetStepRef.current = target;
              const posInOrder = stepOrder === 'desc' ? nextMinimap.length - 1 - idxAsc : idxAsc;
              const centeredOffset = Math.max(0, posInOrder - 20);
              const clearedFilter = Boolean(stepTypeFilter || stepSearch || errorsOnly);
              autoLoadUnlockAtRef.current = Date.now() + 600;
              setStepTypeFilter('');
              setStepSearch('');
              setDebouncedStepSearch('');
              setErrorsOnly(false);
              if (centeredOffset !== res.offset || clearedFilter) {
                if (centeredOffset !== res.offset) {
                  setJumpRequest({ offset: centeredOffset, targetStep: target, seq: ++jumpSeqRef.current });
                }
                return;
              }
            }
            pendingScrollStepRef.current = null;
          } else {
            pendingScrollStepRef.current = null;
          }
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted && myGen === fetchGenRef.current) {
          setLoadingInitial(false);
        }
      });

    return () => ctrl.abort();
  }, [selectedId, tab, queryKey, stepOrder, stepTypeFilter, errorsOnly, debouncedStepSearch, jumpRequest?.seq, getTimelineScroller, scrollAndFlashStep]);

  // Bidirectional sliding-window loaders
  const loadAbove = useCallback(() => {
    const win = timelineWindowRef.current;
    if (!selectedId || tab !== 'timeline' || !win || win.queryKey !== queryKey) return;
    if (win.startOffset <= 0 || loadingAboveRef.current || loadingInitialRef.current || loadingBelowRef.current) return;

    const reqOffset = Math.max(0, win.startOffset - STEP_CHUNK_SIZE);
    const reqLimit = win.startOffset - reqOffset;
    if (reqLimit <= 0) return;

    const myGen = fetchGenRef.current;
    setLoadingAbove(true);

    const params = new URLSearchParams({
      offset: String(reqOffset),
      limit: String(reqLimit),
      order: win.order,
      includeMinimap: 'false',
    });
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) params.set('errorsOnly', 'true');
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    apiFetch<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`)
      .then((res) => {
        if (myGen !== fetchGenRef.current) return;
        const cur = timelineWindowRef.current;
        if (!cur || cur.queryKey !== queryKey) return;

        scrollAnchorRef.current = captureVisibleAnchor(cur.steps, false);
        let merged = dedupeByStepIndex([...res.steps, ...cur.steps]);
        if (merged.length > STEP_MAX_WINDOW) {
          merged = merged.slice(0, STEP_MAX_WINDOW);
        }
        const newStart = Math.max(0, Math.min(cur.startOffset, res.offset));
        setTimelineWindow({
          ...cur,
          steps: merged,
          startOffset: newStart,
          totalSteps: res.totalSteps,
        });
        if (newStart === 0 && win.order === 'desc') setPendingNewSteps(0);
      })
      .catch(() => {})
      .finally(() => {
        if (myGen === fetchGenRef.current) setLoadingAbove(false);
      });
  }, [selectedId, tab, queryKey, stepTypeFilter, errorsOnly, debouncedStepSearch, captureVisibleAnchor]);

  const loadBelow = useCallback(() => {
    const win = timelineWindowRef.current;
    if (!selectedId || tab !== 'timeline' || !win || win.queryKey !== queryKey) return;
    const endOffset = win.startOffset + win.steps.length;
    if (endOffset >= win.totalSteps || loadingBelowRef.current || loadingInitialRef.current || loadingAboveRef.current) return;

    const myGen = fetchGenRef.current;
    setLoadingBelow(true);

    const params = new URLSearchParams({
      offset: String(endOffset),
      limit: String(STEP_CHUNK_SIZE),
      order: win.order,
      includeMinimap: 'false',
    });
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) params.set('errorsOnly', 'true');
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    apiFetch<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`)
      .then((res) => {
        if (myGen !== fetchGenRef.current) return;
        const cur = timelineWindowRef.current;
        if (!cur || cur.queryKey !== queryKey) return;

        let merged = dedupeByStepIndex([...cur.steps, ...res.steps]);
        let nextStart = cur.startOffset;
        if (merged.length > STEP_MAX_WINDOW) {
          const excess = merged.length - STEP_MAX_WINDOW;
          scrollAnchorRef.current = captureVisibleAnchor(cur.steps, true);
          merged = merged.slice(excess);
          nextStart += excess;
          autoLoadUnlockAtRef.current = Date.now() + 350;
        }
        setTimelineWindow({
          ...cur,
          steps: merged,
          startOffset: nextStart,
          totalSteps: res.totalSteps,
        });
        if (nextStart + merged.length >= res.totalSteps && win.order === 'asc') {
          setPendingNewSteps(0);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (myGen === fetchGenRef.current) setLoadingBelow(false);
      });
  }, [selectedId, tab, queryKey, stepTypeFilter, errorsOnly, debouncedStepSearch, captureVisibleAnchor]);

  // Live SSE updates for Timeline without scroll yank
  useEffect(() => {
    if (!selectedId || tab !== 'timeline' || liveRefreshTick === 0) return;
    const ctrl = new AbortController();
    const myGen = fetchGenRef.current;

    // 1. Lightweight minimap refresh
    apiFetch<{ minimap: StepMinimapItem[] }>(`/api/conversations/${selectedId}/steps/minimap`, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || myGen !== fetchGenRef.current) return;
        const prevLen = minimapRef.current.length;
        setMinimap(res.minimap);

        const win = timelineWindowRef.current;
        if (!win || win.queryKey !== queryKey) return;
        const atLiveEdge =
          win.order === 'desc'
            ? win.startOffset === 0
            : win.startOffset + win.steps.length >= win.totalSteps;

        if (!atLiveEdge) {
          const delta = Math.max(0, res.minimap.length - Math.max(prevLen, win.totalSteps));
          if (delta > 0) {
            setPendingNewSteps((p) => p + delta);
            if (win.order === 'desc' && !stepTypeFilter && !errorsOnly && !debouncedStepSearch.trim()) {
              setTimelineWindow((cur) =>
                cur && cur.queryKey === queryKey
                  ? {
                      ...cur,
                      startOffset: cur.startOffset + delta,
                      totalSteps: cur.totalSteps + delta,
                    }
                  : cur,
              );
            }
          }
        }
      })
      .catch(() => {});

    // 2. Seamless live-edge merge when at the live edge
    const win = timelineWindowRef.current;
    if (
      !win ||
      win.queryKey !== queryKey ||
      loadingInitialRef.current ||
      loadingAboveRef.current ||
      loadingBelowRef.current ||
      isJumpScrollingRef.current
    ) {
      return () => ctrl.abort();
    }
    const atLiveEdge =
      win.order === 'desc'
        ? win.startOffset === 0
        : win.startOffset + win.steps.length >= win.totalSteps;
    if (!atLiveEdge) {
      return () => ctrl.abort();
    }

    const reqOffset =
      win.order === 'desc' ? 0 : Math.max(0, win.totalSteps - Math.min(STEP_CHUNK_SIZE, 10));
    const params = new URLSearchParams({
      offset: String(reqOffset),
      limit: String(STEP_CHUNK_SIZE),
      order: win.order,
      includeMinimap: 'false',
    });
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) params.set('errorsOnly', 'true');
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    apiFetch<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || myGen !== fetchGenRef.current) return;
        const cur = timelineWindowRef.current;
        if (!cur || cur.queryKey !== queryKey) return;
        const freshIds = new Set(res.steps.map((s) => s.stepIndex));

        if (cur.order === 'desc') {
          const scroller = getTimelineScroller();
          const scrollTop = scroller ? scroller.scrollTop : window.scrollY;
          if (scrollTop > 80) {
            scrollAnchorRef.current = captureVisibleAnchor(cur.steps, false);
          }
          let merged = [...res.steps, ...cur.steps.filter((s) => !freshIds.has(s.stepIndex))];
          if (merged.length > STEP_MAX_WINDOW) merged = merged.slice(0, STEP_MAX_WINDOW);
          setTimelineWindow({
            ...cur,
            steps: merged,
            startOffset: 0,
            totalSteps: res.totalSteps,
          });
        } else {
          let merged = [...cur.steps.filter((s) => !freshIds.has(s.stepIndex)), ...res.steps];
          let nextStart = cur.startOffset;
          if (merged.length > STEP_MAX_WINDOW) {
            const excess = merged.length - STEP_MAX_WINDOW;
            scrollAnchorRef.current = captureVisibleAnchor(cur.steps, true);
            merged = merged.slice(excess);
            nextStart += excess;
            autoLoadUnlockAtRef.current = Date.now() + 350;
          }
          setTimelineWindow({
            ...cur,
            steps: merged,
            startOffset: nextStart,
            totalSteps: res.totalSteps,
          });
        }
        setPendingNewSteps(0);
      })
      .catch(() => {});

    return () => ctrl.abort();
  }, [selectedId, tab, liveRefreshTick, queryKey, stepTypeFilter, errorsOnly, debouncedStepSearch, detail?.stepCount, getTimelineScroller, captureVisibleAnchor]);

  // Lazy load non-Timeline tabs (Tasks / Messages / Artifacts)
  useEffect(() => {
    if (!selectedId || tab === 'overview' || tab === 'timeline' || tab === 'files') return;
    const ctrl = new AbortController();
    if (tab === 'tasks' && (!tasks || liveRefreshTick > 0)) {
      apiFetch<{ tasks: TaskLogSummary[] }>(`/api/conversations/${selectedId}/tasks`, ctrl.signal)
        .then((res) => setTasks(res.tasks))
        .catch(() => setTasks((prev) => prev ?? []));
    } else if (tab === 'messages' && (!messages || liveRefreshTick > 0)) {
      apiFetch<{ messages: AgentMessageItem[] }>(`/api/conversations/${selectedId}/messages`, ctrl.signal)
        .then((res) => setMessages(res.messages))
        .catch(() => setMessages((prev) => prev ?? []));
    } else if (tab === 'artifacts' && (!artifacts || liveRefreshTick > 0)) {
      apiFetch<{ artifacts: BrainArtifact[] }>(`/api/conversations/${selectedId}/artifacts`, ctrl.signal)
        .then((res) => setArtifacts(res.artifacts))
        .catch(() => setArtifacts((prev) => prev ?? []));
    }
    return () => ctrl.abort();
  }, [selectedId, tab, tasks === null, messages === null, artifacts === null, liveRefreshTick]);

  // Bottom IntersectionObserver for automatic forward loading
  useEffect(() => {
    if (tab !== 'timeline') return;
    const sentinel = bottomSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;
    const root = isDesktopViewport ? rightPaneRef.current : null;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        const win = timelineWindowRef.current;
        if (!win) return;
        const hasMoreBelow = win.startOffset + win.steps.length < win.totalSteps;
        if (
          hasMoreBelow &&
          !loadingInitialRef.current &&
          !loadingBelowRef.current &&
          !loadingAboveRef.current &&
          !isJumpScrollingRef.current &&
          pendingScrollStepRef.current === null &&
          Date.now() >= autoLoadUnlockAtRef.current
        ) {
          loadBelow();
        }
      },
      { root, rootMargin: '320px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [tab, isDesktopViewport, loadBelow, timelineWindow?.totalSteps, timelineWindow?.startOffset, timelineWindow?.steps.length]);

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

  const toggleSortOrder = () => {
    const next: TimelineOrder = stepOrder === 'desc' ? 'asc' : 'desc';
    setStepOrder(next);
    setJumpRequest(null);
    autoLoadUnlockAtRef.current = Date.now() + 350;
    try {
      localStorage.setItem(TIMELINE_ORDER_KEY, next);
    } catch {
      // ignore
    }
  };

  const toggleCompact = () => {
    setCompactMode((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(TIMELINE_COMPACT_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const jumpToLatest = () => {
    setTab('timeline');
    pendingScrollStepRef.current = null;
    lastAutoOffsetStepRef.current = null;
    setPendingNewSteps(0);
    autoLoadUnlockAtRef.current = Date.now() + 600;
    if (stepOrder === 'desc') {
      pendingEdgeScrollRef.current = 'top';
      setJumpRequest({ offset: 0, targetStep: null, seq: ++jumpSeqRef.current, scrollEdge: 'top' });
    } else {
      const total = timelineWindow?.totalSteps ?? minimap.length;
      const offset = Math.max(0, total - STEP_CHUNK_SIZE);
      pendingEdgeScrollRef.current = 'bottom';
      setJumpRequest({ offset, targetStep: null, seq: ++jumpSeqRef.current, scrollEdge: 'bottom' });
    }
  };

  const jumpToStep = (stepIndex: number, forceErrorsOnly = false) => {
    setTab('timeline');
    setHighlightedStep(stepIndex);
    pendingScrollStepRef.current = stepIndex;
    lastAutoOffsetStepRef.current = null;
    autoLoadUnlockAtRef.current = Date.now() + 600;

    const targetErrorsOnly = forceErrorsOnly;
    const sameFilters = !stepTypeFilter && !debouncedStepSearch.trim() && errorsOnly === targetErrorsOnly;
    const cur = timelineWindowRef.current;
    const alreadyVisible =
      cur && sameFilters && cur.steps.some((s) => s.stepIndex === stepIndex);
    if (alreadyVisible) {
      if (tab === 'timeline') {
        pendingScrollStepRef.current = null;
        void scrollAndFlashStep(stepIndex);
      }
      // If switching from another tab, leave pendingScrollStepRef set so the
      // [tab, timelineWindow] effect scrolls once Timeline DOM mounts.
      return;
    }

    setStepTypeFilter('');
    setStepSearch('');
    setDebouncedStepSearch('');
    setErrorsOnly(targetErrorsOnly);

    // Compute centered window offset using minimap (20 steps context above, ~39 below)
    if (minimapRef.current.length > 0 && !targetErrorsOnly) {
      const idxAsc = minimapRef.current.findIndex((m) => m.stepIndex === stepIndex);
      if (idxAsc >= 0) {
        const posInOrder = stepOrder === 'desc' ? minimapRef.current.length - 1 - idxAsc : idxAsc;
        const centeredOffset = Math.max(0, posInOrder - 20);
        setJumpRequest({ offset: centeredOffset, targetStep: stepIndex, seq: ++jumpSeqRef.current });
        return;
      }
    }
    setJumpRequest({ offset: 0, targetStep: stepIndex, seq: ++jumpSeqRef.current });
  };

  const jumpToErrors = () => {
    setTab('timeline');
    setStepTypeFilter('');
    setStepSearch('');
    setDebouncedStepSearch('');
    setErrorsOnly(true);
    setJumpRequest(null);
    autoLoadUnlockAtRef.current = Date.now() + 350;
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'timeline');
    next.set('errorsOnly', '1');
    setSearchParams(next, { replace: true });
  };

  const openTaskLog = async (name: string) => {
    if (!selectedId) return;
    setActionError(null);
    try {
      const res = await apiFetch<TaskLogContentResponse>(
        `/api/conversations/${selectedId}/tasks/${encodeURIComponent(name)}?tailBytes=65536`,
      );
      setSelectedTask(res);
    } catch (err) {
      setActionError(`Failed to load task log ${name}: ${(err as Error).message}`);
    }
  };

  const openArtifactMd = async (art: BrainArtifact) => {
    if (!selectedId) return;
    setActionError(null);
    try {
      const res = await apiFetch<{ content: string }>(
        `/api/conversations/${selectedId}/artifacts/content?path=${encodeURIComponent(art.relPath)}`,
      );
      setSelectedMd({ name: art.name, content: res.content });
    } catch (err) {
      setActionError(`Failed to load artifact ${art.name}: ${(err as Error).message}`);
    }
  };

  const loadFullStep = async (stepIndex: number) => {
    if (!selectedId) return;
    setActionError(null);
    try {
      const res = await apiFetch<StepsResponse>(
        `/api/conversations/${selectedId}/steps?stepIndex=${stepIndex}&full=true`,
      );
      if (res.steps[0]) {
        setExpandedStepFull((prev) => ({ ...prev, [stepIndex]: res.steps[0]!.content }));
      }
    } catch (err) {
      setActionError(`Failed to load full content for step #${stepIndex}: ${(err as Error).message}`);
    }
  };

  const showListOnMobile = !selectedId;
  const startOffset = timelineWindow?.startOffset ?? 0;
  const loadedSteps = timelineWindow?.steps ?? [];
  const totalSteps = timelineWindow?.totalSteps ?? 0;
  const endOffset = startOffset + loadedSteps.length;
  const hasMoreAbove = startOffset > 0;
  const hasMoreBelow = endOffset < totalSteps;
  const isAwayFromLiveEdge =
    timelineWindow !== null && (stepOrder === 'desc' ? startOffset > 0 : hasMoreBelow);
  const loadedStepRange = useMemo(() => {
    if (
      !timelineWindow ||
      timelineWindow.steps.length === 0 ||
      timelineWindow.steps.length >= minimap.length ||
      stepTypeFilter ||
      errorsOnly ||
      debouncedStepSearch.trim()
    ) {
      return null;
    }
    let min = Infinity;
    let max = -Infinity;
    for (const s of timelineWindow.steps) {
      if (s.stepIndex < min) min = s.stepIndex;
      if (s.stepIndex > max) max = s.stepIndex;
    }
    return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
  }, [timelineWindow, minimap.length, stepTypeFilter, errorsOnly, debouncedStepSearch]);
  const loadedRangeLabel = useMemo(() => {
    if (loadedSteps.length === 0) return null;
    const first = loadedSteps[0]!.stepIndex;
    const last = loadedSteps[loadedSteps.length - 1]!.stepIndex;
    const lo = Math.min(first, last);
    const hi = Math.max(first, last);
    return `#${lo}–#${hi}`;
  }, [loadedSteps]);

  return (
    <div className="flex flex-col md:flex-row h-full md:h-dvh md:-mb-6">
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
              aria-label="Filter sessions by project"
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
              aria-label="Filter sessions by status"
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
          {!listLoaded && (
            <div className="p-4 space-y-2">
              <div className="h-12 rounded-lg animate-pulse" style={{ background: 'var(--agy-bg)' }} />
              <div className="h-12 rounded-lg animate-pulse" style={{ background: 'var(--agy-bg)' }} />
            </div>
          )}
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
                        <StatusDot status={c.stalled ? 'stuck' : c.status === 'RUNNING' ? 'running' : 'idle'} />
                        <span className="text-[13px] font-medium truncate">{c.title}</span>
                      </div>
                      <span className="text-[10.5px] tabular-nums shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
                        {formatRelativeTime(c.lastModifiedTime)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap mt-1">
                      <ModelBadge model={c.latestModel} />
                      {c.isMultiModel && (
                        <span className="text-[10px] px-1 py-0.5 rounded font-medium" style={{ background: 'rgba(34, 211, 238, 0.14)', color: '#22d3ee' }}>
                          {c.modelsUsed.some((m) => /orchestrator|worker/i.test(m)) ? 'orch' : 'multi'}
                        </span>
                      )}
                      {c.hasSwarm && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded font-medium" style={{ background: 'var(--agy-primary-soft)', color: 'var(--agy-primary)' }}>
                          swarm
                        </span>
                      )}
                      {c.stalled && (
                        <span className="text-[10px] px-1 py-0.5 rounded font-medium" style={{ background: 'var(--agy-warning-soft)', color: 'var(--agy-warning)' }}>
                          stalled
                        </span>
                      )}
                      {kids.length > 0 && (
                        <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
                          +{kids.length}
                        </span>
                      )}
                      <span className="text-[10.5px] tabular-nums ml-auto inline-flex items-center gap-1" style={{ color: 'var(--agy-fg-faint)' }}>
                        <span>{c.contextMetrics.justCompacted ? 'Compacted' : `${c.contextMetrics.utilizationPct.toFixed(0)}% ctx`}</span>
                        {c.cumulativeTokens.turns > 0 && (
                          <>
                            <span>·</span>
                            <CacheHitPopover items={c.cacheHitByModel}>
                              <span style={{ color: hitRateColor(c.contextMetrics.cacheHitPct) }}>
                                {c.contextMetrics.cacheHitPct.toFixed(0)}% hit
                              </span>
                            </CacheHitPopover>
                          </>
                        )}
                      </span>
                    </div>
                  </div>
                </div>

                {isExp && kids.length > 0 && (
                  <div className="pl-7 pr-2 pb-1.5 space-y-0.5">
                    {kids.map((k) => {
                      const kSel = k.id === selectedId;
                      return (
                        <div
                          key={k.id}
                          role="button"
                          tabIndex={0}
                          onClick={() => navigate(`/sessions/${k.id}`)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') navigate(`/sessions/${k.id}`);
                          }}
                          className="w-full text-left px-2 py-1.5 rounded-md transition-colors cursor-pointer"
                          style={{ background: kSel ? 'var(--agy-primary-soft)' : 'var(--agy-bg)' }}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="flex items-center gap-1.5 min-w-0 text-[12px]">
                              <StatusDot status={k.status === 'RUNNING' ? 'running' : k.killed ? 'killed' : 'idle'} />
                              <span className="truncate font-medium">{k.title}</span>
                            </span>
                            <span className="text-[10px] tabular-nums shrink-0 inline-flex items-center gap-1" style={{ color: 'var(--agy-fg-faint)' }}>
                              <span>{k.contextMetrics.justCompacted ? 'cmp' : `${k.contextMetrics.utilizationPct.toFixed(0)}%`}</span>
                              {k.cumulativeTokens.turns > 0 && (
                                <CacheHitPopover items={k.cacheHitByModel}>
                                  <span style={{ color: hitRateColor(k.contextMetrics.cacheHitPct) }}>
                                    {k.contextMetrics.cacheHitPct.toFixed(0)}%
                                  </span>
                                </CacheHitPopover>
                              )}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <ModelBadge model={k.latestModel} />
                            <span className="text-[10px] uppercase" style={{ color: 'var(--agy-fg-faint)' }}>
                              {k.relation === 'side_question' ? 'side' : k.relation === 'swarm_worker' ? 'swarm' : k.subagentTypeName || 'sub'}
                            </span>
                          </div>
                        </div>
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
      <div
        ref={rightPaneRef}
        className={`${showListOnMobile ? 'hidden md:flex' : 'flex'} flex-1 flex-col min-w-0 md:h-dvh md:overflow-y-auto`}
      >
        {selectedId && !detailLoaded ? (
          <div className="p-6 max-w-5xl w-full mx-auto space-y-4">
            <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
            <div className="h-64 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
          </div>
        ) : !detail ? (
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
          <div className="p-4 md:p-6 max-w-5xl w-full mx-auto space-y-4 inspector-sticky-parent">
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
                  <div className="flex items-center gap-2 flex-wrap">
                    <StatusDot status={detail.stalled ? 'stuck' : detail.status === 'RUNNING' ? 'running' : detail.killed ? 'killed' : 'idle'} />
                    <h2 className="text-[18px] font-semibold tracking-tight break-words">{detail.title}</h2>
                    {detail.isMultiModel && (
                      <span
                        className="text-[10.5px] px-1.5 py-0.5 rounded font-medium"
                        style={{ background: 'rgba(34, 211, 238, 0.14)', color: '#22d3ee' }}
                      >
                        {detail.modelsUsed.some((m) => /orchestrator|worker/i.test(m)) ? 'Orchestrator' : 'Multi-model'}
                      </span>
                    )}
                    {detail.stalled && (
                      <span
                        className="text-[10.5px] px-1.5 py-0.5 rounded font-medium"
                        style={{ background: 'var(--agy-warning-soft)', color: 'var(--agy-warning)' }}
                      >
                        Stalled {Math.max(1, Math.round((detail.stalledForSec ?? 0) / 60))}m
                      </span>
                    )}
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
                <ContextGauge
                  metrics={detail.contextMetrics}
                  showCompactionBadge
                  cacheHitByModel={detail.cacheHitByModel}
                />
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
              <button
                type="button"
                onClick={() => (detail.errorCount > 0 || detail.quotaHitCount > 0 ? jumpToErrors() : undefined)}
                className={`p-3 rounded-xl border text-left ${detail.errorCount > 0 || detail.quotaHitCount > 0 ? 'cursor-pointer hover:opacity-90' : 'cursor-default'}`}
                style={{ background: 'var(--agy-card)' }}
                title={detail.errorCount > 0 ? 'Click to filter Timeline to errors' : undefined}
              >
                <div className="text-[11px]" style={{ color: 'var(--agy-fg-muted)' }}>Errors / 429s</div>
                <div className="text-[17px] font-semibold tabular-nums mt-0.5" style={{ color: detail.quotaHitCount > 0 ? 'var(--agy-error)' : detail.errorCount > 0 ? 'var(--agy-warning)' : 'var(--agy-fg)' }}>
                  {detail.errorCount} / {detail.quotaHitCount}
                  {detail.errorCount > 0 && <span className="ml-1.5 text-[10.5px] font-normal underline" style={{ color: 'var(--agy-primary)' }}>view</span>}
                </div>
              </button>
            </div>

            {/* Parked / Pinned Inspector Tabs + Timeline Minimap & Toolbar (state-aware sticky) */}
            <div ref={pinnedHeaderRef} className="inspector-sticky-wrap">
              <div className="inspector-sticky-inner space-y-2.5">
                <div role="tablist" aria-label="Session inspector sections" className="border-b pb-0.5" style={{ borderColor: 'var(--agy-border)' }}>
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

                {tab === 'timeline' && (
                  <div className="space-y-2">
                    {minimap.length > 0 && (
                      <StepSwimlaneMinimap
                        minimap={minimap}
                        childrenList={[...detail.children, ...detail.sideQuestions]}
                        onJumpToStep={(idx) => jumpToStep(idx, false)}
                        activeStepIndex={highlightedStep}
                        loadedStepRange={loadedStepRange}
                      />
                    )}

                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {['', 'USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT'].map((t) => (
                          <button
                            key={t || 'all'}
                            type="button"
                            onClick={() => {
                              setStepTypeFilter(t);
                              setErrorsOnly(false);
                              setJumpRequest(null);
                              autoLoadUnlockAtRef.current = Date.now() + 350;
                            }}
                            className="px-2 py-1 rounded-md text-[11px] border cursor-pointer"
                            style={{
                              background: stepTypeFilter === t && !errorsOnly ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                              borderColor: stepTypeFilter === t && !errorsOnly ? 'var(--agy-primary)' : 'var(--agy-border)',
                              color: stepTypeFilter === t && !errorsOnly ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                            }}
                          >
                            {t || 'All'}
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() => {
                            setErrorsOnly((v) => !v);
                            setJumpRequest(null);
                            autoLoadUnlockAtRef.current = Date.now() + 350;
                          }}
                          className="px-2 py-1 rounded-md text-[11px] border cursor-pointer font-medium"
                          style={{
                            background: errorsOnly ? 'var(--agy-error-soft)' : 'var(--agy-card)',
                            borderColor: errorsOnly ? 'var(--agy-error)' : 'var(--agy-border)',
                            color: errorsOnly ? 'var(--agy-error)' : 'var(--agy-fg-muted)',
                          }}
                        >
                          Errors ({detail.errorCount})
                        </button>
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        <input
                          type="search"
                          value={stepSearch}
                          onChange={(e) => {
                            setStepSearch(e.target.value);
                            setJumpRequest(null);
                            autoLoadUnlockAtRef.current = Date.now() + 350;
                          }}
                          placeholder="Search steps…"
                          className="px-2 py-1 rounded-md text-[11.5px] border w-36"
                          style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
                        />
                        <button
                          type="button"
                          onClick={toggleSortOrder}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] border cursor-pointer"
                          style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
                        >
                          <ArrowDownUp className="w-3 h-3" />
                          {stepOrder === 'desc' ? 'Newest first' : 'Oldest first'}
                        </button>
                        <button
                          type="button"
                          onClick={toggleCompact}
                          className="px-2 py-1 rounded-md text-[11px] border cursor-pointer"
                          style={{
                            background: compactMode ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                            borderColor: compactMode ? 'var(--agy-primary)' : 'var(--agy-border)',
                            color: compactMode ? 'var(--agy-primary)' : 'var(--agy-fg-2)',
                          }}
                        >
                          {compactMode ? 'Compact' : 'Expanded'}
                        </button>
                      </div>
                    </div>

                    {timelineWindow && (
                      <div className="flex items-center justify-between gap-2 text-[11.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                        <span>
                          Loaded {loadedSteps.length} of {totalSteps}
                          {loadedRangeLabel ? ` (${loadedRangeLabel} · ${stepOrder === 'desc' ? 'newest first' : 'oldest first'})` : ` (${stepOrder === 'desc' ? 'newest first' : 'oldest first'})`}
                          {loadingInitial ? ' · Updating…' : ''}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {pendingNewSteps > 0 ? (
                            <button
                              type="button"
                              onClick={jumpToLatest}
                              className="px-2 py-0.5 rounded border font-medium cursor-pointer"
                              style={{
                                background: 'var(--agy-primary-soft)',
                                borderColor: 'var(--agy-primary)',
                                color: 'var(--agy-primary)',
                              }}
                            >
                              ↑ {pendingNewSteps} new · Jump to latest
                            </button>
                          ) : isAwayFromLiveEdge ? (
                            <button
                              type="button"
                              onClick={jumpToLatest}
                              className="px-2 py-0.5 rounded border cursor-pointer"
                              style={{
                                background: 'var(--agy-card)',
                                borderColor: 'var(--agy-border)',
                                color: 'var(--agy-fg-2)',
                              }}
                            >
                              Jump to latest
                            </button>
                          ) : null}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {actionError && (
              <div
                className="flex items-center justify-between gap-2 px-3.5 py-2 rounded-lg border text-[12px]"
                style={{ background: 'var(--agy-error-soft)', borderColor: 'var(--agy-error)', color: 'var(--agy-error)' }}
              >
                <span className="min-w-0 break-words">{actionError}</span>
                <button
                  type="button"
                  onClick={() => setActionError(null)}
                  className="text-[11px] underline shrink-0 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            )}

            {/* Tab: Overview */}
            {tab === 'overview' && (
              <div className="space-y-4">
                <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <h3 className="text-[13.5px] font-semibold">Context Window Trajectory</h3>
                    <span className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                      {detail.contextCurve.length} points
                    </span>
                  </div>
                  <ContextTrajectoryChart
                    key={detail.id}
                    curve={detail.contextCurve}
                    softCompactionLimit={detail.contextMetrics.softCompactionLimit}
                    cacheHitByModel={detail.cacheHitByModel}
                  />
                </section>

                {/* FR #2 & #11: Per-model / Planner vs Worker breakdown */}
                {detail.cacheHitByModel.length > 0 && (
                  <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
                    <h3 className="text-[13.5px] font-semibold">Models Used &amp; Cache Breakdown</h3>
                    <div className="table-wrapper responsive-table">
                      <table>
                        <thead>
                          <tr className="text-left text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                            <th className="py-2 px-2">Model</th>
                            <th className="py-2 px-2 text-right">Turns</th>
                            <th className="py-2 px-2 text-right">Non-Cached+Out</th>
                            <th className="py-2 px-2 text-right">Est. USD</th>
                            <th className="py-2 px-2 text-right">Cache Hit %</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
                          {detail.cacheHitByModel.map((m) => (
                            <tr key={m.model} className="text-[12.5px]">
                              <td className="py-2 px-2"><ModelBadge model={m.model} short={false} /></td>
                              <td className="py-2 px-2 text-right tabular-nums" data-label="Turns">{m.turns}</td>
                              <td className="py-2 px-2 text-right tabular-nums" data-label="Non-Cached+Out">{formatTokens(m.nonCachedAndOutput)}</td>
                              <td className="py-2 px-2 text-right tabular-nums" data-label="Est. USD">{formatUsd(m.estimatedUsd)}</td>
                              <td className="py-2 px-2 text-right tabular-nums" data-label="Cache Hit %">
                                <span
                                  className="px-1.5 py-0.5 rounded font-semibold text-[11.5px]"
                                  style={{ background: hitRateSoftBg(m.cacheHitPct), color: hitRateColor(m.cacheHitPct) }}
                                >
                                  {m.cacheHitPct.toFixed(1)}%
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                )}

                {/* FR #8: Subagent / Swarm Execution Gantt + Table */}
                {(detail.children.length > 0 || detail.sideQuestions.length > 0) && (
                  <section className="p-4 rounded-xl border space-y-4" style={{ background: 'var(--agy-card)' }}>
                    <h3 className="text-[13.5px] font-semibold">
                      Subagents &amp; Side Questions ({detail.children.length + detail.sideQuestions.length})
                    </h3>

                    <SessionGanttChart
                      parent={detail}
                      childrenList={[...detail.children, ...detail.sideQuestions]}
                    />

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

                {/* Bug #13: Expandable General Errors section */}
                {detail.errors.length > 0 && (
                  <section className="p-4 rounded-xl border space-y-2" style={{ background: 'var(--agy-card)' }}>
                    <div className="flex items-center justify-between">
                      <button
                        type="button"
                        onClick={() => setErrorsOpen((v) => !v)}
                        className="flex items-center gap-2 text-[13.5px] font-semibold cursor-pointer"
                        style={{ color: 'var(--agy-warning)' }}
                      >
                        {errorsOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                        <AlertTriangle className="w-4 h-4" />
                        Errors ({detail.errors.length})
                      </button>
                      <button
                        type="button"
                        onClick={jumpToErrors}
                        className="text-[11.5px] hover:underline cursor-pointer"
                        style={{ color: 'var(--agy-primary)' }}
                      >
                        Filter in Timeline →
                      </button>
                    </div>
                    {(errorsOpen || detail.errors.length <= 3) && (
                      <div className="space-y-1.5 pt-1">
                        {detail.errors.slice(0, 20).map((err, i) => (
                          <button
                            key={`${err.stepIndex}-${i}`}
                            type="button"
                            onClick={() => jumpToStep(err.stepIndex, false)}
                            className="w-full text-left p-2 rounded-lg border text-[12px] hover:opacity-90 cursor-pointer flex items-start justify-between gap-2"
                            style={{ background: err.isQuota ? 'var(--agy-error-soft)' : 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                          >
                            <div className="min-w-0">
                              <span className="font-mono font-semibold mr-2">#{err.stepIndex}</span>
                              <span className="font-mono break-words" style={{ color: err.isQuota ? 'var(--agy-error)' : 'var(--agy-fg-2)' }}>
                                {err.snippet}
                              </span>
                            </div>
                            <span className="text-[11px] shrink-0 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                              {formatShortDateTime(err.timestamp)}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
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

            {/* Tab: Continuous Sliding-Window Timeline (controls & minimap parked/pinned above) */}
            {tab === 'timeline' && (
              <div className="space-y-3">
                {!timelineWindow ? (
                  <div className="p-6 text-center text-[13px]" style={{ color: 'var(--agy-fg-muted)' }}>Loading steps…</div>
                ) : loadedSteps.length === 0 ? (
                  <div className="p-8 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
                    No steps match the active filter.
                  </div>
                ) : (
                  <>
                    {/* Top edge load-above bar (manual, scroll-anchored) */}
                    {hasMoreAbove && (
                      <button
                        type="button"
                        onClick={loadAbove}
                        disabled={loadingAbove || loadingInitial}
                        className="w-full py-2 px-3 rounded-xl border flex items-center justify-center gap-1.5 text-[12px] font-medium tabular-nums transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-default"
                        style={{
                          background: 'var(--agy-card)',
                          borderColor: 'var(--agy-border)',
                          color: 'var(--agy-fg-2)',
                        }}
                      >
                        <ChevronUp className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          {loadingAbove
                            ? 'Loading…'
                            : `Load ${Math.min(STEP_CHUNK_SIZE, startOffset)} ${stepOrder === 'desc' ? 'newer' : 'older'} (${startOffset} above)`}
                        </span>
                      </button>
                    )}

                    <div className={compactMode ? 'divide-y rounded-xl border overflow-hidden' : 'space-y-2'} style={compactMode ? { background: 'var(--agy-card)', borderColor: 'var(--agy-border)' } : undefined}>
                      {loadedSteps.map((s, idx) => {
                        const prevStep = idx > 0 ? loadedSteps[idx - 1]! : null;
                        const isModelSwitch =
                          prevStep && s.model && prevStep.model && s.model !== prevStep.model;
                        const isHandoff = s.toolCalls.some((tc) => tc.name === 'exit_plan_mode' || tc.name === 'enter_plan_mode');
                        const isHighlighted = highlightedStep === s.stepIndex;
                        const isFlashing = jumpFlash?.stepIndex === s.stepIndex;
                        const isExpandedCompact = expandedCompactSteps.has(s.stepIndex);
                        const hasErr = Boolean(s.error || s.status === 'ERROR' || (s.exitCode !== null && s.exitCode !== 0));

                        if (compactMode && !isExpandedCompact) {
                          const preview = s.pairedToolCall
                            ? `${s.pairedToolCall.name} {${formatCompactArgs(s.pairedToolCall.args)}} → ${(s.error || s.content || '').replace(/\s+/g, ' ').slice(0, 90)}`
                            : s.toolCalls.length > 0
                              ? `${s.toolCalls.map((c) => c.name).join(', ')} ${(s.content || '').replace(/\s+/g, ' ').slice(0, 60)}`
                              : (s.error || s.content || '').replace(/\s+/g, ' ').slice(0, 120);
                          return (
                            <button
                              key={s.stepIndex}
                              id={`step-${s.stepIndex}`}
                              tabIndex={-1}
                              type="button"
                              onClick={() =>
                                setExpandedCompactSteps((prev) => {
                                  const next = new Set(prev);
                                  next.add(s.stepIndex);
                                  return next;
                                })
                              }
                              className={`w-full h-9 px-3 flex items-center gap-2 text-left text-[11.5px] hover:opacity-90 cursor-pointer ${isFlashing ? 'step-jump-flash' : ''}`}
                              style={{
                                background: isHighlighted ? 'var(--agy-primary-soft)' : hasErr ? 'var(--agy-error-soft)' : 'transparent',
                              }}
                            >
                              <span className="font-mono text-[10.5px] w-10 shrink-0 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                                #{s.stepIndex}
                              </span>
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase shrink-0"
                                style={{
                                  background: hasErr ? 'var(--agy-error-soft)' : 'var(--agy-elevated)',
                                  color: hasErr ? 'var(--agy-error)' : 'var(--agy-fg-2)',
                                }}
                              >
                                {s.type === 'PLANNER_RESPONSE' ? 'PLAN' : s.type === 'USER_INPUT' ? 'USER' : s.type === 'SYSTEM_MESSAGE' ? 'SYS' : s.type === 'CHECKPOINT' ? 'CMP' : 'TOOL'}
                              </span>
                              {s.model && <span className="hidden sm:inline shrink-0"><ModelBadge model={s.model} /></span>}
                              <span className="flex-1 min-w-0 truncate font-mono" style={{ color: 'var(--agy-fg-2)' }}>
                                {preview || '(empty)'}
                              </span>
                              <span className="text-[10.5px] tabular-nums shrink-0 hidden md:inline" style={{ color: 'var(--agy-fg-faint)' }}>
                                {formatShortDateTime(s.createdAt)}
                              </span>
                            </button>
                          );
                        }

                        return (
                          <div key={s.stepIndex}>
                            {(isModelSwitch || isHandoff) && (
                              <div className="my-1 px-3 py-1 text-[10.5px] font-medium flex items-center gap-2" style={{ color: '#22d3ee' }}>
                                <span className="flex-1 border-t border-dashed" style={{ borderColor: 'rgba(34, 211, 238, 0.4)' }} />
                                <span>
                                  {isHandoff
                                    ? 'Plan/Execute handoff'
                                    : `Model switch (${stepOrder === 'desc' ? `${s.model} → ${prevStep?.model}` : `${prevStep?.model} → ${s.model}`})`}
                                </span>
                                <span className="flex-1 border-t border-dashed" style={{ borderColor: 'rgba(34, 211, 238, 0.4)' }} />
                              </div>
                            )}
                            <div
                              key={`card-${s.stepIndex}`}
                              id={`step-${s.stepIndex}`}
                              tabIndex={-1}
                              className={`p-3 rounded-xl border space-y-2 focus:outline-none ${isFlashing ? 'step-jump-flash' : ''}`}
                            style={{
                              background: 'var(--agy-card)',
                              borderColor: isHighlighted ? 'var(--agy-primary)' : hasErr ? 'var(--agy-error)' : 'var(--agy-border)',
                            }}
                          >
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <div className="flex items-center gap-2 text-[12px] flex-wrap">
                                {compactMode && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedCompactSteps((prev) => {
                                        const next = new Set(prev);
                                        next.delete(s.stepIndex);
                                        return next;
                                      })
                                    }
                                    className="text-[10.5px] underline cursor-pointer"
                                    style={{ color: 'var(--agy-primary)' }}
                                  >
                                    collapse
                                  </button>
                                )}
                                <span className="font-mono text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'var(--agy-elevated)' }}>
                                  #{s.stepIndex}
                                </span>
                                <span className="font-semibold">{s.type}</span>
                                {s.pairedToolCall && (
                                  <span className="font-mono text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'rgba(251, 146, 60, 0.14)', color: '#fb923c' }}>
                                    {s.pairedToolCall.name}
                                  </span>
                                )}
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
                        </div>
                        );
                      })}
                    </div>

                    {/* Bottom sentinel + edge load-below bar (auto-loads via IntersectionObserver) */}
                    {hasMoreBelow && (
                      <div ref={bottomSentinelRef}>
                        <button
                          type="button"
                          onClick={loadBelow}
                          disabled={loadingBelow || loadingInitial}
                          className="w-full py-2 px-3 rounded-xl border flex items-center justify-center gap-1.5 text-[12px] font-medium tabular-nums transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-default"
                          style={{
                            background: 'var(--agy-card)',
                            borderColor: 'var(--agy-border)',
                            color: 'var(--agy-fg-2)',
                          }}
                        >
                          <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            {loadingBelow
                              ? 'Loading…'
                              : `Load ${Math.min(STEP_CHUNK_SIZE, totalSteps - endOffset)} ${stepOrder === 'desc' ? 'older' : 'newer'} (${totalSteps - endOffset} below)`}
                          </span>
                        </button>
                      </div>
                    )}
                  </>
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

            {/* Tab: Artifacts (Bug #11 fix: pass img.url directly without double BASE_PATH prefixing) */}
            {tab === 'artifacts' && (
              <div className="space-y-4">
                {!artifacts && <div className="p-4 text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>Loading…</div>}
                {artifacts?.length === 0 && (
                  <div className="p-8 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
                    No Markdown or image artifacts in this conversation&apos;s brain directory.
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
                    <h3 className="text-[13px] font-semibold">Images &amp; Screenshots</h3>
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                      {artifacts.filter((a) => a.kind === 'image').map((img) => (
                        <button
                          key={img.relPath}
                          type="button"
                          onClick={() => setLightbox({ src: img.url, caption: img.name })}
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
