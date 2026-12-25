import type {
  AnalyticsWindow,
  CacheRetentionEvent,
  CacheSurvivalBucket,
  CacheTtlInsights,
  ConversationSummary,
  QuotaAttributionResponse,
  QuotaHitEvent,
  QuotaPool,
  RollOffEstimate,
  TopSessionUsage,
  UsageAnalyticsResponse,
  UsageBreakdownItem,
  UsageTimelineBucket,
} from '@agy-dashboard/shared';
import { estimateTokenCostUsd, getModelInfo, parseTimeRange } from '@agy-dashboard/shared';
import type { TranscriptStats } from './transcriptIndex.js';

export type AnalyticsBucketGranularity = 'subhour' | 'hour' | 'day';

export function resolveAnalyticsBucketConfig(durationMs: number | null): {
  bucketMs: number;
  granularity: AnalyticsBucketGranularity;
  includeDateInLabel: boolean;
} {
  if (durationMs !== null && durationMs <= 1 * 3_600_000) {
    return { bucketMs: 5 * 60_000, granularity: 'subhour', includeDateInLabel: false };
  }
  if (durationMs !== null && durationMs <= 2 * 3_600_000) {
    return { bucketMs: 10 * 60_000, granularity: 'subhour', includeDateInLabel: false };
  }
  if (durationMs !== null && durationMs <= 6 * 3_600_000) {
    return { bucketMs: 15 * 60_000, granularity: 'subhour', includeDateInLabel: false };
  }
  if (durationMs !== null && durationMs <= 48 * 3_600_000) {
    return {
      bucketMs: 3_600_000,
      granularity: 'hour',
      includeDateInLabel: durationMs > 24 * 3_600_000,
    };
  }
  return { bucketMs: 86_400_000, granularity: 'day', includeDateInLabel: true };
}

const ORIGIN_META: Record<string, { label: string; color: string }> = {
  main: { label: 'Main Chats', color: '#60a5fa' },
  subagent: { label: 'Subagents', color: '#34d399' },
  swarm_worker: { label: 'Swarm Workers', color: '#f59e0b' },
  side_question: { label: 'Side Questions', color: '#c084fc' },
};

const PROJECT_COLORS = [
  '#60a5fa',
  '#34d399',
  '#f59e0b',
  '#c084fc',
  '#f472b6',
  '#22d3ee',
  '#fb923c',
  '#94a3b8',
];

const TTL_BUCKET_DEFS: Array<{ key: string; label: string; minMs: number; maxMs: number | null }> = [
  { key: '<1m', label: '<1m', minMs: 0, maxMs: 60_000 },
  { key: '1-5m', label: '1–5m', minMs: 60_000, maxMs: 5 * 60_000 },
  { key: '5-15m', label: '5–15m', minMs: 5 * 60_000, maxMs: 15 * 60_000 },
  { key: '15-30m', label: '15–30m', minMs: 15 * 60_000, maxMs: 30 * 60_000 },
  { key: '30-60m', label: '30–60m', minMs: 30 * 60_000, maxMs: 60 * 60_000 },
  { key: '1-2h', label: '1–2h', minMs: 60 * 60_000, maxMs: 2 * 60 * 60_000 },
  { key: '>2h', label: '>2h', minMs: 2 * 60 * 60_000, maxMs: null },
];

interface MutableAgg {
  key: string;
  label: string;
  color: string;
  quotaPool?: QuotaPool;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput: number;
  totalTokens: number;
  estimatedUsd: number;
  estimatedUsdGemini: number;
  estimatedUsd3p: number;
  hitInput: number;
  hitCacheRead: number;
}

function finalizeBreakdown(map: Map<string, MutableAgg>, denom: number): UsageBreakdownItem[] {
  return [...map.values()]
    .sort((a, b) => b.nonCachedAndOutput - a.nonCachedAndOutput)
    .map((item) => {
      const prompt = item.hitInput + item.hitCacheRead;
      return {
        key: item.key,
        label: item.label,
        color: item.color,
        quotaPool: item.quotaPool,
        turns: item.turns,
        inputTokens: item.inputTokens,
        cacheReadTokens: item.cacheReadTokens,
        outputTokens: item.outputTokens,
        nonCachedAndOutput: item.nonCachedAndOutput,
        totalTokens: item.totalTokens,
        estimatedUsd: item.estimatedUsd,
        estimatedUsdGemini: item.estimatedUsdGemini,
        estimatedUsd3p: item.estimatedUsd3p,
        cacheHitPct: prompt > 0 ? Math.round((item.hitCacheRead / prompt) * 1000) / 10 : 0,
        sharePct: denom > 0 ? Math.round((item.nonCachedAndOutput / denom) * 1000) / 10 : 0,
      };
    });
}

