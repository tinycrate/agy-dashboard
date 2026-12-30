import type {
  BrainArtifact,
  ChildConversationSummary,
  ContextCompositionCategoryKey,
  ContextCompositionResponse,
  ConversationDetail,
  ConversationSummary,
  ResolveMessageStepResponse,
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
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock3,
  ExternalLink,
  FileCode2,
  FileText,
  FolderGit2,
  Image as ImageIcon,
  Layers,
  Mail,
  Network,
  PieChart,
  Terminal,
} from 'lucide-react';
import { Fragment, type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { CacheHitPopover, type CacheHitSection } from '../components/CacheHitPopover';
import { CacheTtlTab } from '../components/CacheTtlTab';
import { ContextBrowserTab } from '../components/ContextBrowserTab';
import { ContextCompositionBar } from '../components/ContextCompositionBar';
import { ContextGauge } from '../components/ContextGauge';
import { ContextTrajectoryChart } from '../components/ContextTrajectoryChart';
import { LightboxDialog } from '../components/LightboxDialog';
import { MarkdownView } from '../components/MarkdownView';
import { MessagesTab } from '../components/MessagesTab';
import { MiniTrajectorySparkline } from '../components/MiniTrajectorySparkline';
import { ModelBadge } from '../components/ModelBadge';
import { SessionGanttChart } from '../components/SessionGanttChart';
import { StatusDot } from '../components/StatusDot';
import { StepSwimlaneMinimap } from '../components/StepSwimlaneMinimap';
import { TimelineStepCard } from '../components/TimelineStepCard';
import { TokenBreakdownTooltip } from '../components/TokenBreakdownTooltip';
import { apiFetch, apiFetchSWR, getBasePath, getCached, prefetch } from '../lib/api';
import {
  formatBytes,
  formatRelativeTime,
  formatShortDateTime,
  formatTokens,
  formatUsd,
  hitRateColor,
  hitRateSoftBg,
} from '../lib/format';
import { copyTextToClipboard } from '../lib/markdownHelpers';
import { useDelayedFlag } from '../lib/useDelayedFlag';
import { useResizableSidebar } from '../lib/useResizableSidebar';

interface SessionsPageProps {
  streamVersion: number;
}

type InspectorTab = 'overview' | 'timeline' | 'context' | 'cache_ttl' | 'tasks' | 'messages' | 'files' | 'artifacts';
type TimelineOrder = 'desc' | 'asc';

const TIMELINE_ORDER_KEY = 'agy-timeline-order';
const TIMELINE_COMPACT_KEY = 'agy-timeline-compact';
const TIMELINE_MARKDOWN_KEY = 'agy-timeline-markdown';
const TIMELINE_SHOW_UNDONE_KEY = 'agy-timeline-show-undone';
const SESSIONS_LAST_ID_KEY = 'agy-sessions-last-id';
const SESSIONS_LAST_TAB_KEY = 'agy-sessions-last-tab';
const VALID_INSPECTOR_TABS: ReadonlySet<InspectorTab> = new Set<InspectorTab>([
  'overview',
  'timeline',
  'context',
  'cache_ttl',
  'tasks',
  'messages',
  'files',
  'artifacts',
]);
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
  targetSeq: number | null;
  seq: number;
  scrollEdge?: 'top' | 'bottom';
}

interface PendingScrollTarget {
  stepIndex?: number;
  seq?: number;
}

function dedupeBySeq(items: StepItem[]): StepItem[] {
  const seen = new Set<number>();
  const out: StepItem[] = [];
  for (const s of items) {
    if (seen.has(s.seq)) continue;
    seen.add(s.seq);
    out.push(s);
  }
  return out;
}

function findTargetIndexInMinimap(
  mm: StepMinimapItem[],
  stepIndex?: number,
  seq?: number,
): number {
  if (seq !== undefined) {
    return mm.findIndex((m) => m.seq === seq);
  }
  if (stepIndex === undefined) return -1;
  // Prefer the last active (!undone) revision, falling back to the last matching stepIndex
  for (let i = mm.length - 1; i >= 0; i--) {
    if (mm[i]!.stepIndex === stepIndex && !mm[i]!.undone) return i;
  }
  for (let i = mm.length - 1; i >= 0; i--) {
    if (mm[i]!.stepIndex === stepIndex) return i;
  }
  return -1;
}

function findTargetStepInList(
  steps: StepItem[],
  stepIndex?: number,
  seq?: number,
): StepItem | undefined {
  if (seq !== undefined) {
    return steps.find((s) => s.seq === seq);
  }
  if (stepIndex === undefined) return undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]!.stepIndex === stepIndex && !steps[i]!.undone) return steps[i];
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]!.stepIndex === stepIndex) return steps[i];
  }
  return undefined;
}

