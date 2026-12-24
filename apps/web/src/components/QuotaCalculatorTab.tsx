import type {
  QuotaAttributionResponse,
  QuotaPool,
  UsageSnapshotResponse,
} from '@agy-dashboard/shared';
import { RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiFetch, apiMutate } from '../lib/api';
import { formatUsd } from '../lib/format';
import { ModelBadge } from './ModelBadge';

const STORAGE_KEY = 'agy-quota-calc-v1';

interface CalcInputState {
  pool: QuotaPool;
  windowHours: number;
  remainingPct: number;
  resetAt: string;
}

function defaultResetIso(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString().slice(0, 16);
}

function loadSavedState(): CalcInputState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CalcInputState>;
      return {
        pool: parsed.pool === '3p' ? '3p' : 'gemini',
        windowHours: typeof parsed.windowHours === 'number' && parsed.windowHours > 0 ? parsed.windowHours : 5,
        remainingPct: typeof parsed.remainingPct === 'number' ? Math.max(0, Math.min(100, parsed.remainingPct)) : 50,
        resetAt: typeof parsed.resetAt === 'string' && parsed.resetAt ? parsed.resetAt : defaultResetIso(5),
      };
    }
  } catch {
    // ignore
  }
  return { pool: 'gemini', windowHours: 5, remainingPct: 50, resetAt: defaultResetIso(5) };
}

function parseAgyUsageText(text: string): Partial<CalcInputState> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // 1. JSON format (agy usage --json)
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const list = Array.isArray(obj)
        ? obj
        : Array.isArray(obj.quotas)
          ? obj.quotas
          : Array.isArray(obj.limits)
            ? obj.limits
            : Array.isArray(obj.data)
              ? obj.data
              : [obj];
      const first = list[0] as Record<string, unknown> | undefined;
      if (!first) return null;
      const pctRaw = first.remainingPct ?? first.remaining_pct ?? first.remainingPercent ?? first.remaining;
      const pct = typeof pctRaw === 'number' ? (pctRaw <= 1 && pctRaw > 0 ? pctRaw * 100 : pctRaw) : Number.parseFloat(String(pctRaw ?? ''));
      const resetRaw = first.resetAt ?? first.reset_at ?? first.resetsAt ?? first.resets_at;
      const winRaw = first.windowHours ?? first.window_hours ?? first.window;
      const groupStr = String(first.group ?? first.pool ?? first.modelGroup ?? '').toLowerCase();
      return {
        pool: /claude|gpt|3p|third/.test(groupStr) ? '3p' : 'gemini',
        ...(Number.isFinite(pct) ? { remainingPct: Math.max(0, Math.min(100, pct)) } : {}),
        ...(typeof resetRaw === 'string' && Number.isFinite(Date.parse(resetRaw))
          ? { resetAt: new Date(Date.parse(resetRaw)).toISOString().slice(0, 16) }
          : {}),
        ...(typeof winRaw === 'number' && winRaw > 0
          ? { windowHours: winRaw }
          : typeof winRaw === 'string' && /week|7d|168/i.test(winRaw)
            ? { windowHours: 168 }
            : {}),
      };
    } catch {
      return null;
    }
  }

  // 2. Plain text output fallback
  const pctMatch = /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:left|remaining)?/i.exec(trimmed);
  const resetIsoMatch = /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?Z?)/.exec(trimmed);
  const is3p = /claude|gpt|third.?party|3p/i.test(trimmed) && !/gemini/i.test(trimmed.slice(0, 20));
  const isWeekly = /week|7d/i.test(trimmed);
  if (!pctMatch && !resetIsoMatch) return null;
  return {
    pool: is3p ? '3p' : 'gemini',
    windowHours: isWeekly ? 168 : 5,
    ...(pctMatch?.[1] ? { remainingPct: Math.max(0, Math.min(100, Number.parseFloat(pctMatch[1]))) } : {}),
    ...(resetIsoMatch?.[1] && Number.isFinite(Date.parse(resetIsoMatch[1]))
      ? { resetAt: new Date(Date.parse(resetIsoMatch[1])).toISOString().slice(0, 16) }
      : {}),
  };
}

