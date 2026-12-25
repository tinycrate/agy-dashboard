import { describe, expect, it } from 'vitest';
import { type ConversationSummary, parseTimeRange } from '@agy-dashboard/shared';
import {
  compute5hVelocityAndRollOff,
  computeCacheTtlInsights,
  computeQuotaAttribution,
  computeUsageAnalytics,
  resolveAnalyticsBucketConfig,
} from '../readers/analyticsEngine.js';
import type { TranscriptStats } from '../readers/transcriptIndex.js';

function makeConv(id: string, relation: ConversationSummary['relation'], parentId: string | null, rootId: string): ConversationSummary {
  return {
    id,
    title: id,
    preview: '',
    projectId: 'p1',
    projectName: 'Demo',
    workspaceUris: [],
    status: 'IDLE',
    notFullyIdle: false,
    killed: false,
    parentConversationId: parentId,
    rootConversationId: rootId,
    relation,
    agentName: null,
    subagentRole: null,
    subagentTypeName: null,
    subagentState: null,
    spawnStepIndex: null,
    nestingDepth: parentId ? 1 : 0,
    stepCount: 10,
    firstStepAt: '2026-12-24T09:00:00Z',
    lastStepAt: '2026-12-24T10:00:00Z',
    lastModifiedTime: '2026-12-24T10:00:00Z',
    lastUserInputTime: null,
    markedAsUnread: false,
    planExecute: false,
    isMultiModel: false,
    latestModel: 'gemini-4-neon-high',
    modelsUsed: ['gemini-4-neon-high'],
    cacheHitByModel: [],
    latestActivity: null,
    activeBackgroundTask: null,
    stalled: false,
    stalledForSec: null,
    consecutiveErrorCount: 0,
    burn10mNonCachedAndOutput: 0,
    contextMetrics: {
      currentContextTokens: 0,
      latestInputTokens: 0,
      latestCacheReadTokens: 0,
      latestOutputTokens: 0,
      contextLimit: 512_000,
      softCompactionLimit: 500_000,
      utilizationPct: 0,
      cacheHitPct: 0,
      latestTurnCacheHitPct: 0,
      compactionCount: 0,
      justCompacted: false,
      lastCheckpointSummaryTokens: null,
    },
    cumulativeTokens: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, nonCachedAndOutput: 0, turns: 0 },
    rolledUpTokens: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, nonCachedAndOutput: 0, turns: 0 },
    errorCount: 0,
    quotaHitCount: 0,
    hasSwarm: false,
    swarmId: null,
    swarmTitle: null,
    childIds: parentId ? [] : ['child-1'],
    sideQuestionIds: [],
  };
}

