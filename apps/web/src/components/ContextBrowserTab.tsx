import type {
  ContextBrowserItem,
  ContextCompositionCategoryKey,
  ContextCompositionResponse,
  StepItem,
  StepsResponse,
} from '@agy-dashboard/shared';
import {
  ArrowDownUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Search,
  Server,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../lib/api';
import { formatTokens } from '../lib/format';
import { useDelayedFlag } from '../lib/useDelayedFlag';
import {
  copyTextToClipboard,
  isDefaultMarkdownContextCategory,
  prepareMarkdownContent,
} from '../lib/markdownHelpers';
import { ContextCompositionBar } from './ContextCompositionBar';
import { MarkdownView } from './MarkdownView';

interface ContextBrowserTabProps {
  conversationId: string;
  data: ContextCompositionResponse | null;
  loading: boolean;
  error: string | null;
  contextLimit: number;
  softCompactionLimit: number;
  focusRequest: { category: ContextCompositionCategoryKey | null; seq: number } | null;
  onClearFocusedCategory: () => void;
  onJumpToStep: (stepIndex: number, seq?: number) => void;
}

type ViewMode = 'category' | 'largest' | 'sequence';
type CatSort = 'order' | 'size';

const FIXED_CATEGORY_ORDER: ContextCompositionCategoryKey[] = [
  'system_overhead',
  'skills',
  'checkpoint_summary',
  'system_messages',
  'user_input',
  'assistant_text',
  'thinking',
  'tool_calls',
  'tool_outputs',
];

const INITIAL_FLAT_LIMIT = 80;

export function ContextBrowserTab({
  conversationId,
  data,
  loading,
  error,
  contextLimit,
  softCompactionLimit,
  focusRequest,
  onClearFocusedCategory,
  onJumpToStep,
}: ContextBrowserTabProps) {
  const [viewMode, setViewMode] = useState<ViewMode>('category');
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<ContextCompositionCategoryKey | null>(
    focusRequest?.category ?? null,
  );
  const [openCategories, setOpenCategories] = useState<Set<ContextCompositionCategoryKey>>(() =>
    focusRequest?.category ? new Set([focusRequest.category]) : new Set(),
  );
  const [catSort, setCatSort] = useState<Record<string, CatSort>>({});
  const [sequenceOrder, setSequenceOrder] = useState<'desc' | 'asc'>('desc');
  const [flatLimit, setFlatLimit] = useState(INITIAL_FLAT_LIMIT);

  // Expanded rule & MCP states
  const [openRules, setOpenRules] = useState<Set<string>>(() => new Set());
  const [openMcps, setOpenMcps] = useState<Set<string>>(() => new Set());

  // Inline item content inspector states
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [stepCache, setStepCache] = useState<Record<number, StepItem>>({});
  const [loadingSeq, setLoadingSeq] = useState<number | null>(null);
  const [itemError, setItemError] = useState<string | null>(null);
  const [renderModeOverrides, setRenderModeOverrides] = useState<Record<string, 'md' | 'raw'>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const showColdLoading = useDelayedFlag(loading, 120);

  // Reset local caches when conversation changes
  useEffect(() => {
    setStepCache({});
    setExpandedItemId(null);
    setItemError(null);
    setOpenRules(new Set());
    setOpenMcps(new Set());
    setSearch('');
    setFlatLimit(INITIAL_FLAT_LIMIT);
    setRenderModeOverrides({});
  }, [conversationId]);

  // Sync incoming focusRequest from ContextGauge breakdown click-through / "Browse context →"
  useEffect(() => {
    if (!focusRequest) return;
    if (focusRequest.category !== null) {
      setSelectedCategory(focusRequest.category);
      setViewMode('category');
      setOpenCategories(new Set([focusRequest.category]));
    } else {
      setSelectedCategory(null);
      setViewMode('category');
      setOpenCategories(new Set());
    }
  }, [focusRequest?.seq, focusRequest?.category]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const catMetaMap = useMemo(() => {
    const m = new Map<ContextCompositionCategoryKey, { label: string; color: string; estimatedTokens: number; pct: number }>();
    for (const c of data?.categories ?? []) {
      m.set(c.key, { label: c.label, color: c.color, estimatedTokens: c.estimatedTokens, pct: c.pct });
    }
    return m;
  }, [data]);

  const allItems = data?.items ?? [];
  const rules = data?.rules ?? [];
  const activeMcpServers = data?.activeMcpServers ?? [];

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allItems.filter((it) => {
      if (selectedCategory && selectedCategory !== 'system_overhead' && it.category !== selectedCategory) {
        return false;
      }
      if (!q) return true;
      const hay = `${it.title} ${it.subtitle ?? ''} ${it.preview} #${it.stepIndex}`.toLowerCase();
      return hay.includes(q);
    });
  }, [allItems, selectedCategory, search]);

  const maxItemTokens = useMemo(
    () => Math.max(1, ...filteredItems.map((it) => it.estimatedTokens)),
    [filteredItems],
  );

  const itemsByCategory = useMemo(() => {
    const map = new Map<ContextCompositionCategoryKey, ContextBrowserItem[]>();
    for (const it of filteredItems) {
      const list = map.get(it.category);
      if (list) list.push(it);
      else map.set(it.category, [it]);
    }
    return map;
  }, [filteredItems]);

  const largestItems = useMemo(
    () => [...filteredItems].sort((a, b) => b.estimatedTokens - a.estimatedTokens),
    [filteredItems],
  );

  const sequenceItems = useMemo(
    () => (sequenceOrder === 'desc' ? [...filteredItems].reverse() : filteredItems),
    [filteredItems, sequenceOrder],
  );

  const handleCategoryClick = (key: ContextCompositionCategoryKey) => {
    if (selectedCategory === key) {
      setSelectedCategory(null);
      onClearFocusedCategory();
      return;
    }
    setSelectedCategory(key);
    if (viewMode === 'category') {
      setOpenCategories(new Set([key]));
    }
  };

  const clearCategoryFilter = () => {
    setSelectedCategory(null);
    onClearFocusedCategory();
  };

  const toggleCategoryOpen = (key: ContextCompositionCategoryKey) => {
    setOpenCategories((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleExpandItem = async (item: ContextBrowserItem) => {
    if (expandedItemId === item.id) {
      setExpandedItemId(null);
      setItemError(null);
      return;
    }
    setExpandedItemId(item.id);
    setItemError(null);
    if (stepCache[item.seq]) return;
    setLoadingSeq(item.seq);
    try {
      const res = await apiFetch<StepsResponse>(
        `/api/conversations/${conversationId}/steps?stepIndex=${item.stepIndex}&seq=${item.seq}&full=true`,
      );
      if (res.steps[0]) {
        setStepCache((prev) => ({ ...prev, [item.seq]: res.steps[0]! }));
      } else {
        setItemError('Full content unavailable for this step.');
      }
    } catch (err) {
      setItemError((err as Error).message || 'Failed to load full content.');
    } finally {
      setLoadingSeq((cur) => (cur === item.seq ? null : cur));
    }
  };

  const getItemBodyText = (item: ContextBrowserItem, step: StepItem): string => {
    if (item.category === 'thinking') return step.thinking || '';
    if (item.category === 'tool_calls') return JSON.stringify(step.toolCalls, null, 2);
    return step.content || step.error || '';
  };

  const handleCopy = async (itemId: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopiedId(itemId);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500);
  };

  const renderItemRow = (item: ContextBrowserItem, barDenom: number, showCategoryBadge: boolean) => {
    const meta = catMetaMap.get(item.category);
    const color = meta?.color ?? 'var(--agy-primary)';
    const isExpanded = expandedItemId === item.id;
    const step = stepCache[item.seq];
    const usedDenom = Math.max(data?.actualContextTokens ?? 0, data?.estimatedTranscriptTokens ?? 0, 1);
    const pctUsed = (item.estimatedTokens / usedDenom) * 100;
    const barPct = Math.max(2, Math.min(100, (item.estimatedTokens / Math.max(1, barDenom)) * 100));
    const defaultMd = isDefaultMarkdownContextCategory(item.category);
    const effectiveMode: 'md' | 'raw' = renderModeOverrides[item.id] ?? (defaultMd ? 'md' : 'raw');
    const isRenderedMd = effectiveMode === 'md';
    const bodyText = step ? getItemBodyText(item, step) : '';

    return (
      <div
        key={item.id}
        className="border rounded-lg overflow-hidden"
        style={{
          background: 'var(--agy-bg)',
          borderColor: isExpanded ? color : 'var(--agy-border)',
          borderLeftWidth: '3px',
          borderLeftColor: color,
        }}
      >
        <button
          type="button"
          onClick={() => void toggleExpandItem(item)}
          aria-expanded={isExpanded}
          className="w-full text-left px-3 py-2 flex flex-col gap-1 cursor-pointer hover:opacity-95 transition-opacity"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <span className="text-[10.5px] font-mono px-1.5 py-0.2 rounded shrink-0" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}>
                #{item.stepIndex}
              </span>
              {showCategoryBadge && meta && (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full text-[10px] font-medium shrink-0"
                  style={{ background: `color-mix(in srgb, ${color} 18%, transparent)`, color }}
                >
                  {meta.label}
                </span>
              )}
              <span className="text-[12.5px] font-medium truncate" style={{ color: 'var(--agy-fg)' }}>
                {item.title}
              </span>
              {item.subtitle && (
                <span className="text-[11px] font-mono truncate hidden sm:inline" style={{ color: 'var(--agy-fg-faint)' }}>
                  {item.subtitle}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0 tabular-nums text-[11px]">
              <div className="hidden sm:block w-16 h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--agy-elevated)' }}>
                <div className="h-full rounded-full" style={{ width: `${barPct}%`, background: color }} />
              </div>
              <span className="font-medium" style={{ color: 'var(--agy-fg)' }}>~{formatTokens(item.estimatedTokens)}</span>
              <span className="w-10 text-right" style={{ color: 'var(--agy-fg-faint)' }}>{pctUsed.toFixed(1)}%</span>
              {isExpanded ? <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--agy-fg-faint)' }} /> : <ChevronRight className="w-3.5 h-3.5" style={{ color: 'var(--agy-fg-faint)' }} />}
            </div>
          </div>
          {item.preview && (
            <div className="text-[11.5px] truncate font-mono" style={{ color: 'var(--agy-fg-muted)' }}>
              {item.preview}
            </div>
          )}
        </button>

        {isExpanded && (
          <div className="border-t px-3 py-2.5 space-y-2" style={{ borderColor: 'var(--agy-border)', background: 'var(--agy-card)' }}>
            <div className="flex items-center justify-between gap-2 flex-wrap text-[11px]">
              <div className="flex items-center gap-2">
                {step && bodyText.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setRenderModeOverrides((prev) => ({
                        ...prev,
                        [item.id]: isRenderedMd ? 'raw' : 'md',
                      }))
                    }
                    className="px-2 py-0.5 rounded border cursor-pointer"
                    style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
                    title={isRenderedMd ? 'Switch to raw text' : 'Render as Markdown'}
                  >
                    {isRenderedMd ? 'Raw' : 'Rendered'}
                  </button>
                )}
                {step && (
                  <button
                    type="button"
                    onClick={() => void handleCopy(item.id, bodyText)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border cursor-pointer"
                    style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
                  >
                    {copiedId === item.id ? <Check className="w-3 h-3" style={{ color: 'var(--agy-success)' }} /> : <Copy className="w-3 h-3" />}
                    <span>{copiedId === item.id ? 'Copied' : 'Copy'}</span>
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => onJumpToStep(item.stepIndex, item.seq)}
                className="font-medium hover:underline cursor-pointer"
                style={{ color: 'var(--agy-primary)' }}
              >
                Jump to Timeline #{item.stepIndex} →
              </button>
            </div>

            {loadingSeq === item.seq && !step && (
              <div className="py-3 text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>
                Loading full content…
              </div>
            )}
            {itemError && !step && (
              <div className="py-2 text-[12px]" style={{ color: 'var(--agy-error)' }}>
                {itemError}
              </div>
            )}
            {step && (
              isRenderedMd && bodyText.length > 0 ? (
                <div className="max-h-96 min-w-0 max-w-full overflow-y-auto p-3 rounded-lg border text-[12.5px]" style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}>
                  <MarkdownView content={prepareMarkdownContent(bodyText, item.category)} />
                </div>
              ) : (
                <pre
                  className="max-h-96 min-w-0 max-w-full overflow-auto overflow-x-auto p-3 rounded-lg border text-[11.5px] leading-relaxed font-mono whitespace-pre-wrap [overflow-wrap:anywhere]"
                  style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
                >
                  {bodyText || '(empty)'}
                </pre>
              )
            )}
          </div>
        )}
      </div>
    );
  };

  if (loading && !data) {
    return (
      <div className="space-y-3 min-h-[360px]" aria-label="Loading context browser">
        {showColdLoading && (
          <>
            <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
            <div className="h-12 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
            <div className="h-44 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
          </>
        )}
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="p-6 rounded-xl border text-[13px] min-h-[160px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-error)' }}>
        Failed to load context breakdown: {error}
      </div>
    );
  }

  if (!data) return null;

  const overheadMeta = catMetaMap.get('system_overhead');
  const rulesTokensTotal = rules.reduce((sum, r) => sum + r.estimatedTokens, 0);
  const unloggedOverheadTokens = Math.max(0, (overheadMeta?.estimatedTokens ?? 0) - rulesTokensTotal);
  const visibleCategoryKeys = FIXED_CATEGORY_ORDER.filter((key) => {
    if (selectedCategory && key !== selectedCategory) return false;
    if (key === 'system_overhead') {
      return Boolean(overheadMeta || rules.length > 0 || activeMcpServers.length > 0);
    }
    return (itemsByCategory.get(key)?.length ?? 0) > 0;
  });

  return (
    <div className={`space-y-3.5 relative min-h-[360px] ${showColdLoading ? 'is-revalidating' : ''}`}>
      {showColdLoading && (
        <div className="cold-loading-bar-overlay" role="status" aria-label="Updating context browser">
          <div className="cold-loading-bar" />
        </div>
      )}
      {/* Top Interactive Context Composition Bar Card */}
      <div className="p-4 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
        <ContextCompositionBar
          data={data}
          contextLimit={contextLimit}
          softCompactionLimit={softCompactionLimit}
          activeCategory={selectedCategory}
          onSelectCategory={handleCategoryClick}
        />
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <div
            role="group"
            aria-label="Context view mode"
            className="inline-flex p-0.5 rounded-lg border text-[11.5px]"
            style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
          >
            {([
              ['category', 'By Category'],
              ['largest', 'Largest First'],
              ['sequence', 'Sequence'],
            ] as const).map(([key, label]) => {
              const active = viewMode === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setViewMode(key);
                    setFlatLimit(INITIAL_FLAT_LIMIT);
                  }}
                  className="px-2.5 py-1 rounded-md font-medium cursor-pointer"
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

          {selectedCategory && (
            <button
              type="button"
              onClick={clearCategoryFilter}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-full border text-[11px] font-medium cursor-pointer"
              style={{
                background: 'var(--agy-primary-soft)',
                borderColor: 'var(--agy-primary)',
                color: 'var(--agy-primary)',
              }}
            >
              <span>Category: {catMetaMap.get(selectedCategory)?.label ?? selectedCategory}</span>
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: 'var(--agy-fg-faint)' }} />
            <input
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setFlatLimit(INITIAL_FLAT_LIMIT);
              }}
              placeholder="Search title, tool, path, or preview…"
              aria-label="Search context items"
              className="pl-8 pr-2.5 py-1 rounded-lg border text-[12px] w-56 max-w-full"
              style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
            />
          </div>

          {viewMode === 'category' && (
            <button
              type="button"
              onClick={() => {
                const allOpen = visibleCategoryKeys.length > 0 && visibleCategoryKeys.every((k) => openCategories.has(k));
                setOpenCategories(allOpen ? new Set() : new Set(visibleCategoryKeys));
              }}
              className="px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer"
              style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
            >
              {visibleCategoryKeys.length > 0 && visibleCategoryKeys.every((k) => openCategories.has(k))
                ? 'Collapse all'
                : 'Expand all'}
            </button>
          )}

          {viewMode === 'sequence' && (
            <button
              type="button"
              onClick={() => setSequenceOrder((o) => (o === 'desc' ? 'asc' : 'desc'))}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11.5px] font-medium cursor-pointer"
              style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
            >
              <ArrowDownUp className="w-3 h-3" />
              <span>{sequenceOrder === 'desc' ? 'Newest first' : 'Oldest first'}</span>
            </button>
          )}
        </div>
      </div>

      {/* View: By Category (Fixed KV-prefix order) */}
      {viewMode === 'category' && (
        <div className="space-y-2.5">
          {visibleCategoryKeys.length === 0 && (
            <div className="p-8 rounded-xl border text-center text-[13px]" style={{ background: 'var(--agy-card)', color: 'var(--agy-fg-faint)' }}>
              No context items match the current filter.
            </div>
          )}

          {visibleCategoryKeys.map((key) => {
            const isOpen = openCategories.has(key);
            const meta = catMetaMap.get(key);
            const color = meta?.color ?? '#64748b';
            const label = meta?.label ?? key;
            const estTok = meta?.estimatedTokens ?? 0;
            const winPct = contextLimit > 0 ? (estTok / contextLimit) * 100 : (meta?.pct ?? 0);

            if (key === 'system_overhead') {
              return (
                <section key={key} className="rounded-xl border overflow-hidden" style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleCategoryOpen(key)}
                    className="w-full px-4 py-2.5 flex items-center justify-between gap-2 text-left cursor-pointer hover:opacity-95"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {isOpen ? <ChevronDown className="w-4 h-4 shrink-0" style={{ color: 'var(--agy-fg-muted)' }} /> : <ChevronRight className="w-4 h-4 shrink-0" style={{ color: 'var(--agy-fg-muted)' }} />}
                      <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />
                      <span className="text-[13px] font-semibold truncate">{label}</span>
                      <span className="text-[11px]" style={{ color: 'var(--agy-fg-faint)' }}>
                        {rules.length} rule{rules.length === 1 ? '' : 's'} · {activeMcpServers.length} MCP
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-[11.5px] tabular-nums shrink-0">
                      <span className="font-semibold">~{formatTokens(estTok)}</span>
                      <span style={{ color: 'var(--agy-fg-faint)' }}>{winPct.toFixed(1)}% window</span>
                    </div>
                  </button>

                  {isOpen && (
                    <div className="border-t p-3 space-y-3" style={{ borderColor: 'var(--agy-border)' }}>
                      {/* Local Rules */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] uppercase tracking-wider font-medium" style={{ color: 'var(--agy-fg-faint)' }}>
                          <span>Local Rules ({rules.length})</span>
                          {rules.length > 0 && <span className="tabular-nums normal-case">~{formatTokens(rulesTokensTotal)} est.</span>}
                        </div>
                        {rules.length === 0 ? (
                          <div className="text-[12px] px-2 py-1" style={{ color: 'var(--agy-fg-faint)' }}>
                            No global or workspace rule files found.
                          </div>
                        ) : (
                          rules.map((r) => {
                            const ruleKey = `${r.scope}:${r.relPath}`;
                            const rOpen = openRules.has(ruleKey);
                            return (
                              <div key={ruleKey} className="rounded-lg border overflow-hidden" style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}>
                                <button
                                  type="button"
                                  aria-expanded={rOpen}
                                  onClick={() =>
                                    setOpenRules((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(ruleKey)) next.delete(ruleKey);
                                      else next.add(ruleKey);
                                      return next;
                                    })
                                  }
                                  className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left cursor-pointer"
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    {rOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
                                    <span
                                      className="px-1.5 py-0.2 rounded text-[10px] font-medium uppercase shrink-0"
                                      style={{
                                        background: r.scope === 'global' ? 'var(--agy-primary-soft)' : 'var(--agy-success-soft)',
                                        color: r.scope === 'global' ? 'var(--agy-primary)' : 'var(--agy-success)',
                                      }}
                                    >
                                      {r.scope}
                                    </span>
                                    <span className="font-mono text-[12px] font-medium truncate">{r.name}</span>
                                    <span className="text-[11px] font-mono truncate hidden sm:inline" style={{ color: 'var(--agy-fg-faint)' }}>
                                      {r.relPath}
                                    </span>
                                  </div>
                                  <span className="text-[11px] tabular-nums shrink-0 font-medium">~{formatTokens(r.estimatedTokens)}</span>
                                </button>
                                {rOpen && (
                                  <div className="border-t p-3 max-h-96 overflow-y-auto text-[12.5px]" style={{ borderColor: 'var(--agy-border)', background: 'var(--agy-card)' }}>
                                    <MarkdownView content={r.content} />
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Active MCP Servers */}
                      <div className="space-y-1.5">
                        <div className="text-[11px] uppercase tracking-wider font-medium" style={{ color: 'var(--agy-fg-faint)' }}>
                          Active MCP Servers ({activeMcpServers.length})
                        </div>
                        {activeMcpServers.length === 0 ? (
                          <div className="text-[12px] px-2 py-1" style={{ color: 'var(--agy-fg-faint)' }}>
                            No active MCP servers detected.
                          </div>
                        ) : (
                          activeMcpServers.map((s) => {
                            const sOpen = openMcps.has(s.name);
                            return (
                              <div key={s.name} className="rounded-lg border overflow-hidden" style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}>
                                <button
                                  type="button"
                                  aria-expanded={sOpen}
                                  onClick={() =>
                                    setOpenMcps((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(s.name)) next.delete(s.name);
                                      else next.add(s.name);
                                      return next;
                                    })
                                  }
                                  className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left cursor-pointer"
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    {sOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
                                    <Server className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--agy-fg-muted)' }} />
                                    <span className="font-mono text-[12px] font-medium truncate">{s.name}</span>
                                    <span className="text-[10.5px]" style={{ color: 'var(--agy-fg-faint)' }}>({s.scope})</span>
                                  </div>
                                  <span className="text-[11px] tabular-nums shrink-0" style={{ color: 'var(--agy-fg-muted)' }}>
                                    {s.toolCount} tool{s.toolCount === 1 ? '' : 's'}
                                  </span>
                                </button>
                                {sOpen && s.tools.length > 0 && (
                                  <div className="border-t px-3 py-2 flex flex-wrap gap-1.5" style={{ borderColor: 'var(--agy-border)', background: 'var(--agy-card)' }}>
                                    {s.tools.map((t) => (
                                      <span
                                        key={t}
                                        className="px-2 py-0.5 rounded font-mono text-[11px] border"
                                        style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
                                      >
                                        {t}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Unlogged Built-in Overhead */}
                      <div className="rounded-lg border border-dashed px-3 py-2.5 space-y-0.5" style={{ borderColor: 'var(--agy-border-strong)', background: 'var(--agy-bg)' }}>
                        <div className="flex items-center justify-between gap-2 text-[12px]">
                          <span className="font-medium" style={{ color: 'var(--agy-fg-2)' }}>Unlogged Built-in Overhead</span>
                          <span className="tabular-nums font-semibold">~{formatTokens(unloggedOverheadTokens)}</span>
                        </div>
                        <p className="text-[11.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                          Built-in system prompt, core tool JSON schemas, media tokens, &amp; tokenizer/framing delta (not logged locally by agy).
                        </p>
                      </div>
                    </div>
                  )}
                </section>
              );
            }

            const catItems = itemsByCategory.get(key) ?? [];
            const sortMode = catSort[key] ?? 'order';
            const orderedCatItems =
              sortMode === 'size'
                ? [...catItems].sort((a, b) => b.estimatedTokens - a.estimatedTokens)
                : catItems;
            const catMax = Math.max(1, ...catItems.map((it) => it.estimatedTokens));

            return (
              <section key={key} className="rounded-xl border overflow-hidden" style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}>
                <div className="px-4 py-2.5 flex items-center justify-between gap-2 flex-wrap">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleCategoryOpen(key)}
                    className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer hover:opacity-95"
                  >
                    {isOpen ? <ChevronDown className="w-4 h-4 shrink-0" style={{ color: 'var(--agy-fg-muted)' }} /> : <ChevronRight className="w-4 h-4 shrink-0" style={{ color: 'var(--agy-fg-muted)' }} />}
                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />
                    <span className="text-[13px] font-semibold truncate">{label}</span>
                    <span className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                      {catItems.length} item{catItems.length === 1 ? '' : 's'}
                    </span>
                  </button>
                  <div className="flex items-center gap-2.5 shrink-0">
                    {isOpen && catItems.length > 1 && (
                      <div
                        role="group"
                        aria-label={`Sort ${label}`}
                        className="inline-flex p-0.5 rounded-md border text-[10.5px]"
                        style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                      >
                        {([['order', 'Order'], ['size', 'Size ↓']] as const).map(([sKey, sLbl]) => (
                          <button
                            key={sKey}
                            type="button"
                            aria-pressed={sortMode === sKey}
                            onClick={() => setCatSort((prev) => ({ ...prev, [key]: sKey }))}
                            className="px-1.5 py-0.5 rounded cursor-pointer font-medium"
                            style={{
                              background: sortMode === sKey ? 'var(--agy-primary-soft)' : 'transparent',
                              color: sortMode === sKey ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                            }}
                          >
                            {sLbl}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="flex items-center gap-2 text-[11.5px] tabular-nums">
                      <span className="font-semibold">~{formatTokens(estTok)}</span>
                      <span style={{ color: 'var(--agy-fg-faint)' }}>{winPct.toFixed(1)}% window</span>
                    </div>
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t p-2.5 space-y-1.5" style={{ borderColor: 'var(--agy-border)' }}>
                    {orderedCatItems.map((it) => renderItemRow(it, catMax, false))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* View: Largest First */}
      {viewMode === 'largest' && (
        <div className="p-3 rounded-xl border space-y-1.5" style={{ background: 'var(--agy-card)' }}>
          {largestItems.length === 0 ? (
            <div className="p-6 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
              No context items match the current filter.
            </div>
          ) : (
            <>
              {largestItems.slice(0, flatLimit).map((it) => renderItemRow(it, maxItemTokens, true))}
              {largestItems.length > flatLimit && (
                <button
                  type="button"
                  onClick={() => setFlatLimit(largestItems.length)}
                  className="w-full py-2 rounded-lg border text-[12px] font-medium cursor-pointer"
                  style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-muted)' }}
                >
                  Show all {largestItems.length} items
                </button>
              )}
            </>
          )}
        </div>
      )}

      {/* View: Sequence */}
      {viewMode === 'sequence' && (
        <div className="p-3 rounded-xl border space-y-1.5" style={{ background: 'var(--agy-card)' }}>
          {sequenceItems.length === 0 ? (
            <div className="p-6 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
              No context items match the current filter.
            </div>
          ) : (
            <>
              {sequenceItems.slice(0, flatLimit).map((it) => renderItemRow(it, maxItemTokens, true))}
              {sequenceItems.length > flatLimit && (
                <button
                  type="button"
                  onClick={() => setFlatLimit((n) => n + INITIAL_FLAT_LIMIT)}
                  className="w-full py-2 rounded-lg border text-[12px] font-medium cursor-pointer"
                  style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-muted)' }}
                >
                  Show more ({sequenceItems.length - flatLimit} remaining)
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
