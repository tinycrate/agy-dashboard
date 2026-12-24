import { describe, expect, it } from 'vitest';
import type { ConversationSummary } from '@agy-dashboard/shared';
import { computeUsageAnalytics } from '../readers/analyticsEngine.js';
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
    lastModifiedTime: '2026-12-24T10:00:00Z',
    lastUserInputTime: null,
    markedAsUnread: false,
    planExecute: false,
    latestModel: 'gemini-4-neon-high',
    modelsUsed: ['gemini-4-neon-high'],
    latestActivity: null,
    activeBackgroundTask: null,
    contextMetrics: {
      currentContextTokens: 0,
      latestInputTokens: 0,
      latestCacheReadTokens: 0,
      latestOutputTokens: 0,
      contextLimit: 1_000_000,
      softCompactionLimit: 500_000,
      utilizationPct: 0,
      cacheHitPct: 0,
      compactionCount: 0,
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

describe('computeUsageAnalytics', () => {
  it('filters rolling windows, splits main vs subagents, and rolls up top session trees', () => {
    const now = Date.parse('2026-12-24T10:00:00Z');
    const convs = [
      makeConv('root-1', 'main', null, 'root-1'),
      makeConv('child-1', 'subagent', 'root-1', 'root-1'),
    ];

    const tr = new Map<string, TranscriptStats>();
    tr.set('root-1', {
      turnLedger: [
        { tsMs: now - 1 * 3600_000, model: 'gemini-4-neon-high', inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500, isCheckpoint: false, isQuotaError: false },
        { tsMs: now - 10 * 3600_000, model: 'claude-sonnet-5-5-medium', inputTokens: 2000, cacheReadTokens: 0, outputTokens: 500, isCheckpoint: false, isQuotaError: true },
      ],
      quotaHits: [{ conversationId: 'root-1', conversationTitle: 'root-1', stepIndex: 5, timestamp: new Date(now - 10 * 3600_000).toISOString(), model: 'claude-sonnet-5-5-medium', snippet: '429', source: 'transcript' }],
    } as unknown as TranscriptStats);

    tr.set('child-1', {
      turnLedger: [
        { tsMs: now - 2 * 3600_000, model: 'gemini-4-hydrogen-low', inputTokens: 3000, cacheReadTokens: 1000, outputTokens: 1000, isCheckpoint: true, isQuotaError: false },
      ],
      quotaHits: [],
    } as unknown as TranscriptStats);

    const w5 = computeUsageAnalytics(convs, tr, '5h', now);
    expect(w5.kpis.turns).toBe(1);
    expect(w5.kpis.nonCachedAndOutput).toBe(5500);
    expect(w5.kpis.compactions).toBe(1);
    expect(w5.kpis.quotaHits).toBe(0);
    expect(w5.byOrigin).toHaveLength(2);
    expect(w5.topSessions[0]!.conversationId).toBe('root-1');
    expect(w5.topSessions[0]!.nonCachedAndOutput).toBe(5500);

    const w24 = computeUsageAnalytics(convs, tr, '24h', now);
    expect(w24.kpis.turns).toBe(2);
    expect(w24.kpis.quotaHits).toBe(1);
    expect(w24.quotaHitEvents).toHaveLength(1);
  });
});
