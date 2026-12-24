import type {
  AnalyticsWindow,
  ConversationSummary,
  QuotaHitEvent,
  TopSessionUsage,
  UsageAnalyticsResponse,
  UsageBreakdownItem,
  UsageTimelineBucket,
} from '@agy-dashboard/shared';
import { getModelInfo } from '@agy-dashboard/shared';
import type { TranscriptStats } from './transcriptIndex.js';

const WINDOW_MS: Record<AnalyticsWindow, number | null> = {
  '5h': 5 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  all: null,
};

const ORIGIN_META: Record<string, { label: string; color: string }> = {
  main: { label: 'Main Chats', color: '#60a5fa' },
  subagent: { label: 'Subagents', color: '#818cf8' },
  swarm_worker: { label: 'Swarm Workers', color: '#38bdf8' },
  side_question: { label: 'Side Questions', color: '#a78bfa' },
};

const PROJECT_COLORS = ['#60a5fa', '#818cf8', '#38bdf8', '#7aae66', '#cab43e', '#a78bfa', '#94a3b8'];

interface MutableAgg {
  key: string;
  label: string;
  color: string;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput: number;
  totalTokens: number;
}

function finalizeBreakdown(map: Map<string, MutableAgg>, denom: number): UsageBreakdownItem[] {
  return [...map.values()]
    .sort((a, b) => b.nonCachedAndOutput - a.nonCachedAndOutput)
    .map((item) => ({
      ...item,
      sharePct: denom > 0 ? Math.round((item.nonCachedAndOutput / denom) * 1000) / 10 : 0,
    }));
}

function bucketStartMs(tsMs: number, hourly: boolean): number {
  const d = new Date(tsMs);
  if (hourly) {
    d.setUTCMinutes(0, 0, 0);
  } else {
    d.setUTCHours(0, 0, 0, 0);
  }
  return d.getTime();
}