function clampTzOffset(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.max(-840, Math.min(840, Math.round(raw)));
}

/**
 * Floors tsMs to local sub-hour, hour, or midnight using browser getTimezoneOffset() minutes
 * (e.g. UTC+8 -> tzOffsetMin = -480, UTC-5 -> tzOffsetMin = 300).
 */
function bucketStartMs(
  tsMs: number,
  bucketMs: number,
  granularity: AnalyticsBucketGranularity,
  tzOffsetMin: number,
): number {
  const shiftMs = tzOffsetMin * 60_000;
  if (granularity === 'day') {
    const localWall = new Date(tsMs - shiftMs);
    localWall.setUTCHours(0, 0, 0, 0);
    return localWall.getTime() + shiftMs;
  }
  return Math.floor((tsMs - shiftMs) / bucketMs) * bucketMs + shiftMs;
}

function formatBucketLabel(
  ms: number,
  granularity: AnalyticsBucketGranularity,
  tzOffsetMin: number,
  includeDateInLabel: boolean,
): string {
  const localWall = new Date(ms - tzOffsetMin * 60_000);
  if (granularity === 'subhour') {
    const hh = String(localWall.getUTCHours()).padStart(2, '0');
    const mm = String(localWall.getUTCMinutes()).padStart(2, '0');
    return includeDateInLabel
      ? `${localWall.getUTCMonth() + 1}/${localWall.getUTCDate()} ${hh}:${mm}`
      : `${hh}:${mm}`;
  }
  if (granularity === 'hour') {
    const hh = String(localWall.getUTCHours()).padStart(2, '0');
    return includeDateInLabel
      ? `${localWall.getUTCMonth() + 1}/${localWall.getUTCDate()} ${hh}:00`
      : `${hh}:00`;
  }
  return `${localWall.getUTCMonth() + 1}/${localWall.getUTCDate()}`;
}

function makeEmptySurvivalBuckets(): CacheSurvivalBucket[] {
  return TTL_BUCKET_DEFS.map((d) => ({ ...d, total: 0, warm: 0, survivalPct: null }));
}

function findBucketIndex(gapMs: number): number {
  for (let i = 0; i < TTL_BUCKET_DEFS.length; i++) {
    const def = TTL_BUCKET_DEFS[i]!;
    if (gapMs >= def.minMs && (def.maxMs === null || gapMs < def.maxMs)) return i;
  }
  return TTL_BUCKET_DEFS.length - 1;
}

function finalizeBuckets(buckets: CacheSurvivalBucket[]): CacheSurvivalBucket[] {
  return buckets.map((b) => ({
    ...b,
    survivalPct: b.total > 0 ? Math.round((b.warm / b.total) * 1000) / 10 : null,
  }));
}

function providerOf(model: string): 'gemini' | 'claude' | 'other' {
  const lower = model.toLowerCase();
  if (lower.startsWith('gemini') || /orchestrator|flash-worker/.test(lower)) return 'gemini';
  if (lower.startsWith('claude')) return 'claude';
  return 'other';
}

function safeWindowLabel(name: string, buckets: CacheSurvivalBucket[]): string | null {
  let highest: CacheSurvivalBucket | null = null;
  for (const b of buckets) {
    if (b.key === '<1m') continue;
    if (b.total >= 2 && b.survivalPct !== null && b.survivalPct >= 80) {
      highest = b;
    } else if (b.total >= 2 && b.survivalPct !== null && b.survivalPct < 60) {
      break;
    }
  }
  if (!highest) return null;
  const upper = highest.maxMs === null ? '>2h' : `≤${highest.label.split('–').pop() ?? highest.label}`;
  return `${name} ${Math.round(highest.survivalPct ?? 0)}% ${upper}`;
}