export function QuotaCalculatorTab() {
  const [form, setForm] = useState<CalcInputState>(loadSavedState);
  const [pasteBox, setPasteBox] = useState('');
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [result, setResult] = useState<QuotaAttributionResponse | null>(null);
  const [snapMeta, setSnapMeta] = useState<UsageSnapshotResponse | null>(null);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(form));
    } catch {
      // ignore
    }
  }, [form]);

  useEffect(() => {
    apiFetch<UsageSnapshotResponse>('/api/usage-snapshot')
      .then(setSnapMeta)
      .catch(() => {});
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const resetMs = Date.parse(form.resetAt);
    const resetParam = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : '';
    const params = new URLSearchParams({
      pool: form.pool,
      windowHours: String(form.windowHours),
      remainingPct: String(form.remainingPct),
      ...(resetParam ? { resetAt: resetParam } : {}),
    });
    apiFetch<QuotaAttributionResponse>(`/api/analytics/attribution?${params.toString()}`, ctrl.signal)
      .then(setResult)
      .catch(() => {});
    return () => ctrl.abort();
  }, [form]);

  const applyPaste = () => {
    const parsed = parseAgyUsageText(pasteBox);
    if (!parsed) {
      setPasteNote('Could not parse remaining % or reset time. Paste `agy usage` text or `--json` output, or enter manually below.');
      return;
    }
    setForm((prev) => ({ ...prev, ...parsed }));
    setPasteNote('Parsed and applied to calculator inputs.');
  };

  const loadSnapshot = () => {
    if (!snapMeta?.raw) return;
    const text = JSON.stringify(snapMeta.raw);
    setPasteBox(text);
    const parsed = parseAgyUsageText(text);
    if (parsed) {
      setForm((prev) => ({ ...prev, ...parsed }));
      setPasteNote('Loaded server snapshot.');
    }
  };

  const syncCli = async () => {
    setSyncing(true);
    setPasteNote(null);
    try {
      const res = await apiMutate<{ raw: unknown }>('/api/usage-snapshot/sync', 'POST');
      const text = JSON.stringify(res.raw, null, 2);
      setPasteBox(text);
      const parsed = parseAgyUsageText(text);
      if (parsed) setForm((prev) => ({ ...prev, ...parsed }));
      setPasteNote('Synced via opt-in agy usage --json.');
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
            <h2 className="text-[14px] font-semibold">5h & Weekly Quota Attribution Calculator</h2>
            <p className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>
              100% read-only safe: paste <code>agy usage</code> output or enter remaining % manually. Never auto-polls CLI.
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
            rows={3}
            placeholder="Paste output of `agy usage` or `agy usage --json`…"
            className="w-full p-2.5 rounded-lg border font-mono text-[11.5px] resize-y"
            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
          />
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={applyPaste}
              className="px-3 py-1.5 rounded-lg text-[12px] font-medium cursor-pointer"
              style={{ background: 'var(--agy-primary)', color: 'var(--agy-primary-fg)' }}
            >
              Parse pasted usage
            </button>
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

        {/* Manual Inputs */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t" style={{ borderColor: 'var(--agy-border)' }}>
          <label className="block space-y-1 text-[12px]">
            <span style={{ color: 'var(--agy-fg-muted)' }}>Quota Pool</span>
            <select
              value={form.pool}
              onChange={(e) => setForm((p) => ({ ...p, pool: e.target.value === '3p' ? '3p' : 'gemini' }))}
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
              onChange={(e) => {
                const wh = Number(e.target.value);
                setForm((p) => ({ ...p, windowHours: wh, resetAt: defaultResetIso(wh) }));
              }}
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
              step={0.5}
              value={form.remainingPct}
              onChange={(e) => setForm((p) => ({ ...p, remainingPct: Math.max(0, Math.min(100, Number(e.target.value) || 0)) }))}
              className="w-full px-2.5 py-1.5 rounded-lg border text-[12.5px] tabular-nums"
              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
            />
          </label>
          <label className="block space-y-1 text-[12px]">
            <span style={{ color: 'var(--agy-fg-muted)' }}>Reset Time (UTC)</span>
            <input
              type="datetime-local"
              value={form.resetAt}
              onChange={(e) => setForm((p) => ({ ...p, resetAt: e.target.value }))}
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
              <div className="text-[22px] font-semibold uppercase mt-0.5">{result.pool}</div>
              <div className="text-[10.5px] mt-0.5" style={{ color: 'var(--agy-fg-faint)' }}>
                Window includes 60s grace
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
