import type {
  AgentMessageItem,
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
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  FolderGit2,
  Image as ImageIcon,
  Layers,
  Mail,
  Maximize2,
  Minimize2,
  Network,
  PieChart,
  Terminal,
} from 'lucide-react';
import { Fragment, type MouseEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { CacheHitPopover } from '../components/CacheHitPopover';
import { CacheTtlTab } from '../components/CacheTtlTab';
import { ContextBrowserTab } from '../components/ContextBrowserTab';
import { ContextCompositionBar } from '../components/ContextCompositionBar';
import { ContextGauge } from '../components/ContextGauge';
import { ContextTrajectoryChart } from '../components/ContextTrajectoryChart';
import { LightboxDialog } from '../components/LightboxDialog';
import { MarkdownView } from '../components/MarkdownView';
import { MiniTrajectorySparkline } from '../components/MiniTrajectorySparkline';
import { ModelBadge } from '../components/ModelBadge';
import { SessionGanttChart } from '../components/SessionGanttChart';
import { StatusDot } from '../components/StatusDot';
import { StepSwimlaneMinimap } from '../components/StepSwimlaneMinimap';
import { TokenBreakdownTooltip } from '../components/TokenBreakdownTooltip';
import { apiFetch, apiFetchSWR, getBasePath, getCached } from '../lib/api';
import {
  formatBytes,
  formatRelativeTime,
  formatShortDateTime,
  formatTokens,
  formatUsd,
  hitRateColor,
  hitRateSoftBg,
} from '../lib/format';
import {
  copyTextToClipboard,
  estimateContentTokens,
  isDefaultMarkdownStep,
  prepareMarkdownContent,
} from '../lib/markdownHelpers';

interface SessionsPageProps {
  streamVersion: number;
}

type InspectorTab = 'overview' | 'timeline' | 'context' | 'cache_ttl' | 'tasks' | 'messages' | 'files' | 'artifacts';
type TimelineOrder = 'desc' | 'asc';

const TIMELINE_ORDER_KEY = 'agy-timeline-order';
const TIMELINE_COMPACT_KEY = 'agy-timeline-compact';
const TIMELINE_MARKDOWN_KEY = 'agy-timeline-markdown';
const TIMELINE_SHOW_UNDONE_KEY = 'agy-timeline-show-undone';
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

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function unwrapToolArg(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed;
    } catch {
      s = s.slice(1, -1);
    }
  } else if (s.startsWith('"')) {
    s = s
      .slice(1)
      .replace(/\s*<truncated\s+\d+\s+bytes>\s*$/i, '')
      .replace(/\\([nrt"\\])/g, (_, ch: string) =>
        ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch,
      );
  }
  return s;
}

function parseSystemMessageMeta(
  content: string,
): { timestamp: string | undefined; sender: string; content: string } | null {
  if (!content.includes('[Message]')) return null;
  const senderMatch = /sender=([^\s\]]+)/i.exec(content);
  const sender = senderMatch?.[1] ?? '';
  if (!UUID_LIKE_RE.test(sender)) return null;
  const tsMatch = /timestamp=([^ \n]+)/i.exec(content);
  const bodyMatch = /content=([\s\S]*)$/i.exec(content);
  return {
    timestamp: tsMatch?.[1],
    sender,
    content: bodyMatch?.[1]?.trim() ?? content,
  };
}