export function computeCacheTtlInsights(
  conversations: ConversationSummary[],
  transcripts: Map<string, TranscriptStats>,
  cutoffMs: number | null,
): CacheTtlInsights {
  const byProvider: Record<'all' | 'gemini' | 'claude', CacheSurvivalBucket[]> = {
    all: makeEmptySurvivalBuckets(),
    gemini: makeEmptySurvivalBuckets(),
    claude: makeEmptySurvivalBuckets(),
  };
  const byModelMap = new Map<string, CacheSurvivalBucket[]>();
  const allEvents: CacheRetentionEvent[] = [];
  const rugEvents: CacheRetentionEvent[] = [];
  const evictions: CacheRetentionEvent[] = [];
  const warmHits: CacheRetentionEvent[] = [];

  let evictionsIdleTtl = 0;
  let evictionsShortGap = 0;
  let evictionsSysOnlyPartial = 0;
  let reprefillTokens = 0;
  let reprefillUsd = 0;

  for (const conv of conversations) {
    const stats = transcripts.get(conv.id);
    if (!stats || !stats.turnLedger) continue;

    // Guardrail: track last turn per model inside this conversation; clear on CHECKPOINT compaction
    const lastByModel = new Map<string, { tsMs: number; prevCtx: number; stepIndex: number }>();

    for (const entry of stats.turnLedger) {
      if (entry.isCheckpoint) {
        lastByModel.clear();
        continue;
      }
      const currCtx = entry.inputTokens + entry.cacheReadTokens;
      if (currCtx === 0 && entry.outputTokens === 0) continue;

      const prev = lastByModel.get(entry.model);
      if (prev && prev.prevCtx > 0 && (cutoffMs === null || entry.tsMs >= cutoffMs)) {
        const gapMs = entry.tsMs - prev.tsMs;
        if (gapMs >= 0) {
          const ratio = entry.cacheReadTokens / prev.prevCtx;
          const outcome: CacheRetentionEvent['outcome'] =
            ratio >= 0.5 ? 'warm' : entry.cacheReadTokens > 0 ? 'partial' : 'miss';
          const cause: CacheRetentionEvent['cause'] =
            outcome === 'warm'
              ? 'warm'
              : gapMs < 60_000
                ? 'short_gap_reroute'
                : outcome === 'partial'
                  ? 'sys_only_partial'
                  : 'idle_ttl';
          const reprefill = outcome === 'warm' ? 0 : Math.max(0, prev.prevCtx - entry.cacheReadTokens);
          const provider = providerOf(entry.model);

          const ev: CacheRetentionEvent = {
            conversationId: conv.id,
            conversationTitle: conv.title || conv.agentName || conv.id.slice(0, 8),
            stepIndex: entry.stepIndex ?? 0,
            timestamp: new Date(entry.tsMs).toISOString(),
            model: entry.model,
            provider,
            gapMs,
            prevCtx: prev.prevCtx,
            cacheReadTokens: entry.cacheReadTokens,
            outcome,
            cause,
            reprefillTokens: reprefill,
          };

          allEvents.push(ev);
          if (gapMs >= 60_000) rugEvents.push(ev);

          const bIdx = findBucketIndex(gapMs);
          byProvider.all[bIdx]!.total += 1;
          if (outcome === 'warm') byProvider.all[bIdx]!.warm += 1;
          if (provider === 'gemini' || provider === 'claude') {
            byProvider[provider][bIdx]!.total += 1;
            if (outcome === 'warm') byProvider[provider][bIdx]!.warm += 1;
          }

          let mb = byModelMap.get(entry.model);
          if (!mb) {
            mb = makeEmptySurvivalBuckets();
            byModelMap.set(entry.model, mb);
          }
          mb[bIdx]!.total += 1;
          if (outcome === 'warm') mb[bIdx]!.warm += 1;

          if (outcome === 'warm') {
            warmHits.push(ev);
          } else {
            evictions.push(ev);
            reprefillTokens += reprefill;
            reprefillUsd += estimateTokenCostUsd(entry.model, reprefill, 0, 0);
            if (cause === 'short_gap_reroute') evictionsShortGap += 1;
            else if (cause === 'sys_only_partial') evictionsSysOnlyPartial += 1;
            else evictionsIdleTtl += 1;
          }
        }
      }

      if (currCtx > 0) {
        lastByModel.set(entry.model, { tsMs: entry.tsMs, prevCtx: currCtx, stepIndex: entry.stepIndex ?? 0 });
      }
    }
  }

  const finalAll = finalizeBuckets(byProvider.all);
  const finalGemini = finalizeBuckets(byProvider.gemini);
  const finalClaude = finalizeBuckets(byProvider.claude);

  const summaryParts = [
    safeWindowLabel('Gemini', finalGemini),
    safeWindowLabel('Claude', finalClaude),
  ].filter((x): x is string => Boolean(x));

  const longestWarmHits = [...warmHits].sort((a, b) => b.gapMs - a.gapMs).slice(0, 10);
  const recentEvictions = [...evictions].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 50);
  const sortedRug = [...rugEvents].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 400);

  const bucketsByModel = [...byModelMap.entries()]
    .map(([model, buckets]) => {
      const info = getModelInfo(model);
      return { model, label: info.displayName, color: info.color, buckets: finalizeBuckets(buckets) };
    })
    .sort((a, b) => {
      const sumA = a.buckets.reduce((acc, x) => acc + x.total, 0);
      const sumB = b.buckets.reduce((acc, x) => acc + x.total, 0);
      return sumB - sumA;
    });

  return {
    kpis: {
      longestWarmHit: longestWarmHits[0] ?? null,
      evictionsIdleTtl,
      evictionsShortGap,
      evictionsSysOnlyPartial,
      reprefillTokens,
      reprefillUsd,
      safeWindowSummary: summaryParts.length > 0 ? summaryParts.join(' · ') : 'Insufficient idle-gap data',
    },
    bucketsByProvider: {
      all: finalAll,
      gemini: finalGemini,
      claude: finalClaude,
    },
    bucketsByModel,
    rugEvents: sortedRug,
    recentEvictions,
    longestWarmHits,
  };
}

