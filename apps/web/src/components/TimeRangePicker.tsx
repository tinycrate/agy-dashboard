import { parseTimeRange } from '@agy-dashboard/shared';
import { ChevronDown } from 'lucide-react';
import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

interface TimeRangePickerProps {
  value: string;
  onChange: (next: string) => void;
  className?: string;
  ariaLabel?: string;
}

const PINNED_RANGES = ['5h', '24h', '7d'] as const;
const SHORT_PRESETS = ['15m', '1h', '3h', '5h', '12h'] as const;
const LONG_PRESETS = ['24h', '3d', '7d', '30d', 'all'] as const;

type RangeUnit = 'm' | 'h' | 'd';

/**
 * Option 1 compact time-range selector: 5H | 24H | 7D | More ▾
 * Uses an accessible disclosure button revealing a button-group + custom form panel
 * (intentionally omitting role="menu"/aria-haspopup="menu" per Modern Web Guidance
 * viewport-aware-dropdowns since it mixes preset button grids with a form input).
 */
export function TimeRangePicker({
  value,
  onChange,
  className = '',
  ariaLabel = 'Time range',
}: TimeRangePickerProps) {
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const [open, setOpen] = useState(false);
  const [flipUp, setFlipUp] = useState(false);
  const [shiftX, setShiftX] = useState(0);
  const [customAmount, setCustomAmount] = useState('6');
  const [customUnit, setCustomUnit] = useState<RangeUnit>('h');
  const [customError, setCustomError] = useState<string | null>(null);

  const parsedCurrent = parseTimeRange(value) ?? parseTimeRange('7d')!;
  const normalizedValue = parsedCurrent.range;
  const isPinned = (PINNED_RANGES as readonly string[]).includes(normalizedValue);

  // Sync custom input when reopening on a non-preset custom range
  useEffect(() => {
    if (!open) return;
    const m = /^(\d+)(m|h|d)$/.exec(normalizedValue);
    if (m && !(SHORT_PRESETS as readonly string[]).includes(normalizedValue) && !(LONG_PRESETS as readonly string[]).includes(normalizedValue)) {
      setCustomAmount(m[1]!);
      setCustomUnit(m[2] as RangeUnit);
    }
    setCustomError(null);
  }, [open, normalizedValue]);

  // Outside click & Escape dismissal
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        moreBtnRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // Viewport-safe flip & horizontal clamping so panel never clips on desktop or mobile
  useLayoutEffect(() => {
    if (!open) {
      setFlipUp(false);
      setShiftX(0);
      return;
    }
    const updatePosition = () => {
      const btn = moreBtnRef.current;
      const panel = panelRef.current;
      if (!btn || !panel) return;
      const btnRect = btn.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      const spaceBelow = window.innerHeight - btnRect.bottom - 12;
      const spaceAbove = btnRect.top - 12;
      setFlipUp(spaceBelow < panelRect.height && spaceAbove > spaceBelow);

      // Default right-aligned to the group container; clamp if overflowing left/right edges
      const rootRect = rootRef.current?.getBoundingClientRect() ?? btnRect;
      const naturalLeft = rootRect.right - panelRect.width;
      const naturalRight = rootRect.right;
      let dx = 0;
      if (naturalLeft < 8) {
        dx = 8 - naturalLeft;
      } else if (naturalRight > window.innerWidth - 8) {
        dx = window.innerWidth - 8 - naturalRight;
      }
      setShiftX(Math.round(dx));
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, customError]);

  const selectRange = (next: string) => {
    const parsed = parseTimeRange(next);
    if (!parsed) return;
    onChange(parsed.range);
    setOpen(false);
    setCustomError(null);
  };

  const handleCustomSubmit = (e: FormEvent) => {
    e.preventDefault();
    const raw = customAmount.trim();
    if (!/^\d+$/.test(raw)) {
      setCustomError('Enter a whole number (5m–365d).');
      return;
    }
    const candidate = `${raw}${customUnit}`;
    const parsed = parseTimeRange(candidate);
    if (!parsed) {
      setCustomError('Valid range: 5m to 365d.');
      return;
    }
    setCustomError(null);
    onChange(parsed.range);
    setOpen(false);
    moreBtnRef.current?.focus();
  };

  return (
    <div ref={rootRef} className={`relative inline-flex ${className}`}>
      <div
        className="inline-flex p-0.5 rounded-lg border"
        style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
        role="group"
        aria-label={ariaLabel}
      >
        {PINNED_RANGES.map((r) => {
          const active = normalizedValue === r;
          return (
            <button
              key={r}
              type="button"
              aria-pressed={active}
              onClick={() => selectRange(r)}
              className="px-2.5 py-1 rounded-md text-[11.5px] font-medium cursor-pointer uppercase whitespace-nowrap transition-colors"
              style={{
                background: active ? 'var(--agy-primary-soft)' : 'transparent',
                color: active ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
              }}
            >
              {r}
            </button>
          );
        })}

        <button
          ref={moreBtnRef}
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((o) => !o)}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11.5px] font-medium cursor-pointer whitespace-nowrap transition-colors"
          style={{
            background: !isPinned ? 'var(--agy-primary-soft)' : open ? 'var(--agy-elevated)' : 'transparent',
            color: !isPinned ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
          }}
        >
          <span className={!isPinned ? 'uppercase' : undefined}>
            {isPinned ? 'More' : parsedCurrent.label}
          </span>
          <ChevronDown
            className={`w-3 h-3 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
        </button>
      </div>

      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label="Choose time range"
          className={`absolute right-0 z-50 w-[min(296px,calc(100vw-16px))] rounded-xl border p-3 shadow-xl space-y-3 ${
            flipUp ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
          }`}
          style={{
            background: 'var(--agy-elevated)',
            borderColor: 'var(--agy-border-strong)',
            color: 'var(--agy-fg)',
            transform: shiftX ? `translateX(${shiftX}px)` : undefined,
          }}
        >
          <div className="space-y-1.5">
            <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--agy-fg-faint)' }}>
              Short
            </div>
            <div className="grid grid-cols-5 gap-1">
              {SHORT_PRESETS.map((r) => {
                const active = normalizedValue === r;
                return (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectRange(r)}
                    className="py-1.5 rounded-md text-[11.5px] font-medium cursor-pointer border transition-colors"
                    style={{
                      background: active ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                      borderColor: active ? 'var(--agy-primary)' : 'var(--agy-border)',
                      color: active ? 'var(--agy-primary)' : 'var(--agy-fg-2)',
                    }}
                  >
                    {r}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--agy-fg-faint)' }}>
              Long
            </div>
            <div className="grid grid-cols-5 gap-1">
              {LONG_PRESETS.map((r) => {
                const active = normalizedValue === r;
                return (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectRange(r)}
                    className="py-1.5 rounded-md text-[11.5px] font-medium cursor-pointer border transition-colors"
                    style={{
                      background: active ? 'var(--agy-primary-soft)' : 'var(--agy-card)',
                      borderColor: active ? 'var(--agy-primary)' : 'var(--agy-border)',
                      color: active ? 'var(--agy-primary)' : 'var(--agy-fg-2)',
                    }}
                  >
                    {r === 'all' ? 'All' : r}
                  </button>
                );
              })}
            </div>
          </div>

          <form onSubmit={handleCustomSubmit} className="pt-2 border-t space-y-1.5" style={{ borderColor: 'var(--agy-border)' }}>
            <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--agy-fg-faint)' }}>
              Custom
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-[11.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
                Last
              </span>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={365 * 24 * 60}
                step={1}
                value={customAmount}
                onChange={(e) => {
                  setCustomAmount(e.target.value);
                  if (customError) setCustomError(null);
                }}
                aria-label="Custom range amount"
                className="w-16 px-2 py-1 rounded-md border text-[12px] tabular-nums"
                style={{
                  background: 'var(--agy-card)',
                  borderColor: customError ? 'var(--agy-error)' : 'var(--agy-border)',
                  color: 'var(--agy-fg)',
                }}
              />
              <select
                value={customUnit}
                onChange={(e) => {
                  setCustomUnit(e.target.value as RangeUnit);
                  if (customError) setCustomError(null);
                }}
                aria-label="Custom range unit"
                className="px-1.5 py-1 rounded-md border text-[12px]"
                style={{
                  background: 'var(--agy-card)',
                  borderColor: 'var(--agy-border)',
                  color: 'var(--agy-fg)',
                }}
              >
                <option value="m">m</option>
                <option value="h">h</option>
                <option value="d">d</option>
              </select>
              <button
                type="submit"
                className="ml-auto px-2.5 py-1 rounded-md text-[11.5px] font-medium cursor-pointer"
                style={{
                  background: 'var(--agy-primary)',
                  color: 'var(--agy-primary-fg)',
                }}
              >
                Apply
              </button>
            </div>
            {customError && (
              <div role="alert" className="text-[11px]" style={{ color: 'var(--agy-error)' }}>
                {customError}
              </div>
            )}
          </form>
        </div>
      )}
    </div>
  );
}
