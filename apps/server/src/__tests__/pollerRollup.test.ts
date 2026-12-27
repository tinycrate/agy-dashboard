import type { ConversationSummary, ModelCacheHitStats } from '@agy-dashboard/shared';
import { describe, expect, it } from 'vitest';
import { computeTreeCacheHitRollups } from '../poller.js';

function makeSummary(
  id: string,
  opts: {
    parentId?: string | null;
    childIds?: string[];
    sideQuestionIds?: string[];
    cacheHitByModel?: ModelCacheHitStats[];
  } = {},
): ConversationSummary {
  const models = opts.cacheHitByModel ?? [];
  const inp = models.reduce((s, m) => s + m.inputTokens, 0);
  const cr = models.reduce((s, m) => s + m.cacheReadTokens, 0);
  const turns = models.reduce((s, m) => s + m.turns, 0);
  const prompt = inp + cr;
  return {
    id,
    title: id,
    preview: '',
    projectId: 'p1',
    projectName: 'proj',
    workspaceUris: [],
    status: 'IDLE',
    notFullyIdle: false,
    killed: false,
    parentConversationId: opts.parentId ?? null,
    rootConversationId: opts.parentId ?? id,
    relation: opts.parentId ? 'subagent' : 'main',
    agentName: null,
    subagentRole: null,
    subagentTypeName: null,
    subagentState: null,
    spawnStepIndex: null,
    nestingDepth: opts.parentId ? 1 : 0,
    stepCount: turns,
    firstStepAt: null,
    lastStepAt: null,
    lastModifiedTime: '2026-12-27T10:00:00Z',
    lastUserInputTime: null,
    markedAsUnread: false,
    planExecute: false,
    isMultiModel: models.length > 1,
    latestModel: models[0]?.model ?? null,
    modelsUsed: models.map((m) => m.model),
    cacheHitByModel: models,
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
      contextLimit: 1_000_000,
      softCompactionLimit: 800_000,
      utilizationPct: 0,
      cacheHitPct: prompt > 0 ? Math.round((cr / prompt) * 1000) / 10 : 0,
      latestTurnCacheHitPct: 0,
      compactionCount: 0,
      justCompacted: false,
      lastCheckpointSummaryTokens: null,
    },
    cumulativeTokens: { inputTokens: inp, cacheReadTokens: cr, outputTokens: 0, nonCachedAndOutput: inp, turns },
    rolledUpTokens: { inputTokens: inp, cacheReadTokens: cr, outputTokens: 0, nonCachedAndOutput: inp, turns },
    errorCount: 0,
    quotaHitCount: 0,
    hasSwarm: false,
    swarmId: null,
    swarmTitle: null,
    childIds: opts.childIds ?? [],
    sideQuestionIds: opts.sideQuestionIds ?? [],
  };
}

describe('computeTreeCacheHitRollups', () => {
  it('rolls up descendant cache hit stats separately from parent and handles multi-level trees', () => {
    const parent = makeSummary('root', {
      childIds: ['child-a', 'child-b'],
      cacheHitByModel: [
        { model: 'neon-high', turns: 10, inputTokens: 100, cacheReadTokens: 900, outputTokens: 50, nonCachedAndOutput: 150, cacheHitPct: 90, estimatedUsd: 1 },
      ],
    });
    const childA = makeSummary('child-a', {
      parentId: 'root',
      childIds: ['grandchild'],
      cacheHitByModel: [
        { model: 'helium-high', turns: 20, inputTokens: 200, cacheReadTokens: 800, outputTokens: 100, nonCachedAndOutput: 300, cacheHitPct: 80, estimatedUsd: 0.5 },
      ],
    });
    const childB = makeSummary('child-b', {
      parentId: 'root',
      cacheHitByModel: [
        { model: 'helium-high', turns: 10, inputTokens: 100, cacheReadTokens: 900, outputTokens: 50, nonCachedAndOutput: 150, cacheHitPct: 90, estimatedUsd: 0.25 },
        { model: 'neon-med', turns: 5, inputTokens: 500, cacheReadTokens: 500, outputTokens: 20, nonCachedAndOutput: 520, cacheHitPct: 50, estimatedUsd: 0.2 },
      ],
    });
    const grandchild = makeSummary('grandchild', {
      parentId: 'child-a',
      cacheHitByModel: [
        { model: 'neon-high', turns: 5, inputTokens: 100, cacheReadTokens: 900, outputTokens: 10, nonCachedAndOutput: 110, cacheHitPct: 90, estimatedUsd: 0.3 },
      ],
    });
    const standalone = makeSummary('alone', {
      cacheHitByModel: [
        { model: 'neon-high', turns: 4, inputTokens: 200, cacheReadTokens: 800, outputTokens: 10, nonCachedAndOutput: 210, cacheHitPct: 80, estimatedUsd: 0.1 },
      ],
    });

    const map = new Map<string, ConversationSummary>([
      [parent.id, parent],
      [childA.id, childA],
      [childB.id, childB],
      [grandchild.id, grandchild],
      [standalone.id, standalone],
    ]);

    computeTreeCacheHitRollups(map);

    expect(standalone.treeCacheHit).toBeUndefined();
    expect(grandchild.treeCacheHit).toBeUndefined();

    // Parent keeps its own self-only cacheHitByModel untouched
    expect(parent.cacheHitByModel).toHaveLength(1);
    expect(parent.contextMetrics.cacheHitPct).toBe(90);

    // Tree rollup combines root + child-a + child-b + grandchild:
    // total inp = 100 + 200 + 100 + 500 + 100 = 1000
    // total cr  = 900 + 800 + 900 + 500 + 900 = 4000
    // tree hit  = 4000 / 5000 = 80.0%
    // desc inp  = 900, desc cr = 3100 => desc hit = 3100 / 4000 = 77.5%
    expect(parent.treeCacheHit).toBeDefined();
    expect(parent.treeCacheHit!.cacheHitPct).toBe(80);
    expect(parent.treeCacheHit!.turns).toBe(50);
    expect(parent.treeCacheHit!.sessionCount).toBe(4);
    expect(parent.treeCacheHit!.descendantSessionCount).toBe(3);
    expect(parent.treeCacheHit!.descendantsTurns).toBe(40);
    expect(parent.treeCacheHit!.descendantsCacheHitPct).toBe(77.5);
    expect(parent.treeCacheHit!.descendantsByModel.map((m) => m.model)).toEqual([
      'helium-high',
      'neon-med',
      'neon-high',
    ]);
    // Merged helium-high across child-a (200/800) + child-b (100/900) => 300/1700 => 85.0%
    expect(parent.treeCacheHit!.descendantsByModel[0]!.turns).toBe(30);
    expect(parent.treeCacheHit!.descendantsByModel[0]!.cacheHitPct).toBe(85);
  });

  it('omits treeCacheHit when children have zero turns', () => {
    const parent = makeSummary('root', {
      childIds: ['empty-child'],
      cacheHitByModel: [
        { model: 'neon-high', turns: 5, inputTokens: 100, cacheReadTokens: 900, outputTokens: 10, nonCachedAndOutput: 110, cacheHitPct: 90, estimatedUsd: 0.2 },
      ],
    });
    const emptyChild = makeSummary('empty-child', { parentId: 'root', cacheHitByModel: [] });
    const map = new Map([
      [parent.id, parent],
      [emptyChild.id, emptyChild],
    ]);

    computeTreeCacheHitRollups(map);
    expect(parent.treeCacheHit).toBeUndefined();
  });
});