function sumEstimatedUsd(items: Array<{ estimatedUsd: number }>): number {
  return items.reduce((acc, m) => acc + m.estimatedUsd, 0);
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

function readSavedMarkdown(): boolean {
  try {
    return localStorage.getItem(TIMELINE_MARKDOWN_KEY) !== 'false';
  } catch {
    return true;
  }
}

function readSavedShowUndone(): boolean {
  try {
    return localStorage.getItem(TIMELINE_SHOW_UNDONE_KEY) === '1';
  } catch {
    return false;
  }
}

function readSavedSessionTab(): InspectorTab {
  try {
    const raw = localStorage.getItem(SESSIONS_LAST_TAB_KEY) as InspectorTab | null;
    if (raw && VALID_INSPECTOR_TABS.has(raw)) return raw;
  } catch {
    // ignore
  }
  return 'overview';
}

function saveSessionTab(next: InspectorTab): void {
  try {
    localStorage.setItem(SESSIONS_LAST_TAB_KEY, next);
  } catch {
    // ignore
  }
}

function readSavedSessionId(): string | null {
  try {
    const raw = localStorage.getItem(SESSIONS_LAST_ID_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function saveSessionId(id: string): void {
  try {
    localStorage.setItem(SESSIONS_LAST_ID_KEY, id);
  } catch {
    // ignore
  }
}

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function sortByLastActiveDesc(a: ConversationSummary, b: ConversationSummary): number {
  if (a.status !== b.status) return a.status === 'RUNNING' ? -1 : 1;
  const aMs = Date.parse(a.lastStepAt || a.lastModifiedTime || '');
  const bMs = Date.parse(b.lastStepAt || b.lastModifiedTime || '');
  return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0);
}

export function SessionsPage({ streamVersion }: SessionsPageProps) {
  const { id: selectedId } = useParams();
  const location = useLocation();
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
    initialTabParam && VALID_INSPECTOR_TABS.has(initialTabParam)
      ? initialTabParam
      : readSavedSessionTab(),
  );

  // Lazy inspector states (Sliding-window Timeline, errorsOnly, undone, search, order, compact, minimap)
  const [timelineWindow, setTimelineWindow] = useState<TimelineWindow | null>(null);
  const [loadingInitial, setLoadingInitial] = useState(false);
  const [loadingAbove, setLoadingAbove] = useState(false);
  const [loadingBelow, setLoadingBelow] = useState(false);
  const [pendingNewSteps, setPendingNewSteps] = useState(0);
  const [jumpRequest, setJumpRequest] = useState<JumpRequest | null>(null);
  const [minimap, setMinimap] = useState<StepMinimapItem[]>([]);
  const [stepTypeFilter, setStepTypeFilter] = useState('');
  const [errorsOnly, setErrorsOnly] = useState(() => searchParams.get('errorsOnly') === '1' || searchParams.get('errorsOnly') === 'true');
  const [includeNonZeroExits, setIncludeNonZeroExits] = useState(true);
  const [execErrorCount, setExecErrorCount] = useState<number | null>(null);
  const [nonZeroExitCount, setNonZeroExitCount] = useState(0);
  const [showUndone, setShowUndone] = useState(
    () =>
      readSavedShowUndone() ||
      searchParams.get('undone') === '1' ||
      searchParams.get('undone') === 'true',
  );
  const [undoneOnly, setUndoneOnly] = useState(
    () => searchParams.get('undoneOnly') === '1' || searchParams.get('undoneOnly') === 'true',
  );
  const [undoneCount, setUndoneCount] = useState(0);
  const lastMinimapIncludeUndoneRef = useRef<boolean | null>(null);
  const lastMinimapConvIdRef = useRef<string | null>(null);
  const [stepSearch, setStepSearch] = useState('');
  const [debouncedStepSearch, setDebouncedStepSearch] = useState('');
  const [stepOrder, setStepOrder] = useState<TimelineOrder>(readSavedOrder);
  const [compactMode, setCompactMode] = useState<boolean>(readSavedCompact);
  const [timelineMarkdown, setTimelineMarkdown] = useState<boolean>(readSavedMarkdown);
  const [expandedCompactSeqs, setExpandedCompactSeqs] = useState<Set<number>>(() => new Set());
  const [stepRenderMode, setStepRenderMode] = useState<Record<number, 'md' | 'raw'>>({});
  const [stepExpandedHeight, setStepExpandedHeight] = useState<Set<number>>(() => new Set());
  const [openThinkingSeqs, setOpenThinkingSeqs] = useState<Set<number>>(() => new Set());
  const [copiedStepSeq, setCopiedStepSeq] = useState<number | null>(null);
  const stepCopyTimerRef = useRef<number | null>(null);
  const [highlightedStep, setHighlightedStep] = useState<number | null>(() => {
    const s = searchParams.get('step');
    return s !== null && /^\d+$/.test(s) ? Number.parseInt(s, 10) : null;
  });
  const [msgFocusStep, setMsgFocusStep] = useState<number | null>(() => {
    const t = searchParams.get('tab');
    const ms = searchParams.get('msgStep') ?? (t === 'messages' ? searchParams.get('step') : null);
    return ms !== null && /^\d+$/.test(ms) ? Number.parseInt(ms, 10) : null;
  });
  const [msgFocusBoardSeq, setMsgFocusBoardSeq] = useState<number | null>(() => {
    const bs = searchParams.get('boardSeq');
    return bs !== null && /^\d+$/.test(bs) ? Number.parseInt(bs, 10) : null;
  });
  const [msgFocusToken, setMsgFocusToken] = useState(0);
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [jumpFlash, setJumpFlash] = useState<{ seq: number; token: number } | null>(null);
  const [expandedStepFull, setExpandedStepFull] = useState<Record<number, string>>({});
  const [resolvingLinkKey, setResolvingLinkKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isDesktopViewport, setIsDesktopViewport] = useState(
    () => (typeof window !== 'undefined' ? window.innerWidth >= 768 : true),
  );
  const {
    paneRef: sidebarPaneRef,
    width: sidebarWidth,
    isDragging: isResizingSidebar,
    handleProps: sidebarResizeHandleProps,
  } = useResizableSidebar({ storageKey: 'agy-sessions-sidebar-w' });

  // A1 & B1 Overview states
  const [ttlScope, setTtlScope] = useState<'self' | 'tree'>('self');
  const [expandedSubagentIds, setExpandedSubagentIds] = useState<Set<string>>(() => new Set());
  const [showGantt, setShowGantt] = useState(false);
  const [subagentFilter, setSubagentFilter] = useState<'all' | 'running'>('all');

  // On-demand context composition breakdown & Context Browser
  const [compositionOpen, setCompositionOpen] = useState(false);
  const [compositionData, setCompositionData] = useState<ContextCompositionResponse | null>(null);
  const [compositionLoading, setCompositionLoading] = useState(false);
  const [compositionError, setCompositionError] = useState<string | null>(null);
  const lastCompositionFetchRef = useRef<{ id: string; stepCount: number } | null>(null);
  const [contextFocusRequest, setContextFocusRequest] = useState<{ category: ContextCompositionCategoryKey | null; seq: number } | null>(null);
  const contextFocusSeqRef = useRef(0);
  const [contextBrowserData, setContextBrowserData] = useState<ContextCompositionResponse | null>(null);
  const [contextBrowserLoading, setContextBrowserLoading] = useState(false);
  const [contextBrowserError, setContextBrowserError] = useState<string | null>(null);
  const lastContextBrowserFetchRef = useRef<{ id: string; stepCount: number } | null>(null);

  const [tasks, setTasks] = useState<TaskLogSummary[] | null>(null);
  const [selectedTask, setSelectedTask] = useState<TaskLogContentResponse | null>(null);
  const [artifacts, setArtifacts] = useState<BrainArtifact[] | null>(null);
  const [selectedMd, setSelectedMd] = useState<{ relPath: string; name: string; content: string } | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; caption: string } | null>(null);
  const [errorsOpen, setErrorsOpen] = useState(false);

  const pendingScrollTargetRef = useRef<PendingScrollTarget | null>(
    highlightedStep !== null ? { stepIndex: highlightedStep } : null,
  );
  const lastAutoOffsetKeyRef = useRef<string | null>(null);
  const lastLiveTabFetchRef = useRef<{ key: string; stepCount: number; streamVersion: number } | null>(null);
  const rightPaneRef = useRef<HTMLDivElement>(null);
  const pinnedHeaderRef = useRef<HTMLDivElement>(null);
  const bottomSentinelRef = useRef<HTMLDivElement>(null);
  const scrollTokenRef = useRef(0);
  const flashTimerRef = useRef<number | null>(null);
  const scrollAnchorRef = useRef<{ seq: number; topBefore: number } | null>(null);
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
  const rowHoverTimerRef = useRef<number | null>(null);
  const streamVersionRef = useRef<number>(streamVersion);

  minimapRef.current = minimap;
  timelineWindowRef.current = timelineWindow;
  loadingAboveRef.current = loadingAbove;
  loadingBelowRef.current = loadingBelow;
  loadingInitialRef.current = loadingInitial;
  streamVersionRef.current = streamVersion;

  const effectiveIncludeUndone = showUndone || undoneOnly;
  const queryKey = `${selectedId ?? ''}|${stepOrder}|${stepTypeFilter}|${errorsOnly ? (includeNonZeroExits ? 'e1' : 'e0') : '0'}|${undoneOnly ? 'u1' : 'u0'}|${effectiveIncludeUndone ? 'i1' : 'i0'}|${debouncedStepSearch.trim()}`;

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
      if (rowHoverTimerRef.current !== null) window.clearTimeout(rowHoverTimerRef.current);
    };
  }, []);

  const scheduleSessionPrefetch = useCallback(
    (id: string) => {
      if (id === selectedId) return;
      if (rowHoverTimerRef.current !== null) window.clearTimeout(rowHoverTimerRef.current);
      rowHoverTimerRef.current = window.setTimeout(() => {
        const ver = streamVersionRef.current;
        prefetch(`/api/conversations/${encodeURIComponent(id)}`, ver);
        const params = new URLSearchParams({
          offset: '0',
          limit: String(STEP_CHUNK_SIZE),
          order: stepOrder,
          includeMinimap: 'true',
        });
        if (showUndone) params.set('includeUndone', 'true');
        prefetch(`/api/conversations/${encodeURIComponent(id)}/steps?${params.toString()}`, ver);
      }, 80);
    },
    [selectedId, stepOrder, showUndone],
  );

  const cancelSessionPrefetch = useCallback(() => {
    if (rowHoverTimerRef.current !== null) {
      window.clearTimeout(rowHoverTimerRef.current);
      rowHoverTimerRef.current = null;
    }
  }, []);

  const getTimelineScroller = useCallback((): HTMLElement | null => {
    const el = rightPaneRef.current;
    if (el && el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto') {
      return el;
    }
    return null;
  }, []);

  const captureVisibleAnchor = useCallback(
    (steps: StepItem[], preferBottom = false): { seq: number; topBefore: number } | null => {
      if (steps.length === 0) return null;
      const scroller = getTimelineScroller();
      const scrollerTop = scroller ? scroller.getBoundingClientRect().top : 0;
      const viewTop = scrollerTop + stickyPadPx;
      const viewBottom = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight;
      const midY = (viewTop + viewBottom) / 2;

      if (preferBottom) {
        for (let i = steps.length - 1; i >= 0; i--) {
          const s = steps[i]!;
          const el = document.getElementById(`step-seq-${s.seq}`);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.top <= viewBottom && r.bottom >= midY) {
            return { seq: s.seq, topBefore: r.top };
          }
        }
        // Fallback: last visible step near bottom
        for (let i = steps.length - 1; i >= 0; i--) {
          const s = steps[i]!;
          const el = document.getElementById(`step-seq-${s.seq}`);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.bottom >= viewTop && r.top <= viewBottom) {
            return { seq: s.seq, topBefore: r.top };
          }
        }
      } else {
        for (let i = 0; i < steps.length; i++) {
          const s = steps[i]!;
          const el = document.getElementById(`step-seq-${s.seq}`);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.bottom > viewTop && r.top <= viewBottom) {
            return { seq: s.seq, topBefore: r.top };
          }
        }
      }

      const fallbackStep = preferBottom ? steps[steps.length - 1] : steps[0];
      if (!fallbackStep) return null;
      const fbEl = document.getElementById(`step-seq-${fallbackStep.seq}`);
      return fbEl ? { seq: fallbackStep.seq, topBefore: fbEl.getBoundingClientRect().top } : null;
    },
    [getTimelineScroller, stickyPadPx],
  );

  // Restore scroll anchor synchronously before paint whenever timelineWindow changes via prepend/trim
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    scrollAnchorRef.current = null;
    const el = document.getElementById(`step-seq-${anchor.seq}`);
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

  const scrollAndFlashStep = useCallback(async (targetSeq: number, targetStepIndex?: number) => {
    const el = document.getElementById(`step-seq-${targetSeq}`);
    if (!el) return;
    const token = ++scrollTokenRef.current;
    const scroller = getTimelineScroller();

    isJumpScrollingRef.current = true;
    autoLoadUnlockAtRef.current = Date.now() + 2000;
    setHighlightedSeq(targetSeq);
    if (targetStepIndex !== undefined) setHighlightedStep(targetStepIndex);
    setJumpFlash(null);

    try {
      const desiredTop = computeDesiredCardTop(scroller);
      const currentScrollTop = scroller ? scroller.scrollTop : window.scrollY;
      const targetTop = Math.max(0, currentScrollTop + (el.getBoundingClientRect().top - desiredTop));

      await scrollToPositionAsync(scroller, targetTop, 'smooth');
      if (token !== scrollTokenRef.current) return;

      // Post-scroll precision verification & instant snap if residual > 2px
      const refreshedEl = document.getElementById(`step-seq-${targetSeq}`);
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
      setJumpFlash({ seq: targetSeq, token });
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => {
        setJumpFlash((cur) => (cur?.token === token ? null : cur));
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
    const target = pendingScrollTargetRef.current;
    if (!target || !timelineWindow) return;
    const matched = findTargetStepInList(timelineWindow.steps, target.stepIndex, target.seq);
    if (!matched) return;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        if (pendingScrollTargetRef.current === target) {
          pendingScrollTargetRef.current = null;
          lastAutoOffsetKeyRef.current = null;
          void scrollAndFlashStep(matched.seq, matched.stepIndex);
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
      // Zero-jump UX: keep prior detail mounted while cold-fetching the new session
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
        if (!cached) setDetail((prev) => prev ?? null);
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
  const pendingSelfLinkKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const convChanged = prevSelectedRef.current !== selectedId;
    const linkKey = `${selectedId ?? ''}?${searchParamsStr}`;
    const linkChanged = prevLinkKeyRef.current !== linkKey;

    if (!convChanged && !linkChanged) return;
    prevSelectedRef.current = selectedId;
    prevLinkKeyRef.current = linkKey;

    // Ignore the deferred React Router commit triggered by our own selectTab / jumpToErrors / handleStepBadgeClick
    if (!convChanged && pendingSelfLinkKeyRef.current === linkKey) {
      pendingSelfLinkKeyRef.current = null;
      return;
    }
    pendingSelfLinkKeyRef.current = null;

    const paramUndone = searchParams.get('undone') === '1' || searchParams.get('undone') === 'true';
    const paramUndoneOnly =
      searchParams.get('undoneOnly') === '1' || searchParams.get('undoneOnly') === 'true';
    if (convChanged) {
      fetchGenRef.current += 1;
      scrollAnchorRef.current = null;
      pendingEdgeScrollRef.current = null;
      const nextShowUndone = readSavedShowUndone() || paramUndone;
      const nextIncludeUndone = nextShowUndone || paramUndoneOnly;
      const nextCompCached = selectedId
        ? getCached<ContextCompositionResponse>(`/api/conversations/${selectedId}/context-composition`)
        : null;
      const nextBrowserCached = selectedId
        ? getCached<ContextCompositionResponse>(`/api/conversations/${selectedId}/context-composition?includeItems=true`)
        : null;
      const nextTasksCached = selectedId
        ? getCached<{ tasks: TaskLogSummary[] }>(`/api/conversations/${selectedId}/tasks`)
        : null;
      const nextArtifactsCached = selectedId
        ? getCached<{ artifacts: BrainArtifact[] }>(`/api/conversations/${selectedId}/artifacts`)
        : null;

      // Synchronously hydrate default /steps + minimap if already cached (0ms instant cut)
      const defaultStepsParams = new URLSearchParams({
        offset: '0',
        limit: String(STEP_CHUNK_SIZE),
        order: stepOrder,
        includeMinimap: 'true',
      });
      if (nextIncludeUndone) defaultStepsParams.set('includeUndone', 'true');
      if (paramUndoneOnly) defaultStepsParams.set('undoneOnly', '1');
      const nextStepsCached = selectedId
        ? getCached<StepsResponse>(`/api/conversations/${selectedId}/steps?${defaultStepsParams.toString()}`)
        : null;
      if (nextStepsCached) {
        const nextQueryKey = `${selectedId ?? ''}|${stepOrder}||0|${paramUndoneOnly ? 'u1' : '0'}|${nextIncludeUndone ? 'i1' : '0'}|`;
        setTimelineWindow({
          steps: dedupeBySeq(nextStepsCached.steps),
          startOffset: nextStepsCached.offset,
          totalSteps: nextStepsCached.totalSteps,
          order: stepOrder,
          queryKey: nextQueryKey,
        });
        if (nextStepsCached.minimap) {
          setMinimap(nextStepsCached.minimap);
          lastMinimapIncludeUndoneRef.current = nextIncludeUndone;
          lastMinimapConvIdRef.current = selectedId ?? null;
        }
        setUndoneCount(nextStepsCached.undoneCount ?? 0);
        setExecErrorCount(nextStepsCached.executionErrorCount ?? null);
        setNonZeroExitCount(nextStepsCached.nonZeroExitCount ?? 0);
      } else {
        setUndoneCount(0);
        setExecErrorCount(null);
        setNonZeroExitCount(0);
      }

      setLoadingInitial(false);
      setLoadingAbove(false);
      setLoadingBelow(false);
      setPendingNewSteps(0);
      setJumpRequest(null);
      setShowUndone(nextShowUndone);
      setUndoneOnly(paramUndoneOnly);
      setIncludeNonZeroExits(true);
      setHighlightedSeq(null);
      setExpandedStepFull({});
      setExpandedCompactSeqs(new Set());
      setStepRenderMode({});
      setStepExpandedHeight(new Set());
      setOpenThinkingSeqs(new Set());
      setCopiedStepSeq(null);
      setTtlScope('self');
      setExpandedSubagentIds(new Set());
      setShowGantt(false);
      setSubagentFilter('all');
      setCompositionOpen(false);
      setCompositionData(nextCompCached);
      setCompositionLoading(false);
      setCompositionError(null);
      lastCompositionFetchRef.current = null;
      setContextFocusRequest(null);
      setContextBrowserData(nextBrowserCached);
      setContextBrowserLoading(false);
      setContextBrowserError(null);
      lastContextBrowserFetchRef.current = null;
      setTasks(nextTasksCached ? nextTasksCached.tasks : null);
      setSelectedTask(null);
      setArtifacts(nextArtifactsCached ? nextArtifactsCached.artifacts : null);
      setSelectedMd(null);
      setErrorsOpen(false);
      setActionError(null);
      setStepSearch('');
      setDebouncedStepSearch('');
      lastAutoOffsetKeyRef.current = null;
      lastLiveTabFetchRef.current = null;
      autoLoadUnlockAtRef.current = Date.now() + 350;
    }

    if (!convChanged && paramUndone) {
      setShowUndone(true);
    }
    if (!convChanged && searchParams.has('undoneOnly')) {
      setUndoneOnly(paramUndoneOnly);
    }
    const paramTab = searchParams.get('tab') as InspectorTab | null;
    if (paramTab && VALID_INSPECTOR_TABS.has(paramTab)) {
      setTab(paramTab);
      saveSessionTab(paramTab);
    } else if (convChanged) {
      setTab(readSavedSessionTab());
    } else {
      setTab('overview');
      saveSessionTab('overview');
    }
    const rawMsgStep = searchParams.get('msgStep') ?? (paramTab === 'messages' ? searchParams.get('step') : null);
    const msgStepNum = rawMsgStep !== null && /^\d+$/.test(rawMsgStep) ? Number.parseInt(rawMsgStep, 10) : null;
    const rawBoardSeq = searchParams.get('boardSeq');
    const boardSeqNum = rawBoardSeq !== null && /^\d+$/.test(rawBoardSeq) ? Number.parseInt(rawBoardSeq, 10) : null;
    if (convChanged || msgStepNum !== null || boardSeqNum !== null) {
      setMsgFocusStep(msgStepNum);
      setMsgFocusBoardSeq(boardSeqNum);
      if (msgStepNum !== null || boardSeqNum !== null) setMsgFocusToken((t) => t + 1);
    }
    const pStep = searchParams.get('step');
    const stepNum = pStep !== null && /^\d+$/.test(pStep) ? Number.parseInt(pStep, 10) : null;
    if (convChanged || stepNum !== null) {
      setHighlightedStep(stepNum);
      setHighlightedSeq(null);
      pendingScrollTargetRef.current = stepNum !== null ? { stepIndex: stepNum } : null;
      lastAutoOffsetKeyRef.current = null;
      if (!convChanged && stepNum !== null) {
        const curWin = timelineWindowRef.current;
        const matchedMounted =
          curWin &&
          curWin.queryKey === `${selectedId ?? ''}|${stepOrder}|${stepTypeFilter}|${errorsOnly ? (includeNonZeroExits ? 'e1' : 'e0') : '0'}|${undoneOnly ? 'u1' : 'u0'}|${effectiveIncludeUndone ? 'i1' : 'i0'}|${debouncedStepSearch.trim()}`
            ? findTargetStepInList(curWin.steps, stepNum)
            : undefined;
        if (matchedMounted) {
          pendingScrollTargetRef.current = null;
          window.requestAnimationFrame(() => {
            void scrollAndFlashStep(matchedMounted.seq, matchedMounted.stepIndex);
          });
        } else if (minimapRef.current.length > 0) {
          const idxAsc = findTargetIndexInMinimap(minimapRef.current, stepNum);
          if (idxAsc >= 0) {
            const posInOrder = stepOrder === 'desc' ? minimapRef.current.length - 1 - idxAsc : idxAsc;
            const centeredOffset = Math.max(0, posInOrder - 20);
            autoLoadUnlockAtRef.current = Date.now() + 600;
            setStepTypeFilter('');
            setStepSearch('');
            setDebouncedStepSearch('');
            setErrorsOnly(false);
            setUndoneOnly(false);
            setJumpRequest({ offset: centeredOffset, targetStep: stepNum, targetSeq: null, seq: ++jumpSeqRef.current });
          }
        }
      }
    }
    const hasErrorsParam = searchParams.has('errorsOnly');
    if (convChanged || hasErrorsParam) {
      setErrorsOnly(searchParams.get('errorsOnly') === '1' || searchParams.get('errorsOnly') === 'true');
    }
  }, [selectedId, searchParamsStr, searchParams, stepOrder, stepTypeFilter, errorsOnly, includeNonZeroExits, undoneOnly, effectiveIncludeUndone, debouncedStepSearch, scrollAndFlashStep]);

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
    let active = true;
    const myGen = ++fetchGenRef.current;
    const isJump = jumpRequest !== null && jumpRequest.seq > 0;
    const reqOffset = isJump ? jumpRequest.offset : 0;
    const wantMinimap =
      lastMinimapConvIdRef.current !== selectedId ||
      minimapRef.current.length === 0 ||
      lastMinimapIncludeUndoneRef.current !== effectiveIncludeUndone;

    const params = new URLSearchParams({
      offset: String(reqOffset),
      limit: String(STEP_CHUNK_SIZE),
      order: stepOrder,
      includeMinimap: wantMinimap ? 'true' : 'false',
    });
    if (effectiveIncludeUndone) params.set('includeUndone', 'true');
    if (undoneOnly) params.set('undoneOnly', '1');
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) {
      params.set('errorsOnly', 'true');
      if (!includeNonZeroExits) params.set('includeNonZeroExits', 'false');
    }
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    const stepsPath = `/api/conversations/${selectedId}/steps?${params.toString()}`;
    const cached = getCached<StepsResponse>(stepsPath);
    if (cached) {
      if (cached.minimap) {
        setMinimap(cached.minimap);
        lastMinimapIncludeUndoneRef.current = effectiveIncludeUndone;
        lastMinimapConvIdRef.current = selectedId;
      }
      if (typeof cached.undoneCount === 'number') setUndoneCount(cached.undoneCount);
      if (typeof cached.executionErrorCount === 'number') setExecErrorCount(cached.executionErrorCount);
      if (typeof cached.nonZeroExitCount === 'number') setNonZeroExitCount(cached.nonZeroExitCount);
      setTimelineWindow({
        steps: dedupeBySeq(cached.steps),
        startOffset: cached.offset,
        totalSteps: cached.totalSteps,
        order: stepOrder,
        queryKey,
      });
      setLoadingInitial(false);
    } else {
      setLoadingInitial(true);
    }
    setLoadingAbove(false);
    setLoadingBelow(false);
    autoLoadUnlockAtRef.current = Date.now() + (isJump ? 600 : 350);

    apiFetchSWR<StepsResponse>(stepsPath, streamVersionRef.current)
      .then((res) => {
        if (!active || myGen !== fetchGenRef.current) return;
        const nextMinimap = res.minimap && res.minimap.length > 0 ? res.minimap : minimapRef.current;
        if (res.minimap) {
          setMinimap(res.minimap);
          lastMinimapIncludeUndoneRef.current = effectiveIncludeUndone;
          lastMinimapConvIdRef.current = selectedId;
        }
        if (typeof res.undoneCount === 'number') setUndoneCount(res.undoneCount);
        if (typeof res.executionErrorCount === 'number') setExecErrorCount(res.executionErrorCount);
        if (typeof res.nonZeroExitCount === 'number') setNonZeroExitCount(res.nonZeroExitCount);

        const nextWindow: TimelineWindow = {
          steps: dedupeBySeq(res.steps),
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
                const el = document.getElementById(`step-seq-${last.seq}`);
                el?.scrollIntoView({ behavior: 'smooth', block: 'end' });
              }
            });
          });
        }

        if (pendingScrollTargetRef.current !== null) {
          const target = pendingScrollTargetRef.current;
          const targetKey = `${target.stepIndex ?? ''}:${target.seq ?? ''}`;
          const matched = findTargetStepInList(nextWindow.steps, target.stepIndex, target.seq);
          if (matched) {
            pendingScrollTargetRef.current = null;
            lastAutoOffsetKeyRef.current = null;
            window.requestAnimationFrame(() => {
              window.requestAnimationFrame(() => {
                void scrollAndFlashStep(matched.seq, matched.stepIndex);
              });
            });
          } else if (nextMinimap.length > 0 && lastAutoOffsetKeyRef.current !== targetKey) {
            const idxAsc = findTargetIndexInMinimap(nextMinimap, target.stepIndex, target.seq);
            if (idxAsc >= 0) {
              lastAutoOffsetKeyRef.current = targetKey;
              const posInOrder = stepOrder === 'desc' ? nextMinimap.length - 1 - idxAsc : idxAsc;
              const centeredOffset = Math.max(0, posInOrder - 20);
              const clearedFilter = Boolean(stepTypeFilter || stepSearch || errorsOnly || undoneOnly);
              autoLoadUnlockAtRef.current = Date.now() + 600;
              setStepTypeFilter('');
              setStepSearch('');
              setDebouncedStepSearch('');
              setErrorsOnly(false);
              setUndoneOnly(false);
              if (centeredOffset !== res.offset || clearedFilter) {
                if (centeredOffset !== res.offset) {
                  setJumpRequest({
                    offset: centeredOffset,
                    targetStep: target.stepIndex ?? null,
                    targetSeq: target.seq ?? null,
                    seq: ++jumpSeqRef.current,
                  });
                }
                return;
              }
            }
            pendingScrollTargetRef.current = null;
          } else {
            pendingScrollTargetRef.current = null;
          }
        }
      })
      .catch(() => {
        if (active && myGen === fetchGenRef.current) {
          setLoadingInitial(false);
        }
      });

    return () => {
      active = false;
    };
  }, [selectedId, tab, queryKey, stepOrder, stepTypeFilter, errorsOnly, includeNonZeroExits, undoneOnly, effectiveIncludeUndone, debouncedStepSearch, jumpRequest?.seq, getTimelineScroller, scrollAndFlashStep]);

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
    if (effectiveIncludeUndone) params.set('includeUndone', 'true');
    if (undoneOnly) params.set('undoneOnly', '1');
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) {
      params.set('errorsOnly', 'true');
      if (!includeNonZeroExits) params.set('includeNonZeroExits', 'false');
    }
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    apiFetchSWR<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`, streamVersionRef.current)
      .then((res) => {
        if (myGen !== fetchGenRef.current) return;
        const cur = timelineWindowRef.current;
        if (!cur || cur.queryKey !== queryKey) return;
        if (typeof res.undoneCount === 'number') setUndoneCount(res.undoneCount);
        if (typeof res.executionErrorCount === 'number') setExecErrorCount(res.executionErrorCount);
        if (typeof res.nonZeroExitCount === 'number') setNonZeroExitCount(res.nonZeroExitCount);

        scrollAnchorRef.current = captureVisibleAnchor(cur.steps, false);
        let merged = dedupeBySeq([...res.steps, ...cur.steps]);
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
  }, [selectedId, tab, queryKey, stepTypeFilter, errorsOnly, includeNonZeroExits, undoneOnly, effectiveIncludeUndone, debouncedStepSearch, captureVisibleAnchor]);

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
    if (effectiveIncludeUndone) params.set('includeUndone', 'true');
    if (undoneOnly) params.set('undoneOnly', '1');
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) {
      params.set('errorsOnly', 'true');
      if (!includeNonZeroExits) params.set('includeNonZeroExits', 'false');
    }
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    apiFetchSWR<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`, streamVersionRef.current)
      .then((res) => {
        if (myGen !== fetchGenRef.current) return;
        const cur = timelineWindowRef.current;
        if (!cur || cur.queryKey !== queryKey) return;
        if (typeof res.undoneCount === 'number') setUndoneCount(res.undoneCount);
        if (typeof res.executionErrorCount === 'number') setExecErrorCount(res.executionErrorCount);
        if (typeof res.nonZeroExitCount === 'number') setNonZeroExitCount(res.nonZeroExitCount);

        let merged = dedupeBySeq([...cur.steps, ...res.steps]);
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
  }, [selectedId, tab, queryKey, stepTypeFilter, errorsOnly, includeNonZeroExits, undoneOnly, effectiveIncludeUndone, debouncedStepSearch, captureVisibleAnchor]);

  // Live SSE updates for Timeline without scroll yank
  useEffect(() => {
    if (!selectedId || tab !== 'timeline' || liveRefreshTick === 0) return;
    let active = true;
    const myGen = fetchGenRef.current;

    // 1. Lightweight minimap refresh
    const mmUrl = `/api/conversations/${selectedId}/steps/minimap${effectiveIncludeUndone ? '?includeUndone=true' : ''}`;
    apiFetchSWR<{ minimap: StepMinimapItem[]; undoneCount?: number }>(mmUrl, streamVersionRef.current, { force: true })
      .then((res) => {
        if (!active || myGen !== fetchGenRef.current) return;
        const prevLen = minimapRef.current.length;
        setMinimap(res.minimap);
        lastMinimapIncludeUndoneRef.current = effectiveIncludeUndone;
        lastMinimapConvIdRef.current = selectedId;
        if (typeof res.undoneCount === 'number') setUndoneCount(res.undoneCount);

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
            if (win.order === 'desc' && !stepTypeFilter && !errorsOnly && !undoneOnly && !debouncedStepSearch.trim()) {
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
      return () => {
        active = false;
      };
    }
    const atLiveEdge =
      win.order === 'desc'
        ? win.startOffset === 0
        : win.startOffset + win.steps.length >= win.totalSteps;
    if (!atLiveEdge) {
      return () => {
        active = false;
      };
    }

    const reqOffset =
      win.order === 'desc' ? 0 : Math.max(0, win.totalSteps - Math.min(STEP_CHUNK_SIZE, 10));
    const params = new URLSearchParams({
      offset: String(reqOffset),
      limit: String(STEP_CHUNK_SIZE),
      order: win.order,
      includeMinimap: 'false',
    });
    if (effectiveIncludeUndone) params.set('includeUndone', 'true');
    if (undoneOnly) params.set('undoneOnly', '1');
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) {
      params.set('errorsOnly', 'true');
      if (!includeNonZeroExits) params.set('includeNonZeroExits', 'false');
    }
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    apiFetchSWR<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`, streamVersionRef.current, { force: true })
      .then((res) => {
        if (!active || myGen !== fetchGenRef.current) return;
        const cur = timelineWindowRef.current;
        if (!cur || cur.queryKey !== queryKey) return;
        if (typeof res.undoneCount === 'number') setUndoneCount(res.undoneCount);
        if (typeof res.executionErrorCount === 'number') setExecErrorCount(res.executionErrorCount);
        if (typeof res.nonZeroExitCount === 'number') setNonZeroExitCount(res.nonZeroExitCount);
        const freshSeqs = new Set(res.steps.map((s) => s.seq));

        if (cur.order === 'desc') {
          const scroller = getTimelineScroller();
          const scrollTop = scroller ? scroller.scrollTop : window.scrollY;
          if (scrollTop > 80) {
            scrollAnchorRef.current = captureVisibleAnchor(cur.steps, false);
          }
          let merged = [...res.steps, ...cur.steps.filter((s) => !freshSeqs.has(s.seq))];
          if (merged.length > STEP_MAX_WINDOW) merged = merged.slice(0, STEP_MAX_WINDOW);
          setTimelineWindow({
            ...cur,
            steps: merged,
            startOffset: 0,
            totalSteps: res.totalSteps,
          });
        } else {
          let merged = [...cur.steps.filter((s) => !freshSeqs.has(s.seq)), ...res.steps];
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

    return () => {
      active = false;
    };
  }, [selectedId, tab, liveRefreshTick, queryKey, stepTypeFilter, errorsOnly, includeNonZeroExits, undoneOnly, effectiveIncludeUndone, debouncedStepSearch, detail?.stepCount, getTimelineScroller, captureVisibleAnchor]);

  // On-demand fetch for context composition breakdown (only when opened)
  useEffect(() => {
    if (!selectedId || !compositionOpen) return;
    const stepCount = detail?.stepCount ?? 0;
    const isRunning = detail?.status === 'RUNNING';
    const prev = lastCompositionFetchRef.current;
    const needFetch =
      !prev || prev.id !== selectedId || isRunning || prev.stepCount !== stepCount;
    if (!needFetch) return;

    let active = true;
    const compPath = `/api/conversations/${selectedId}/context-composition`;
    const isInitialForConv = !prev || prev.id !== selectedId;
    const cached = isInitialForConv ? getCached<ContextCompositionResponse>(compPath) : null;
    if (cached) {
      setCompositionData(cached);
      setCompositionLoading(false);
      setCompositionError(null);
    } else if (isInitialForConv) {
      setCompositionLoading(true);
      setCompositionError(null);
    }

    apiFetchSWR<ContextCompositionResponse>(compPath, streamVersion, { force: isRunning && !isInitialForConv })
      .then((res) => {
        if (!active) return;
        setCompositionData(res);
        setCompositionError(null);
        lastCompositionFetchRef.current = { id: selectedId, stepCount };
      })
      .catch((err) => {
        if (!active) return;
        if (isInitialForConv && !cached) setCompositionError((err as Error).message || 'Failed to load breakdown');
      })
      .finally(() => {
        if (active && isInitialForConv) setCompositionLoading(false);
      });

    return () => {
      active = false;
    };
  }, [selectedId, compositionOpen, streamVersion, detail?.status, detail?.stepCount]);

  // On-demand fetch for full Context Browser tab (includeItems=true)
  useEffect(() => {
    if (!selectedId || tab !== 'context') return;
    const stepCount = detail?.stepCount ?? 0;
    const isRunning = detail?.status === 'RUNNING';
    const prev = lastContextBrowserFetchRef.current;
    const needFetch =
      !prev || prev.id !== selectedId || isRunning || prev.stepCount !== stepCount;
    if (!needFetch) return;

    let active = true;
    const browserPath = `/api/conversations/${selectedId}/context-composition?includeItems=true`;
    const isInitialForConv = !prev || prev.id !== selectedId;
    const cached = isInitialForConv ? getCached<ContextCompositionResponse>(browserPath) : null;
    if (cached) {
      setContextBrowserData(cached);
      setContextBrowserLoading(false);
      setContextBrowserError(null);
    } else if (isInitialForConv) {
      setContextBrowserLoading(true);
      setContextBrowserError(null);
    }

    apiFetchSWR<ContextCompositionResponse>(browserPath, streamVersion, { force: isRunning && !isInitialForConv })
      .then((res) => {
        if (!active) return;
        setContextBrowserData(res);
        setContextBrowserError(null);
        lastContextBrowserFetchRef.current = { id: selectedId, stepCount };
      })
      .catch((err) => {
        if (!active) return;
        if (isInitialForConv && !cached) setContextBrowserError((err as Error).message || 'Failed to load context browser');
      })
      .finally(() => {
        if (active && isInitialForConv) setContextBrowserLoading(false);
      });

    return () => {
      active = false;
    };
  }, [selectedId, tab, streamVersion, detail?.status, detail?.stepCount]);

  // Lazy load non-Timeline tabs (Tasks / Messages / Artifacts)
  useEffect(() => {
    if (!selectedId || tab === 'overview' || tab === 'timeline' || tab === 'context' || tab === 'cache_ttl' || tab === 'files') return;
    let active = true;
    const ver = streamVersionRef.current;
    if (tab === 'tasks' && (!tasks || liveRefreshTick > 0)) {
      const path = `/api/conversations/${selectedId}/tasks`;
      const cached = getCached<{ tasks: TaskLogSummary[] }>(path);
      if (cached && !tasks) setTasks(cached.tasks);
      apiFetchSWR<{ tasks: TaskLogSummary[] }>(path, ver, { force: liveRefreshTick > 0 })
        .then((res) => {
          if (active) setTasks(res.tasks);
        })
        .catch(() => {
          if (active) setTasks((prev) => prev ?? []);
        });
    } else if (tab === 'artifacts' && (!artifacts || liveRefreshTick > 0)) {
      const path = `/api/conversations/${selectedId}/artifacts`;
      const cached = getCached<{ artifacts: BrainArtifact[] }>(path);
      if (cached && !artifacts) setArtifacts(cached.artifacts);
      apiFetchSWR<{ artifacts: BrainArtifact[] }>(path, ver, { force: liveRefreshTick > 0 })
        .then((res) => {
          if (active) setArtifacts(res.artifacts);
        })
        .catch(() => {
          if (active) setArtifacts((prev) => prev ?? []);
        });
    }
    return () => {
      active = false;
    };
  }, [selectedId, tab, tasks === null, artifacts === null, liveRefreshTick]);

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
          pendingScrollTargetRef.current === null &&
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

  const runningDescendantCountById = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of list) {
      if (c.childIds.length === 0 && c.sideQuestionIds.length === 0) continue;
      const seen = new Set<string>([c.id]);
      const stack = [...c.childIds, ...c.sideQuestionIds];
      let running = 0;
      while (stack.length > 0) {
        const cid = stack.pop()!;
        if (seen.has(cid)) continue;
        seen.add(cid);
        const node = byId.get(cid);
        if (!node) continue;
        if (node.status === 'RUNNING') running += 1;
        for (const g of node.childIds) if (!seen.has(g)) stack.push(g);
        for (const g of node.sideQuestionIds) if (!seen.has(g)) stack.push(g);
      }
      if (running > 0) counts.set(c.id, running);
    }
    return counts;
  }, [list, byId]);

  const sessionDotProps = (
    c: { stalled?: boolean; status: string; killed?: boolean },
    runningKids: number,
  ): { status: 'stuck' | 'running' | 'killed' | 'delegating' | 'idle'; title?: string } => {
    if (c.stalled) return { status: 'stuck' };
    if (c.status === 'RUNNING') return { status: 'running' };
    if (c.killed) return { status: 'killed' };
    if (runningKids > 0) {
      return {
        status: 'delegating',
        title: `Idle · ${runningKids} subagent${runningKids === 1 ? '' : 's'} running`,
      };
    }
    return { status: 'idle' };
  };

  // Remember the active session ID across page switches, and restore it synchronously when returning to /sessions
  useEffect(() => {
    if (selectedId) saveSessionId(selectedId);
  }, [selectedId]);

  const showListExplicit = Boolean((location.state as { showList?: boolean } | null)?.showList);
  useLayoutEffect(() => {
    if (selectedId || showListExplicit || !listLoaded) return;
    const savedId = readSavedSessionId();
    if (!savedId || !byId.has(savedId)) return;
    const savedTab = readSavedSessionTab();
    const suffix = savedTab !== 'overview' ? `?tab=${encodeURIComponent(savedTab)}` : '';
    navigate(`/sessions/${encodeURIComponent(savedId)}${suffix}`, { replace: true });
  }, [selectedId, showListExplicit, listLoaded, byId, navigate]);

  const sessionRowHref = useCallback(
    (id: string) =>
      tab !== 'overview'
        ? `/sessions/${encodeURIComponent(id)}?tab=${encodeURIComponent(tab)}`
        : `/sessions/${encodeURIComponent(id)}`,
    [tab],
  );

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

  const toggleTimelineMarkdown = () => {
    setStepRenderMode({});
    setTimelineMarkdown((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(TIMELINE_MARKDOWN_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const toggleShowUndone = () => {
    setShowUndone((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(TIMELINE_SHOW_UNDONE_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
    setJumpRequest(null);
    autoLoadUnlockAtRef.current = Date.now() + 350;
  };

  useEffect(() => {
    return () => {
      if (stepCopyTimerRef.current !== null) window.clearTimeout(stepCopyTimerRef.current);
    };
  }, []);

  const handleCopyStepContent = async (seq: number, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopiedStepSeq(seq);
    if (stepCopyTimerRef.current !== null) window.clearTimeout(stepCopyTimerRef.current);
    stepCopyTimerRef.current = window.setTimeout(() => setCopiedStepSeq(null), 1500);
  };

  const jumpToLatest = () => {
    setTab('timeline');
    pendingScrollTargetRef.current = null;
    lastAutoOffsetKeyRef.current = null;
    setPendingNewSteps(0);
    autoLoadUnlockAtRef.current = Date.now() + 600;
    if (stepOrder === 'desc') {
      pendingEdgeScrollRef.current = 'top';
      setJumpRequest({ offset: 0, targetStep: null, targetSeq: null, seq: ++jumpSeqRef.current, scrollEdge: 'top' });
    } else {
      const total = timelineWindow?.totalSteps ?? minimap.length;
      const offset = Math.max(0, total - STEP_CHUNK_SIZE);
      pendingEdgeScrollRef.current = 'bottom';
      setJumpRequest({ offset, targetStep: null, targetSeq: null, seq: ++jumpSeqRef.current, scrollEdge: 'bottom' });
    }
  };

  const jumpToStep = (stepIndex: number, forceErrorsOnly = false, seq?: number) => {
    setTab('timeline');
    setHighlightedStep(stepIndex);
    if (seq !== undefined) setHighlightedSeq(seq);
    pendingScrollTargetRef.current = { stepIndex, seq };
    lastAutoOffsetKeyRef.current = null;
    autoLoadUnlockAtRef.current = Date.now() + 600;

    const targetErrorsOnly = forceErrorsOnly;
    const sameFilters = !stepTypeFilter && !debouncedStepSearch.trim() && errorsOnly === targetErrorsOnly && !undoneOnly;
    const cur = timelineWindowRef.current;
    const matched = cur && sameFilters ? findTargetStepInList(cur.steps, stepIndex, seq) : undefined;
    if (matched) {
      if (tab === 'timeline') {
        pendingScrollTargetRef.current = null;
        void scrollAndFlashStep(matched.seq, matched.stepIndex);
        return;
      }
      pendingScrollTargetRef.current = { stepIndex, seq: matched.seq };
      setJumpRequest({
        offset: cur!.startOffset,
        targetStep: stepIndex,
        targetSeq: matched.seq,
        seq: ++jumpSeqRef.current,
      });
      return;
    }

    setStepTypeFilter('');
    setStepSearch('');
    setDebouncedStepSearch('');
    setErrorsOnly(targetErrorsOnly);
    setUndoneOnly(false);

    // Compute centered window offset using minimap (20 steps context above, ~39 below)
    if (minimapRef.current.length > 0 && !targetErrorsOnly) {
      const idxAsc = findTargetIndexInMinimap(minimapRef.current, stepIndex, seq);
      if (idxAsc >= 0) {
        const posInOrder = stepOrder === 'desc' ? minimapRef.current.length - 1 - idxAsc : idxAsc;
        const centeredOffset = Math.max(0, posInOrder - 20);
        setJumpRequest({
          offset: centeredOffset,
          targetStep: stepIndex,
          targetSeq: seq ?? null,
          seq: ++jumpSeqRef.current,
        });
        return;
      }
    }
    setJumpRequest({
      offset: 0,
      targetStep: stepIndex,
      targetSeq: seq ?? null,
      seq: ++jumpSeqRef.current,
    });
  };

  const jumpToErrors = () => {
    setTab('timeline');
    setStepTypeFilter('');
    setStepSearch('');
    setDebouncedStepSearch('');
    setErrorsOnly(true);
    setUndoneOnly(false);
    setIncludeNonZeroExits((detail?.errorCount ?? 0) === 0);
    setJumpRequest(null);
    autoLoadUnlockAtRef.current = Date.now() + 350;
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'timeline');
    next.set('errorsOnly', '1');
    pendingSelfLinkKeyRef.current = `${selectedId ?? ''}?${next.toString()}`;
    setSearchParams(next, { replace: true });
  };

  const formatPeerLabel = (convId: string): string => {
    const peer = byId.get(convId);
    if (!peer) return convId.slice(0, 8);
    return peer.subagentRole || peer.title || convId.slice(0, 8);
  };

  // Stable refs & memoized callbacks so StepSwimlaneMinimap & TimelineStepCard skip unnecessary re-renders
  const byIdRef = useRef(byId);
  byIdRef.current = byId;
  const jumpToStepRef = useRef(jumpToStep);
  const handleStepBadgeClickRef = useRef<(e: MouseEvent, step: StepItem) => void>(() => {});
  const handleCopyStepContentRef = useRef<(seq: number, text: string) => Promise<void>>(async () => {});
  const loadFullStepRef = useRef<(stepIndex: number, seq: number) => Promise<void>>(async () => {});
  const stampHistoryRef = useRef<(stepIndex: number, undone?: boolean) => void>(() => {});
  const resolvePeerMsgRef = useRef<
    (
      linkKey: string,
      targetId: string,
      direction: 'received' | 'sent',
      peerId: string,
      timestamp?: string,
      snippet?: string,
      originStep?: { stepIndex: number; undone?: boolean },
      targetTab?: 'timeline' | 'messages',
      fallbackStep?: number,
    ) => Promise<void>
  >(async () => {});

  const stableFormatPeerLabel = useCallback((convId: string): string => {
    const peer = byIdRef.current.get(convId);
    if (!peer) return convId.slice(0, 8);
    return peer.subagentRole || peer.title || convId.slice(0, 8);
  }, []);
  const stableHasKnownPeer = useCallback((convId: string): boolean => byIdRef.current.has(convId), []);
  const stableMinimapJump = useCallback((idx: number, seq?: number) => jumpToStepRef.current(idx, false, seq), []);
  const stableResolvePeerToMessages = useCallback(
    (
      linkKey: string,
      targetId: string,
      direction: 'received' | 'sent',
      peerId: string,
      timestamp?: string,
      snippet?: string,
      fallbackStep?: number,
    ) => {
      void resolvePeerMsgRef.current(linkKey, targetId, direction, peerId, timestamp, snippet, undefined, 'messages', fallbackStep);
    },
    [],
  );
  const stableStepBadgeClick = useCallback((e: MouseEvent, step: StepItem) => handleStepBadgeClickRef.current(e, step), []);
  const stableToggleCompactExpand = useCallback((seq: number, expand: boolean) => {
    setExpandedCompactSeqs((prev) => {
      const next = new Set(prev);
      if (expand) next.add(seq);
      else next.delete(seq);
      return next;
    });
  }, []);
  const stableToggleRenderMode = useCallback((seq: number, nextMode: 'md' | 'raw') => {
    setStepRenderMode((prev) => ({ ...prev, [seq]: nextMode }));
  }, []);
  const stableToggleHeight = useCallback((seq: number) => {
    setStepExpandedHeight((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }, []);
  const stableToggleThinking = useCallback((seq: number) => {
    setOpenThinkingSeqs((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }, []);
  const stableCopyContent = useCallback((seq: number, text: string) => {
    void handleCopyStepContentRef.current(seq, text);
  }, []);
  const stableLoadFullStep = useCallback((stepIndex: number, seq: number) => {
    void loadFullStepRef.current(stepIndex, seq);
  }, []);
  const stableStampHistory = useCallback((stepIndex: number, undone?: boolean) => {
    stampHistoryRef.current(stepIndex, undone);
  }, []);
  const stableOpenImage = useCallback((src: string, caption: string) => {
    setLightbox({ src, caption });
  }, []);
  const stableResolvePeerMessage = useCallback(
    (
      linkKey: string,
      targetId: string,
      direction: 'received' | 'sent',
      peerId: string,
      timestamp?: string,
      snippet?: string,
      originStep?: { stepIndex: number; undone?: boolean },
    ) => {
      void resolvePeerMsgRef.current(linkKey, targetId, direction, peerId, timestamp, snippet, originStep);
    },
    [],
  );

  const minimapChildrenList = useMemo(
    () => (detail ? [...detail.children, ...detail.sideQuestions] : []),
    [detail],
  );

  const handleStepBadgeClick = (e: MouseEvent, step: StepItem) => {
    e.stopPropagation();
    const hasFilter = Boolean(stepTypeFilter || errorsOnly || undoneOnly || stepSearch.trim() || debouncedStepSearch.trim());
    if (hasFilter) {
      if (step.undone && !showUndone) setShowUndone(true);
      jumpToStep(step.stepIndex, false, step.seq);
      return;
    }
    setHighlightedStep(step.stepIndex);
    setHighlightedSeq(step.seq);
    void scrollAndFlashStep(step.seq, step.stepIndex);
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'timeline');
    next.set('step', String(step.stepIndex));
    pendingSelfLinkKeyRef.current = `${selectedId ?? ''}?${next.toString()}`;
    setSearchParams(next, { replace: true });
  };

  const selectTab = (nextTab: InspectorTab) => {
    // Synchronously hydrate target tab from SWR cache for 0ms Frame-0 switching
    if (selectedId) {
      if (nextTab === 'context') {
        const cached = getCached<ContextCompositionResponse>(
          `/api/conversations/${selectedId}/context-composition?includeItems=true`,
        );
        if (cached) {
          setContextBrowserData(cached);
          setContextBrowserLoading(false);
          setContextBrowserError(null);
        }
      } else if (nextTab === 'tasks') {
        const cached = getCached<{ tasks: TaskLogSummary[] }>(`/api/conversations/${selectedId}/tasks`);
        if (cached) setTasks(cached.tasks);
      } else if (nextTab === 'artifacts') {
        const cached = getCached<{ artifacts: BrainArtifact[] }>(`/api/conversations/${selectedId}/artifacts`);
        if (cached) setArtifacts(cached.artifacts);
      } else if (nextTab === 'timeline') {
        const curWin = timelineWindowRef.current;
        if (!curWin || !curWin.queryKey.startsWith(`${selectedId}|`)) {
          const params = new URLSearchParams({
            offset: '0',
            limit: String(STEP_CHUNK_SIZE),
            order: stepOrder,
            includeMinimap: 'true',
          });
          if (effectiveIncludeUndone) params.set('includeUndone', 'true');
          if (undoneOnly) params.set('undoneOnly', '1');
          if (stepTypeFilter) params.set('type', stepTypeFilter);
          if (errorsOnly) {
            params.set('errorsOnly', 'true');
            if (!includeNonZeroExits) params.set('includeNonZeroExits', 'false');
          }
          if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());
          const cached = getCached<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`);
          if (cached) {
            setTimelineWindow({
              steps: dedupeBySeq(cached.steps),
              startOffset: cached.offset,
              totalSteps: cached.totalSteps,
              order: stepOrder,
              queryKey,
            });
            if (cached.minimap) {
              setMinimap(cached.minimap);
              lastMinimapIncludeUndoneRef.current = effectiveIncludeUndone;
              lastMinimapConvIdRef.current = selectedId;
            }
            if (typeof cached.undoneCount === 'number') setUndoneCount(cached.undoneCount);
            if (typeof cached.executionErrorCount === 'number') setExecErrorCount(cached.executionErrorCount);
            if (typeof cached.nonZeroExitCount === 'number') setNonZeroExitCount(cached.nonZeroExitCount);
            setLoadingInitial(false);
          }
        }
      }
    }

    setTab(nextTab);
    saveSessionTab(nextTab);
    const next = new URLSearchParams(searchParams);
    if (nextTab === 'overview') {
      next.delete('tab');
      next.delete('step');
      next.delete('msgStep');
      next.delete('boardSeq');
      next.delete('errorsOnly');
      next.delete('undone');
      next.delete('undoneOnly');
    } else {
      next.set('tab', nextTab);
      if (nextTab !== 'timeline') {
        next.delete('step');
        next.delete('errorsOnly');
        next.delete('undone');
        next.delete('undoneOnly');
      }
      if (nextTab !== 'messages') {
        next.delete('msgStep');
        next.delete('boardSeq');
      }
    }
    pendingSelfLinkKeyRef.current = `${selectedId ?? ''}?${next.toString()}`;
    setSearchParams(next, { replace: true });
  };

  const stampCurrentTimelineStepInHistory = (stepIndex: number, isUndone?: boolean) => {
    if (!selectedId || typeof window === 'undefined') return;
    const params = new URLSearchParams();
    params.set('tab', 'timeline');
    params.set('step', String(stepIndex));
    if (isUndone || showUndone) params.set('undone', '1');
    const bp = getBasePath();
    const stampedUrl = `${bp}/sessions/${encodeURIComponent(selectedId)}?${params.toString()}`;
    window.history.replaceState(window.history.state, '', stampedUrl);
  };

  const resolveAndJumpToPeerMessage = async (
    linkKey: string,
    targetId: string,
    direction: 'received' | 'sent',
    peerId: string,
    timestamp?: string,
    snippet?: string,
    originStep?: { stepIndex: number; undone?: boolean },
    targetTab: 'timeline' | 'messages' = 'timeline',
    fallbackStep?: number,
  ) => {
    const buildTargetUrl = (stepIdx?: number | null) => {
      if (targetTab === 'messages') {
        const s = stepIdx ?? fallbackStep;
        return `/sessions/${targetId}?tab=messages${s !== undefined && s !== null ? `&msgStep=${s}` : ''}`;
      }
      return `/sessions/${targetId}?tab=timeline${stepIdx !== undefined && stepIdx !== null ? `&step=${stepIdx}` : ''}`;
    };
    if (!UUID_LIKE_RE.test(targetId) || !UUID_LIKE_RE.test(peerId)) {
      if (byId.has(targetId)) {
        if (originStep) stampCurrentTimelineStepInHistory(originStep.stepIndex, originStep.undone);
        navigate(buildTargetUrl(null));
      } else {
        setActionError('Target session is no longer available.');
      }
      return;
    }
    setResolvingLinkKey(linkKey);
    try {
      const params = new URLSearchParams({ direction, peerId });
      if (timestamp) params.set('timestamp', timestamp);
      if (snippet) params.set('snippet', snippet.slice(0, 120));
      const res = await apiFetch<ResolveMessageStepResponse>(
        `/api/conversations/${targetId}/resolve-message-step?${params.toString()}`,
      );
      if (res.matched && res.stepIndex !== null) {
        if (originStep) stampCurrentTimelineStepInHistory(originStep.stepIndex, originStep.undone);
        navigate(buildTargetUrl(res.stepIndex));
      } else if (byId.has(targetId)) {
        if (originStep) stampCurrentTimelineStepInHistory(originStep.stepIndex, originStep.undone);
        navigate(buildTargetUrl(null));
      } else {
        setActionError('Target session is no longer available.');
      }
    } catch {
      if (byId.has(targetId)) {
        if (originStep) stampCurrentTimelineStepInHistory(originStep.stepIndex, originStep.undone);
        navigate(buildTargetUrl(null));
      } else {
        setActionError('Target session is no longer available.');
      }
    } finally {
      setResolvingLinkKey((cur) => (cur === linkKey ? null : cur));
    }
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
    if (selectedMd?.relPath === art.relPath) {
      setSelectedMd(null);
      return;
    }
    setActionError(null);
    try {
      const res = await apiFetch<{ content: string }>(
        `/api/conversations/${selectedId}/artifacts/content?path=${encodeURIComponent(art.relPath)}`,
      );
      setSelectedMd({ relPath: art.relPath, name: art.name, content: res.content });
    } catch (err) {
      setActionError(`Failed to load artifact ${art.name}: ${(err as Error).message}`);
    }
  };

  const loadFullStep = async (stepIndex: number, seq: number) => {
    if (!selectedId) return;
    setActionError(null);
    try {
      const res = await apiFetch<StepsResponse>(
        `/api/conversations/${selectedId}/steps?stepIndex=${stepIndex}&seq=${seq}&full=true`,
      );
      if (res.steps[0]) {
        setExpandedStepFull((prev) => ({ ...prev, [seq]: res.steps[0]!.content }));
      }
    } catch (err) {
      setActionError(`Failed to load full content for step #${stepIndex}: ${(err as Error).message}`);
    }
  };

  jumpToStepRef.current = jumpToStep;
  handleStepBadgeClickRef.current = handleStepBadgeClick;
  handleCopyStepContentRef.current = handleCopyStepContent;
  loadFullStepRef.current = loadFullStep;
  stampHistoryRef.current = stampCurrentTimelineStepInHistory;
  resolvePeerMsgRef.current = resolveAndJumpToPeerMessage;

  const showListOnMobile = !selectedId;
  // Never flash a different session's steps while opening Timeline for a newly selected cold session
  const visibleTimelineWindow =
    timelineWindow && timelineWindow.queryKey.startsWith(`${selectedId ?? ''}|`)
      ? timelineWindow
      : null;
  const startOffset = visibleTimelineWindow?.startOffset ?? 0;
  const loadedSteps = visibleTimelineWindow?.steps ?? [];
  const totalSteps = visibleTimelineWindow?.totalSteps ?? 0;
  const endOffset = startOffset + loadedSteps.length;
  const hasMoreAbove = startOffset > 0;
  const hasMoreBelow = endOffset < totalSteps;
  const isAwayFromLiveEdge =
    visibleTimelineWindow !== null && (stepOrder === 'desc' ? startOffset > 0 : hasMoreBelow);

  // 120ms deferred cold-loading flags so fast 10–80ms responses never flash skeletons or bars
  const showInitialDetailSkeleton = useDelayedFlag(Boolean(selectedId && !detailLoaded && detail === null), 120);
  const showDetailColdLoading = useDelayedFlag(Boolean(selectedId && !detailLoaded && detail !== null), 120);
  const showTimelineSkeleton = useDelayedFlag(tab === 'timeline' && visibleTimelineWindow === null, 120);
  const showTimelineColdLoading = useDelayedFlag(loadingInitial && visibleTimelineWindow !== null, 120);
  const showTasksSkeleton = useDelayedFlag(tab === 'tasks' && tasks === null, 120);
  const showArtifactsSkeleton = useDelayedFlag(tab === 'artifacts' && artifacts === null, 120);
  const loadedSeqRange = useMemo(() => {
    if (
      !visibleTimelineWindow ||
      visibleTimelineWindow.steps.length === 0 ||
      visibleTimelineWindow.steps.length >= minimap.length ||
      stepTypeFilter ||
      errorsOnly ||
      undoneOnly ||
      debouncedStepSearch.trim()
    ) {
      return null;
    }
    let min = Infinity;
    let max = -Infinity;
    for (const s of visibleTimelineWindow.steps) {
      if (s.seq < min) min = s.seq;
      if (s.seq > max) max = s.seq;
    }
    return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
  }, [visibleTimelineWindow, minimap.length, stepTypeFilter, errorsOnly, undoneOnly, debouncedStepSearch]);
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
        ref={sidebarPaneRef}
        className={`${showListOnMobile ? 'flex' : 'hidden'} md:flex flex-col ${sidebarWidth !== null && isDesktopViewport ? '' : 'md:w-80 lg:w-96'} md:shrink-0 border-r min-h-0 md:h-dvh panel-contain`}
        style={{
          background: 'var(--agy-card)',
          borderColor: 'var(--agy-border)',
          width: isDesktopViewport && sidebarWidth !== null ? `${sidebarWidth}px` : undefined,
        }}
      >
        <div className="p-3 border-b space-y-2" style={{ borderColor: 'var(--agy-border)' }}>
          <div className="flex items-center justify-between">
            <h1 className="text-[16px] font-semibold tracking-tight">Sessions</h1>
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
          {topLevel.map((c, topIdx) => {
            const kids = [...c.childIds, ...c.sideQuestionIds]
              .map((cid) => byId.get(cid))
              .filter((x): x is ConversationSummary => Boolean(x))
              .sort(sortByLastActiveDesc);
            const isExp = expanded.has(c.id) || kids.some((k) => k.id === selectedId);
            const isSel = c.id === selectedId;
            return (
              <div key={c.id} className={topIdx >= 15 ? 'cv-auto-row' : undefined}>
                <div
                  className="flex items-start gap-1.5 px-2.5 py-2.5 transition-colors cursor-pointer"
                  style={{ background: isSel ? 'var(--agy-primary-soft)' : 'transparent' }}
                  onClick={() => navigate(sessionRowHref(c.id))}
                  onMouseEnter={() => scheduleSessionPrefetch(c.id)}
                  onMouseLeave={cancelSessionPrefetch}
                  onFocus={() => scheduleSessionPrefetch(c.id)}
                  onBlur={cancelSessionPrefetch}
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
                        <StatusDot {...sessionDotProps(c, runningDescendantCountById.get(c.id) ?? 0)} />
                        <Link
                          to={sessionRowHref(c.id)}
                          onClick={(e) => e.stopPropagation()}
                          className="text-[13px] font-medium truncate hover:underline"
                          style={c.killed ? { color: 'var(--agy-fg-muted)' } : { color: 'var(--agy-fg)' }}
                        >
                          {c.title}
                        </Link>
                      </div>
                      <span
                        className="text-[10.5px] tabular-nums shrink-0"
                        style={{ color: 'var(--agy-fg-faint)' }}
                        title={formatShortDateTime(c.lastModifiedTime)}
                      >
                        {formatRelativeTime(c.lastModifiedTime)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap mt-1">
                      <ModelBadge model={c.latestModel} />
                      {c.isMultiModel && (
                        <span className="text-[10px] px-1 py-0.5 rounded font-medium" style={{ background: 'var(--agy-info-soft)', color: 'var(--agy-info)' }}>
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
                        {(c.treeCacheHit || c.cumulativeTokens.turns > 0) && (() => {
                          if (c.treeCacheHit) {
                            const tree = c.treeCacheHit;
                            let selfTurns = 0;
                            let selfInp = 0;
                            let selfCr = 0;
                            for (const m of c.cacheHitByModel) {
                              selfTurns += m.turns;
                              selfInp += m.inputTokens;
                              selfCr += m.cacheReadTokens;
                            }
                            const sections: CacheHitSection[] = [];
                            if (c.cacheHitByModel.length > 0) {
                              sections.push({
                                label: 'Parent',
                                turns: selfTurns,
                                cacheHitPct: c.contextMetrics.cacheHitPct,
                                inputTokens: selfInp,
                                cacheReadTokens: selfCr,
                                items: c.cacheHitByModel,
                              });
                            }
                            sections.push({
                              label: `Subagents (${tree.descendantSessionCount})`,
                              turns: tree.descendantsTurns,
                              cacheHitPct: tree.descendantsCacheHitPct,
                              inputTokens: tree.descendantsInputTokens,
                              cacheReadTokens: tree.descendantsCacheReadTokens,
                              items: tree.descendantsByModel,
                            });
                            return (
                              <>
                                <span>·</span>
                                <CacheHitPopover
                                  sections={sections}
                                  title={`Cache Hit · Tree (${tree.sessionCount} sessions)`}
                                  summary={{
                                    cacheHitPct: tree.cacheHitPct,
                                    turns: tree.turns,
                                    inputTokens: tree.inputTokens,
                                    cacheReadTokens: tree.cacheReadTokens,
                                  }}
                                >
                                  <span style={{ color: hitRateColor(tree.cacheHitPct) }}>
                                    {tree.cacheHitPct.toFixed(0)}% tree
                                  </span>
                                </CacheHitPopover>
                              </>
                            );
                          }
                          return (
                            <>
                              <span>·</span>
                              <CacheHitPopover items={c.cacheHitByModel} title="Cache Hit · Session">
                                <span style={{ color: hitRateColor(c.contextMetrics.cacheHitPct) }}>
                                  {c.contextMetrics.cacheHitPct.toFixed(0)}% hit
                                </span>
                              </CacheHitPopover>
                            </>
                          );
                        })()}
                      </span>
                    </div>
                  </div>
                </div>

                {isExp && kids.length > 0 && (
                  <div className="pl-7 pr-2 pb-1.5 space-y-0.5">
                    {kids.map((k) => {
                      const kSel = k.id === selectedId;
                      const childTypeLabel =
                        k.relation === 'side_question'
                          ? 'side'
                          : k.relation === 'swarm_worker'
                            ? 'swarm'
                            : k.subagentTypeName || 'sub';
                      const childPopoverTitle =
                        k.relation === 'side_question'
                          ? 'Cache Hit · Side Question'
                          : k.relation === 'swarm_worker'
                            ? 'Cache Hit · Swarm Worker'
                            : 'Cache Hit · Subagent';
                      return (
                        <div
                          key={k.id}
                          role="button"
                          tabIndex={0}
                          onClick={() => navigate(sessionRowHref(k.id))}
                          onMouseEnter={() => scheduleSessionPrefetch(k.id)}
                          onMouseLeave={cancelSessionPrefetch}
                          onFocus={() => scheduleSessionPrefetch(k.id)}
                          onBlur={cancelSessionPrefetch}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') navigate(sessionRowHref(k.id));
                          }}
                          className="w-full text-left px-2 py-1.5 rounded-md transition-colors cursor-pointer"
                          style={{ background: kSel ? 'var(--agy-primary-soft)' : 'var(--agy-bg)' }}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="flex items-center gap-1.5 min-w-0 text-[12px]">
                              <StatusDot {...sessionDotProps(k, runningDescendantCountById.get(k.id) ?? 0)} />
                              <Link
                                to={sessionRowHref(k.id)}
                                onClick={(e) => e.stopPropagation()}
                                className="truncate font-medium hover:underline"
                                style={k.killed ? { color: 'var(--agy-fg-muted)' } : { color: 'var(--agy-fg)' }}
                              >
                                {k.title}
                              </Link>
                            </span>
                            <span
                              className="text-[10px] tabular-nums shrink-0"
                              style={{ color: 'var(--agy-fg-faint)' }}
                              title={formatShortDateTime(k.lastModifiedTime)}
                            >
                              {formatRelativeTime(k.lastModifiedTime)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-1.5 mt-0.5">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="shrink-0">
                                <ModelBadge model={k.latestModel} />
                              </span>
                              <span
                                className="text-[10px] uppercase truncate"
                                style={{ color: 'var(--agy-fg-faint)' }}
                                title={k.subagentTypeName || childTypeLabel}
                              >
                                {childTypeLabel}
                              </span>
                            </div>
                            <span className="text-[10px] tabular-nums shrink-0 inline-flex items-center gap-1" style={{ color: 'var(--agy-fg-faint)' }}>
                              <span title={k.contextMetrics.justCompacted ? 'Compacted' : `${k.contextMetrics.utilizationPct.toFixed(1)}% context`}>
                                {k.contextMetrics.justCompacted ? 'cmp' : `${k.contextMetrics.utilizationPct.toFixed(0)}%`}
                              </span>
                              {k.cumulativeTokens.turns > 0 && (
                                <>
                                  <span>·</span>
                                  <CacheHitPopover items={k.cacheHitByModel} title={childPopoverTitle}>
                                    <span
                                      style={{ color: hitRateColor(k.contextMetrics.cacheHitPct) }}
                                      title={`${k.contextMetrics.cacheHitPct.toFixed(1)}% cache hit`}
                                    >
                                      {k.contextMetrics.cacheHitPct.toFixed(0)}%
                                    </span>
                                  </CacheHitPopover>
                                </>
                              )}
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

      {/* Right Detail & Inspector Pane */}
      <div
        ref={rightPaneRef}
        className={`${showListOnMobile ? 'hidden md:flex' : 'flex'} flex-1 flex-col min-w-0 overflow-x-hidden md:h-dvh md:overflow-y-auto relative`}
      >
        {selectedId && !detailLoaded && detail === null ? (
          <div className="p-4 md:p-6 2xl:px-8 agy-detail-shell space-y-4">
            {showInitialDetailSkeleton && (
              <>
                <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
                <div className="h-64 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
              </>
            )}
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
          <>
            {showDetailColdLoading && (
              <div className="cold-loading-bar-overlay" role="status" aria-label="Loading session">
                <div className="cold-loading-bar" />
              </div>
            )}
            <div className={`p-4 md:p-6 2xl:px-8 min-w-0 agy-detail-shell space-y-4 inspector-sticky-parent ${showDetailColdLoading ? 'is-revalidating' : ''}`}>
            {/* Mobile back button */}
            <div className="md:hidden">
              <Link
                to="/sessions"
                state={{ showList: true }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[12.5px] font-medium"
                style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to sessions</span>
              </Link>
            </div>

            {/* Header */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <StatusDot
                      {...sessionDotProps(
                        detail,
                        Math.max(
                          runningDescendantCountById.get(detail.id) ?? 0,
                          [...detail.children, ...detail.sideQuestions].filter((x) => x.status === 'RUNNING').length,
                        ),
                      )}
                    />
                    <h2 className="text-[20px] font-semibold tracking-tight break-words">{detail.title}</h2>
                    {detail.isMultiModel && (
                      <span
                        className="text-[10.5px] px-1.5 py-0.5 rounded font-medium"
                        style={{ background: 'var(--agy-info-soft)', color: 'var(--agy-info)' }}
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

              <div className="p-3.5 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
                <ContextGauge
                  metrics={detail.contextMetrics}
                  showCompactionBadge
                  cacheHitByModel={detail.cacheHitByModel}
                  footerAction={
                    detail.contextMetrics.currentContextTokens > 0 ? (
                      <button
                        type="button"
                        aria-expanded={compositionOpen}
                        onClick={() => setCompositionOpen((v) => !v)}
                        className="font-medium hover:underline cursor-pointer"
                        style={{ color: compositionOpen ? 'var(--agy-primary)' : 'var(--agy-fg-muted)' }}
                      >
                        {compositionOpen ? 'Breakdown ▴' : 'Breakdown ▾'}
                      </button>
                    ) : undefined
                  }
                />
                {detail.contextMetrics.currentContextTokens > 0 && compositionOpen && (
                  <div className="pt-2.5 border-t" style={{ borderColor: 'var(--agy-border)' }}>
                    {compositionLoading && !compositionData && !(contextBrowserData && lastContextBrowserFetchRef.current?.id === selectedId && lastContextBrowserFetchRef.current?.stepCount === detail.stepCount) && (
                      <div className="space-y-2 py-1" aria-label="Loading context breakdown">
                        <div className="h-3 rounded-full animate-pulse" style={{ background: 'var(--agy-bg)' }} />
                        <div className="h-5 w-2/3 rounded animate-pulse" style={{ background: 'var(--agy-bg)' }} />
                      </div>
                    )}
                    {compositionError && !compositionData && !contextBrowserData && (
                      <div className="text-[11.5px]" style={{ color: 'var(--agy-error)' }}>
                        {compositionError}
                      </div>
                    )}
                    {(() => {
                      const browserFresh =
                        contextBrowserData &&
                        lastContextBrowserFetchRef.current?.id === selectedId &&
                        lastContextBrowserFetchRef.current?.stepCount === detail.stepCount;
                      const barData = browserFresh ? contextBrowserData : compositionData;
                      if (!barData) return null;
                      return (
                        <ContextCompositionBar
                          data={barData}
                          contextLimit={detail.contextMetrics.contextLimit}
                          softCompactionLimit={detail.contextMetrics.softCompactionLimit}
                          onBrowseAll={() => {
                            setContextFocusRequest({ category: null, seq: ++contextFocusSeqRef.current });
                            selectTab('context');
                          }}
                          onSelectCategory={(catKey) => {
                            setContextFocusRequest({ category: catKey, seq: ++contextFocusSeqRef.current });
                            selectTab('context');
                          }}
                        />
                      );
                    })()}
                  </div>
                )}
              </div>
            </div>

            {/* Tree Rollup Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="p-3 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                <div className="text-[11px]" style={{ color: 'var(--agy-fg-muted)' }}>Session Turns</div>
                <div className="text-[17px] font-semibold tabular-nums mt-0.5">{detail.cumulativeTokens.turns.toLocaleString()}</div>
              </div>
              <div className="p-3 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                <div className="text-[11px]" style={{ color: 'var(--agy-fg-muted)' }}>Session Non-Cached+Out</div>
                <div className="mt-0.5">
                  <TokenBreakdownTooltip
                    inputTokens={detail.cumulativeTokens.inputTokens}
                    cacheReadTokens={detail.cumulativeTokens.cacheReadTokens}
                    outputTokens={detail.cumulativeTokens.outputTokens}
                    nonCachedAndOutput={detail.cumulativeTokens.nonCachedAndOutput}
                    turns={detail.cumulativeTokens.turns}
                  >
                    <span className="text-[17px] font-semibold tabular-nums">
                      {formatTokens(detail.cumulativeTokens.nonCachedAndOutput)}
                    </span>
                  </TokenBreakdownTooltip>
                </div>
              </div>
              <div className="p-3 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
                <div className="text-[11px]" style={{ color: 'var(--agy-fg-muted)' }}>
                  Tree Rollup {detail.children.length + detail.sideQuestions.length > 0 ? `(+${detail.children.length + detail.sideQuestions.length})` : ''}
                </div>
                <div className="mt-0.5">
                  <TokenBreakdownTooltip
                    inputTokens={detail.rolledUpTokens.inputTokens}
                    cacheReadTokens={detail.rolledUpTokens.cacheReadTokens}
                    outputTokens={detail.rolledUpTokens.outputTokens}
                    nonCachedAndOutput={detail.rolledUpTokens.nonCachedAndOutput}
                    turns={detail.rolledUpTokens.turns}
                    align="right"
                  >
                    <span className="text-[17px] font-semibold tabular-nums">
                      {formatTokens(detail.rolledUpTokens.nonCachedAndOutput)}
                    </span>
                  </TokenBreakdownTooltip>
                </div>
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
                  {(() => {
                    const ttlEvictions = detail.cacheTtl
                      ? detail.cacheTtl.kpis.evictionsIdleTtl +
                        detail.cacheTtl.kpis.evictionsShortGap +
                        detail.cacheTtl.kpis.evictionsSysOnlyPartial
                      : 0;
                    const items: Array<[InspectorTab, string, typeof Layers]> = [
                      ['overview', 'Overview', Layers],
                      ['timeline', 'Timeline', FileText],
                      ['context', 'Context', PieChart],
                      ['cache_ttl', ttlEvictions > 0 ? `Cache TTL (${ttlEvictions})` : 'Cache TTL', Clock3],
                      ['tasks', 'Task Logs', Terminal],
                      ['messages', 'Messages', Mail],
                      ['files', `Files (${detail.touchedFiles.length})`, FileCode2],
                      ['artifacts', 'Artifacts', ImageIcon],
                    ];
                    return items.map(([key, label, Icon]) => {
                      const active = tab === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => selectTab(key)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-t-lg text-[12.5px] font-medium whitespace-nowrap cursor-pointer"
                          style={{
                            color: active ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                          }}
                        >
                          <Icon className="w-3.5 h-3.5" />
                          <span>{label}</span>
                        </button>
                      );
                    });
                  })()}
                </div>

                {tab === 'timeline' && (() => {
                  const effectiveExecErrors = execErrorCount ?? detail.errorCount;
                  const totalIssues = effectiveExecErrors + nonZeroExitCount;
                  const issuesLabelCount = errorsOnly
                    ? (includeNonZeroExits ? totalIssues : effectiveExecErrors)
                    : totalIssues;
                  const issuesTooltip = `${effectiveExecErrors} execution error(s) · ${nonZeroExitCount} non-zero exit(s)`;

                  return (
                  <div className="space-y-2">
                    {minimap.length > 0 ? (
                      <StepSwimlaneMinimap
                        conversationId={selectedId}
                        minimap={minimap}
                        childrenList={minimapChildrenList}
                        onJumpToStep={stableMinimapJump}
                        activeStepIndex={highlightedStep}
                        activeSeq={highlightedSeq}
                        loadedSeqRange={loadedSeqRange}
                        isUpdating={
                          showTimelineColdLoading &&
                          (lastMinimapConvIdRef.current !== selectedId ||
                            lastMinimapIncludeUndoneRef.current !== effectiveIncludeUndone)
                        }
                      />
                    ) : (detail?.stepCount ?? 0) > 0 ? (
                      <div
                        className={`min-h-[96px] rounded-xl border ${showTimelineSkeleton ? 'animate-pulse' : ''}`}
                        style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
                        aria-hidden="true"
                      />
                    ) : null}

                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {([
                          ['', 'All', undefined],
                          ['USER_INPUT', 'User', 'USER_INPUT'],
                          ['PLANNER_RESPONSE', 'Model', 'PLANNER_RESPONSE'],
                          ['GENERIC', 'Tools', 'GENERIC'],
                          ['SYSTEM_MESSAGE', 'System', 'SYSTEM_MESSAGE'],
                          ['CHECKPOINT', 'Compact', 'CHECKPOINT'],
                        ] as const).map(([val, label, rawTitle]) => (
                          <button
                            key={val || 'all'}
                            type="button"
                            title={rawTitle}
                            onClick={() => {
                              setStepTypeFilter(val);
                              setErrorsOnly(false);
                              setUndoneOnly(false);
                              setJumpRequest(null);
                              autoLoadUnlockAtRef.current = Date.now() + 350;
                            }}
                            className="px-2 py-1 rounded-md text-[11px] border cursor-pointer"
                            style={{
                              background: stepTypeFilter === val && !errorsOnly && !undoneOnly ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                              borderColor: stepTypeFilter === val && !errorsOnly && !undoneOnly ? 'var(--agy-primary)' : 'var(--agy-border)',
                              color: stepTypeFilter === val && !errorsOnly && !undoneOnly ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                            }}
                          >
                            {label}
                          </button>
                        ))}
                        <span
                          aria-hidden="true"
                          className="h-4 w-px mx-0.5 self-center"
                          style={{ background: 'var(--agy-border)' }}
                        />
                        <button
                          type="button"
                          aria-pressed={errorsOnly}
                          onClick={() => {
                            if (errorsOnly) {
                              setErrorsOnly(false);
                            } else {
                              setStepTypeFilter('');
                              setUndoneOnly(false);
                              setErrorsOnly(true);
                            }
                            setJumpRequest(null);
                            autoLoadUnlockAtRef.current = Date.now() + 350;
                          }}
                          title={issuesTooltip}
                          className="px-2 py-1 rounded-md text-[11px] border cursor-pointer font-medium"
                          style={{
                            background: errorsOnly ? 'var(--agy-error-soft)' : 'var(--agy-card)',
                            borderColor: errorsOnly ? 'var(--agy-error)' : 'var(--agy-border)',
                            color: errorsOnly ? 'var(--agy-error)' : 'var(--agy-fg-muted)',
                          }}
                        >
                          Issues ({issuesLabelCount})
                        </button>
                        {undoneCount > 0 && (
                          <button
                            type="button"
                            aria-pressed={undoneOnly}
                            onClick={() => {
                              if (undoneOnly) {
                                setUndoneOnly(false);
                              } else {
                                setStepTypeFilter('');
                                setErrorsOnly(false);
                                setUndoneOnly(true);
                              }
                              setJumpRequest(null);
                              autoLoadUnlockAtRef.current = Date.now() + 350;
                            }}
                            title="Show only rewound / undone steps"
                            className="px-2 py-1 rounded-md text-[11px] border cursor-pointer font-medium"
                            style={{
                              background: undoneOnly ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                              borderColor: undoneOnly ? 'var(--agy-primary)' : 'var(--agy-border)',
                              color: undoneOnly ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                            }}
                          >
                            Undone ({undoneCount})
                          </button>
                        )}
                        {errorsOnly && nonZeroExitCount > 0 && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={includeNonZeroExits}
                            onClick={() => {
                              setIncludeNonZeroExits((v) => !v);
                              setJumpRequest(null);
                              autoLoadUnlockAtRef.current = Date.now() + 350;
                            }}
                            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] border cursor-pointer"
                            style={{
                              background: includeNonZeroExits ? 'var(--agy-warning-soft)' : 'var(--agy-card)',
                              borderColor: includeNonZeroExits ? 'var(--agy-warning)' : 'var(--agy-border)',
                              color: includeNonZeroExits ? 'var(--agy-warning)' : 'var(--agy-fg-muted)',
                            }}
                            title="Include commands that exited non-zero without a runtime ERROR status"
                          >
                            <span
                              className="w-3.5 h-3.5 rounded flex items-center justify-center border shrink-0"
                              style={{
                                background: includeNonZeroExits ? 'var(--agy-warning)' : 'transparent',
                                borderColor: includeNonZeroExits ? 'var(--agy-warning)' : 'var(--agy-border-strong)',
                                color: '#111214',
                              }}
                              aria-hidden="true"
                            >
                              {includeNonZeroExits && <Check className="w-2.5 h-2.5" strokeWidth={3} />}
                            </span>
                            <span>Include non-zero exits ({nonZeroExitCount})</span>
                          </button>
                        )}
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
                          placeholder="Search steps / #42…"
                          title="Search step text, or enter a step number (e.g. 42 or #42)"
                          className="px-2 py-1 rounded-md text-[11.5px] border w-40"
                          style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
                        />
                        {undoneCount > 0 && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={showUndone}
                            onClick={toggleShowUndone}
                            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] border cursor-pointer"
                            style={{
                              background: showUndone ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                              borderColor: showUndone ? 'var(--agy-primary)' : 'var(--agy-border)',
                              color: showUndone ? 'var(--agy-primary)' : 'var(--agy-fg-2)',
                            }}
                            title="Include rewound / undone steps in the timeline (tokens still counted in quota)"
                          >
                            <span
                              className="w-3.5 h-3.5 rounded flex items-center justify-center border shrink-0"
                              style={{
                                background: showUndone ? 'var(--agy-primary)' : 'transparent',
                                borderColor: showUndone ? 'var(--agy-primary)' : 'var(--agy-border-strong)',
                                color: 'var(--agy-primary-fg)',
                              }}
                              aria-hidden="true"
                            >
                              {showUndone && <Check className="w-2.5 h-2.5" strokeWidth={3} />}
                            </span>
                            <span>Show undone ({undoneCount})</span>
                          </button>
                        )}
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
                        <button
                          type="button"
                          aria-pressed={timelineMarkdown}
                          onClick={toggleTimelineMarkdown}
                          title="Render Markdown on prose steps (replies, prompts, checkpoints, thinking)"
                          className="px-2 py-1 rounded-md text-[11px] border cursor-pointer"
                          style={{
                            background: timelineMarkdown ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                            borderColor: timelineMarkdown ? 'var(--agy-primary)' : 'var(--agy-border)',
                            color: timelineMarkdown ? 'var(--agy-primary)' : 'var(--agy-fg-2)',
                          }}
                        >
                          Markdown
                        </button>
                      </div>
                    </div>

                    {visibleTimelineWindow && (
                      <div className="flex items-center justify-between gap-2 text-[11.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                        <span>
                          Loaded {loadedSteps.length} of {totalSteps}
                          {loadedRangeLabel ? ` (${loadedRangeLabel} · ${stepOrder === 'desc' ? 'newest first' : 'oldest first'})` : ` (${stepOrder === 'desc' ? 'newest first' : 'oldest first'})`}
                          {showTimelineColdLoading ? ' · Updating…' : ''}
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
                  );
                })()}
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
            {tab === 'overview' && (() => {
              const allSubagents: ChildConversationSummary[] = [...detail.children, ...detail.sideQuestions].sort(sortByLastActiveDesc);
              const ttlBuckets = detail.cacheTtl?.bucketsByProvider?.all ?? [];
              const hasTtlEvents = ttlBuckets.some((b) => b.total > 0);
              const ttlEvictions =
                detail.cacheTtl.kpis.evictionsIdleTtl +
                detail.cacheTtl.kpis.evictionsShortGap +
                detail.cacheTtl.kpis.evictionsSysOnlyPartial;

              return (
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

                {/* FR #8 & B1: Subagent / Swarm Sparklines Table FIRST + Collapsible Gantt */}
                {allSubagents.length > 0 && (() => {
                  const runningSubagents = allSubagents.filter((c) => c.status === 'RUNNING');
                  const runningCount = runningSubagents.length;
                  const pinnedSubagents = [
                    ...runningSubagents,
                    ...allSubagents.filter((c) => c.status !== 'RUNNING'),
                  ];
                  const displayedSubagents =
                    subagentFilter === 'running' && runningCount > 0
                      ? runningSubagents
                      : pinnedSubagents;
                  const toggleSubagentDrawer = (id: string) => {
                    setExpandedSubagentIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(id)) next.delete(id);
                      else next.add(id);
                      return next;
                    });
                  };

                  return (
                  <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <h3 className="text-[13.5px] font-semibold">
                          Subagents &amp; Side Questions ({allSubagents.length})
                        </h3>
                        {runningCount > 0 && allSubagents.length > 2 && (
                          <div
                            role="group"
                            aria-label="Filter subagents"
                            className="inline-flex p-0.5 rounded-lg border text-[11px]"
                            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                          >
                            <button
                              type="button"
                              aria-pressed={subagentFilter === 'all'}
                              onClick={() => setSubagentFilter('all')}
                              className="px-2 py-0.5 rounded font-medium cursor-pointer tabular-nums"
                              style={{
                                background: subagentFilter === 'all' ? 'var(--agy-primary-soft)' : 'transparent',
                                color: subagentFilter === 'all' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                              }}
                            >
                              All ({allSubagents.length})
                            </button>
                            <button
                              type="button"
                              aria-pressed={subagentFilter === 'running'}
                              onClick={() => setSubagentFilter('running')}
                              className="px-2 py-0.5 rounded font-medium cursor-pointer tabular-nums"
                              style={{
                                background: subagentFilter === 'running' ? 'var(--agy-success-soft)' : 'transparent',
                                color: subagentFilter === 'running' ? 'var(--agy-success)' : 'var(--agy-fg-muted)',
                              }}
                            >
                              Running ({runningCount})
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {expandedSubagentIds.size > 1 && (
                          <button
                            type="button"
                            onClick={() => setExpandedSubagentIds(new Set())}
                            className="px-2 py-1 rounded-md border text-[11px] font-medium cursor-pointer"
                            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-muted)' }}
                          >
                            Collapse all ({expandedSubagentIds.size})
                          </button>
                        )}
                        <button
                          type="button"
                          aria-expanded={showGantt}
                          onClick={() => setShowGantt((v) => !v)}
                          className="px-2.5 py-1 rounded-md border text-[11.5px] font-medium cursor-pointer"
                          style={{
                            background: showGantt ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
                            borderColor: showGantt ? 'var(--agy-primary)' : 'var(--agy-border)',
                            color: showGantt ? 'var(--agy-primary)' : 'var(--agy-fg-2)',
                          }}
                        >
                          {showGantt ? 'Gantt ▾' : 'Gantt ▸'}
                        </button>
                      </div>
                    </div>

                    {showGantt && (
                      <div className="max-h-56 overflow-y-auto pr-1 pt-1 border-t" style={{ borderColor: 'var(--agy-border)' }}>
                        <SessionGanttChart
                          parent={detail}
                          childrenList={allSubagents}
                        />
                      </div>
                    )}

                    <div className="table-wrapper responsive-table">
                      <table>
                        <thead>
                          <tr className="text-left text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                            <th className="py-2 px-2">Agent / Title</th>
                            <th className="py-2 px-2">Model</th>
                            <th className="py-2 px-2">Trajectory</th>
                            <th className="py-2 px-2">Context</th>
                            <th className="py-2 px-2 text-right">Non-Cached+Out</th>
                            <th className="py-2 px-2 text-right">Steps</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
                          {displayedSubagents.map((ch) => {
                            const isOpen = expandedSubagentIds.has(ch.id);
                            const estUsd = sumEstimatedUsd(ch.cacheHitByModel);
                            return (
                              <Fragment key={ch.id}>
                                <tr className="text-[12.5px]">
                                  <td className="py-2 px-2">
                                    <div className="flex items-start gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => toggleSubagentDrawer(ch.id)}
                                        className="mt-0.5 p-0.5 rounded hover:opacity-80 shrink-0 cursor-pointer"
                                        style={{ color: 'var(--agy-fg-muted)' }}
                                        aria-label={`Expand trajectory for ${ch.title}`}
                                        aria-expanded={isOpen}
                                      >
                                        {isOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                                      </button>
                                      <div className="min-w-0">
                                        <Link to={`/sessions/${ch.id}`} className="flex items-center gap-2 font-medium hover:underline">
                                          <StatusDot {...sessionDotProps(ch, runningDescendantCountById.get(ch.id) ?? 0)} />
                                          <span
                                            className="truncate max-w-[220px]"
                                            style={ch.killed ? { color: 'var(--agy-fg-muted)' } : undefined}
                                          >
                                            {ch.title}
                                          </span>
                                        </Link>
                                        <div className="text-[10.5px] truncate max-w-[240px] mt-0.5 tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                                          {ch.status === 'RUNNING' ? (
                                            <>
                                              <span className="font-mono" style={{ color: 'var(--agy-success)' }}>
                                                {ch.latestActivity || 'Running…'}
                                              </span>
                                              {ch.cumulativeTokens.turns > 0 && (
                                                <span> · {ch.contextMetrics.cacheHitPct.toFixed(0)}% hit · {formatUsd(estUsd)}</span>
                                              )}
                                            </>
                                          ) : (
                                            <span>
                                              {ch.contextMetrics.cacheHitPct.toFixed(0)}% hit · {formatUsd(estUsd)}
                                              {ch.contextMetrics.compactionCount > 0 ? ` · ${ch.contextMetrics.compactionCount} cmp` : ''}
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    </div>
                                  </td>
                                  <td className="py-2 px-2" data-label="Model"><ModelBadge model={ch.latestModel} /></td>
                                  <td className="py-2 px-2" data-label="Trajectory">
                                    <button
                                      type="button"
                                      onClick={() => toggleSubagentDrawer(ch.id)}
                                      className="inline-flex rounded cursor-pointer hover:opacity-90 transition-opacity"
                                      style={{ outline: isOpen ? '1px solid var(--agy-primary)' : undefined }}
                                      aria-label={`Expand trajectory for ${ch.title}`}
                                      title="Click to expand/collapse interactive trajectory"
                                    >
                                      <MiniTrajectorySparkline
                                        curve={ch.contextCurve}
                                        softCompactionLimit={ch.contextMetrics.softCompactionLimit}
                                        contextLimit={ch.contextMetrics.contextLimit}
                                        fallbackModel={ch.latestModel}
                                      />
                                    </button>
                                  </td>
                                  <td className="py-2 px-2 min-w-[130px]" data-label="Context">
                                    <ContextGauge metrics={ch.contextMetrics} compact />
                                  </td>
                                  <td className="py-2 px-2 text-right tabular-nums" data-label="Non-Cached+Out">
                                    {formatTokens(ch.cumulativeTokens.nonCachedAndOutput)}
                                  </td>
                                  <td className="py-2 px-2 text-right tabular-nums" data-label="Steps">
                                    {ch.stepCount}
                                  </td>
                                </tr>
                                {isOpen && (
                                  <tr>
                                    <td colSpan={6} style={{ background: 'var(--agy-bg)' }}>
                                      <div className="p-2.5 sm:p-3 space-y-2.5">
                                        <div className="flex items-center justify-between gap-2 flex-wrap text-[12px]">
                                          <span className="font-semibold flex items-center gap-2">
                                            <StatusDot {...sessionDotProps(ch, runningDescendantCountById.get(ch.id) ?? 0)} />
                                            <span style={ch.killed ? { color: 'var(--agy-fg-muted)' } : undefined}>{ch.title}</span>
                                          </span>
                                          <div className="flex items-center gap-3 text-[11.5px]">
                                            <Link
                                              to={`/sessions/${ch.id}`}
                                              className="inline-flex items-center gap-1 hover:underline"
                                              style={{ color: 'var(--agy-primary)' }}
                                            >
                                              Open session <ExternalLink className="w-3 h-3" />
                                            </Link>
                                            <button
                                              type="button"
                                              onClick={() => toggleSubagentDrawer(ch.id)}
                                              className="hover:underline cursor-pointer"
                                              style={{ color: 'var(--agy-fg-muted)' }}
                                            >
                                              Close
                                            </button>
                                          </div>
                                        </div>
                                        <ContextTrajectoryChart
                                          key={ch.id}
                                          curve={ch.contextCurve}
                                          softCompactionLimit={ch.contextMetrics.softCompactionLimit}
                                          cacheHitByModel={ch.cacheHitByModel}
                                        />
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>
                  );
                })()}

                {/* FR #2 & #11: Per-model / Planner vs Worker breakdown (clean 5-column table with label-only group headers for parent sessions) */}
                {(detail.cacheHitByModel.length > 0 || (detail.treeCacheHit?.descendantsByModel.length ?? 0) > 0) && (() => {
                  const tree = detail.treeCacheHit;
                  const hasTreeRollup = Boolean(tree && tree.descendantsByModel.length > 0);
                  const sumModels = (rows: typeof detail.cacheHitByModel) => {
                    let turns = 0;
                    let nonCachedAndOutput = 0;
                    let estimatedUsd = 0;
                    let inputTokens = 0;
                    let cacheReadTokens = 0;
                    for (const m of rows) {
                      turns += m.turns;
                      nonCachedAndOutput += m.nonCachedAndOutput;
                      estimatedUsd += m.estimatedUsd;
                      inputTokens += m.inputTokens;
                      cacheReadTokens += m.cacheReadTokens;
                    }
                    const prompt = inputTokens + cacheReadTokens;
                    const cacheHitPct = prompt > 0 ? (cacheReadTokens / prompt) * 100 : 0;
                    return { turns, nonCachedAndOutput, estimatedUsd, inputTokens, cacheReadTokens, cacheHitPct };
                  };
                  const parentRows = detail.cacheHitByModel;
                  const subRows = hasTreeRollup && tree ? tree.descendantsByModel : [];
                  const parentTotals = sumModels(parentRows);
                  const subTotals = hasTreeRollup ? sumModels(subRows) : null;
                  const renderGroupHeader = (label: string, withTopBorder: boolean) => (
                    <tr key={`hdr:${label}`}>
                      <td
                        colSpan={5}
                        className={`${withTopBorder ? 'border-t ' : ''}pt-3 pb-1.5 px-2 text-[10.5px] leading-none font-semibold uppercase tracking-wider`}
                        style={{
                          color: 'var(--agy-fg-faint)',
                          ...(withTopBorder ? { borderColor: 'var(--agy-border)' } : undefined),
                        }}
                      >
                        {label}
                      </td>
                    </tr>
                  );
                  const renderModelRow = (
                    m: (typeof detail.cacheHitByModel)[number],
                    rowKey: string,
                    opts: { indented: boolean; padY?: string },
                  ) => {
                    const padY = opts.padY ?? 'py-1.5';
                    const modelCellCls = `${padY} ${opts.indented ? 'pl-5 sm:pl-6 pr-2' : 'px-2'}`.trim();
                    const numCellCls = `${padY} px-2 text-right tabular-nums`.trim();
                    return (
                      <tr key={rowKey} className="text-[12.5px]">
                        <td className={modelCellCls}><ModelBadge model={m.model} short={false} /></td>
                        <td className={numCellCls} data-label="Turns">{m.turns.toLocaleString()}</td>
                        <td className={numCellCls} data-label="Non-Cached+Out">{formatTokens(m.nonCachedAndOutput)}</td>
                        <td className={numCellCls} data-label="Est. USD">{formatUsd(m.estimatedUsd)}</td>
                        <td className={numCellCls} data-label="Cache Hit %">
                          <span
                            className="px-1.5 py-0.5 rounded font-semibold text-[11.5px]"
                            style={{ background: hitRateSoftBg(m.cacheHitPct), color: hitRateColor(m.cacheHitPct) }}
                          >
                            {m.cacheHitPct.toFixed(1)}%
                          </span>
                        </td>
                      </tr>
                    );
                  };
                  const renderTotalRow = (
                    label: string,
                    turns: number,
                    nonCachedAndOutput: number,
                    estimatedUsd: number,
                    cacheHitPct: number,
                  ) => (
                    <tfoot style={{ background: 'color-mix(in srgb, var(--agy-elevated) 75%, transparent)' }}>
                      <tr className="text-[12.5px] font-semibold">
                        <td className="py-2.5 px-2 border-t" style={{ borderColor: 'var(--agy-border-strong)' }}>
                          {label}
                        </td>
                        <td
                          className="py-2.5 px-2 text-right tabular-nums border-t"
                          style={{ borderColor: 'var(--agy-border-strong)' }}
                          data-label="Turns"
                        >
                          {turns.toLocaleString()}
                        </td>
                        <td
                          className="py-2.5 px-2 text-right tabular-nums border-t"
                          style={{ borderColor: 'var(--agy-border-strong)' }}
                          data-label="Non-Cached+Out"
                        >
                          {formatTokens(nonCachedAndOutput)}
                        </td>
                        <td
                          className="py-2.5 px-2 text-right tabular-nums border-t"
                          style={{ borderColor: 'var(--agy-border-strong)' }}
                          data-label="Est. USD"
                        >
                          {formatUsd(estimatedUsd)}
                        </td>
                        <td
                          className="py-2.5 px-2 text-right tabular-nums border-t"
                          style={{ borderColor: 'var(--agy-border-strong)' }}
                          data-label="Cache Hit %"
                        >
                          <span
                            className="px-1.5 py-0.5 rounded font-semibold text-[11.5px]"
                            style={{ background: hitRateSoftBg(cacheHitPct), color: hitRateColor(cacheHitPct) }}
                          >
                            {cacheHitPct.toFixed(1)}%
                          </span>
                        </td>
                      </tr>
                    </tfoot>
                  );
                  return (
                    <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <h3 className="text-[13.5px] font-semibold">Models Used &amp; Cache Breakdown</h3>
                        {hasTreeRollup && tree && (
                          <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
                            Tree · {tree.sessionCount} sessions
                          </span>
                        )}
                      </div>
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
                          <tbody>
                            {hasTreeRollup && tree && subTotals ? (
                              <>
                                {parentRows.length > 0 && (
                                  <>
                                    {renderGroupHeader('PARENT', false)}
                                    {parentRows.map((m, idx) =>
                                      renderModelRow(m, `parent:${m.model}`, {
                                        indented: true,
                                        padY: idx === parentRows.length - 1 ? 'pt-1.5 pb-3' : 'py-1.5',
                                      }),
                                    )}
                                  </>
                                )}
                                {renderGroupHeader(`SUBAGENTS (${tree.descendantSessionCount})`, parentRows.length > 0)}
                                {subRows.map((m, idx) =>
                                  renderModelRow(m, `sub:${m.model}`, {
                                    indented: true,
                                    padY: idx === subRows.length - 1 ? 'pt-1.5 pb-3' : 'py-1.5',
                                  }),
                                )}
                              </>
                            ) : (
                              parentRows.map((m, idx) =>
                                renderModelRow(m, m.model, {
                                  indented: false,
                                  padY:
                                    parentRows.length === 1
                                      ? 'py-2.5'
                                      : idx === 0
                                        ? 'pt-2.5 pb-1.5'
                                        : idx === parentRows.length - 1
                                          ? 'pt-1.5 pb-3'
                                          : 'py-1.5',
                                }),
                              )
                            )}
                          </tbody>
                          {hasTreeRollup && tree && subTotals
                            ? renderTotalRow(
                                `Total (${tree.sessionCount} sessions)`,
                                tree.turns,
                                parentTotals.nonCachedAndOutput + subTotals.nonCachedAndOutput,
                                parentTotals.estimatedUsd + subTotals.estimatedUsd,
                                tree.cacheHitPct,
                              )
                            : parentRows.length > 1
                              ? renderTotalRow(
                                  'Total',
                                  parentTotals.turns,
                                  parentTotals.nonCachedAndOutput,
                                  parentTotals.estimatedUsd,
                                  parentTotals.cacheHitPct,
                                )
                              : null}
                        </table>
                      </div>
                    </section>
                  );
                })()}

                {/* A1: Slim Per-Session Cache Retention Glance Strip */}
                {hasTtlEvents && (
                  <section className="px-4 py-3 rounded-xl border space-y-2" style={{ background: 'var(--agy-card)' }}>
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <h3 className="text-[13px] font-semibold">Cache Retention &amp; TTL</h3>
                      <button
                        type="button"
                        onClick={() => selectTab('cache_ttl')}
                        className="text-[11.5px] font-medium hover:underline cursor-pointer"
                        style={{ color: 'var(--agy-primary)' }}
                      >
                        Full TTL Details →
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-3 flex-wrap text-[11.5px]">
                      <div className="flex items-center gap-2 flex-wrap tabular-nums">
                        <span className="px-2 py-0.5 rounded-md border" style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}>
                          <span style={{ color: 'var(--agy-fg-muted)' }}>Longest warm: </span>
                          <strong style={{ color: detail.cacheTtl.kpis.longestWarmHit ? 'var(--agy-success)' : 'var(--agy-fg-faint)' }}>
                            {detail.cacheTtl.kpis.longestWarmHit
                              ? `${Math.round(detail.cacheTtl.kpis.longestWarmHit.gapMs / 60_000)}m`
                              : '—'}
                          </strong>
                        </span>
                        <span className="px-2 py-0.5 rounded-md border" style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}>
                          <span style={{ color: 'var(--agy-fg-muted)' }}>Evictions: </span>
                          <strong>{ttlEvictions}</strong>
                          <span style={{ color: 'var(--agy-fg-faint)' }}>
                            {' '}({detail.cacheTtl.kpis.evictionsIdleTtl} / {detail.cacheTtl.kpis.evictionsShortGap} / {detail.cacheTtl.kpis.evictionsSysOnlyPartial})
                          </span>
                        </span>
                        <span className="px-2 py-0.5 rounded-md border" style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}>
                          <span style={{ color: 'var(--agy-fg-muted)' }}>Re-prefill: </span>
                          <strong>{formatTokens(detail.cacheTtl.kpis.reprefillTokens)}</strong>
                          <span style={{ color: 'var(--agy-fg-faint)' }}> · {formatUsd(detail.cacheTtl.kpis.reprefillUsd)}</span>
                        </span>
                        <span className="px-2 py-0.5 rounded-md border" style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}>
                          {detail.cacheTtl.kpis.safeWindowSummary}
                        </span>
                      </div>
                      <div className="flex items-center gap-1" aria-label="Cache survival by idle gap">
                        {ttlBuckets.map((b) => {
                          const pct = b.survivalPct;
                          const bg =
                            pct === null
                              ? 'var(--agy-elevated)'
                              : pct >= 80
                                ? 'var(--agy-success-soft)'
                                : pct >= 50
                                  ? 'var(--agy-warning-soft)'
                                  : 'var(--agy-error-soft)';
                          const fg =
                            pct === null
                              ? 'var(--agy-fg-faint)'
                              : pct >= 80
                                ? 'var(--agy-success)'
                                : pct >= 50
                                  ? 'var(--agy-warning)'
                                  : 'var(--agy-error)';
                          return (
                            <span
                              key={b.key}
                              title={`${b.label}: ${b.warm}/${b.total}${pct !== null ? ` (${pct.toFixed(1)}%)` : ' (no samples)'}`}
                              className="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums"
                              style={{ background: bg, color: fg }}
                            >
                              {b.label}
                            </span>
                          );
                        })}
                      </div>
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
              );
            })()}

            {/* Tab: Context Browser (dsh-context style) */}
            {tab === 'context' && (
              <ContextBrowserTab
                conversationId={detail.id}
                data={contextBrowserData}
                loading={contextBrowserLoading}
                error={contextBrowserError}
                contextLimit={detail.contextMetrics.contextLimit}
                softCompactionLimit={detail.contextMetrics.softCompactionLimit}
                focusRequest={contextFocusRequest}
                onClearFocusedCategory={() => setContextFocusRequest(null)}
                onJumpToStep={(stepIdx, seq) => jumpToStep(stepIdx, false, seq)}
              />
            )}

            {/* Tab: Per-Session Cache TTL (A1) */}
            {tab === 'cache_ttl' && (
              <div className="space-y-4">
                {detail.treeCacheTtl && (
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>
                      Cache retention scope
                    </span>
                    <div
                      role="group"
                      aria-label="Cache TTL scope"
                      className="inline-flex p-0.5 rounded-lg border text-[12px]"
                      style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
                    >
                      <button
                        type="button"
                        aria-pressed={ttlScope === 'self'}
                        onClick={() => setTtlScope('self')}
                        className="px-2.5 py-1 rounded-md font-medium cursor-pointer"
                        style={{
                          background: ttlScope === 'self' ? 'var(--agy-primary-soft)' : 'transparent',
                          color: ttlScope === 'self' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                        }}
                      >
                        This chat
                      </button>
                      <button
                        type="button"
                        aria-pressed={ttlScope === 'tree'}
                        onClick={() => setTtlScope('tree')}
                        className="px-2.5 py-1 rounded-md font-medium cursor-pointer"
                        style={{
                          background: ttlScope === 'tree' ? 'var(--agy-primary-soft)' : 'transparent',
                          color: ttlScope === 'tree' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                        }}
                      >
                        Whole tree (+{detail.children.length + detail.sideQuestions.length})
                      </button>
                    </div>
                  </div>
                )}
                <CacheTtlTab
                  insights={ttlScope === 'tree' && detail.treeCacheTtl ? detail.treeCacheTtl : detail.cacheTtl}
                  onJumpToStep={(cid, stepIdx) =>
                    cid === selectedId
                      ? jumpToStep(stepIdx, false)
                      : navigate(`/sessions/${cid}?tab=timeline&step=${stepIdx}`)
                  }
                />
              </div>
            )}

            {/* Tab: Continuous Sliding-Window Timeline (controls & minimap parked/pinned above) */}
            {tab === 'timeline' && (
              <div className={`space-y-3 min-w-0 relative ${showTimelineColdLoading ? 'is-revalidating' : ''}`}>
                {showTimelineColdLoading && (
                  <div className="cold-loading-bar-overlay" role="status" aria-label="Updating timeline">
                    <div className="cold-loading-bar" />
                  </div>
                )}
                {!visibleTimelineWindow ? (
                  <div className="space-y-2 min-h-[240px]" aria-label="Loading steps">
                    {showTimelineSkeleton && (
                      <>
                        <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
                        <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
                      </>
                    )}
                  </div>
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

                    <div className={compactMode ? 'divide-y rounded-xl border overflow-hidden min-w-0' : 'space-y-2 min-w-0'} style={compactMode ? { background: 'var(--agy-card)', borderColor: 'var(--agy-border)' } : undefined}>
                      {loadedSteps.map((s, idx) => {
                        const prevStep = idx > 0 ? loadedSteps[idx - 1]! : null;
                        const isHighlighted = highlightedSeq !== null ? highlightedSeq === s.seq : highlightedStep === s.stepIndex;
                        return (
                          <TimelineStepCard
                            key={s.seq}
                            step={s}
                            prevModel={prevStep?.model ?? null}
                            stepOrder={stepOrder}
                            detailId={detail.id}
                            compactMode={compactMode}
                            timelineMarkdown={timelineMarkdown}
                            isHighlighted={isHighlighted}
                            isFlashing={jumpFlash?.seq === s.seq}
                            isExpandedCompact={expandedCompactSeqs.has(s.seq)}
                            expandedFullContent={expandedStepFull[s.seq]}
                            renderOverride={stepRenderMode[s.seq]}
                            isThinkingOpen={openThinkingSeqs.has(s.seq)}
                            isHeightExpanded={stepExpandedHeight.has(s.seq)}
                            isCopied={copiedStepSeq === s.seq}
                            resolvingLinkKey={resolvingLinkKey}
                            deferRender={idx >= 8}
                            formatPeerLabel={stableFormatPeerLabel}
                            hasKnownPeer={stableHasKnownPeer}
                            onStepBadgeClick={stableStepBadgeClick}
                            onToggleCompactExpand={stableToggleCompactExpand}
                            onToggleRenderMode={stableToggleRenderMode}
                            onToggleHeight={stableToggleHeight}
                            onToggleThinking={stableToggleThinking}
                            onCopyContent={stableCopyContent}
                            onJumpToStep={stableMinimapJump}
                            onLoadFullStep={stableLoadFullStep}
                            onStampHistory={stableStampHistory}
                            onOpenImage={stableOpenImage}
                            onResolvePeerMessage={stableResolvePeerMessage}
                          />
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
              <div className="agy-grid-artifacts-wide min-h-[200px]">
                <div className="rounded-xl border divide-y" style={{ background: 'var(--agy-card)' }}>
                  {!tasks && (
                    <div className="p-4 space-y-2 min-h-[120px]" aria-label="Loading task logs">
                      {showTasksSkeleton && (
                        <>
                          <div className="h-10 rounded-lg animate-pulse" style={{ background: 'var(--agy-bg)' }} />
                          <div className="h-10 rounded-lg animate-pulse" style={{ background: 'var(--agy-bg)' }} />
                        </>
                      )}
                    </div>
                  )}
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
                <div className="min-w-0 rounded-xl border p-3" style={{ background: 'var(--agy-card)' }}>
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
              <MessagesTab
                conversationId={detail.id}
                swarmId={detail.swarmId}
                relation={detail.relation}
                streamVersion={streamVersion}
                liveRefreshTick={liveRefreshTick}
                focusStep={msgFocusStep}
                focusBoardSeq={msgFocusBoardSeq}
                focusToken={msgFocusToken}
                resolvingLinkKey={resolvingLinkKey}
                formatPeerLabel={stableFormatPeerLabel}
                hasKnownPeer={stableHasKnownPeer}
                onJumpToLocalStep={stableMinimapJump}
                onOpenImage={stableOpenImage}
                onResolveAndJumpToPeerMessage={stableResolvePeerToMessages}
              />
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
              <div className="space-y-4 min-h-[200px]">
                {!artifacts && (
                  <div className="space-y-2 min-h-[180px]" aria-label="Loading artifacts">
                    {showArtifactsSkeleton && (
                      <>
                        <div className="h-12 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
                        <div className="h-32 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
                      </>
                    )}
                  </div>
                )}
                {artifacts?.length === 0 && (
                  <div className="p-8 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
                    No Markdown or image artifacts in this conversation&apos;s brain directory.
                  </div>
                )}

                {artifacts && artifacts.some((a) => a.kind === 'markdown') && (
                  <div className="space-y-2">
                    <h3 className="text-[13px] font-semibold">Documents</h3>
                    <div className="flex flex-wrap gap-2">
                      {artifacts.filter((a) => a.kind === 'markdown').map((a) => {
                        const isOpen = selectedMd?.relPath === a.relPath;
                        return (
                        <button
                          key={a.relPath}
                          type="button"
                          aria-pressed={isOpen}
                          title={isOpen ? 'Click to close preview' : 'Click to preview'}
                          onClick={() => openArtifactMd(a)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[12.5px] cursor-pointer"
                          style={{
                            background: isOpen ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                            borderColor: isOpen ? 'var(--agy-primary)' : 'var(--agy-border)',
                          }}
                        >
                          <FileText className="w-3.5 h-3.5" />
                          <span>{a.name}</span>
                          <span className="text-[10.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                            {formatBytes(a.sizeBytes)}
                          </span>
                        </button>
                        );
                      })}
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
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,200px),1fr))] gap-3">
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
          </>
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