function extractSpawnedConvId(content: string): string | null {
  const m = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i.exec(content);
  return m?.[1] ?? null;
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

function sortByLastActiveDesc(a: ConversationSummary, b: ConversationSummary): number {
  if (a.status !== b.status) return a.status === 'RUNNING' ? -1 : 1;
  const aMs = Date.parse(a.lastStepAt || a.lastModifiedTime || '');
  const bMs = Date.parse(b.lastStepAt || b.lastModifiedTime || '');
  return (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0);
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
    initialTabParam && ['overview', 'timeline', 'context', 'cache_ttl', 'tasks', 'messages', 'files', 'artifacts'].includes(initialTabParam)
      ? initialTabParam
      : 'overview',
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
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [jumpFlash, setJumpFlash] = useState<{ seq: number; token: number } | null>(null);
  const [expandedStepFull, setExpandedStepFull] = useState<Record<number, string>>({});
  const [resolvingLinkKey, setResolvingLinkKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isDesktopViewport, setIsDesktopViewport] = useState(
    () => (typeof window !== 'undefined' ? window.innerWidth >= 768 : true),
  );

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
  const [messages, setMessages] = useState<AgentMessageItem[] | null>(null);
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

  minimapRef.current = minimap;
  timelineWindowRef.current = timelineWindow;
  loadingAboveRef.current = loadingAbove;
  loadingBelowRef.current = loadingBelow;
  loadingInitialRef.current = loadingInitial;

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

    const paramUndone = searchParams.get('undone') === '1' || searchParams.get('undone') === 'true';
    const paramUndoneOnly =
      searchParams.get('undoneOnly') === '1' || searchParams.get('undoneOnly') === 'true';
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
      lastMinimapIncludeUndoneRef.current = null;
      setShowUndone(readSavedShowUndone() || paramUndone);
      setUndoneOnly(paramUndoneOnly);
      setUndoneCount(0);
      setExecErrorCount(null);
      setNonZeroExitCount(0);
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
      setCompositionData(null);
      setCompositionLoading(false);
      setCompositionError(null);
      lastCompositionFetchRef.current = null;
      setContextFocusRequest(null);
      setContextBrowserData(null);
      setContextBrowserLoading(false);
      setContextBrowserError(null);
      lastContextBrowserFetchRef.current = null;
      setTasks(null);
      setSelectedTask(null);
      setMessages(null);
      setArtifacts(null);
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
    if (paramTab && ['overview', 'timeline', 'context', 'cache_ttl', 'tasks', 'messages', 'files', 'artifacts'].includes(paramTab)) {
      setTab(paramTab);
    } else if (convChanged) {
      setTab('overview');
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
    const ctrl = new AbortController();
    const myGen = ++fetchGenRef.current;
    const isJump = jumpRequest !== null && jumpRequest.seq > 0;
    const reqOffset = isJump ? jumpRequest.offset : 0;
    const wantMinimap =
      minimapRef.current.length === 0 ||
      lastMinimapIncludeUndoneRef.current !== effectiveIncludeUndone;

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
    if (effectiveIncludeUndone) params.set('includeUndone', 'true');
    if (undoneOnly) params.set('undoneOnly', '1');
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) {
      params.set('errorsOnly', 'true');
      if (!includeNonZeroExits) params.set('includeNonZeroExits', 'false');
    }
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    apiFetch<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || myGen !== fetchGenRef.current) return;
        const nextMinimap = res.minimap && res.minimap.length > 0 ? res.minimap : minimapRef.current;
        if (res.minimap) {
          setMinimap(res.minimap);
          lastMinimapIncludeUndoneRef.current = effectiveIncludeUndone;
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
        if (!ctrl.signal.aborted && myGen === fetchGenRef.current) {
          setLoadingInitial(false);
        }
      });

    return () => ctrl.abort();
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

    apiFetch<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`)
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

    apiFetch<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`)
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
    const ctrl = new AbortController();
    const myGen = fetchGenRef.current;

    // 1. Lightweight minimap refresh
    const mmUrl = `/api/conversations/${selectedId}/steps/minimap${effectiveIncludeUndone ? '?includeUndone=true' : ''}`;
    apiFetch<{ minimap: StepMinimapItem[]; undoneCount?: number }>(mmUrl, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || myGen !== fetchGenRef.current) return;
        const prevLen = minimapRef.current.length;
        setMinimap(res.minimap);
        lastMinimapIncludeUndoneRef.current = effectiveIncludeUndone;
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
    if (effectiveIncludeUndone) params.set('includeUndone', 'true');
    if (undoneOnly) params.set('undoneOnly', '1');
    if (stepTypeFilter) params.set('type', stepTypeFilter);
    if (errorsOnly) {
      params.set('errorsOnly', 'true');
      if (!includeNonZeroExits) params.set('includeNonZeroExits', 'false');
    }
    if (debouncedStepSearch.trim()) params.set('search', debouncedStepSearch.trim());

    apiFetch<StepsResponse>(`/api/conversations/${selectedId}/steps?${params.toString()}`, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || myGen !== fetchGenRef.current) return;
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

    return () => ctrl.abort();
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

    const ctrl = new AbortController();
    const isInitialForConv = !prev || prev.id !== selectedId;
    if (isInitialForConv) {
      setCompositionLoading(true);
      setCompositionError(null);
    }

    apiFetch<ContextCompositionResponse>(
      `/api/conversations/${selectedId}/context-composition`,
      ctrl.signal,
    )
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setCompositionData(res);
        setCompositionError(null);
        lastCompositionFetchRef.current = { id: selectedId, stepCount };
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (isInitialForConv) setCompositionError((err as Error).message || 'Failed to load breakdown');
      })
      .finally(() => {
        if (!ctrl.signal.aborted && isInitialForConv) setCompositionLoading(false);
      });

    return () => ctrl.abort();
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

    const ctrl = new AbortController();
    const isInitialForConv = !prev || prev.id !== selectedId;
    if (isInitialForConv) {
      setContextBrowserLoading(true);
      setContextBrowserError(null);
    }

    apiFetch<ContextCompositionResponse>(
      `/api/conversations/${selectedId}/context-composition?includeItems=true`,
      ctrl.signal,
    )
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setContextBrowserData(res);
        setContextBrowserError(null);
        lastContextBrowserFetchRef.current = { id: selectedId, stepCount };
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (isInitialForConv) setContextBrowserError((err as Error).message || 'Failed to load context browser');
      })
      .finally(() => {
        if (!ctrl.signal.aborted && isInitialForConv) setContextBrowserLoading(false);
      });

    return () => ctrl.abort();
  }, [selectedId, tab, streamVersion, detail?.status, detail?.stepCount]);

  // Lazy load non-Timeline tabs (Tasks / Messages / Artifacts)
  useEffect(() => {
    if (!selectedId || tab === 'overview' || tab === 'timeline' || tab === 'context' || tab === 'cache_ttl' || tab === 'files') return;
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
    setSearchParams(next, { replace: true });
  };

  const formatPeerLabel = (convId: string): string => {
    const peer = byId.get(convId);
    if (!peer) return convId.slice(0, 8);
    return peer.subagentRole || peer.title || convId.slice(0, 8);
  };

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
    prevLinkKeyRef.current = `${selectedId ?? ''}?${next.toString()}`;
    setSearchParams(next, { replace: true });
  };

  const selectTab = (nextTab: InspectorTab) => {
    setTab(nextTab);
    const next = new URLSearchParams(searchParams);
    if (nextTab === 'overview') {
      next.delete('tab');
      next.delete('step');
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
    }
    prevLinkKeyRef.current = `${selectedId ?? ''}?${next.toString()}`;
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
    prevLinkKeyRef.current = `${selectedId}?${params.toString()}`;
  };

  const resolveAndJumpToPeerMessage = async (
    linkKey: string,
    targetId: string,
    direction: 'received' | 'sent',
    peerId: string,
    timestamp?: string,
    snippet?: string,
    originStep?: { stepIndex: number; undone?: boolean },
  ) => {
    if (!UUID_LIKE_RE.test(targetId) || !UUID_LIKE_RE.test(peerId)) {
      if (byId.has(targetId)) {
        if (originStep) stampCurrentTimelineStepInHistory(originStep.stepIndex, originStep.undone);
        navigate(`/sessions/${targetId}?tab=timeline`);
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
        navigate(`/sessions/${targetId}?tab=timeline&step=${res.stepIndex}`);
      } else if (byId.has(targetId)) {
        if (originStep) stampCurrentTimelineStepInHistory(originStep.stepIndex, originStep.undone);
        navigate(`/sessions/${targetId}?tab=timeline`);
      } else {
        setActionError('Target session is no longer available.');
      }
    } catch {
      if (byId.has(targetId)) {
        if (originStep) stampCurrentTimelineStepInHistory(originStep.stepIndex, originStep.undone);
        navigate(`/sessions/${targetId}?tab=timeline`);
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

  const showListOnMobile = !selectedId;
  const startOffset = timelineWindow?.startOffset ?? 0;
  const loadedSteps = timelineWindow?.steps ?? [];
  const totalSteps = timelineWindow?.totalSteps ?? 0;
  const endOffset = startOffset + loadedSteps.length;
  const hasMoreAbove = startOffset > 0;
  const hasMoreBelow = endOffset < totalSteps;
  const isAwayFromLiveEdge =
    timelineWindow !== null && (stepOrder === 'desc' ? startOffset > 0 : hasMoreBelow);
  const loadedSeqRange = useMemo(() => {
    if (
      !timelineWindow ||
      timelineWindow.steps.length === 0 ||
      timelineWindow.steps.length >= minimap.length ||
      stepTypeFilter ||
      errorsOnly ||
      undoneOnly ||
      debouncedStepSearch.trim()
    ) {
      return null;
    }
    let min = Infinity;
    let max = -Infinity;
    for (const s of timelineWindow.steps) {
      if (s.seq < min) min = s.seq;
      if (s.seq > max) max = s.seq;
    }
    return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
  }, [timelineWindow, minimap.length, stepTypeFilter, errorsOnly, undoneOnly, debouncedStepSearch]);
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
              .filter((x): x is ConversationSummary => Boolean(x))
              .sort(sortByLastActiveDesc);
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
        className={`${showListOnMobile ? 'hidden md:flex' : 'flex'} flex-1 flex-col min-w-0 overflow-x-hidden md:h-dvh md:overflow-y-auto`}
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
          <div className="p-4 md:p-6 max-w-5xl w-full min-w-0 mx-auto space-y-4 inspector-sticky-parent">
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
                <div className="text-[17px] font-semibold tabular-nums mt-0.5">{detail.cumulativeTokens.turns}</div>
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
                        childrenList={[...detail.children, ...detail.sideQuestions]}
                        onJumpToStep={(idx, seq) => jumpToStep(idx, false, seq)}
                        activeStepIndex={highlightedStep}
                        activeSeq={highlightedSeq}
                        loadedSeqRange={loadedSeqRange}
                        isUpdating={
                          loadingInitial &&
                          lastMinimapIncludeUndoneRef.current !== effectiveIncludeUndone
                        }
                      />
                    ) : (detail?.stepCount ?? 0) > 0 ? (
                      <div
                        className="min-h-[96px] rounded-xl border animate-pulse"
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
                          placeholder="Search steps…"
                          className="px-2 py-1 rounded-md text-[11.5px] border w-36"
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
                                          <StatusDot status={ch.status === 'RUNNING' ? 'running' : ch.killed ? 'killed' : 'idle'} />
                                          <span className="truncate max-w-[220px]">{ch.title}</span>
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
                                            <StatusDot status={ch.status === 'RUNNING' ? 'running' : ch.killed ? 'killed' : 'idle'} />
                                            <span>{ch.title}</span>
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
              <div className="space-y-3 min-w-0">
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

                    <div className={compactMode ? 'divide-y rounded-xl border overflow-hidden min-w-0' : 'space-y-2 min-w-0'} style={compactMode ? { background: 'var(--agy-card)', borderColor: 'var(--agy-border)' } : undefined}>
                      {loadedSteps.map((s, idx) => {
                        const prevStep = idx > 0 ? loadedSteps[idx - 1]! : null;
                        const isModelSwitch =
                          prevStep && s.model && prevStep.model && s.model !== prevStep.model;
                        const isHandoff = s.toolCalls.some((tc) => tc.name === 'exit_plan_mode' || tc.name === 'enter_plan_mode');
                        const isHighlighted = highlightedSeq !== null ? highlightedSeq === s.seq : highlightedStep === s.stepIndex;
                        const isFlashing = jumpFlash?.seq === s.seq;
                        const isExpandedCompact = expandedCompactSeqs.has(s.seq);
                        const hasErr = Boolean(s.error || s.status === 'ERROR' || (s.exitCode !== null && s.exitCode !== 0));
                        const isUndone = Boolean(s.undone);
                        const displayContent = expandedStepFull[s.seq] ?? s.content;
                        const hasContent = Boolean(displayContent);
                        const isTruncatedContent = Boolean(s.truncatedFields?.includes('content') && !expandedStepFull[s.seq]);
                        const renderOverride = stepRenderMode[s.seq];
                        const shouldRenderMd = renderOverride ? renderOverride === 'md' : (timelineMarkdown && isDefaultMarkdownStep(s.type));
                        const shouldRenderThinkingMd = renderOverride ? renderOverride === 'md' : timelineMarkdown;
                        const isThinkingOpen = openThinkingSeqs.has(s.seq);
                        const isHeightExpanded = stepExpandedHeight.has(s.seq);
                        const isTallContent = hasContent && (displayContent.length > 420 || displayContent.split('\n').length > 10);
                        const showEstTok = s.type !== 'PLANNER_RESPONSE' && s.inputTokens === null && hasContent;
                        const hasLoadedFull = Boolean(expandedStepFull[s.seq]);
                        const heightCapClass = isHeightExpanded
                          ? ''
                          : hasLoadedFull
                            ? 'max-h-[32rem] overflow-y-auto'
                            : 'max-h-80 overflow-y-auto';

                        const links: ReactNode[] = [];
                        if (!(compactMode && !isExpandedCompact)) {
                          if (s.type === 'PLANNER_RESPONSE') {
                            s.toolCalls.forEach((tc, i) => {
                              if (tc.name !== 'send_message') return;
                              const recipientId = unwrapToolArg(tc.args?.Recipient);
                              if (!UUID_LIKE_RE.test(recipientId)) return;
                              const msgSnippet = unwrapToolArg(tc.args?.Message);
                              const resMeta = s.pairedResultSteps?.[i];
                              const failed = Boolean(resMeta?.isError);
                              const peerLabel = formatPeerLabel(recipientId);
                              const linkKey = `sent-${s.seq}-${i}`;
                              if (failed) {
                                links.push(
                                  <div
                                    key={linkKey}
                                    className="inline-flex items-center gap-1.5 flex-wrap px-2 py-1 rounded-md border text-[11px]"
                                    style={{
                                      background: 'var(--agy-error-soft)',
                                      borderColor: 'var(--agy-error)',
                                      color: 'var(--agy-error)',
                                    }}
                                  >
                                    <span className="font-mono text-[10px] px-1.5 py-0.2 rounded" style={{ background: 'rgba(248, 113, 113, 0.16)', color: 'var(--agy-error)' }}>
                                      send_message
                                    </span>
                                    {byId.has(recipientId) ? (
                                      <Link
                                        to={`/sessions/${recipientId}`}
                                        onClick={() => stampCurrentTimelineStepInHistory(s.stepIndex, s.undone)}
                                        className="font-medium hover:underline"
                                        style={{ color: 'var(--agy-error)' }}
                                      >
                                        Failed → {peerLabel}
                                      </Link>
                                    ) : (
                                      <span className="font-medium">Failed → {peerLabel}</span>
                                    )}
                                  </div>,
                                );
                              } else {
                                links.push(
                                  <button
                                    key={linkKey}
                                    type="button"
                                    disabled={resolvingLinkKey === linkKey}
                                    title={`Jump to received message in ${peerLabel}`}
                                    onClick={() =>
                                      void resolveAndJumpToPeerMessage(
                                        linkKey,
                                        recipientId,
                                        'received',
                                        detail.id,
                                        resMeta?.completedAt ?? s.createdAt ?? undefined,
                                        msgSnippet,
                                        { stepIndex: s.stepIndex, undone: s.undone },
                                      )
                                    }
                                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium hover:opacity-90 cursor-pointer disabled:opacity-60"
                                    style={{
                                      background: 'var(--agy-bg)',
                                      borderColor: 'var(--agy-border)',
                                      color: 'var(--agy-primary)',
                                    }}
                                  >
                                    <span className="font-mono text-[10px] px-1.5 py-0.2 rounded font-normal" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}>
                                      send_message
                                    </span>
                                    <span className="hover:underline">
                                      {resolvingLinkKey === linkKey ? 'Locating…' : `→ To ${peerLabel} ↗`}
                                    </span>
                                  </button>,
                                );
                              }
                            });
                          } else if (s.type === 'GENERIC' && s.pairedToolCall?.name === 'invoke_subagent') {
                            const childId = extractSpawnedConvId(expandedStepFull[s.seq] ?? s.content);
                            if (childId) {
                              links.push(
                                <Link
                                  key={`spawn-${s.seq}`}
                                  to={`/sessions/${childId}`}
                                  onClick={() => stampCurrentTimelineStepInHistory(s.stepIndex, s.undone)}
                                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium hover:underline"
                                  style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-primary)' }}
                                >
                                  <span className="font-mono text-[10px] px-1.5 py-0.2 rounded font-normal" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}>
                                    invoke_subagent
                                  </span>
                                  <span>Spawned {formatPeerLabel(childId)} ↗</span>
                                </Link>,
                              );
                            }
                          } else if (s.type === 'GENERIC' && s.pairedToolCall?.name === 'send_message') {
                            const recipientId = unwrapToolArg(s.pairedToolCall.args?.Recipient);
                            if (UUID_LIKE_RE.test(recipientId)) {
                              const msgSnippet = unwrapToolArg(s.pairedToolCall.args?.Message).slice(0, 100);
                              const completedAt =
                                /Completed At:\s*(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/i.exec(s.content)?.[1] ??
                                s.createdAt ??
                                undefined;
                              const peerLabel = formatPeerLabel(recipientId);
                              const linkKey = `gen-sent-${s.seq}`;
                              if (hasErr) {
                                links.push(
                                  <div
                                    key={linkKey}
                                    className="inline-flex items-center gap-1.5 flex-wrap px-2 py-1 rounded-md border text-[11px]"
                                    style={{
                                      background: 'var(--agy-error-soft)',
                                      borderColor: 'var(--agy-error)',
                                      color: 'var(--agy-error)',
                                    }}
                                  >
                                    <span className="font-mono text-[10px] px-1.5 py-0.2 rounded" style={{ background: 'rgba(248, 113, 113, 0.16)', color: 'var(--agy-error)' }}>
                                      send_message
                                    </span>
                                    {byId.has(recipientId) ? (
                                      <Link
                                        to={`/sessions/${recipientId}`}
                                        onClick={() => stampCurrentTimelineStepInHistory(s.stepIndex, s.undone)}
                                        className="font-medium hover:underline"
                                        style={{ color: 'var(--agy-error)' }}
                                      >
                                        Failed → {peerLabel}
                                      </Link>
                                    ) : (
                                      <span className="font-medium">Failed → {peerLabel}</span>
                                    )}
                                  </div>,
                                );
                              } else {
                                links.push(
                                  <button
                                    key={linkKey}
                                    type="button"
                                    disabled={resolvingLinkKey === linkKey}
                                    title={`Jump to received message in ${peerLabel}`}
                                    onClick={() =>
                                      void resolveAndJumpToPeerMessage(
                                        linkKey,
                                        recipientId,
                                        'received',
                                        detail.id,
                                        completedAt,
                                        msgSnippet,
                                        { stepIndex: s.stepIndex, undone: s.undone },
                                      )
                                    }
                                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium hover:opacity-90 cursor-pointer disabled:opacity-60"
                                    style={{
                                      background: 'var(--agy-bg)',
                                      borderColor: 'var(--agy-border)',
                                      color: 'var(--agy-primary)',
                                    }}
                                  >
                                    <span className="font-mono text-[10px] px-1.5 py-0.2 rounded font-normal" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}>
                                      send_message
                                    </span>
                                    <span className="hover:underline">
                                      {resolvingLinkKey === linkKey ? 'Locating…' : `→ To ${peerLabel} ↗`}
                                    </span>
                                  </button>,
                                );
                              }
                            }
                          } else if (s.type === 'SYSTEM_MESSAGE') {
                            const meta = parseSystemMessageMeta(expandedStepFull[s.seq] ?? s.content);
                            if (meta) {
                              const senderLabel = formatPeerLabel(meta.sender);
                              const linkKey = `recv-${s.seq}`;
                              links.push(
                                <button
                                  key={linkKey}
                                  type="button"
                                  disabled={resolvingLinkKey === linkKey}
                                  title={`Jump to sending step in ${senderLabel}`}
                                  onClick={() =>
                                    void resolveAndJumpToPeerMessage(
                                      linkKey,
                                      meta.sender,
                                      'sent',
                                      detail.id,
                                      meta.timestamp ?? s.createdAt ?? undefined,
                                      meta.content,
                                      { stepIndex: s.stepIndex, undone: s.undone },
                                    )
                                  }
                                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium hover:opacity-90 cursor-pointer disabled:opacity-60"
                                  style={{
                                    background: 'var(--agy-bg)',
                                    borderColor: 'var(--agy-border)',
                                    color: 'var(--agy-primary)',
                                  }}
                                >
                                  <span className="font-mono text-[10px] px-1.5 py-0.2 rounded font-normal" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}>
                                    message
                                  </span>
                                  <span className="hover:underline">
                                    {resolvingLinkKey === linkKey ? 'Locating…' : `← From ${senderLabel} ↗`}
                                  </span>
                                </button>,
                              );
                            }
                          }
                        }

                        const contentControls = hasContent ? (
                          <div className="inline-flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                setStepRenderMode((prev) => ({
                                  ...prev,
                                  [s.seq]: shouldRenderMd ? 'raw' : 'md',
                                }))
                              }
                              title={shouldRenderMd ? 'Show raw text' : 'Render Markdown'}
                              aria-label={shouldRenderMd ? 'Show raw text' : 'Render Markdown'}
                              className="px-1.5 py-0.5 rounded text-[10px] font-medium text-[var(--agy-fg-muted)] hover:text-[var(--agy-fg)] transition-colors cursor-pointer"
                              style={{ background: 'var(--agy-bg)', border: '1px solid var(--agy-border)' }}
                            >
                              {shouldRenderMd ? 'Raw' : 'MD'}
                            </button>
                            {isTallContent && (
                              <button
                                type="button"
                                onClick={() =>
                                  setStepExpandedHeight((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(s.seq)) next.delete(s.seq);
                                    else next.add(s.seq);
                                    return next;
                                  })
                                }
                                title={isHeightExpanded ? 'Limit height' : 'Full height'}
                                aria-label={isHeightExpanded ? 'Limit height' : 'Full height'}
                                className="p-1 rounded text-[var(--agy-fg-muted)] hover:text-[var(--agy-fg)] transition-colors cursor-pointer"
                                style={{ background: 'var(--agy-bg)', border: '1px solid var(--agy-border)' }}
                              >
                                {isHeightExpanded ? (
                                  <Minimize2 className="h-3 w-3" aria-hidden="true" />
                                ) : (
                                  <Maximize2 className="h-3 w-3" aria-hidden="true" />
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleCopyStepContent(s.seq, displayContent)}
                              title={copiedStepSeq === s.seq ? 'Copied' : 'Copy content'}
                              aria-label={copiedStepSeq === s.seq ? 'Copied' : 'Copy content'}
                              className="p-1 rounded text-[var(--agy-fg-muted)] hover:text-[var(--agy-fg)] transition-colors cursor-pointer"
                              style={{ background: 'var(--agy-bg)', border: '1px solid var(--agy-border)' }}
                            >
                              {copiedStepSeq === s.seq ? (
                                <Check className="h-3 w-3" style={{ color: 'var(--agy-success)' }} aria-hidden="true" />
                              ) : (
                                <Copy className="h-3 w-3" aria-hidden="true" />
                              )}
                            </button>
                          </div>
                        ) : null;

                        if (compactMode && !isExpandedCompact) {
                          const preview = s.pairedToolCall
                            ? `${s.pairedToolCall.name} {${formatCompactArgs(s.pairedToolCall.args)}} → ${(s.error || s.content || '').replace(/\s+/g, ' ').slice(0, 90)}`
                            : s.toolCalls.length > 0
                              ? `${s.toolCalls.map((c) => c.name).join(', ')} ${(s.content || '').replace(/\s+/g, ' ').slice(0, 60)}`
                              : (s.error || s.content || '').replace(/\s+/g, ' ').slice(0, 120);
                          return (
                            <div
                              key={s.seq}
                              id={`step-seq-${s.seq}`}
                              role="button"
                              tabIndex={-1}
                              onClick={() =>
                                setExpandedCompactSeqs((prev) => {
                                  const next = new Set(prev);
                                  next.add(s.seq);
                                  return next;
                                })
                              }
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  setExpandedCompactSeqs((prev) => {
                                    const next = new Set(prev);
                                    next.add(s.seq);
                                    return next;
                                  });
                                }
                              }}
                              className={`w-full h-9 px-3 flex items-center gap-2 text-left text-[11.5px] hover:opacity-90 cursor-pointer ${isUndone ? 'opacity-75' : ''} ${isFlashing ? 'step-jump-flash' : ''}`}
                              style={{
                                background: isHighlighted ? 'var(--agy-primary-soft)' : hasErr ? 'var(--agy-error-soft)' : 'transparent',
                              }}
                            >
                              <button
                                type="button"
                                onClick={(e) => handleStepBadgeClick(e, s)}
                                title={`Show #${s.stepIndex} in full Timeline (All)`}
                                className="font-mono text-[10.5px] w-10 shrink-0 tabular-nums text-left hover:underline cursor-pointer"
                                style={{ color: 'var(--agy-fg-faint)' }}
                              >
                                #{s.stepIndex}
                              </button>
                              {isUndone && (
                                <span
                                  className="px-1 py-0.2 rounded text-[9.5px] font-semibold uppercase shrink-0"
                                  style={{ background: 'rgba(245, 158, 11, 0.14)', color: '#fbbf24' }}
                                >
                                  UNDONE
                                </span>
                              )}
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
                            </div>
                          );
                        }

                        return (
                          <div key={s.seq} className="min-w-0">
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
                              key={`card-${s.seq}`}
                              id={`step-seq-${s.seq}`}
                              tabIndex={-1}
                              className={`p-3 rounded-xl border space-y-2 min-w-0 max-w-full overflow-hidden focus:outline-none ${isUndone ? 'opacity-75 border-dashed' : ''} ${isFlashing ? 'step-jump-flash' : ''}`}
                            style={{
                              background: 'var(--agy-card)',
                              borderColor: isHighlighted ? 'var(--agy-primary)' : hasErr ? 'var(--agy-error)' : isUndone ? '#f59e0b' : 'var(--agy-border)',
                            }}
                          >
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <div className="flex items-center gap-2 text-[12px] flex-wrap">
                                {compactMode && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedCompactSeqs((prev) => {
                                        const next = new Set(prev);
                                        next.delete(s.seq);
                                        return next;
                                      })
                                    }
                                    className="text-[10.5px] underline cursor-pointer"
                                    style={{ color: 'var(--agy-primary)' }}
                                  >
                                    collapse
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={(e) => handleStepBadgeClick(e, s)}
                                  title={`Show #${s.stepIndex} in full Timeline (All)`}
                                  className="font-mono text-[11px] px-1.5 py-0.5 rounded hover:underline cursor-pointer"
                                  style={{ background: 'var(--agy-elevated)' }}
                                >
                                  #{s.stepIndex}
                                </button>
                                {isUndone && (
                                  <span
                                    className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase"
                                    style={{ background: 'rgba(245, 158, 11, 0.14)', color: '#fbbf24' }}
                                    title="Rewound / undone step (tokens still counted in quota)"
                                  >
                                    UNDONE
                                  </span>
                                )}
                                <span className="font-semibold">{s.type}</span>
                                {s.pairedToolCall && (
                                  <span className="font-mono text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'rgba(251, 146, 60, 0.14)', color: '#fb923c' }}>
                                    {s.pairedToolCall.name}
                                  </span>
                                )}
                                {s.pairedPlannerStepIndex !== undefined && (
                                  <button
                                    type="button"
                                    onClick={() => jumpToStep(s.pairedPlannerStepIndex!, false, s.pairedPlannerSeq)}
                                    className="font-mono text-[10.5px] px-1.5 py-0.5 rounded border hover:underline cursor-pointer"
                                    style={{
                                      background: 'var(--agy-bg)',
                                      borderColor: 'var(--agy-border)',
                                      color: 'var(--agy-primary)',
                                    }}
                                    title={`Jump to ${s.pairedOriginLabel ?? 'Called by'} step #${s.pairedPlannerStepIndex}`}
                                  >
                                    ← {s.pairedOriginLabel ?? 'Called by'} #{s.pairedPlannerStepIndex}
                                  </button>
                                )}
                                {s.model && <ModelBadge model={s.model} />}
                                {s.exitCode !== null && s.exitCode !== 0 && (
                                  <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}>
                                    exit {s.exitCode}
                                  </span>
                                )}
                              </div>
                              <span className="inline-flex items-center gap-1.5 text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                                {showEstTok && (
                                  <span
                                    className="px-1.5 py-0.2 rounded text-[10px] font-mono"
                                    style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg-muted)' }}
                                    title={
                                      isTruncatedContent
                                        ? 'Estimated tokens (~chars/4) of preview only — content truncated'
                                        : 'Estimated tokens (~chars/4)'
                                    }
                                  >
                                    ~{formatTokens(estimateContentTokens(displayContent))}{isTruncatedContent ? '+' : ''} tok
                                  </span>
                                )}
                                <span>
                                  {s.inputTokens !== null ? `in ${formatTokens(s.inputTokens)} · cr ${formatTokens(s.cacheReadTokens)} · out ${formatTokens(s.outputTokens)} · ` : ''}
                                  {formatShortDateTime(s.createdAt)}
                                </span>
                                {hasContent && (
                                  <span
                                    className="inline-flex items-center border-l pl-2"
                                    style={{ borderColor: 'color-mix(in srgb, var(--agy-border) 60%, transparent)' }}
                                  >
                                    {contentControls}
                                  </span>
                                )}
                              </span>
                            </div>

                            {s.thinking && (
                              <div className="text-[12px] min-w-0 max-w-full">
                                <button
                                  type="button"
                                  aria-expanded={isThinkingOpen}
                                  onClick={() =>
                                    setOpenThinkingSeqs((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(s.seq)) next.delete(s.seq);
                                      else next.add(s.seq);
                                      return next;
                                    })
                                  }
                                  className="inline-flex items-center gap-1 select-none cursor-pointer hover:opacity-90"
                                  style={{ color: 'var(--agy-fg-muted)' }}
                                >
                                  <ChevronRight
                                    className={`w-3.5 h-3.5 shrink-0 transition-transform ${isThinkingOpen ? 'rotate-90' : ''}`}
                                    aria-hidden="true"
                                  />
                                  <span>Thinking trace</span>
                                </button>
                                {isThinkingOpen && (
                                  shouldRenderThinkingMd ? (
                                    <div className="mt-1.5 p-2.5 rounded-lg min-w-0 max-w-full max-h-80 overflow-y-auto overflow-x-auto" style={{ background: 'var(--agy-bg)' }}>
                                      <MarkdownView content={s.thinking} compact />
                                    </div>
                                  ) : (
                                    <pre className="mt-1.5 p-2.5 rounded-lg min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-[11.5px]" style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg-2)' }}>
                                      {s.thinking}
                                    </pre>
                                  )
                                )}
                              </div>
                            )}

                            {s.toolCalls.length > 0 && (
                              <div className="flex flex-wrap gap-1.5 min-w-0 max-w-full">
                                {s.toolCalls.map((tc, i) => {
                                  const resStep = s.pairedResultSteps?.[i];
                                  return (
                                    <div key={i} className="inline-flex items-start flex-wrap gap-1 min-w-0 max-w-full has-[details[open]]:w-full">
                                      <details className="group text-[11.5px] min-w-0 max-w-full open:w-full">
                                        <summary
                                          title="Click to inspect tool arguments"
                                          className="inline-flex items-center gap-1 list-none [&::-webkit-details-marker]:hidden cursor-pointer px-2 py-0.5 rounded border font-mono max-w-full transition-colors hover:opacity-90"
                                          style={{ background: 'var(--agy-elevated)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
                                        >
                                          <span className="truncate">{tc.name}</span>
                                          <ChevronDown className="w-3 h-3 shrink-0 transition-transform group-open:rotate-180" style={{ color: 'var(--agy-fg-muted)' }} aria-hidden="true" />
                                        </summary>
                                        <pre className="mt-1 p-2 rounded min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-[11px]" style={{ background: 'var(--agy-bg)' }}>
                                          {JSON.stringify(tc.args, null, 2)}
                                        </pre>
                                      </details>
                                      {resStep && (
                                        <button
                                          type="button"
                                          onClick={() => jumpToStep(resStep.stepIndex, false, resStep.seq)}
                                          className="font-mono text-[10.5px] px-1.5 py-0.5 rounded border hover:underline cursor-pointer shrink-0"
                                          style={{
                                            background: resStep.isError ? 'var(--agy-error-soft)' : 'var(--agy-bg)',
                                            borderColor: resStep.isError ? 'var(--agy-error)' : 'var(--agy-border)',
                                            color: resStep.isError ? 'var(--agy-error)' : 'var(--agy-primary)',
                                          }}
                                          title={`Jump to ${resStep.toolName} result at step #${resStep.stepIndex}`}
                                        >
                                          → #{resStep.stepIndex}
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}

                            {links.length > 0 && (
                              <div className="flex flex-wrap gap-1.5 min-w-0 max-w-full">{links}</div>
                            )}

                            {s.error && (
                              <div className="p-2 rounded-lg text-[12px] font-mono min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere]" style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}>
                                {s.error}
                              </div>
                            )}

                            {hasContent && (
                              shouldRenderMd ? (
                                <div
                                  className={`p-2.5 rounded-lg min-w-0 max-w-full overflow-x-auto ${heightCapClass}`}
                                  style={{ background: 'var(--agy-bg)' }}
                                >
                                  <MarkdownView content={prepareMarkdownContent(displayContent, s.type)} compact />
                                </div>
                              ) : (
                                <pre
                                  className={`p-2.5 rounded-lg text-[12px] min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] ${heightCapClass}`}
                                  style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg-2)' }}
                                >
                                  {displayContent}
                                </pre>
                              )
                            )}

                            {isTruncatedContent && (
                              <button
                                type="button"
                                onClick={() => loadFullStep(s.stepIndex, s.seq)}
                                className="text-[11px] cursor-pointer hover:underline"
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
                {messages?.map((m) => {
                  const senderIsUuid = UUID_LIKE_RE.test(m.sender);
                  const linkKey = `msg-${m.id}`;
                  return (
                  <div key={m.id} className="p-3.5 rounded-xl border space-y-1.5" style={{ background: 'var(--agy-card)' }}>
                    <div className="flex items-center justify-between gap-2 flex-wrap text-[12px]">
                      <div className="flex items-center gap-2 flex-wrap">
                        {senderIsUuid ? (
                          <button
                            type="button"
                            disabled={resolvingLinkKey === linkKey}
                            title={`Jump to sending step in ${formatPeerLabel(m.sender)}`}
                            onClick={() =>
                              void resolveAndJumpToPeerMessage(
                                linkKey,
                                m.sender,
                                'sent',
                                detail.id,
                                m.timestamp,
                                m.content,
                              )
                            }
                            className="font-medium hover:underline cursor-pointer disabled:opacity-60"
                            style={{ color: 'var(--agy-primary)' }}
                          >
                            {resolvingLinkKey === linkKey
                              ? 'Locating…'
                              : `${m.title ? `${m.title} · ` : ''}From ${formatPeerLabel(m.sender)} ↗`}
                          </button>
                        ) : (
                          <span className="font-medium">{m.title || `From ${m.sender.slice(0, 8)}`}</span>
                        )}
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
                    <pre className="p-2.5 rounded-lg text-[12px] min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] max-h-60 overflow-y-auto" style={{ background: 'var(--agy-bg)' }}>
                      {m.content}
                    </pre>
                  </div>
                  );
                })}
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
