import {
  type ParsedQuotaBucket,
  type QuotaAttributionResponse,
  type QuotaPool,
  type UsageSnapshotResponse,
  parseAgyUsageOutput,
} from '@agy-dashboard/shared';
import { RefreshCw, X } from 'lucide-react';
import { type ClipboardEvent, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiFetch, apiMutate } from '../lib/api';
import { formatDurationMs, formatShortDateTime, formatUsd } from '../lib/format';
import { useModelCatalog } from '../lib/modelCatalog';
import { ModelBadge } from './ModelBadge';

const STORAGE_KEY = 'agy-quota-calc-v2';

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
  const [result, setResult] = useState<QuotaAttributionResponse | null>(null);
  const [snapMeta, setSnapMeta] = useState<UsageSnapshotResponse | null>(null);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    try {
      const payload: PersistedState = { ...form, parsedBuckets };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore
    }
  }, [form, parsedBuckets]);

  useEffect(() => {
    apiFetch<UsageSnapshotResponse>('/api/usage-snapshot')
      .then(setSnapMeta)
      .catch(() => {});
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const params = new URLSearchParams({
      pool: form.pool,
      windowHours: String(form.windowHours),
      remainingPct: String(form.remainingPct),
      resetAt: form.resetAtIso,
    });
    apiFetch<QuotaAttributionResponse>(`/api/analytics/attribution?${params.toString()}`, ctrl.signal)
      .then(setResult)
      .catch(() => {});
    return () => ctrl.abort();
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
            <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
              <h3 className="text-[13.5px] font-semibold">Share by Model</h3>
              {result.byModel.length === 0 ? (
                <div className="py-6 text-center text-[12.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                  No local {result.pool} usage found in this window.
                </div>
              ) : (
                <div className="space-y-2">
                  {result.byModel.map((m) => (
                    <div key={m.model} className="space-y-1 text-[12px]">
                      <div className="flex items-center justify-between gap-2">
                        <ModelBadge model={m.model} />
                        <span className="tabular-nums">
                          {formatUsd(m.usd)} · <strong>{m.shareOfUsedPct.toFixed(1)}%</strong> of used ({m.turns}t)
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--agy-elevated)' }}>
                        <div className="h-full rounded-full" style={{ width: `${m.shareOfUsedPct}%`, background: m.color }} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
              <h3 className="text-[13.5px] font-semibold">Share by Session Tree</h3>
              {result.bySession.length === 0 ? (
                <div className="py-6 text-center text-[12.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                  No sessions attributed in this window.
                </div>
              ) : (
                <div className="table-wrapper responsive-table">
                  <table>
                    <thead>
                      <tr className="text-left text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                        <th className="py-1.5 px-2">Session</th>
                        <th className="py-1.5 px-2 text-right">Est. USD</th>
                        <th className="py-1.5 px-2 text-right">% of Used</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
                      {result.bySession.map((s) => (
                        <tr key={s.conversationId} className="text-[12px]">
                          <td className="py-1.5 px-2">
                            <Link to={`/sessions/${s.conversationId}`} className="font-medium hover:underline" style={{ color: 'var(--agy-primary)' }}>
                              {s.title}
                            </Link>
                          </td>
                          <td className="py-1.5 px-2 text-right tabular-nums" data-label="Est. USD">{formatUsd(s.usd)}</td>
                          <td className="py-1.5 px-2 text-right tabular-nums font-medium" data-label="% of Used">{s.shareOfUsedPct.toFixed(1)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