export function compute5hVelocityAndRollOff(
  transcripts: Map<string, TranscriptStats>,
  nowMs = Date.now(),
): RollOffEstimate {
  const win15Start = nowMs - 15 * 60_000;
  const win5Start = nowMs - 5 * 3600_000;
  const next1hCutoff = nowMs - 4 * 3600_000;
  const clusterMs = 5 * 60_000;

  let tokens15m = 0;
  let totalTokens15m = 0;
  let usd15m = 0;
  let next1hTokens = 0;
  let next1hUsd = 0;
  let oldestTurnMs = Infinity;
  const entries: Array<{ tsMs: number; tokens: number; usd: number }> = [];
  const clusters = new Map<number, { tokens: number; usd: number; minTs: number; maxTs: number }>();

  for (const stats of transcripts.values()) {
    if (!stats?.turnLedger) continue;
    for (const entry of stats.turnLedger) {
      if (entry.tsMs < win5Start || entry.tsMs > nowMs) continue;
      const nco = entry.inputTokens + entry.outputTokens;
      const tot = entry.inputTokens + entry.cacheReadTokens + entry.outputTokens;
      if (entry.tsMs >= win15Start && tot > 0) {
        totalTokens15m += tot;
      }
      if (nco <= 0) continue;
      const usd = estimateTokenCostUsd(entry.model, entry.inputTokens, entry.cacheReadTokens, entry.outputTokens);

      if (entry.tsMs >= win15Start) {
        tokens15m += nco;
        usd15m += usd;
      }
      if (entry.tsMs <= next1hCutoff) {
        next1hTokens += nco;
        next1hUsd += usd;
      }
      if (entry.tsMs < oldestTurnMs) {
        oldestTurnMs = entry.tsMs;
      }
      entries.push({ tsMs: entry.tsMs, tokens: nco, usd });

      const bucket = Math.floor(entry.tsMs / clusterMs) * clusterMs;
      const prev = clusters.get(bucket);
      if (prev) {
        prev.tokens += nco;
        prev.usd += usd;
        if (entry.tsMs < prev.minTs) prev.minTs = entry.tsMs;
        if (entry.tsMs > prev.maxTs) prev.maxTs = entry.tsMs;
      } else {
        clusters.set(bucket, { tokens: nco, usd, minTs: entry.tsMs, maxTs: entry.tsMs });
      }
    }
  }

  if (entries.length === 0) {
    return {
      burnVelocity15mPerMin: 0,
      burnVelocity15mTotalPerMin: Math.round(totalTokens15m / 15),
      burnVelocity15mUsdPerHr: 0,
      next1hTokens: 0,
      next1hUsd: 0,
      rollOffStartsAt: null,
      firstHourTokens: 0,
      firstHourUsd: 0,
      peakHourStartDropAt: null,
      peakHourEndDropAt: null,
      peakHourTokens: 0,
      peakHourUsd: 0,
    };
  }

  const rollOffStartsAt = new Date(oldestTurnMs + 5 * 3600_000).toISOString();
  const firstHourEndMs = oldestTurnMs + 3600_000;
  let firstHourTokens = 0;
  let firstHourUsd = 0;
  for (const t of entries) {
    if (t.tsMs >= oldestTurnMs && t.tsMs < firstHourEndMs) {
      firstHourTokens += t.tokens;
      firstHourUsd += t.usd;
    }
  }

  const sortedBuckets = [...clusters.entries()].sort((a, b) => a[0] - b[0]);
  let best: { tokens: number; usd: number; minTs: number; maxTs: number } | null = null;
  for (let i = 0; i < sortedBuckets.length; i++) {
    const startEntry = sortedBuckets[i];
    if (!startEntry) continue;
    const windowEnd = startEntry[0] + 3600_000;
    let sumTokens = 0;
    let sumUsd = 0;
    let minTs = Infinity;
    let maxTs = -Infinity;
    for (let j = i; j < sortedBuckets.length; j++) {
      const bucketEntry = sortedBuckets[j];
      if (!bucketEntry || bucketEntry[0] >= windowEnd) break;
      const b = bucketEntry[1];
      sumTokens += b.tokens;
      sumUsd += b.usd;
      if (b.minTs < minTs) minTs = b.minTs;
      if (b.maxTs > maxTs) maxTs = b.maxTs;
    }
    if (!best || sumTokens > best.tokens) {
      best = { tokens: sumTokens, usd: sumUsd, minTs, maxTs };
    }
  }

  return {
    burnVelocity15mPerMin: Math.round(tokens15m / 15),
    burnVelocity15mTotalPerMin: Math.round(totalTokens15m / 15),
    burnVelocity15mUsdPerHr: usd15m * 4,
    next1hTokens,
    next1hUsd,
    rollOffStartsAt,
    firstHourTokens,
    firstHourUsd,
    peakHourStartDropAt: best ? new Date(best.minTs + 5 * 3600_000).toISOString() : null,
    peakHourEndDropAt: best ? new Date(best.maxTs + 5 * 3600_000).toISOString() : null,
    peakHourTokens: best ? best.tokens : 0,
    peakHourUsd: best ? best.usd : 0,
  };
}

