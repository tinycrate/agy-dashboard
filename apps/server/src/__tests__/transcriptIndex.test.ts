import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscriptIndexer } from '../readers/transcriptIndex.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-tr-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('TranscriptIndexer', () => {
  it('computes exact context occupancy, compaction drop, cache hit %, 429s, and touched files', () => {
    const appData = makeTmp();
    const cid = 'conv-abcd-1234';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const lines = [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T09:00:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 10000,
        cache_read_tokens: 0,
        output_tokens: 500,
        tool_calls: [{ name: 'edit_file', args: { Path: '"/workspace/app/index.ts"' } }],
      },
      {
        step_index: 2,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-24T09:10:00Z',
        input_tokens: 5000,
        cache_read_tokens: 505000,
        output_tokens: 3000,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T09:11:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 400,
      },
      {
        step_index: 4,
        type: 'ERROR_MESSAGE',
        status: 'ERROR',
        created_at: '2026-12-24T09:12:00Z',
        content: 'RESOURCE_EXHAUSTED: 429 rate limit exceeded',
      },
    ];
    writeFileSync(join(logsDir, 'transcript.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

    const idx = new TranscriptIndexer(appData, 500_000);
    const stats = idx.getStats(cid);

    expect(stats.latestModel).toBe('gemini-4-neon-high');
    expect(stats.contextMetrics.currentContextTokens).toBe(20_000);
    expect(stats.contextMetrics.compactionCount).toBe(1);
    expect(stats.contextCurve).toHaveLength(3);
    expect(stats.contextCurve[1]!.isCheckpoint).toBe(true);
    expect(stats.contextCurve[1]!.contextTokens).toBe(510_000);
    expect(stats.cumulativeTokens.turns).toBe(2);
    expect(stats.cumulativeTokens.inputTokens).toBe(35_000);
    expect(stats.cumulativeTokens.cacheReadTokens).toBe(505_000);
    expect(stats.cumulativeTokens.outputTokens).toBe(3_900);
    expect(stats.contextMetrics.cacheHitPct).toBeCloseTo(93.5, 1);
    expect(stats.quotaHitCount).toBe(1);
    expect(stats.touchedFiles).toEqual(['/workspace/app/index.ts']);
  });
});
