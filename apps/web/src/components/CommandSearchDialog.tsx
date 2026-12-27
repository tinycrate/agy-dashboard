import type { SearchResponse } from '@agy-dashboard/shared';
import { MessageSquare, Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { apiFetch } from '../lib/api';

const isPlainLeftClick = (e: React.MouseEvent): boolean =>
  e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
import { formatRelativeTime } from '../lib/format';
import { ModelBadge } from './ModelBadge';
import { StatusDot } from './StatusDot';

interface CommandSearchDialogProps {
  open: boolean;
  onClose: () => void;
}

export function CommandSearchDialog({ open, onClose }: CommandSearchDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<SearchResponse | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      setTimeout(() => inputRef.current?.focus(), 20);
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback light-dismiss for Safari
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    const onClick = (ev: MouseEvent) => {
      if (ev.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      const inside = r.top <= ev.clientY && ev.clientY <= r.bottom && r.left <= ev.clientX && ev.clientX <= r.right;
      if (!inside) dialog.close();
    };
    dialog.addEventListener('click', onClick);
    return () => dialog.removeEventListener('click', onClick);
  }, []);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setResults(null);
      setLoading(false);
      setActiveIndex(-1);
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const res = await apiFetch<SearchResponse>(`/api/search?q=${encodeURIComponent(q)}`, ctrl.signal);
        if (!ctrl.signal.aborted) {
          setResults(res);
          setActiveIndex(res.hits.length > 0 ? 0 : -1);
        }
      } catch {
        // ignore abort
      } finally {
        if (!ctrl.signal.aborted) {
          setLoading(false);
        }
      }
    }, 180);
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [query, open]);

  const openHit = (id: string) => {
    ref.current?.close();
    onClose();
    navigate(`/sessions/${id}`);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const hits = results?.hits ?? [];
    if (hits.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % hits.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? hits.length - 1 : prev - 1));
    } else if (e.key === 'Enter' && activeIndex >= 0 && hits[activeIndex]) {
      e.preventDefault();
      openHit(hits[activeIndex]!.conversationId);
    }
  };

  return (
    <dialog
      ref={ref}
      className="w-[min(640px,calc(100vw-24px))] m-auto mt-[10dvh]"
      aria-label="Search conversations"
      onClose={onClose}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="flex flex-col max-h-[75dvh]">
        <div
          className="flex items-center gap-2.5 px-4 py-3 border-b"
          style={{ borderColor: 'var(--agy-border)' }}
        >
          <Search className="w-4 h-4 shrink-0" style={{ color: 'var(--agy-fg-muted)' }} />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="Search titles, transcripts, models, projects…"
            aria-activedescendant={activeIndex >= 0 && results?.hits[activeIndex] ? `search-hit-${results.hits[activeIndex]!.conversationId}` : undefined}
            className="flex-1 bg-transparent outline-none text-[14px]"
            style={{ color: 'var(--agy-fg)' }}
          />
          <form method="dialog">
            <button
              type="submit"
              className="p-1 rounded hover:opacity-80"
              style={{ color: 'var(--agy-fg-muted)' }}
              aria-label="Close search"
            >
              <X className="w-4 h-4" />
            </button>
          </form>
        </div>

        <div className="overflow-y-auto p-2 flex-1 min-h-[120px]">
          {!query.trim() && (
            <div className="py-10 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
              Type to search via SQLite FTS5 & live metadata index
            </div>
          )}
          {loading && (
            <div className="py-6 text-center text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
              Searching…
            </div>
          )}
          {!loading && results && results.hits.length === 0 && (
            <div className="py-10 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
              No matches for “{results.query}”
            </div>
          )}
          {!loading && results && results.hits.length > 0 && (
            <ul role="listbox" aria-label="Search results" className="space-y-1">
              {results.hits.map((hit, idx) => {
                const isSelected = idx === activeIndex;
                return (
                <li key={hit.conversationId} id={`search-hit-${hit.conversationId}`} role="option" aria-selected={isSelected}>
                  <Link
                    to={`/sessions/${hit.conversationId}`}
                    onClick={(e) => {
                      if (!isPlainLeftClick(e)) return;
                      ref.current?.close();
                      onClose();
                    }}
                    onMouseEnter={() => setActiveIndex(idx)}
                    className="block w-full text-left px-3 py-2.5 rounded-lg transition-colors cursor-pointer"
                    style={{ background: isSelected ? 'var(--agy-hover)' : 'transparent', color: 'var(--agy-fg)' }}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="flex items-center gap-2 min-w-0 font-medium text-[13px]">
                        <StatusDot status={hit.status === 'RUNNING' ? 'running' : 'idle'} />
                        <MessageSquare className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--agy-fg-faint)' }} />
                        <span className="truncate">{hit.title}</span>
                      </span>
                      <span className="text-[11px] tabular-nums shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
                        {formatRelativeTime(hit.lastModifiedTime)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                      <span>{hit.projectName}</span>
                      <span className="px-1 py-0.2 rounded text-[10px] uppercase" style={{ background: 'var(--agy-elevated)' }}>
                        {hit.source}
                      </span>
                      <ModelBadge model={hit.latestModel} />
                    </div>
                    {hit.snippet && (
                      <p className="mt-1 text-[12px] line-clamp-2" style={{ color: 'var(--agy-fg-muted)' }}>
                        {hit.snippet}
                      </p>
                    )}
                  </Link>
                </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </dialog>
  );
}
