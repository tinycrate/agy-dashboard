import type { QuotaPool } from './models.js';
import { normalizeUtcIso } from './models.js';

export interface ParsedQuotaBucket {
  id: string;
  pool: QuotaPool;
  groupName: string;
  windowHours: number;
  windowLabel: string;
  remainingPct: number;
  resetAt: string | null;
  description?: string;
}

function detectPool(hint: string): QuotaPool {
  return /3p|claude|gpt|anthropic|openai|third/i.test(hint) ? '3p' : 'gemini';
}

function detectWindowHours(hint: string): { hours: number; label: string } {
  if (/week|7d|168/i.test(hint)) {
    return { hours: 168, label: 'Weekly (7d)' };
  }
  return { hours: 5, label: '5h' };
}

function clampPct(val: number): number {
  return Math.round(Math.max(0, Math.min(100, val)) * 10) / 10;
}

function parseRelativeResetMs(text: string, nowMs: number): number | null {
  const relClause = /(?:in|resets?\s+in|refresh(?:es)?\s+in)\s+([^\n.;]+)/i.exec(text)?.[1];
  if (!relClause) return null;
  let totalMs = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(relClause)) !== null) {
    const n = Number.parseFloat(m[1]!);
    if (!Number.isFinite(n) || n < 0) continue;
    const unit = m[2]!.toLowerCase();
    if (unit.startsWith('d')) totalMs += n * 86_400_000;
    else if (unit.startsWith('h')) totalMs += n * 3_600_000;
    else if (unit.startsWith('m')) totalMs += n * 60_000;
    matched = true;
  }
  return matched && totalMs > 0 ? nowMs + totalMs : null;
}

function parseResetTimestamp(raw: unknown, fallbackText: string | undefined, nowMs: number): string | null {
  if (typeof raw === 'string' && raw.trim()) {
    const iso = normalizeUtcIso(raw);
    if (iso) return iso;
  }
  if (fallbackText) {
    const isoMatch = /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(fallbackText);
    if (isoMatch?.[1]) {
      const iso = normalizeUtcIso(isoMatch[1]);
      if (iso) return iso;
    }
    const relMs = parseRelativeResetMs(fallbackText, nowMs);
    if (relMs !== null) return new Date(relMs).toISOString();
  }
  return null;
}

function upsertBucket(map: Map<string, ParsedQuotaBucket>, bucket: ParsedQuotaBucket): void {
  const key = `${bucket.pool}-${bucket.windowHours}`;
  const existing = map.get(key);
  if (!existing) {
    map.set(key, bucket);
    return;
  }
  // Prefer entries with resetAt or fractional precision over rounded integer fallbacks
  const existingHasFrac = !Number.isInteger(existing.remainingPct);
  const newHasFrac = !Number.isInteger(bucket.remainingPct);
  if ((bucket.resetAt && !existing.resetAt) || (newHasFrac && !existingHasFrac)) {
    map.set(key, {
      ...existing,
      ...bucket,
      resetAt: bucket.resetAt ?? existing.resetAt,
      description: bucket.description ?? existing.description,
    });
  } else if (!existing.resetAt && bucket.resetAt) {
    existing.resetAt = bucket.resetAt;
  }
}

function sortBuckets(buckets: ParsedQuotaBucket[]): ParsedQuotaBucket[] {
  return [...buckets].sort((a, b) => {
    if (a.pool !== b.pool) return a.pool === 'gemini' ? -1 : 1;
    return a.windowHours - b.windowHours;
  });
}