export function computeQuotaAttribution(
  conversations: ConversationSummary[],
  transcripts: Map<string, TranscriptStats>,
  opts: {
    pool: QuotaPool;
    windowHours: number;
    resetAtMs: number;
    remainingPct: number;
    nowMs?: number;
  },
): QuotaAttributionResponse {
  const nowMs = opts.nowMs ?? Date.now();
  const effectiveEndMs = Math.min(nowMs, opts.resetAtMs);
  const windowHours = Math.max(1, Math.min(720, opts.windowHours));
  const windowStartMs = opts.resetAtMs - windowHours * 3600_000 - 60_000;
  const remainingPct = Math.max(0, Math.min(100, opts.remainingPct));
  const usedPct = Math.max(0, Math.min(100, 100 - remainingPct));

  const convById = new Map<string, ConversationSummary>();
  for (const c of conversations) convById.set(c.id, c);

  let localUsd = 0;
  const byModel = new Map<string, { usd: number; turns: number }>();
  const bySession = new Map<string, { title: string; projectName: string; usd: number; turns: number }>();

  for (const conv of conversations) {
    const stats = transcripts.get(conv.id);
    if (!stats?.turnLedger) continue;
    const rootConv = convById.get(conv.rootConversationId) ?? conv;

    for (const entry of stats.turnLedger) {
      if (entry.tsMs < windowStartMs || entry.tsMs > effectiveEndMs) continue;
      const mInfo = getModelInfo(entry.model);
      if (mInfo.quotaPool !== opts.pool) continue;
      const usd = estimateTokenCostUsd(entry.model, entry.inputTokens, entry.cacheReadTokens, entry.outputTokens);
      if (usd <= 0 && entry.isCheckpoint) continue;
      localUsd += usd;

      const mAgg = byModel.get(mInfo.id) ?? { usd: 0, turns: 0 };
      mAgg.usd += usd;
      if (!entry.isCheckpoint) mAgg.turns += 1;
      byModel.set(mInfo.id, mAgg);

      const sAgg = bySession.get(rootConv.id) ?? {
        title: rootConv.title || rootConv.preview || rootConv.id.slice(0, 8),
        projectName: rootConv.projectName || 'Unassigned',
        usd: 0,
        turns: 0,
      };
      sAgg.usd += usd;
      if (!entry.isCheckpoint) sAgg.turns += 1;
      bySession.set(rootConv.id, sAgg);
    }
  }

  const impliedPoolUsd = usedPct > 0.5 && localUsd > 0 ? localUsd / (usedPct / 100) : null;

  return {
    pool: opts.pool,
    windowHours,
    windowStart: new Date(windowStartMs).toISOString(),
    now: new Date(nowMs).toISOString(),
    remainingPct,
    usedPct,
    localUsd,
    impliedPoolUsd,
    byModel: [...byModel.entries()]
      .sort((a, b) => b[1].usd - a[1].usd)
      .map(([model, agg]) => {
        const info = getModelInfo(model);
        const shareOfUsedPct = localUsd > 0 ? (agg.usd / localUsd) * 100 : 0;
        return {
          model,
          label: info.displayName,
          color: info.color,
          usd: agg.usd,
          shareOfUsedPct,
          shareOfPoolPct: impliedPoolUsd ? (agg.usd / impliedPoolUsd) * 100 : 0,
          turns: agg.turns,
        };
      }),
    bySession: [...bySession.entries()]
      .sort((a, b) => b[1].usd - a[1].usd)
      .slice(0, 20)
      .map(([conversationId, agg]) => {
        const shareOfUsedPct = localUsd > 0 ? (agg.usd / localUsd) * 100 : 0;
        return {
          conversationId,
          title: agg.title,
          projectName: agg.projectName,
          usd: agg.usd,
          shareOfUsedPct,
          shareOfPoolPct: impliedPoolUsd ? (agg.usd / impliedPoolUsd) * 100 : 0,
          turns: agg.turns,
        };
      }),
  };
}