describe('computeUsageAnalytics, Cache TTL, Velocity & Quota Attribution', () => {
  it('filters rolling windows, computes USD pools, per-model hit %, and respects tzOffsetMin', () => {
    const now = Date.parse('2026-12-24T10:00:00Z');
    const convs = [
      makeConv('root-1', 'main', null, 'root-1'),
      makeConv('child-1', 'subagent', 'root-1', 'root-1'),
    ];

    const tr = new Map<string, TranscriptStats>();
    tr.set('root-1', {
      turnLedger: [
        { stepIndex: 1, tsMs: now - 1 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500, isCheckpoint: false, isQuotaError: false },
        { stepIndex: 2, tsMs: now - 10 * 3600_000, model: 'claude-sonnet-5-5-medium', inputTokens: 2000, cacheReadTokens: 0, outputTokens: 500, isCheckpoint: false, isQuotaError: true },
      ],
      quotaHits: [{ conversationId: 'root-1', conversationTitle: 'root-1', stepIndex: 5, timestamp: new Date(now - 10 * 3600_000).toISOString(), model: 'claude-sonnet-5-5-medium', snippet: '429', source: 'transcript' }],
    } as unknown as TranscriptStats);

    tr.set('child-1', {
      turnLedger: [
        { stepIndex: 1, tsMs: now - 2 * 3600_000, model: 'gemini-4-hydrogen-low', inputTokens: 3000, cacheReadTokens: 1000, outputTokens: 1000, isCheckpoint: true, isQuotaError: false },
      ],
      quotaHits: [],
    } as unknown as TranscriptStats);

    const w5 = computeUsageAnalytics(convs, tr, '5h', now, [], -480);
    expect(w5.tzOffsetMin).toBe(-480);
    expect(w5.kpis.turns).toBe(1);
    expect(w5.kpis.nonCachedAndOutput).toBe(5500);
    expect(w5.kpis.compactions).toBe(1);
    expect(w5.kpis.estimatedUsd).toBeGreaterThan(0);
    expect(w5.kpis.usdByPool.gemini).toBeGreaterThan(0);
    expect(w5.kpis.usdByPool['3p']).toBe(0);
    const neonRow = w5.byModel.find((m) => m.key === 'gemini-4-neon-high')!;
    expect(neonRow.cacheHitPct).toBeCloseTo(90.0, 1);
    expect(neonRow.estimatedUsdGemini).toBeCloseTo(neonRow.estimatedUsd, 6);
    expect(neonRow.estimatedUsd3p).toBe(0);
    const w5SumModelGem = w5.byModel.reduce((s, m) => s + m.estimatedUsdGemini, 0);
    const w5SumModel3p = w5.byModel.reduce((s, m) => s + m.estimatedUsd3p, 0);
    expect(w5SumModelGem).toBeCloseTo(w5.kpis.usdByPool.gemini, 6);
    expect(w5SumModel3p).toBeCloseTo(w5.kpis.usdByPool['3p'], 6);
    const w5SumProjGem = w5.byProject.reduce((s, p) => s + p.estimatedUsdGemini, 0);
    const w5SumProj3p = w5.byProject.reduce((s, p) => s + p.estimatedUsd3p, 0);
    expect(w5SumProjGem).toBeCloseTo(w5.kpis.usdByPool.gemini, 6);
    expect(w5SumProj3p).toBeCloseTo(w5.kpis.usdByPool['3p'], 6);

    const w24 = computeUsageAnalytics(convs, tr, '24h', now);
    expect(w24.kpis.turns).toBe(2);
    expect(w24.kpis.usdByPool['3p']).toBeGreaterThan(0);
    expect(w24.kpis.quotaHits).toBe(1);
    const w24SumProjGem = w24.byProject.reduce((s, p) => s + p.estimatedUsdGemini, 0);
    const w24SumProj3p = w24.byProject.reduce((s, p) => s + p.estimatedUsd3p, 0);
    expect(w24SumProjGem).toBeCloseTo(w24.kpis.usdByPool.gemini, 6);
    expect(w24SumProj3p).toBeCloseTo(w24.kpis.usdByPool['3p'], 6);
    const w24SumModelGem = w24.byModel.reduce((s, m) => s + m.estimatedUsdGemini, 0);
    const w24SumModel3p = w24.byModel.reduce((s, m) => s + m.estimatedUsd3p, 0);
    expect(w24SumModelGem).toBeCloseTo(w24.kpis.usdByPool.gemini, 6);
    expect(w24SumModel3p).toBeCloseTo(w24.kpis.usdByPool['3p'], 6);
    const claudeRow = w24.byModel.find((m) => m.key === 'claude-sonnet-5-5-medium')!;
    expect(claudeRow.estimatedUsdGemini).toBe(0);
    expect(claudeRow.estimatedUsd3p).toBeCloseTo(claudeRow.estimatedUsd, 6);
  });

  it('classifies Cache TTL events accurately while excluding turn 1, switches, and post-checkpoint turns', () => {
    const base = Date.parse('2026-12-24T08:00:00Z');
    const convs = [makeConv('c1', 'main', null, 'c1')];
    const tr = new Map<string, TranscriptStats>();
    tr.set('c1', {
      turnLedger: [
        // Turn 1 (excluded from eviction metrics)
        { stepIndex: 1, tsMs: base, model: 'gemini-4-neon-high', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 100, isCheckpoint: false, isQuotaError: false },
        // Warm hit after 10m
        { stepIndex: 2, tsMs: base + 10 * 60_000, model: 'gemini-4-neon-high', inputTokens: 5_000, cacheReadTokens: 95_000, outputTokens: 100, isCheckpoint: false, isQuotaError: false },
        // Short-gap <1m cold miss (reroute)
        { stepIndex: 3, tsMs: base + 10 * 60_000 + 20_000, model: 'gemini-4-neon-high', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 100, isCheckpoint: false, isQuotaError: false },
        // Partial sys-only hit after 20m
        { stepIndex: 4, tsMs: base + 31 * 60_000, model: 'gemini-4-neon-high', inputTokens: 92_000, cacheReadTokens: 8_000, outputTokens: 100, isCheckpoint: false, isQuotaError: false },
        // CHECKPOINT resets history
        { stepIndex: 5, tsMs: base + 35 * 60_000, model: 'gemini-4-neon-high', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 2000, isCheckpoint: true, isQuotaError: false },
        // First turn after compaction (excluded!)
        { stepIndex: 6, tsMs: base + 36 * 60_000, model: 'gemini-4-neon-high', inputTokens: 15_000, cacheReadTokens: 0, outputTokens: 100, isCheckpoint: false, isQuotaError: false },
        // Full idle TTL miss after 45m
        { stepIndex: 7, tsMs: base + 81 * 60_000, model: 'gemini-4-neon-high', inputTokens: 15_000, cacheReadTokens: 0, outputTokens: 100, isCheckpoint: false, isQuotaError: false },
      ],
      quotaHits: [],
    } as unknown as TranscriptStats);

    const ttl = computeCacheTtlInsights(convs, tr, null);
    expect(ttl.kpis.longestWarmHit?.gapMs).toBe(10 * 60_000);
    expect(ttl.kpis.evictionsShortGap).toBe(1);
    expect(ttl.kpis.evictionsSysOnlyPartial).toBe(1);
    expect(ttl.kpis.evictionsIdleTtl).toBe(1);
    expect(ttl.kpis.reprefillTokens).toBe(100_000 + 92_000 + 15_000);
  });

  it('computes 5h velocity, roll-off estimate, and quota attribution accurately', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    const convs = [makeConv('c1', 'main', null, 'c1')];
    const tr = new Map<string, TranscriptStats>();
    tr.set('c1', {
      turnLedger: [
        { stepIndex: 1, tsMs: now - 4 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 100_000, isCheckpoint: false, isQuotaError: false },
        { stepIndex: 2, tsMs: now - 5 * 60_000, model: 'gemini-4-neon-high', inputTokens: 30_000, cacheReadTokens: 120_000, outputTokens: 0, isCheckpoint: false, isQuotaError: false },
        { stepIndex: 3, tsMs: now - 5 * 60_000, model: 'claude-opus-5-5-high', inputTokens: 500_000, cacheReadTokens: 0, outputTokens: 0, isCheckpoint: false, isQuotaError: false },
      ],
      quotaHits: [],
    } as unknown as TranscriptStats);

    const vel = compute5hVelocityAndRollOff(tr, now);
    expect(vel.burnVelocity15mPerMin).toBeGreaterThan(0);
    expect(vel.burnVelocity15mTotalPerMin).toBe(Math.round((30_000 + 120_000 + 500_000) / 15));
    expect(vel.next1hTokens).toBe(1_100_000);
    expect(vel.rollOffStartsAt).toBe(new Date(now - 4 * 3600_000 + 5 * 3600_000).toISOString());
    expect(vel.firstHourTokens).toBe(1_100_000);
    expect(vel.peakHourTokens).toBe(1_100_000);
    expect(vel.peakHourEndDropAt).toBe(new Date(now - 4 * 3600_000 + 5 * 3600_000).toISOString());

    const attr = computeQuotaAttribution(convs, tr, {
      pool: 'gemini',
      windowHours: 5,
      resetAtMs: now + 3600_000,
      remainingPct: 50,
      nowMs: now,
    });
    expect(attr.usedPct).toBe(50);
    // Only Gemini tokens counted in gemini pool: 1.03M * $3 + 0.12M * $0.15 (cache read) + 0.1M * $15 = $4.608
    expect(attr.localUsd).toBeCloseTo(4.608, 3);
    expect(attr.impliedPoolUsd).toBeCloseTo(9.216, 3);
  });

  it('handles next1h without skipping small earlier turns, fresh <4h sessions, and empty ledgers', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');

    // 1. Small earlier turns (4.5h ago), mid turn (3h ago), heavy 1h peak (2h & 1.5h ago)
    const trMixed = new Map<string, TranscriptStats>();
    trMixed.set('c1', {
      turnLedger: [
        { stepIndex: 1, tsMs: now - 4.5 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 5_000, isCheckpoint: false, isQuotaError: false },
        { stepIndex: 2, tsMs: now - 4.2 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 15_000, cacheReadTokens: 0, outputTokens: 0, isCheckpoint: false, isQuotaError: false },
        { stepIndex: 3, tsMs: now - 3 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0, isCheckpoint: false, isQuotaError: false },
        { stepIndex: 4, tsMs: now - 2 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 600_000, cacheReadTokens: 0, outputTokens: 50_000, isCheckpoint: false, isQuotaError: false },
        { stepIndex: 5, tsMs: now - 1.5 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 400_000, cacheReadTokens: 0, outputTokens: 50_000, isCheckpoint: false, isQuotaError: false },
      ],
      quotaHits: [],
    } as unknown as TranscriptStats);
    const mixed = compute5hVelocityAndRollOff(trMixed, now);
    expect(mixed.next1hTokens).toBe(40_000);
    expect(mixed.rollOffStartsAt).toBe(new Date(now - 4.5 * 3600_000 + 5 * 3600_000).toISOString());
    expect(mixed.firstHourTokens).toBe(40_000);
    expect(mixed.peakHourTokens).toBe(1_100_000);
    expect(mixed.peakHourStartDropAt).toBe(new Date(now - 2 * 3600_000 + 5 * 3600_000).toISOString());
    expect(mixed.peakHourEndDropAt).toBe(new Date(now - 1.5 * 3600_000 + 5 * 3600_000).toISOString());

    // 2. Fresh session: all turns < 4h old
    const trFresh = new Map<string, TranscriptStats>();
    trFresh.set('c1', {
      turnLedger: [
        { stepIndex: 1, tsMs: now - 3 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 120_000, cacheReadTokens: 0, outputTokens: 10_000, isCheckpoint: false, isQuotaError: false },
        { stepIndex: 2, tsMs: now - 2.5 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 80_000, cacheReadTokens: 0, outputTokens: 0, isCheckpoint: false, isQuotaError: false },
      ],
      quotaHits: [],
    } as unknown as TranscriptStats);
    const fresh = compute5hVelocityAndRollOff(trFresh, now);
    expect(fresh.next1hTokens).toBe(0);
    expect(fresh.rollOffStartsAt).toBe(new Date(now - 3 * 3600_000 + 5 * 3600_000).toISOString());
    expect(fresh.firstHourTokens).toBe(210_000);
    expect(fresh.peakHourTokens).toBe(210_000);

    // 3. Empty ledger
    const empty = compute5hVelocityAndRollOff(new Map(), now);
    expect(empty).toEqual({
      burnVelocity15mPerMin: 0,
      burnVelocity15mTotalPerMin: 0,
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
    });
  });

  it('records early quotaHits/compactions before any token turn and caps past-reset attribution', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    const convs = [makeConv('c1', 'main', null, 'c1')];
    const tr = new Map<string, TranscriptStats>();
    tr.set('c1', {
      turnLedger: [
        { stepIndex: 0, tsMs: now - 3 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, isCheckpoint: false, isQuotaError: true },
        { stepIndex: 1, tsMs: now - 2 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, isCheckpoint: true, isQuotaError: false },
        { stepIndex: 2, tsMs: now - 30 * 60_000, model: 'gemini-4-neon-high', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000, isCheckpoint: false, isQuotaError: false },
      ],
      quotaHits: [],
    } as unknown as TranscriptStats);

    const allWin = computeUsageAnalytics(convs, tr, 'all', now);
    expect(allWin.kpis.quotaHits).toBe(1);
    expect(allWin.kpis.compactions).toBe(1);
    expect(allWin.timelineBuckets.reduce((s, b) => s + b.quotaHits, 0)).toBe(1);
    expect(allWin.topSessions[0]?.quotaHits).toBe(1);
    expect(allWin.topSessions[0]?.compactions).toBe(1);

    // resetAtMs in the past (1h ago) must exclude the turn from 30m ago
    const attrPast = computeQuotaAttribution(convs, tr, {
      pool: 'gemini',
      windowHours: 5,
      resetAtMs: now - 3600_000,
      remainingPct: 50,
      nowMs: now,
    });
    expect(attrPast.localUsd).toBe(0);
  });

  it('parses flexible time ranges with safe bounds and selects adaptive bucket sizes', () => {
    expect(parseTimeRange('all')).toEqual({ range: 'all', durationMs: null, label: 'All' });
    expect(parseTimeRange('ALL')).toEqual({ range: 'all', durationMs: null, label: 'All' });
    expect(parseTimeRange('15m')).toEqual({ range: '15m', durationMs: 15 * 60_000, label: '15m' });
    expect(parseTimeRange('1H')).toEqual({ range: '1h', durationMs: 3_600_000, label: '1h' });
    expect(parseTimeRange('5h')).toEqual({ range: '5h', durationMs: 5 * 3_600_000, label: '5h' });
    expect(parseTimeRange('14d')).toEqual({ range: '14d', durationMs: 14 * 86_400_000, label: '14d' });
    expect(parseTimeRange('365d')).toEqual({ range: '365d', durationMs: 365 * 86_400_000, label: '365d' });
    expect(parseTimeRange('5m')).toEqual({ range: '5m', durationMs: 5 * 60_000, label: '5m' });

    // Out of bounds / invalid
    expect(parseTimeRange('4m')).toBeNull();
    expect(parseTimeRange('0h')).toBeNull();
    expect(parseTimeRange('366d')).toBeNull();
    expect(parseTimeRange('10w')).toBeNull();
    expect(parseTimeRange('-5h')).toBeNull();
    expect(parseTimeRange('')).toBeNull();
    expect(parseTimeRange(null)).toBeNull();
    expect(parseTimeRange(undefined)).toBeNull();

    expect(resolveAnalyticsBucketConfig(3_600_000).bucketMs).toBe(5 * 60_000);
    expect(resolveAnalyticsBucketConfig(2 * 3_600_000).bucketMs).toBe(10 * 60_000);
    expect(resolveAnalyticsBucketConfig(5 * 3_600_000).bucketMs).toBe(15 * 60_000);
    expect(resolveAnalyticsBucketConfig(12 * 3_600_000).granularity).toBe('hour');
    expect(resolveAnalyticsBucketConfig(48 * 3_600_000)).toEqual({
      bucketMs: 3_600_000,
      granularity: 'hour',
      includeDateInLabel: true,
    });
    expect(resolveAnalyticsBucketConfig(7 * 86_400_000).granularity).toBe('day');
    expect(resolveAnalyticsBucketConfig(null).granularity).toBe('day');

    const now = Date.parse('2026-12-24T12:30:00Z');
    const convs = [makeConv('c1', 'main', null, 'c1')];
    const tr = new Map<string, TranscriptStats>();
    tr.set('c1', {
      turnLedger: [
        { stepIndex: 1, tsMs: now - 10 * 60_000, model: 'gemini-4-neon-high', inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 200, isCheckpoint: false, isQuotaError: false },
        { stepIndex: 2, tsMs: now - 90 * 60_000, model: 'gemini-4-neon-high', inputTokens: 2000, cacheReadTokens: 0, outputTokens: 300, isCheckpoint: false, isQuotaError: false },
      ],
      quotaHits: [],
    } as unknown as TranscriptStats);

    const w1h = computeUsageAnalytics(convs, tr, '1h', now, [], 0);
    expect(w1h.window).toBe('1h');
    expect(w1h.kpis.turns).toBe(1);
    expect(w1h.timelineBuckets.every((b) => /^\d{2}:\d{2}$/.test(b.label))).toBe(true);
    expect(w1h.timelineBuckets.length).toBeGreaterThanOrEqual(12);

    const w12h = computeUsageAnalytics(convs, tr, '12h', now, [], 0);
    expect(w12h.window).toBe('12h');
    expect(w12h.kpis.turns).toBe(2);
    expect(w12h.timelineBuckets.every((b) => /^\d{2}:00$/.test(b.label))).toBe(true);

    const w48h = computeUsageAnalytics(convs, tr, '48h', now, [], 0);
    expect(w48h.window).toBe('48h');
    expect(w48h.timelineBuckets.every((b) => /^\d+\/\d+ \d{2}:00$/.test(b.label))).toBe(true);
  });
});
