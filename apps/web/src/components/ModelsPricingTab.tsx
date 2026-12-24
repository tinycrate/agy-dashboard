import type { ModelOverridePatch, ModelPricingSource, QuotaPool } from '@agy-dashboard/shared';
import { RefreshCw, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { formatRelativeTime } from '../lib/format';
import { useModelCatalog } from '../lib/modelCatalog';
import { ModelBadge } from './ModelBadge';

function sourceStyle(source: ModelPricingSource) {
  switch (source) {
    case 'published':
      return { label: 'Published', bg: 'var(--agy-success-soft)', fg: 'var(--agy-success)' };
    case 'synced':
      return { label: 'Synced', bg: 'var(--agy-primary-soft)', fg: 'var(--agy-primary)' };
    case 'override':
      return { label: 'Override', bg: 'rgba(192, 132, 252, 0.16)', fg: '#c084fc' };
    default:
      return { label: 'Heuristic (est.)', bg: 'var(--agy-warning-soft)', fg: 'var(--agy-warning)' };
  }
}

export function ModelsPricingTab() {
  const { catalog, refreshing, refreshFromRemote, saveOverride, deleteOverride } = useModelCatalog();
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draft, setDraft] = useState<ModelOverridePatch>({});
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const handleRefresh = async () => {
    setStatusMsg(null);
    const res = await refreshFromRemote();
    if (res.error && res.updatedCount === 0) {
      setStatusMsg(`Refresh failed: ${res.error}`);
    } else {
      setStatusMsg(`Synced ${res.updatedCount} catalog item(s).`);
    }
  };

  const startEdit = (id: string, current: {
    contextLimit: number;
    inputPer1M: number;
    cacheReadPer1M: number;
    outputPer1M: number;
    quotaPool: QuotaPool;
  }) => {
    setEditingKey(id);
    setDraft({
      contextLimit: current.contextLimit,
      inputPer1M: current.inputPer1M,
      cacheReadPer1M: current.cacheReadPer1M,
      outputPer1M: current.outputPer1M,
      quotaPool: current.quotaPool,
    });
  };

  const commitEdit = async () => {
    if (!editingKey) return;
    await saveOverride(editingKey, draft);
    setEditingKey(null);
    setStatusMsg(`Saved override for ${editingKey}${catalog?.serverWritable ? ' (persisted to server & browser)' : ' (saved in browser localStorage)'}.`);
  };

  if (!catalog) {
    return <div className="h-48 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />;
  }

  return (
    <div className="space-y-4">
      <div className="p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3" style={{ background: 'var(--agy-card)' }}>
        <div>
          <h2 className="text-[14px] font-semibold">Models & Pricing Catalog</h2>
          <p className="text-[12px]" style={{ color: 'var(--agy-fg-muted)' }}>
            Single source of truth for context windows, quota pools, colors, and API-equivalent USD rates.
            {catalog.lastSyncedAt ? ` Last synced ${formatRelativeTime(catalog.lastSyncedAt)}.` : ''}
            {!catalog.serverWritable ? ' Server file read-only — overrides persist in browser localStorage.' : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12px] font-medium border cursor-pointer"
          style={{ background: 'var(--agy-elevated)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg)' }}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          {refreshing ? 'Refreshing…' : 'Refresh Catalog'}
        </button>
      </div>

      {statusMsg && (
        <div className="px-3.5 py-2 rounded-lg text-[12px] border" style={{ background: 'var(--agy-elevated)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}>
          {statusMsg}
        </div>
      )}

      {/* Observed models in transcripts */}
      <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
        <h3 className="text-[13.5px] font-semibold">Observed in Local Transcripts ({catalog.observedModels.length})</h3>
        <div className="table-wrapper responsive-table">
          <table>
            <thead>
              <tr className="text-left text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                <th className="py-2 px-2">Model ID</th>
                <th className="py-2 px-2">Pool</th>
                <th className="py-2 px-2 text-right">Context</th>
                <th className="py-2 px-2 text-right">In / 1M</th>
                <th className="py-2 px-2 text-right">Cache / 1M</th>
                <th className="py-2 px-2 text-right">Out / 1M</th>
                <th className="py-2 px-2">Source</th>
                <th className="py-2 px-2 text-right">Updated</th>
                <th className="py-2 px-2 text-right">Override</th>
              </tr>
            </thead>
            <tbody className="divide-y" style={{ borderColor: 'var(--agy-border)' }}>
              {catalog.observedModels.map((item) => {
                const r = item.resolved;
                const sStyle = sourceStyle(r.source);
                const isEditing = editingKey === item.id;
                const hasOverride = Boolean(catalog.overrides[item.id.toLowerCase()]);

                return (
                  <tr key={item.id} className="text-[12px]">
                    <td className="py-2 px-2">
                      <div className="flex flex-col gap-0.5">
                        <ModelBadge model={item.id} short={false} />
                        <span className="font-mono text-[10.5px]" style={{ color: 'var(--agy-fg-faint)' }}>
                          {item.id} · {item.turns} turns
                        </span>
                      </div>
                    </td>
                    <td className="py-2 px-2 uppercase text-[11px]" data-label="Pool">
                      {isEditing ? (
                        <select
                          value={draft.quotaPool ?? r.quotaPool}
                          onChange={(e) => setDraft((d) => ({ ...d, quotaPool: e.target.value === '3p' ? '3p' : 'gemini' }))}
                          className="px-1.5 py-0.5 rounded border text-[11px]"
                          style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                        >
                          <option value="gemini">gemini</option>
                          <option value="3p">3p</option>
                        </select>
                      ) : r.quotaPool}
                    </td>
                    <td className="py-2 px-2 text-right tabular-nums" data-label="Context">
                      {isEditing ? (
                        <input
                          type="number"
                          value={draft.contextLimit ?? r.contextLimit}
                          onChange={(e) => setDraft((d) => ({ ...d, contextLimit: Number(e.target.value) || 0 }))}
                          className="w-24 px-1.5 py-0.5 rounded border text-right tabular-nums"
                          style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                        />
                      ) : `${(r.contextLimit / 1000).toFixed(0)}K`}
                    </td>
                    <td className="py-2 px-2 text-right tabular-nums" data-label="In / 1M">
                      {isEditing ? (
                        <input
                          type="number"
                          step="0.01"
                          value={draft.inputPer1M ?? r.inputPer1M}
                          onChange={(e) => setDraft((d) => ({ ...d, inputPer1M: Number(e.target.value) || 0 }))}
                          className="w-16 px-1.5 py-0.5 rounded border text-right tabular-nums"
                          style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                        />
                      ) : `$${r.inputPer1M.toFixed(2)}`}
                    </td>
                    <td className="py-2 px-2 text-right tabular-nums" data-label="Cache / 1M">
                      {isEditing ? (
                        <input
                          type="number"
                          step="0.005"
                          value={draft.cacheReadPer1M ?? r.cacheReadPer1M}
                          onChange={(e) => setDraft((d) => ({ ...d, cacheReadPer1M: Number(e.target.value) || 0 }))}
                          className="w-16 px-1.5 py-0.5 rounded border text-right tabular-nums"
                          style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                        />
                      ) : `$${r.cacheReadPer1M.toFixed(3)}`}
                    </td>
                    <td className="py-2 px-2 text-right tabular-nums" data-label="Out / 1M">
                      {isEditing ? (
                        <input
                          type="number"
                          step="0.05"
                          value={draft.outputPer1M ?? r.outputPer1M}
                          onChange={(e) => setDraft((d) => ({ ...d, outputPer1M: Number(e.target.value) || 0 }))}
                          className="w-16 px-1.5 py-0.5 rounded border text-right tabular-nums"
                          style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                        />
                      ) : `$${r.outputPer1M.toFixed(2)}`}
                    </td>
                    <td className="py-2 px-2" data-label="Source">
                      <span className="px-1.5 py-0.5 rounded text-[10.5px] font-medium whitespace-nowrap" style={{ background: sStyle.bg, color: sStyle.fg }}>
                        {sStyle.label}
                      </span>
                    </td>
                    <td className="py-2 px-2 text-right font-mono text-[11px]" data-label="Updated" style={{ color: 'var(--agy-fg-faint)' }}>
                      {r.updatedAt}
                    </td>
                    <td className="py-2 px-2 text-right whitespace-nowrap" data-label="Override">
                      {isEditing ? (
                        <div className="inline-flex gap-1">
                          <button
                            type="button"
                            onClick={commitEdit}
                            className="px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer"
                            style={{ background: 'var(--agy-primary)', color: 'var(--agy-primary-fg)' }}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingKey(null)}
                            className="px-2 py-0.5 rounded text-[11px] border cursor-pointer"
                            style={{ borderColor: 'var(--agy-border)' }}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="inline-flex gap-1">
                          <button
                            type="button"
                            onClick={() => startEdit(item.id, r)}
                            className="px-2 py-0.5 rounded text-[11px] border cursor-pointer"
                            style={{ background: 'var(--agy-elevated)', borderColor: 'var(--agy-border)' }}
                          >
                            Edit
                          </button>
                          {hasOverride && (
                            <button
                              type="button"
                              onClick={() => deleteOverride(item.id)}
                              className="p-1 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--agy-border)', color: 'var(--agy-fg-muted)' }}
                              title="Reset override"
                              aria-label={`Reset override for ${item.id}`}
                            >
                              <RotateCcw className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