function parseJsonObject(obj: unknown, nowMs: number, out: Map<string, ParsedQuotaBucket>): void {
  if (!obj || typeof obj !== 'object') return;
  const rec = obj as Record<string, unknown>;

  // Full `agy usage --json` wrapper: command.data.groups[]
  const cmdData = (rec.command as { data?: { groups?: unknown } } | undefined)?.data;
  const groupsRaw = Array.isArray(cmdData?.groups)
    ? cmdData.groups
    : Array.isArray(rec.groups)
      ? rec.groups
      : null;

  if (groupsRaw) {
    for (const g of groupsRaw) {
      if (!g || typeof g !== 'object') continue;
      const groupObj = g as Record<string, unknown>;
      const groupName = typeof groupObj.name === 'string' && groupObj.name.trim()
        ? groupObj.name.trim()
        : 'Quota Group';
      const bucketsRaw = Array.isArray(groupObj.buckets) ? groupObj.buckets : [];
      for (const b of bucketsRaw) {
        if (!b || typeof b !== 'object') continue;
        const bo = b as Record<string, unknown>;
        const idStr = typeof bo.id === 'string' ? bo.id : '';
        const nameStr = typeof bo.name === 'string' ? bo.name : '';
        const winStr = typeof bo.window === 'string' ? bo.window : '';
        const pool = detectPool(`${idStr} ${groupName}`);
        const win = detectWindowHours(`${winStr} ${idStr} ${nameStr}`);

        let pct: number | null = null;
        if (typeof bo.remaining_fraction === 'number' && Number.isFinite(bo.remaining_fraction)) {
          pct = clampPct(bo.remaining_fraction * 100);
        } else if (typeof bo.remainingFraction === 'number' && Number.isFinite(bo.remainingFraction)) {
          pct = clampPct(bo.remainingFraction * 100);
        } else {
          const pctRaw = bo.remainingPct ?? bo.remaining_pct ?? bo.remainingPercent ?? bo.remaining;
          if (typeof pctRaw === 'number' && Number.isFinite(pctRaw)) {
            pct = clampPct(pctRaw);
          } else if (typeof pctRaw === 'string') {
            const parsed = Number.parseFloat(pctRaw);
            if (Number.isFinite(parsed)) pct = clampPct(parsed);
          }
        }
        if (pct === null) continue;

        const desc = typeof bo.description === 'string' && bo.description.trim() ? bo.description.trim() : undefined;
        const resetAt = parseResetTimestamp(bo.reset_time ?? bo.resetAt ?? bo.reset_at ?? bo.resetsAt, desc, nowMs);
        upsertBucket(out, {
          id: idStr || `${pool}-${win.hours === 168 ? 'weekly' : '5h'}`,
          pool,
          groupName,
          windowHours: win.hours,
          windowLabel: win.label,
          remainingPct: pct,
          resetAt,
          description: desc,
        });
      }
    }
    return;
  }

  // Flat array or { quotas | limits | data: [...] }
  const list = Array.isArray(obj)
    ? obj
    : Array.isArray(rec.quotas)
      ? rec.quotas
      : Array.isArray(rec.limits)
        ? rec.limits
        : Array.isArray(rec.data)
          ? rec.data
          : null;

  if (list) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const io = item as Record<string, unknown>;
      const groupName = String(io.group ?? io.name ?? io.pool ?? io.modelGroup ?? 'Quota Group');
      const idStr = String(io.id ?? '');
      const winRaw = io.windowHours ?? io.window_hours ?? io.window ?? '';
      const pool = detectPool(`${idStr} ${groupName}`);
      const win =
        typeof winRaw === 'number' && winRaw > 0
          ? { hours: winRaw, label: winRaw >= 168 ? 'Weekly (7d)' : `${winRaw}h` }
          : detectWindowHours(`${String(winRaw)} ${idStr} ${groupName}`);

      let pct: number | null = null;
      if (typeof io.remaining_fraction === 'number' && Number.isFinite(io.remaining_fraction)) {
        pct = clampPct(io.remaining_fraction * 100);
      } else if (typeof io.remainingFraction === 'number' && Number.isFinite(io.remainingFraction)) {
        pct = clampPct(io.remainingFraction * 100);
      } else {
        const pctRaw = io.remainingPct ?? io.remaining_pct ?? io.remainingPercent ?? io.remaining;
        if (typeof pctRaw === 'number' && Number.isFinite(pctRaw)) {
          pct = clampPct(pctRaw);
        } else if (typeof pctRaw === 'string') {
          const parsed = Number.parseFloat(pctRaw);
          if (Number.isFinite(parsed)) pct = clampPct(parsed);
        }
      }
      if (pct === null) continue;
      const desc = typeof io.description === 'string' ? io.description : undefined;
      const resetAt = parseResetTimestamp(io.reset_time ?? io.resetAt ?? io.reset_at ?? io.resetsAt ?? io.resets_at, desc, nowMs);
      upsertBucket(out, {
        id: idStr || `${pool}-${win.hours === 168 ? 'weekly' : '5h'}`,
        pool,
        groupName,
        windowHours: win.hours,
        windowLabel: win.label,
        remainingPct: pct,
        resetAt,
        description: desc,
      });
    }
    return;
  }

  // Fallback to string `response` inside JSON wrapper
  if (typeof rec.response === 'string' && rec.response.trim()) {
    parsePlainTextLines(rec.response, nowMs, out);
  }
}