function formatBucketLabel(ms: number, hourly: boolean): string {
  const d = new Date(ms);
  if (hourly) {
    return `${String(d.getUTCHours()).padStart(2, '0')}:00`;
  }
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

export function computeUsageAnalytics(
  conversations: ConversationSummary[],
  transcripts: Map<string, TranscriptStats>,
  window: AnalyticsWindow,
  nowMs = Date.now(),
  extraQuotaEvents: QuotaHitEvent[] = [],
): UsageAnalyticsResponse {
  const span = WINDOW_MS[window];
  const cutoffMs = span !== null ? nowMs - span : null;
  const hourly = window === '5h' || window === '24h';

  const byModel = new Map<string, MutableAgg>();
  const byProject = new Map<string, MutableAgg>();
  const byOrigin = new Map<string, MutableAgg>();
  const familiesMap = new Map<string, { key: string; label: string; color: string }>();
  const buckets = new Map<number, UsageTimelineBucket>();
  const treeUsage = new Map<string, TopSessionUsage>();
  const quotaHitEvents: QuotaHitEvent[] = [];

  const convById = new Map<string, ConversationSummary>();
  for (const c of conversations) convById.set(c.id, c);

  let turns = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let nonCachedAndOutput = 0;
  let compactions = 0;
  let quotaHits = 0;

  // Pre-seed timeline buckets for 5h / 24h / 7d so charts have no awkward gaps
  if (cutoffMs !== null) {
    const step = hourly ? 3600_000 : 86_400_000;
    const start = bucketStartMs(cutoffMs, hourly);
    const end = bucketStartMs(nowMs, hourly);
    for (let t = start; t <= end; t += step) {
      buckets.set(t, {
        bucketKey: new Date(t).toISOString(),
        label: formatBucketLabel(t, hourly),
        tsMs: t,
        totalNonCachedAndOutput: 0,
        totalOutput: 0,
        totalTokens: 0,
        turns: 0,
        byFamily: {},
        quotaHits: 0,
      });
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

  for (const conv of conversations) {
    const stats = transcripts.get(conv.id);
    if (!stats) continue;

    const rootConv = convById.get(conv.rootConversationId) ?? conv;

    for (const q of stats.quotaHits) {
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
        const bk = bucketStartMs(entry.tsMs, hourly);
        const existingB = buckets.get(bk);
        if (existingB) existingB.quotaHits += 1;
        const tu = treeUsage.get(rootConv.id);
        if (tu) tu.quotaHits += 1;
      }

      if (entry.isCheckpoint) {
        compactions += 1;
        const tu = treeUsage.get(rootConv.id);
        if (tu) tu.compactions += 1;
      }

      if (!entry.isCheckpoint && (entry.inputTokens > 0 || entry.cacheReadTokens > 0 || entry.outputTokens > 0)) {
        turns += 1;
      }

      const nco = entry.inputTokens + entry.outputTokens;
      const tot = entry.inputTokens + entry.cacheReadTokens + entry.outputTokens;
      inputTokens += entry.inputTokens;
      cacheReadTokens += entry.cacheReadTokens;
      outputTokens += entry.outputTokens;
      nonCachedAndOutput += nco;

      if (nco === 0 && tot === 0 && !entry.isCheckpoint) continue;

      const mInfo = getModelInfo(entry.model);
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
          turns: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          nonCachedAndOutput: 0,
          totalTokens: 0,
        };
        byModel.set(mInfo.id, mAgg);
      }
      if (!entry.isCheckpoint) mAgg.turns += 1;
      mAgg.inputTokens += entry.inputTokens;
      mAgg.cacheReadTokens += entry.cacheReadTokens;
      mAgg.outputTokens += entry.outputTokens;
      mAgg.nonCachedAndOutput += nco;
      mAgg.totalTokens += tot;

      // By Project
      const pKey = conv.projectId || 'unassigned';
      let pAgg = byProject.get(pKey);
      if (!pAgg) {
        pAgg = {
          key: pKey,
          label: conv.projectName || 'Unassigned',
          color: getProjectColor(pKey),
          turns: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          nonCachedAndOutput: 0,
          totalTokens: 0,
        };
        byProject.set(pKey, pAgg);
      }
      if (!entry.isCheckpoint) pAgg.turns += 1;
      pAgg.inputTokens += entry.inputTokens;
      pAgg.cacheReadTokens += entry.cacheReadTokens;
      pAgg.outputTokens += entry.outputTokens;
      pAgg.nonCachedAndOutput += nco;
      pAgg.totalTokens += tot;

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
        };
        byOrigin.set(oKey, oAgg);
      }
      if (!entry.isCheckpoint) oAgg.turns += 1;
      oAgg.inputTokens += entry.inputTokens;
      oAgg.cacheReadTokens += entry.cacheReadTokens;
      oAgg.outputTokens += entry.outputTokens;
      oAgg.nonCachedAndOutput += nco;
      oAgg.totalTokens += tot;

      // Timeline bucket
      const bk = bucketStartMs(entry.tsMs, hourly);
      let b = buckets.get(bk);
      if (!b) {
        b = {
          bucketKey: new Date(bk).toISOString(),
          label: formatBucketLabel(bk, hourly),
          tsMs: bk,
          totalNonCachedAndOutput: 0,
          totalOutput: 0,
          totalTokens: 0,
          turns: 0,
          byFamily: {},
          quotaHits: 0,
        };
        buckets.set(bk, b);
      }
      if (!entry.isCheckpoint) b.turns += 1;
      b.totalNonCachedAndOutput += nco;
      b.totalOutput += entry.outputTokens;
      b.totalTokens += tot;
      b.byFamily[mInfo.familyKey] = (b.byFamily[mInfo.familyKey] ?? 0) + nco;

      // Tree rollup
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
          compactions: 0,
          quotaHits: 0,
        };
        treeUsage.set(rootConv.id, tu);
      }
      if (!entry.isCheckpoint) tu.turns += 1;
      tu.inputTokens += entry.inputTokens;
      tu.cacheReadTokens += entry.cacheReadTokens;
      tu.outputTokens += entry.outputTokens;
      tu.nonCachedAndOutput += nco;
      tu.totalTokens += tot;
    }
  }

  for (const ev of extraQuotaEvents) {
    const ms = Date.parse(ev.timestamp);
    if (cutoffMs !== null && (!Number.isFinite(ms) || ms < cutoffMs)) continue;
    quotaHitEvents.push(ev);
  }

  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const totalPrompt = inputTokens + cacheReadTokens;
  const cacheHitPct = totalPrompt > 0 ? Math.round((cacheReadTokens / totalPrompt) * 1000) / 10 : 0;

  return {
    window,
    generatedAt: new Date(nowMs).toISOString(),
    cutoffAt: cutoffMs !== null ? new Date(cutoffMs).toISOString() : null,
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
    },
    byModel: finalizeBreakdown(byModel, nonCachedAndOutput),
    byProject: finalizeBreakdown(byProject, nonCachedAndOutput),
    byOrigin: finalizeBreakdown(byOrigin, nonCachedAndOutput),
    families: [...familiesMap.values()],
    timelineBuckets: [...buckets.values()].sort((a, b) => a.tsMs - b.tsMs),
    quotaHitEvents: quotaHitEvents.sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
    topSessions: [...treeUsage.values()]
      .sort((a, b) => b.nonCachedAndOutput - a.nonCachedAndOutput)
      .slice(0, 10),
  };
}