export function computeUsageAnalytics(
  conversations: ConversationSummary[],
  transcripts: Map<string, TranscriptStats>,
  window: AnalyticsWindow,
  nowMs = Date.now(),
  extraQuotaEvents: QuotaHitEvent[] = [],
  tzOffsetMinRaw = 0,
): UsageAnalyticsResponse {
  const tzOffsetMin = clampTzOffset(tzOffsetMinRaw);
  const parsedWindow = parseTimeRange(window) ?? parseTimeRange('7d')!;
  const normalizedWindow = parsedWindow.range;
  const span = parsedWindow.durationMs;
  const cutoffMs = span !== null ? nowMs - span : null;
  const { bucketMs, granularity, includeDateInLabel } = resolveAnalyticsBucketConfig(span);

  const byModel = new Map<string, MutableAgg>();
  const byProject = new Map<string, MutableAgg>();
  const byOrigin = new Map<string, MutableAgg>();
  const familiesMap = new Map<string, { key: string; label: string; color: string }>();
  const buckets = new Map<number, UsageTimelineBucket>();
  const treeUsage = new Map<string, TopSessionUsage>();
  const treeHitTotals = new Map<string, { inp: number; cr: number }>();
  const quotaHitEvents: QuotaHitEvent[] = [];

  const convById = new Map<string, ConversationSummary>();
  for (const c of conversations) convById.set(c.id, c);

  let turns = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let nonCachedAndOutput = 0;
  let hitInput = 0;
  let hitCacheRead = 0;
  let compactions = 0;
  let quotaHits = 0;
  let estimatedUsd = 0;
  let usdGemini = 0;
  let usd3p = 0;

  // Pre-seed timeline buckets for finite windows in local browser timezone
  // (cap at 180 pre-seeded buckets so e.g. 365d stays lightweight)
  if (cutoffMs !== null) {
    const start = bucketStartMs(cutoffMs, bucketMs, granularity, tzOffsetMin);
    const end = bucketStartMs(nowMs, bucketMs, granularity, tzOffsetMin);
    const estCount = Math.floor((end - start) / bucketMs) + 1;
    if (estCount <= 180) {
      for (let t = start; t <= end; t += bucketMs) {
        buckets.set(t, {
          bucketKey: new Date(t).toISOString(),
          label: formatBucketLabel(t, granularity, tzOffsetMin, includeDateInLabel),
          tsMs: t,
          totalNonCachedAndOutput: 0,
          totalOutput: 0,
          totalTokens: 0,
          totalUsd: 0,
          turns: 0,
          byFamily: {},
          byFamilyUsd: {},
          quotaHits: 0,
        });
      }
    }
  }

  let projectColorIdx = 0;
  const projectColors = new Map<string, string>();
  const getProjectColor = (key: string) => {
    let c = projectColors.get(key);
    if (!c) {
      c = PROJECT_COLORS[projectColorIdx % PROJECT_COLORS.length]!;
      projectColorIdx += 1;
      projectColors.set(key, c);
    }
    return c;
  };

  const getOrCreateBucket = (bk: number): UsageTimelineBucket => {
    let b = buckets.get(bk);
    if (!b) {
      b = {
        bucketKey: new Date(bk).toISOString(),
        label: formatBucketLabel(bk, granularity, tzOffsetMin, includeDateInLabel),
        tsMs: bk,
        totalNonCachedAndOutput: 0,
        totalOutput: 0,
        totalTokens: 0,
        totalUsd: 0,
        turns: 0,
        byFamily: {},
        byFamilyUsd: {},
        quotaHits: 0,
      };
      buckets.set(bk, b);
    }
    return b;
  };

  const getOrCreateTreeUsage = (rootConv: ConversationSummary): TopSessionUsage => {
    let tu = treeUsage.get(rootConv.id);
    if (!tu) {
      tu = {
        conversationId: rootConv.id,
        title: rootConv.title || rootConv.preview || rootConv.id.slice(0, 8),
        projectName: rootConv.projectName || 'Unassigned',
        relation: rootConv.relation,
        latestModel: rootConv.latestModel,
        hasSwarm: rootConv.hasSwarm,
        childCount: rootConv.childIds.length + rootConv.sideQuestionIds.length,
        turns: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        nonCachedAndOutput: 0,
        totalTokens: 0,
        cacheHitPct: 0,
        estimatedUsd: 0,
        estimatedUsdGemini: 0,
        estimatedUsd3p: 0,
        compactions: 0,
        quotaHits: 0,
      };
      treeUsage.set(rootConv.id, tu);
    }
    return tu;
  };

  for (const conv of conversations) {
    const stats = transcripts.get(conv.id);
    if (!stats) continue;

    const rootConv = convById.get(conv.rootConversationId) ?? conv;

    for (const q of stats.quotaHits ?? []) {
      const qMs = Date.parse(q.timestamp);
      if (cutoffMs !== null && (!Number.isFinite(qMs) || qMs < cutoffMs)) continue;
      quotaHitEvents.push({
        ...q,
        conversationTitle: conv.title || conv.agentName || conv.id.slice(0, 8),
      });
    }

    for (const entry of stats.turnLedger) {
      if (cutoffMs !== null && entry.tsMs < cutoffMs) continue;

      if (entry.isQuotaError) {
        quotaHits += 1;
        const bk = bucketStartMs(entry.tsMs, bucketMs, granularity, tzOffsetMin);
        getOrCreateBucket(bk).quotaHits += 1;
        getOrCreateTreeUsage(rootConv).quotaHits += 1;
      }

      if (entry.isCheckpoint) {
        compactions += 1;
        getOrCreateTreeUsage(rootConv).compactions += 1;
      }

      if (!entry.isCheckpoint && (entry.inputTokens > 0 || entry.cacheReadTokens > 0 || entry.outputTokens > 0)) {
        turns += 1;
        hitInput += entry.inputTokens;
        hitCacheRead += entry.cacheReadTokens;
      }

      const nco = entry.inputTokens + entry.outputTokens;
      const tot = entry.inputTokens + entry.cacheReadTokens + entry.outputTokens;
      inputTokens += entry.inputTokens;
      cacheReadTokens += entry.cacheReadTokens;
      outputTokens += entry.outputTokens;
      nonCachedAndOutput += nco;

      if (nco === 0 && tot === 0 && !entry.isCheckpoint) continue;

      const mInfo = getModelInfo(entry.model);
      const usd = estimateTokenCostUsd(entry.model, entry.inputTokens, entry.cacheReadTokens, entry.outputTokens);
      estimatedUsd += usd;
      if (mInfo.quotaPool === '3p') usd3p += usd;
      else usdGemini += usd;

      if (!familiesMap.has(mInfo.familyKey)) {
        familiesMap.set(mInfo.familyKey, { key: mInfo.familyKey, label: mInfo.family, color: mInfo.color });
      }

      // By Model (with effort tier)
      let mAgg = byModel.get(mInfo.id);
      if (!mAgg) {
        mAgg = {
          key: mInfo.id,
          label: mInfo.displayName,
          color: mInfo.color,
          quotaPool: mInfo.quotaPool,
          turns: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          nonCachedAndOutput: 0,
          totalTokens: 0,
          estimatedUsd: 0,
          estimatedUsdGemini: 0,
          estimatedUsd3p: 0,
          hitInput: 0,
          hitCacheRead: 0,
        };
        byModel.set(mInfo.id, mAgg);
      }
      if (!entry.isCheckpoint) {
        mAgg.turns += 1;
        mAgg.hitInput += entry.inputTokens;
        mAgg.hitCacheRead += entry.cacheReadTokens;
      }
      mAgg.inputTokens += entry.inputTokens;
      mAgg.cacheReadTokens += entry.cacheReadTokens;
      mAgg.outputTokens += entry.outputTokens;
      mAgg.nonCachedAndOutput += nco;
      mAgg.totalTokens += tot;
      mAgg.estimatedUsd += usd;
      if (mInfo.quotaPool === '3p') mAgg.estimatedUsd3p += usd;
      else mAgg.estimatedUsdGemini += usd;

      // By Project (inherit from root conversation when subagent/worker lacks projectId)
      const projConv = conv.projectId ? conv : rootConv;
      const projLabel = projConv.projectName || 'Unassigned';
      const pKey = projConv.projectId || `name:${projLabel.toLowerCase()}`;
      let pAgg = byProject.get(pKey);
      if (!pAgg) {
        pAgg = {
          key: pKey,
          label: projLabel,
          color: getProjectColor(pKey),
          turns: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          nonCachedAndOutput: 0,
          totalTokens: 0,
          estimatedUsd: 0,
          estimatedUsdGemini: 0,
          estimatedUsd3p: 0,
          hitInput: 0,
          hitCacheRead: 0,
        };
        byProject.set(pKey, pAgg);
      }
      if (!entry.isCheckpoint) {
        pAgg.turns += 1;
        pAgg.hitInput += entry.inputTokens;
        pAgg.hitCacheRead += entry.cacheReadTokens;
      }
      pAgg.inputTokens += entry.inputTokens;
      pAgg.cacheReadTokens += entry.cacheReadTokens;
      pAgg.outputTokens += entry.outputTokens;
      pAgg.nonCachedAndOutput += nco;
      pAgg.totalTokens += tot;
      pAgg.estimatedUsd += usd;
      if (mInfo.quotaPool === '3p') pAgg.estimatedUsd3p += usd;
      else pAgg.estimatedUsdGemini += usd;

      // By Origin
      const oKey = conv.relation;
      const oMeta = ORIGIN_META[oKey] ?? { label: oKey, color: '#94a3b8' };
      let oAgg = byOrigin.get(oKey);
      if (!oAgg) {
        oAgg = {
          key: oKey,
          label: oMeta.label,
          color: oMeta.color,
          turns: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          nonCachedAndOutput: 0,
          totalTokens: 0,
          estimatedUsd: 0,
          estimatedUsdGemini: 0,
          estimatedUsd3p: 0,
          hitInput: 0,
          hitCacheRead: 0,
        };
        byOrigin.set(oKey, oAgg);
      }
      if (!entry.isCheckpoint) {
        oAgg.turns += 1;
        oAgg.hitInput += entry.inputTokens;
        oAgg.hitCacheRead += entry.cacheReadTokens;
      }
      oAgg.inputTokens += entry.inputTokens;
      oAgg.cacheReadTokens += entry.cacheReadTokens;
      oAgg.outputTokens += entry.outputTokens;
      oAgg.nonCachedAndOutput += nco;
      oAgg.totalTokens += tot;
      oAgg.estimatedUsd += usd;
      if (mInfo.quotaPool === '3p') oAgg.estimatedUsd3p += usd;
      else oAgg.estimatedUsdGemini += usd;

      // Timeline bucket (local timezone)
      const bk = bucketStartMs(entry.tsMs, bucketMs, granularity, tzOffsetMin);
      const b = getOrCreateBucket(bk);
      if (!entry.isCheckpoint) b.turns += 1;
      b.totalNonCachedAndOutput += nco;
      b.totalOutput += entry.outputTokens;
      b.totalTokens += tot;
      b.totalUsd += usd;
      b.byFamily[mInfo.familyKey] = (b.byFamily[mInfo.familyKey] ?? 0) + nco;
      b.byFamilyUsd[mInfo.familyKey] = (b.byFamilyUsd[mInfo.familyKey] ?? 0) + usd;

      // Tree rollup
      const tu = getOrCreateTreeUsage(rootConv);
      if (!entry.isCheckpoint) {
        tu.turns += 1;
        const th = treeHitTotals.get(rootConv.id) ?? { inp: 0, cr: 0 };
        th.inp += entry.inputTokens;
        th.cr += entry.cacheReadTokens;
        treeHitTotals.set(rootConv.id, th);
      }
      tu.inputTokens += entry.inputTokens;
      tu.cacheReadTokens += entry.cacheReadTokens;
      tu.outputTokens += entry.outputTokens;
      tu.nonCachedAndOutput += nco;
      tu.totalTokens += tot;
      tu.estimatedUsd += usd;
      if (mInfo.quotaPool === '3p') tu.estimatedUsd3p += usd;
      else tu.estimatedUsdGemini += usd;
    }
  }

  for (const [id, tu] of treeUsage.entries()) {
    const th = treeHitTotals.get(id);
    if (th && th.inp + th.cr > 0) {
      tu.cacheHitPct = Math.round((th.cr / (th.inp + th.cr)) * 1000) / 10;
    }
  }

  for (const ev of extraQuotaEvents) {
    const ms = Date.parse(ev.timestamp);
    if (cutoffMs !== null && (!Number.isFinite(ms) || ms < cutoffMs)) continue;
    quotaHitEvents.push(ev);
  }

  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const totalPrompt = hitInput + hitCacheRead;
  const cacheHitPct = totalPrompt > 0 ? Math.round((hitCacheRead / totalPrompt) * 1000) / 10 : 0;

  return {
    window: normalizedWindow,
    generatedAt: new Date(nowMs).toISOString(),
    cutoffAt: cutoffMs !== null ? new Date(cutoffMs).toISOString() : null,
    tzOffsetMin,
    kpis: {
      turns,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      nonCachedAndOutput,
      totalTokens,
      cacheHitPct,
      compactions,
      quotaHits,
      estimatedUsd,
      usdByPool: {
        gemini: usdGemini,
        '3p': usd3p,
      },
    },
    byModel: finalizeBreakdown(byModel, nonCachedAndOutput),
    byProject: finalizeBreakdown(byProject, nonCachedAndOutput),
    byOrigin: finalizeBreakdown(byOrigin, nonCachedAndOutput),
    families: [...familiesMap.values()],
    timelineBuckets: [...buckets.values()].sort((a, b) => a.tsMs - b.tsMs),
    quotaHitEvents: quotaHitEvents.sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
    topSessions: [...treeUsage.values()]
      .sort((a, b) => b.estimatedUsd - a.estimatedUsd || b.nonCachedAndOutput - a.nonCachedAndOutput)
      .slice(0, 10),
    cacheTtl: computeCacheTtlInsights(conversations, transcripts, cutoffMs),
    velocity: compute5hVelocityAndRollOff(transcripts, nowMs),
  };
}
