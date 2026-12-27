import {
  type ParsedQuotaBucket,
  type QuotaAttributionResponse,
  type QuotaPool,
  type UsageSnapshotResponse,
  parseAgyUsageOutput,
} from '@agy-dashboard/shared';
import { ChevronDown, ChevronUp, RefreshCw, X } from 'lucide-react';
import { type ClipboardEvent, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiFetchSWR, apiMutate, getCached, invalidateCachePrefix } from '../lib/api';
import { formatDurationMs, formatShortDateTime, formatUsd } from '../lib/format';
import { useModelCatalog } from '../lib/modelCatalog';
import { ModelBadge } from './ModelBadge';

const STORAGE_KEY = 'agy-quota-calc-v2';
const POOL_BARS_STORAGE_KEY = 'agy-quota-calc-show-pool-bars';
const SESSION_PALETTE = ['#3b82f6', '#10b981', '#f59e0b', '#a855f7', '#ec4899', '#06b6d4'] as const;
const DEFAULT_VISIBLE_SESSIONS = 6;

function readInitialShowPoolBars(): boolean {
  try {
    const raw = localStorage.getItem(POOL_BARS_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    // ignore
  }
  return false;
}

interface CalcInputState {
  pool: QuotaPool;
  windowHours: number;
  remainingPct: number;
  resetAtIso: string; // Always canonical UTC ISO 8601
}

interface PersistedState extends CalcInputState {
  parsedBuckets: ParsedQuotaBucket[];
}

function defaultResetIso(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

function toLocalDateTimeInput(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalDateTimeInput(val: string): string | null {
  if (!val) return null;
  const d = new Date(val);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function pickInitialBucket(buckets: ParsedQuotaBucket[]): ParsedQuotaBucket | null {
  if (buckets.length === 0) return null;
  // Prefer the first Gemini bucket with actual usage (< 100%), else any bucket < 100%, else first bucket
  return (
    buckets.find((b) => b.pool === 'gemini' && b.remainingPct < 100 && b.windowHours === 5) ??
    buckets.find((b) => b.pool === 'gemini' && b.remainingPct < 100) ??
    buckets.find((b) => b.remainingPct < 100) ??
    buckets[0]!
  );
}

function loadSavedState(): PersistedState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      const resetAtIso =
        typeof parsed.resetAtIso === 'string' && Number.isFinite(Date.parse(parsed.resetAtIso))
          ? parsed.resetAtIso
          : defaultResetIso(typeof parsed.windowHours === 'number' ? parsed.windowHours : 5);
      return {
        pool: parsed.pool === '3p' ? '3p' : 'gemini',
        windowHours: typeof parsed.windowHours === 'number' && parsed.windowHours > 0 ? parsed.windowHours : 5,
        remainingPct: typeof parsed.remainingPct === 'number' ? Math.max(0, Math.min(100, parsed.remainingPct)) : 50,
        resetAtIso,
        parsedBuckets: Array.isArray(parsed.parsedBuckets) ? parsed.parsedBuckets : [],
      };
    }
  } catch {
    // ignore
  }
  return {
    pool: 'gemini',
    windowHours: 5,
    remainingPct: 50,
    resetAtIso: defaultResetIso(5),
    parsedBuckets: [],
  };
}

export function QuotaCalculatorTab() {
  const { version: catalogVersion } = useModelCatalog();
  const [initial] = useState<PersistedState>(loadSavedState);
  const [form, setForm] = useState<CalcInputState>({
    pool: initial.pool,
    windowHours: initial.windowHours,
    remainingPct: initial.remainingPct,
    resetAtIso: initial.resetAtIso,
  });
  const [remainingPctDraft, setRemainingPctDraft] = useState<string>(String(initial.remainingPct));
  const [parsedBuckets, setParsedBuckets] = useState<ParsedQuotaBucket[]>(initial.parsedBuckets);
  const [pasteBox, setPasteBox] = useState('');
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [result, setResult] = useState<QuotaAttributionResponse | null>(() => {
    const params = new URLSearchParams({
      pool: initial.pool,
      windowHours: String(initial.windowHours),
      remainingPct: String(initial.remainingPct),
      resetAt: initial.resetAtIso,
    });
    return getCached<QuotaAttributionResponse>(`/api/analytics/attribution?${params.toString()}`);
  });
  const [snapMeta, setSnapMeta] = useState<UsageSnapshotResponse | null>(() =>
    getCached<UsageSnapshotResponse>('/api/usage-snapshot'),
  );
  const [syncing, setSyncing] = useState(false);
  const [hoveredModel, setHoveredModel] = useState<string | null>(null);
  const [hoveredSessionId, setHoveredSessionId] = useState<string | null>(null);
  const [showAllSessions, setShowAllSessions] = useState(false);
  const [showPoolBars, setShowPoolBars] = useState<boolean>(readInitialShowPoolBars);
  const [flashRowKey, setFlashRowKey] = useState<{ key: string; seq: number } | null>(null);

  const modelRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const sessionRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const flashTimerRef = useRef<number | null>(null);
  const flashSeqRef = useRef(0);

  useEffect(() => {
    setHoveredModel(null);
    setHoveredSessionId(null);
    setShowAllSessions(false);
    setFlashRowKey(null);
  }, [form.pool, form.windowHours]);

  useEffect(() => {
    try {
      localStorage.setItem(POOL_BARS_STORAGE_KEY, showPoolBars ? '1' : '0');
    } catch {
      // ignore
    }
  }, [showPoolBars]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, []);

  const focusListRow = (kind: 'model' | 'session', id: string) => {
    const key = `${kind}:${id}`;
    const trigger = () => {
      const el = kind === 'model' ? modelRowRefs.current.get(id) : sessionRowRefs.current.get(id);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        el.focus({ preventScroll: true });
      }
      setFlashRowKey({ key, seq: ++flashSeqRef.current });
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setFlashRowKey(null), 1450);
    };
    window.requestAnimationFrame(trigger);
  };

  useEffect(() => {
    try {
      const payload: PersistedState = { ...form, parsedBuckets };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore
    }
  }, [form, parsedBuckets]);

  useEffect(() => {
    let active = true;
    const cached = getCached<UsageSnapshotResponse>('/api/usage-snapshot');
    if (cached) setSnapMeta(cached);
    apiFetchSWR<UsageSnapshotResponse>('/api/usage-snapshot', 0)
      .then((res) => {
        if (active) setSnapMeta(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({
      pool: form.pool,
      windowHours: String(form.windowHours),
      remainingPct: String(form.remainingPct),
      resetAt: form.resetAtIso,
    });
    const path = `/api/analytics/attribution?${params.toString()}`;
    const cached = getCached<QuotaAttributionResponse>(path);
    if (cached) setResult(cached);
    apiFetchSWR<QuotaAttributionResponse>(path, catalogVersion)
      .then((res) => {
        if (active) setResult(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [form, catalogVersion]);

  const selectBucket = (b: ParsedQuotaBucket) => {
    setForm({
      pool: b.pool,
      windowHours: b.windowHours,
      remainingPct: b.remainingPct,
      resetAtIso: b.resetAt ?? defaultResetIso(b.windowHours),
    });
    setRemainingPctDraft(String(b.remainingPct));
  };

  const applyParsedText = (rawText: string, sourceLabel = 'pasted output'): boolean => {
    const buckets = parseAgyUsageOutput(rawText);
    if (buckets.length === 0) {
      setPasteNote('Could not parse remaining % or buckets. Paste full `agy usage` text or `--json` output, or enter manually below.');
      return false;
    }
    setParsedBuckets(buckets);
    const chosen = pickInitialBucket(buckets);
    if (chosen) selectBucket(chosen);
    setPasteNote(`Parsed ${buckets.length} bucket${buckets.length > 1 ? 's' : ''} from ${sourceLabel} — pick any card below to switch view.`);
    return true;
  };

  const handlePasteEvent = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (pasted && (pasted.includes('%') || pasted.trim().startsWith('{'))) {
      window.setTimeout(() => {
        applyParsedText(pasted, 'clipboard');
      }, 0);
    }
  };

  const handlePoolChange = (nextPool: QuotaPool) => {
    const match = parsedBuckets.find((b) => b.pool === nextPool && b.windowHours === form.windowHours)
      ?? parsedBuckets.find((b) => b.pool === nextPool);
    if (match) {
      selectBucket(match);
    } else {
      setForm((p) => ({ ...p, pool: nextPool }));
    }
  };

  const handleWindowChange = (nextHours: number) => {
    const match = parsedBuckets.find((b) => b.pool === form.pool && b.windowHours === nextHours);
    if (match) {
      selectBucket(match);
    } else {
      setForm((p) => ({ ...p, windowHours: nextHours, resetAtIso: defaultResetIso(nextHours) }));
    }
  };

  const clearSnapshot = () => {
    setParsedBuckets([]);
    setPasteBox('');
    setPasteNote(null);
  };

  const loadSnapshot = () => {
    if (!snapMeta?.raw) return;
    const text = JSON.stringify(snapMeta.raw, null, 2);
    setPasteBox(text);
    applyParsedText(text, 'server snapshot');
  };

  const syncCli = async () => {
    setSyncing(true);
    setPasteNote(null);
    try {
      const res = await apiMutate<{ raw: unknown }>('/api/usage-snapshot/sync', 'POST');
      invalidateCachePrefix('/api/usage-snapshot');
      const text = JSON.stringify(res.raw, null, 2);
      setPasteBox(text);
      applyParsedText(text, 'agy usage --json');
    } catch (err) {
      setPasteNote(`Sync failed: ${(err as Error).message}`);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[14px] font-semibold">5h &amp; Weekly Quota Attribution Calculator</h2>
            <p className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>
              100% read-only safe: paste your full <code>agy usage</code> or <code>agy usage --json</code> output once, then click any bucket card to inspect 5h or Weekly (7d).
            </p>
          </div>
          <span
            className="px-2 py-0.5 rounded-full text-[11px] font-medium border"
            style={{ background: 'var(--agy-warning-soft)', borderColor: 'var(--agy-warning)', color: 'var(--agy-warning)' }}
          >
            Estimated Attribution
          </span>
        </div>

        {/* Paste box */}
        <div className="space-y-2">
          <textarea
            value={pasteBox}
            onChange={(e) => setPasteBox(e.target.value)}
            onPaste={handlePasteEvent}
            rows={3}
            placeholder="Paste full output of `agy usage`, `agy usage --json`, or Settings quota text…"
            className="w-full p-2.5 rounded-lg border font-mono text-[11.5px] resize-y"
            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
          />
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => applyParsedText(pasteBox)}
              className="px-3 py-1.5 rounded-lg text-[12px] font-medium cursor-pointer"
              style={{ background: 'var(--agy-primary)', color: 'var(--agy-primary-fg)' }}
            >
              Parse pasted usage
            </button>
            {parsedBuckets.length > 0 && (
              <button
                type="button"
                onClick={clearSnapshot}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[12px] border cursor-pointer"
                style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-muted)' }}
              >
                <X className="w-3.5 h-3.5" />
                Clear
              </button>
            )}
            {snapMeta?.raw !== null && snapMeta?.raw !== undefined && (
              <button
                type="button"
                onClick={loadSnapshot}
                className="px-3 py-1.5 rounded-lg text-[12px] border cursor-pointer"
                style={{ background: 'var(--agy-elevated)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
              >
                Load server snapshot
              </button>
            )}
            {snapMeta?.cliSyncEnabled && (
              <button
                type="button"
                onClick={syncCli}
                disabled={syncing}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] border cursor-pointer"
                style={{ background: 'var(--agy-elevated)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
                Sync via agy usage
              </button>
            )}
            {pasteNote && <span className="text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>{pasteNote}</span>}
          </div>
        </div>

        {/* Interactive Parsed Bucket Picker Cards */}
        {parsedBuckets.length > 0 && (
          <div className="pt-2 border-t space-y-2" style={{ borderColor: 'var(--agy-border)' }}>
            <div className="text-[11.5px] font-medium" style={{ color: 'var(--agy-fg-muted)' }}>
              Choose a quota bucket to view ({parsedBuckets.length} parsed):
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {parsedBuckets.map((b) => {
                const active = form.pool === b.pool && form.windowHours === b.windowHours;
                const resetMs = b.resetAt ? Date.parse(b.resetAt) - Date.now() : null;
                const barColor =
                  b.remainingPct >= 50
                    ? 'var(--agy-success)'
                    : b.remainingPct >= 20
                      ? 'var(--agy-warning)'
                      : 'var(--agy-error)';
                return (
                  <button
                    key={b.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectBucket(b)}
                    className="text-left p-3 rounded-lg border space-y-1.5 cursor-pointer transition-colors"
                    style={{
                      background: active ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
                      borderColor: active ? 'var(--agy-primary)' : 'var(--agy-border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <span className="font-semibold truncate" style={{ color: active ? 'var(--agy-primary)' : 'var(--agy-fg)' }}>
                        {b.pool === 'gemini' ? 'Gemini' : 'Claude / 3P'}
                      </span>
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                        style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-2)' }}
                      >
                        {b.windowLabel}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[18px] font-semibold tabular-nums" style={{ color: barColor }}>
                        {b.remainingPct.toFixed(b.remainingPct % 1 === 0 ? 0 : 1)}%
                      </span>
                      <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                        {(100 - b.remainingPct).toFixed(b.remainingPct % 1 === 0 ? 0 : 1)}% used
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--agy-elevated)' }}>
                      <div className="h-full rounded-full" style={{ width: `${b.remainingPct}%`, background: barColor }} />
                    </div>
                    <div className="text-[10.5px] truncate tabular-nums" style={{ color: 'var(--agy-fg-faint)' }} title={b.resetAt ? formatShortDateTime(b.resetAt) : undefined}>
                      {b.resetAt
                        ? resetMs !== null && resetMs > 0
                          ? `Resets in ${formatDurationMs(resetMs)} (${formatShortDateTime(b.resetAt)})`
                          : `Reset ${formatShortDateTime(b.resetAt)}`
                        : 'Full · no active timer'}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Manual Inputs (synced with parsedBuckets & using local timezone cleanly) */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t" style={{ borderColor: 'var(--agy-border)' }}>
          <label className="block space-y-1 text-[12px]">
            <span style={{ color: 'var(--agy-fg-muted)' }}>Quota Pool</span>
            <select
              value={form.pool}
              onChange={(e) => handlePoolChange(e.target.value === '3p' ? '3p' : 'gemini')}
              className="w-full px-2.5 py-1.5 rounded-lg border text-[12.5px]"
              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
            >
              <option value="gemini">Gemini pool</option>
              <option value="3p">Claude / 3P pool</option>
            </select>
          </label>
          <label className="block space-y-1 text-[12px]">
            <span style={{ color: 'var(--agy-fg-muted)' }}>Window</span>
            <select
              value={form.windowHours}
              onChange={(e) => handleWindowChange(Number(e.target.value))}
              className="w-full px-2.5 py-1.5 rounded-lg border text-[12.5px]"
              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
            >
              <option value={5}>5-hour rolling</option>
              <option value={168}>Weekly (7d / 168h)</option>
            </select>
          </label>
          <label className="block space-y-1 text-[12px]">
            <span style={{ color: 'var(--agy-fg-muted)' }}>Remaining %</span>
            <input
              type="number"
              min={0}
              max={100}
              step={0.1}
              value={remainingPctDraft}
              onChange={(e) => {
                const raw = e.target.value;
                setRemainingPctDraft(raw);
                const parsed = Number.parseFloat(raw);
                if (Number.isFinite(parsed)) {
                  setForm((p) => ({ ...p, remainingPct: Math.max(0, Math.min(100, parsed)) }));
                }
              }}
              onBlur={() => setRemainingPctDraft(String(form.remainingPct))}
              className="w-full px-2.5 py-1.5 rounded-lg border text-[12.5px] tabular-nums"
              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
            />
          </label>
          <label className="block space-y-1 text-[12px]">
            <span style={{ color: 'var(--agy-fg-muted)' }}>Reset Time (Local)</span>
            <input
              type="datetime-local"
              value={toLocalDateTimeInput(form.resetAtIso)}
              onChange={(e) => {
                const iso = fromLocalDateTimeInput(e.target.value);
                if (iso) setForm((p) => ({ ...p, resetAtIso: iso }));
              }}
              className="w-full px-2.5 py-1.5 rounded-lg border text-[12.5px] tabular-nums"
              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
            />
          </label>
        </div>
      </div>

      {/* Results */}
      {result && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Used %</div>
              <div className="text-[22px] font-semibold tabular-nums mt-0.5">{result.usedPct.toFixed(1)}%</div>
            </div>
            <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Observed Local USD</div>
              <div className="text-[22px] font-semibold tabular-nums mt-0.5">{formatUsd(result.localUsd)}</div>
            </div>
            <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Implied 100% Pool ($)</div>
              <div className="text-[22px] font-semibold tabular-nums mt-0.5" style={{ color: 'var(--agy-primary)' }}>
                {result.impliedPoolUsd ? formatUsd(result.impliedPoolUsd) : '—'}
              </div>
              <div className="text-[10.5px] mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                Sanity check vs off-machine spend
              </div>
            </div>
            <div className="p-3.5 rounded-xl border" style={{ background: 'var(--agy-card)' }}>
              <div className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>Attributed Pool</div>
              <div className="text-[22px] font-semibold uppercase mt-0.5">
                {result.pool} · {result.windowHours >= 168 ? '7d' : `${result.windowHours}h`}
              </div>
              <div className="text-[10.5px] mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                From {formatShortDateTime(result.windowStart)} (60s grace)
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[13.5px] font-semibold">Share by Model</h3>
                {result.byModel.length > 0 && (
                  <div className="flex items-center gap-2">
                    <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
                      {result.byModel.length} model{result.byModel.length > 1 ? 's' : ''}
                    </span>
                    <button
                      type="button"
                      aria-expanded={showPoolBars}
                      onClick={() => setShowPoolBars((v) => !v)}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] font-medium border cursor-pointer transition-colors"
                      style={{
                        background: showPoolBars ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
                        borderColor: showPoolBars ? 'var(--agy-primary)' : 'var(--agy-border)',
                        color: showPoolBars ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                      }}
                      title={showPoolBars ? 'Hide pool usage gauge' : 'Show pool usage gauge'}
                    >
                      <span>Gauge</span>
                      {showPoolBars ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                    </button>
                  </div>
                )}
              </div>
              {result.byModel.length === 0 ? (
                <div className="py-6 text-center text-[12.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                  No local {result.pool} usage found in this window.
                </div>
              ) : (() => {
                const showPoolPct = result.usedPct > 0 && result.usedPct < 100;
                const activeModel = hoveredModel
                  ? result.byModel.find((m) => m.model === hoveredModel) ?? null
                  : null;
                const usedBarWidthPct = Math.max(0, Math.min(100, result.usedPct));
                return (
                  <div className="space-y-3">
                    {showPoolBars && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                          <span className="shrink-0">{result.usedPct.toFixed(1)}% of pool used</span>
                          <span className="truncate" style={{ color: activeModel ? 'var(--agy-fg-2)' : 'var(--agy-fg-faint)' }}>
                            {activeModel
                              ? `${activeModel.label} · ${activeModel.shareOfUsedPct.toFixed(1)}%`
                              : `${result.remainingPct.toFixed(1)}% left`}
                          </span>
                        </div>
                        <div
                          className="h-2.5 rounded-full overflow-hidden flex"
                          style={{ background: 'var(--agy-elevated)' }}
                          role="group"
                          aria-label={`Model quota share: ${result.usedPct.toFixed(1)}% of pool used, ${result.remainingPct.toFixed(1)}% remaining`}
                        >
                          {usedBarWidthPct > 0 && (
                            <div
                              className="h-full flex gap-[1.5px] shrink-0 overflow-hidden"
                              style={{ width: `${usedBarWidthPct}%` }}
                            >
                              {result.byModel.map((m) => {
                                const isDimmed = hoveredModel !== null && hoveredModel !== m.model;
                                return (
                                  <button
                                    key={m.model}
                                    type="button"
                                    onClick={() => focusListRow('model', m.model)}
                                    onMouseEnter={() => setHoveredModel(m.model)}
                                    onMouseLeave={() => setHoveredModel(null)}
                                    onFocus={() => setHoveredModel(m.model)}
                                    onBlur={() => setHoveredModel(null)}
                                    className="h-full block cursor-pointer transition-opacity duration-100"
                                    style={{
                                      width: `${m.shareOfUsedPct}%`,
                                      minWidth: m.shareOfUsedPct > 0 ? '2px' : undefined,
                                      background: m.color,
                                      opacity: isDimmed ? 0.35 : 1,
                                    }}
                                    title={`${m.label} — ${m.shareOfUsedPct.toFixed(1)}% of used${showPoolPct ? ` (${m.shareOfPoolPct.toFixed(1)}% pool)` : ''} · ${formatUsd(m.usd)} · ${m.turns.toLocaleString()}t (click to highlight)`}
                                    aria-label={`Highlight ${m.label}: ${m.shareOfUsedPct.toFixed(1)}% of used`}
                                  />
                                );
                              })}
                            </div>
                          )}
                          {result.remainingPct > 0 && (
                            <div
                              className="h-full flex-1"
                              title={`${result.remainingPct.toFixed(1)}% quota remaining`}
                            />
                          )}
                        </div>
                      </div>
                    )}

                    <div className="space-y-1.5">
                      {result.byModel.map((m) => {
                        const isHovered = hoveredModel === m.model;
                        const isFlashing = flashRowKey?.key === `model:${m.model}`;
                        return (
                          <div
                            key={m.model}
                            ref={(el) => {
                              if (el) modelRowRefs.current.set(m.model, el);
                              else modelRowRefs.current.delete(m.model);
                            }}
                            tabIndex={-1}
                            onMouseEnter={() => setHoveredModel(m.model)}
                            onMouseLeave={() => setHoveredModel(null)}
                            className={`space-y-1 px-2 py-1.5 -mx-2 rounded-lg transition-colors duration-100 text-[12px] outline-none ${isFlashing ? 'agy-jump-flash' : ''}`}
                            style={{ background: isHovered ? 'var(--agy-elevated)' : 'transparent' }}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <ModelBadge model={m.model} />
                              <span className="tabular-nums text-right">
                                <strong>{m.shareOfUsedPct.toFixed(1)}%</strong>
                                {showPoolPct && (
                                  <span style={{ color: 'var(--agy-fg-faint)' }}> ({m.shareOfPoolPct.toFixed(1)}% pool)</span>
                                )}{' '}
                                <span style={{ color: 'var(--agy-fg-muted)' }}>
                                  · {formatUsd(m.usd)} · {m.turns.toLocaleString()}t
                                </span>
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--agy-elevated)' }}>
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${Math.max(1.5, Math.min(100, m.shareOfUsedPct))}%`,
                                  background: m.color,
                                }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </section>

            <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[13.5px] font-semibold">Share by Session Tree</h3>
                {result.bySession.length > 0 && (
                  <div className="flex items-center gap-2">
                    <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--agy-fg-muted)' }}>
                      {result.bySession.length} session{result.bySession.length > 1 ? 's' : ''}
                    </span>
                    <button
                      type="button"
                      aria-expanded={showPoolBars}
                      onClick={() => setShowPoolBars((v) => !v)}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] font-medium border cursor-pointer transition-colors"
                      style={{
                        background: showPoolBars ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
                        borderColor: showPoolBars ? 'var(--agy-primary)' : 'var(--agy-border)',
                        color: showPoolBars ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                      }}
                      title={showPoolBars ? 'Hide pool usage gauge' : 'Show pool usage gauge'}
                    >
                      <span>Gauge</span>
                      {showPoolBars ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                    </button>
                  </div>
                )}
              </div>
              {result.bySession.length === 0 ? (
                <div className="py-6 text-center text-[12.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                  No sessions attributed in this window.
                </div>
              ) : (() => {
                const topSegments = result.bySession.slice(0, SESSION_PALETTE.length);
                const otherSessions = result.bySession.slice(SESSION_PALETTE.length);
                const otherShareUsed = otherSessions.reduce((acc, s) => acc + s.shareOfUsedPct, 0);
                const otherUsd = otherSessions.reduce((acc, s) => acc + s.usd, 0);
                const visibleSessions = showAllSessions
                  ? result.bySession
                  : result.bySession.slice(0, DEFAULT_VISIBLE_SESSIONS);
                const showPoolPct = result.usedPct > 0 && result.usedPct < 100;
                const usedBarWidthPct = Math.max(0, Math.min(100, result.usedPct));
                const activeSession =
                  hoveredSessionId && hoveredSessionId !== '__other__'
                    ? result.bySession.find((s) => s.conversationId === hoveredSessionId) ?? null
                    : null;

                return (
                  <div className="space-y-3">
                    {showPoolBars && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                          <span className="shrink-0">{result.usedPct.toFixed(1)}% of pool used</span>
                          <span className="truncate" style={{ color: activeSession || hoveredSessionId === '__other__' ? 'var(--agy-fg-2)' : 'var(--agy-fg-faint)' }}>
                            {activeSession
                              ? `${activeSession.title} · ${activeSession.shareOfUsedPct.toFixed(1)}%`
                              : hoveredSessionId === '__other__'
                                ? `${otherSessions.length} other · ${otherShareUsed.toFixed(1)}%`
                                : `${result.remainingPct.toFixed(1)}% left`}
                          </span>
                        </div>
                        <div
                          className="h-2.5 rounded-full overflow-hidden flex"
                          style={{ background: 'var(--agy-elevated)' }}
                          role="group"
                          aria-label={`Session tree quota share: ${result.usedPct.toFixed(1)}% of pool used, ${result.remainingPct.toFixed(1)}% remaining`}
                        >
                          {usedBarWidthPct > 0 && (
                            <div
                              className="h-full flex gap-[1.5px] shrink-0 overflow-hidden"
                              style={{ width: `${usedBarWidthPct}%` }}
                            >
                              {topSegments.map((s, idx) => {
                                const color = SESSION_PALETTE[idx]!;
                                const isDimmed = hoveredSessionId !== null && hoveredSessionId !== s.conversationId;
                                return (
                                  <button
                                    key={s.conversationId}
                                    type="button"
                                    onClick={() => focusListRow('session', s.conversationId)}
                                    onMouseEnter={() => setHoveredSessionId(s.conversationId)}
                                    onMouseLeave={() => setHoveredSessionId(null)}
                                    onFocus={() => setHoveredSessionId(s.conversationId)}
                                    onBlur={() => setHoveredSessionId(null)}
                                    className="h-full block cursor-pointer transition-opacity duration-100"
                                    style={{
                                      width: `${s.shareOfUsedPct}%`,
                                      minWidth: s.shareOfUsedPct > 0 ? '2px' : undefined,
                                      background: color,
                                      opacity: isDimmed ? 0.35 : 1,
                                    }}
                                    title={`${s.title} — ${s.shareOfUsedPct.toFixed(1)}% of used${showPoolPct ? ` (${s.shareOfPoolPct.toFixed(1)}% pool)` : ''} · ${formatUsd(s.usd)} · ${s.turns.toLocaleString()}t (click to highlight)`}
                                    aria-label={`Highlight ${s.title}: ${s.shareOfUsedPct.toFixed(1)}% of used`}
                                  />
                                );
                              })}
                              {otherSessions.length > 0 && otherShareUsed > 0 && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setShowAllSessions(true);
                                    const firstOther = otherSessions[0];
                                    if (firstOther) focusListRow('session', firstOther.conversationId);
                                  }}
                                  onMouseEnter={() => setHoveredSessionId('__other__')}
                                  onMouseLeave={() => setHoveredSessionId(null)}
                                  onFocus={() => setHoveredSessionId('__other__')}
                                  onBlur={() => setHoveredSessionId(null)}
                                  className="h-full block cursor-pointer transition-opacity duration-100"
                                  style={{
                                    width: `${otherShareUsed}%`,
                                    minWidth: '2px',
                                    background: 'var(--agy-fg-faint)',
                                    opacity: hoveredSessionId !== null && hoveredSessionId !== '__other__' ? 0.35 : 0.65,
                                  }}
                                  title={`${otherSessions.length} other session${otherSessions.length > 1 ? 's' : ''} — ${otherShareUsed.toFixed(1)}% of used · ${formatUsd(otherUsd)} (click to expand & highlight)`}
                                  aria-label={`Expand and highlight ${otherSessions.length} other sessions`}
                                />
                              )}
                            </div>
                          )}
                          {result.remainingPct > 0 && (
                            <div
                              className="h-full flex-1"
                              title={`${result.remainingPct.toFixed(1)}% quota remaining`}
                            />
                          )}
                        </div>
                      </div>
                    )}

                    <div className="space-y-2">
                      {visibleSessions.map((s, idx) => {
                        const color = idx < SESSION_PALETTE.length ? SESSION_PALETTE[idx]! : 'var(--agy-fg-faint)';
                        const isHovered =
                          hoveredSessionId === s.conversationId ||
                          (hoveredSessionId === '__other__' && idx >= SESSION_PALETTE.length);
                        const isFlashing = flashRowKey?.key === `session:${s.conversationId}`;
                        return (
                          <div
                            key={s.conversationId}
                            ref={(el) => {
                              if (el) sessionRowRefs.current.set(s.conversationId, el);
                              else sessionRowRefs.current.delete(s.conversationId);
                            }}
                            tabIndex={-1}
                            onMouseEnter={() => setHoveredSessionId(s.conversationId)}
                            onMouseLeave={() => setHoveredSessionId(null)}
                            className={`space-y-1 px-2 py-1.5 -mx-2 rounded-lg transition-colors duration-100 outline-none ${isFlashing ? 'agy-jump-flash' : ''}`}
                            style={{ background: isHovered ? 'var(--agy-elevated)' : 'transparent' }}
                          >
                            <div className="flex items-baseline justify-between gap-3 text-[12.5px] min-w-0">
                              <Link
                                to={`/sessions/${s.conversationId}`}
                                className="font-medium truncate hover:underline"
                                style={{ color: 'var(--agy-fg)' }}
                                title={s.title}
                              >
                                {s.title}
                              </Link>
                              <span className="font-semibold tabular-nums shrink-0">
                                {s.shareOfUsedPct.toFixed(1)}%
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--agy-elevated)' }}>
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${Math.max(1.5, Math.min(100, s.shareOfUsedPct))}%`,
                                  background: color,
                                  opacity: idx < SESSION_PALETTE.length ? 1 : 0.7,
                                }}
                              />
                            </div>
                            <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                              <span className="truncate">{s.projectName || '\u00A0'}</span>
                              <span className="shrink-0">
                                {showPoolPct ? `${s.shareOfPoolPct.toFixed(1)}% pool · ` : ''}
                                {formatUsd(s.usd)} · {s.turns.toLocaleString()}t
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {result.bySession.length > DEFAULT_VISIBLE_SESSIONS && (
                      <div className="pt-0.5 flex justify-end">
                        <button
                          type="button"
                          onClick={() => setShowAllSessions((v) => !v)}
                          className="text-[11.5px] font-medium hover:underline cursor-pointer"
                          style={{ color: 'var(--agy-primary)' }}
                        >
                          {showAllSessions
                            ? `Show top ${DEFAULT_VISIBLE_SESSIONS}`
                            : `Show all ${result.bySession.length} sessions`}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })()}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