function parsePlainTextLines(text: string, nowMs: number, out: Map<string, ParsedQuotaBucket>): void {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let currentPool: QuotaPool = 'gemini';
  let currentGroupName = 'Gemini Models';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    // Update section context from heading lines or tab-prefixed group names
    const hasPct = /(\d{1,3}(?:\.\d+)?)\s*%/.test(line);
    if (!hasPct) {
      if (/claude|gpt|third.?party|\b3p\b/i.test(line)) {
        currentPool = '3p';
        currentGroupName = line.replace(/[:\s]+$/, '') || 'Claude and GPT models';
      } else if (/gemini/i.test(line)) {
        currentPool = 'gemini';
        currentGroupName = line.replace(/[:\s]+$/, '') || 'Gemini Models';
      }
      continue;
    }

    // Tab-separated `agy usage` line: Group\tLimit Name\t31%\t2026-12-29T16:49:13Z
    if (line.includes('\t')) {
      const cols = line.split('\t').map((c) => c.trim());
      if (cols.length >= 3) {
        const gName = cols[0] || currentGroupName;
        const limitLabel = cols[1] || '';
        const pctMatch = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(cols[2] || '');
        if (pctMatch?.[1]) {
          const pool = detectPool(gName);
          const win = detectWindowHours(limitLabel);
          const resetAt = parseResetTimestamp(cols[3] || '', line, nowMs);
          upsertBucket(out, {
            id: `${pool}-${win.hours === 168 ? 'weekly' : '5h'}`,
            pool,
            groupName: gName,
            windowHours: win.hours,
            windowLabel: win.label,
            remainingPct: clampPct(Number.parseFloat(pctMatch[1])),
            resetAt,
          });
          currentPool = pool;
          currentGroupName = gName;
          continue;
        }
      }
    }

    // General multi-line / UI copy-paste line containing a %
    const pctMatch = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line);
    if (!pctMatch?.[1]) continue;

    // Look ahead one line for standalone reset info if not present on this line
    const nextLine = i + 1 < lines.length && !/(\d{1,3}(?:\.\d+)?)\s*%/.test(lines[i + 1]!) ? lines[i + 1]! : '';
    const linePool = /claude|gpt|third.?party|\b3p\b/i.test(line)
      ? '3p'
      : /gemini/i.test(line)
        ? 'gemini'
        : currentPool;
    const lineGroup = linePool === '3p'
      ? (currentPool === '3p' ? currentGroupName : 'Claude and GPT models')
      : (currentPool === 'gemini' ? currentGroupName : 'Gemini Models');
    const win = detectWindowHours(line);
    const resetAt = parseResetTimestamp(undefined, `${line} ${nextLine}`, nowMs);
    upsertBucket(out, {
      id: `${linePool}-${win.hours === 168 ? 'weekly' : '5h'}`,
      pool: linePool,
      groupName: lineGroup,
      windowHours: win.hours,
      windowLabel: win.label,
      remainingPct: clampPct(Number.parseFloat(pctMatch[1])),
      resetAt,
    });
  }
}

/**
 * Parses full `agy usage`, `agy usage --json`, or copied Settings UI quota text
 * into all discovered 5h / Weekly buckets across Gemini and Claude/3P pools.
 */
export function parseAgyUsageOutput(text: string, nowMs = Date.now()): ParsedQuotaBucket[] {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return [];

  const map = new Map<string, ParsedQuotaBucket>();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const obj = JSON.parse(trimmed) as unknown;
      parseJsonObject(obj, nowMs, map);
    } catch {
      parsePlainTextLines(trimmed, nowMs, map);
    }
  } else {
    parsePlainTextLines(trimmed, nowMs, map);
  }

  return sortBuckets([...map.values()]);
}
