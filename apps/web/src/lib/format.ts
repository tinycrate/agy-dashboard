import { normalizeUtcIso } from '@agy-dashboard/shared';

const UI_LOCALE = 'en-US';
const rtf = new Intl.RelativeTimeFormat(UI_LOCALE, { numeric: 'auto', style: 'narrow' });
const shortDateFmt = new Intl.DateTimeFormat(UI_LOCALE, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const shortDateTimeFmt = new Intl.DateTimeFormat(UI_LOCALE, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const shortDateTimeWithSecondsFmt = new Intl.DateTimeFormat(UI_LOCALE, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function parseTimestampMs(raw: string | null | undefined): number {
  const iso = normalizeUtcIso(raw);
  if (!iso) return NaN;
  return Date.parse(iso);
}

export function formatTokens(n: number | null | undefined): string {
  const v = Number(n ?? 0) || 0;
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(v));
}

export function formatUsd(n: number | null | undefined): string {
  const v = Number(n ?? 0) || 0;
  if (v === 0) return '$0.00';
  if (v < 0.01) return `<$0.01`;
  if (v < 10) return `$${v.toFixed(2)}`;
  if (v < 100) return `$${v.toFixed(1)}`;
  return `$${Math.round(v).toLocaleString(UI_LOCALE)}`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatUptime(sec: number | null | undefined): string {
  if (!sec || sec < 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
}

export function formatCountdownMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 60_000) return 'in <1m';
  return `in ${formatDurationMs(ms)}`;
}

export function formatRelativeTime(iso: string | null | undefined): string {
  const ms = parseTimestampMs(iso);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const diffSec = Math.round((ms - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 45) return diffSec <= 0 ? 'just now' : 'in <1m';
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(Math.round(diffSec / 86400), 'day');
  return shortDateFmt.format(new Date(ms));
}

export function formatShortDateTime(iso: string | null | undefined): string {
  const ms = parseTimestampMs(iso);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return shortDateTimeFmt.format(new Date(ms));
}

export function formatShortDateTimeWithSeconds(iso: string | null | undefined): string {
  const ms = parseTimestampMs(iso);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return shortDateTimeWithSecondsFmt.format(new Date(ms));
}

export function formatLocalBucketLabel(
  isoKey: string,
  mode: boolean | 'subhour' | 'hour' | 'day',
  includeDate = false,
): string {
  const ms = parseTimestampMs(isoKey);
  if (!Number.isFinite(ms)) return isoKey;
  const d = new Date(ms);
  const resolved = mode === true ? 'hour' : mode === false ? 'day' : mode;
  if (resolved === 'subhour') {
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return includeDate ? `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}` : `${hh}:${mm}`;
  }
  if (resolved === 'hour') {
    const hh = String(d.getHours()).padStart(2, '0');
    return includeDate ? `${d.getMonth() + 1}/${d.getDate()} ${hh}:00` : `${hh}:00`;
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatReuseMultiplier(inputTokens: number, cacheReadTokens: number): string | null {
  if (inputTokens <= 0 || cacheReadTokens <= 0) return null;
  const promptTotal = inputTokens + cacheReadTokens;
  const mult = promptTotal / inputTokens;
  if (mult > 999) return '999+×';
  if (mult >= 100) return `${Math.round(mult)}×`;
  return `${mult.toFixed(1)}×`;
}

export function formatPct(n: number | null | undefined): string {
  const v = Number(n ?? 0) || 0;
  return `${v.toFixed(v >= 10 || v === 0 ? 0 : 1)}%`;
}

export function hitRateColor(pct: number): string {
  if (pct >= 85) return 'var(--agy-success)';
  if (pct >= 60) return 'var(--agy-warning)';
  return 'var(--agy-error)';
}

export function hitRateSoftBg(pct: number): string {
  if (pct >= 85) return 'var(--agy-success-soft)';
  if (pct >= 60) return 'var(--agy-warning-soft)';
  return 'var(--agy-error-soft)';
}
