import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getModelInfo } from '@agy-dashboard/shared';
import { downsampleCurve, downsampleSparklineCurve, TranscriptIndexer } from '../readers/transcriptIndex.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-tr-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('TranscriptIndexer & Model Catalog', () => {
  it('resolves 512K context limits and distinct labels for Neon, Helium, Orchestrator & Worker', () => {
    expect(getModelInfo('gemini-4-neon-high').contextLimit).toBe(512_000);
    expect(getModelInfo('gemini-helium-high').contextLimit).toBe(512_000);
    expect(getModelInfo('gemini-pro-orchestrator-neon').family).toBe('Orchestrator (Neon)');
    expect(getModelInfo('gemini-flash-worker-agy').family).toBe('Orchestrator Worker');
    expect(getModelInfo('gemini-pro-orchestrator-neon').color).not.toBe(
      getModelInfo('gemini-flash-worker-agy').color,
    );
    expect(getModelInfo('gemini-unknown-preview-high').family).toBe('Gemini Unknown Preview');
    expect(getModelInfo('gemini-unknown-preview-high').source).toBe('heuristic');
  });

  it('tracks calm justCompacted state, excludes checkpoints from per-model hit %, records errors, and tracks consecutive errors', () => {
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
        cache_read_tokens: 90000,
        output_tokens: 500,
        tool_calls: [{ name: 'edit_file', args: { Path: '"/workspace/app/index.ts"' } }],
      },
      {
        step_index: 2,
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-24T09:10:00Z',
        input_tokens: 400000,
        cache_read_tokens: 0,
        output_tokens: 4500,
      },
    ];
    writeFileSync(join(logsDir, 'transcript.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

    const idx = new TranscriptIndexer(appData, 500_000);
    const mid = idx.getStats(cid);

    // Bug #17: Immediately after CHECKPOINT, gauge reflects calm summary size (4.5K), NOT 400K spike!
    expect(mid.contextMetrics.justCompacted).toBe(true);
    expect(mid.contextMetrics.lastCheckpointSummaryTokens).toBe(4500);
    expect(mid.contextMetrics.currentContextTokens).toBe(4500);
    expect(mid.contextMetrics.contextLimit).toBe(512_000);
    // Bug #6: Per-model cache hit excludes the uncached CHECKPOINT call
    expect(mid.cacheHitByModel[0]!.cacheHitPct).toBeCloseTo(90.0, 1);
    expect(mid.contextMetrics.cacheHitPct).toBeCloseTo(90.0, 1);

    // Append next turn + 2 errors
    const more = [
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T09:11:00Z',
        model: 'gemini-helium-high',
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
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-24T09:13:00Z',
        content: 'file not found',
      },
    ];
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      `${[...lines, ...more].map((l) => JSON.stringify(l)).join('\n')}\n`,
    );

    const stats = idx.getStats(cid);
    expect(stats.contextMetrics.justCompacted).toBe(false);
    expect(stats.contextMetrics.currentContextTokens).toBe(20_000);
    expect(stats.latestModel).toBe('gemini-helium-high');
    expect(stats.cacheHitByModel).toHaveLength(2);
    expect(stats.errors).toHaveLength(2);
    expect(stats.consecutiveErrorCount).toBe(2);
    expect(stats.quotaHitCount).toBe(1);
    expect(stats.firstStepAt).toBe('2026-12-24T09:00:00Z');
    expect(stats.lastStepAt).toBe('2026-12-24T09:13:00Z');
    expect(stats.touchedFiles).toEqual(['/workspace/app/index.ts']);
  });

  it('downsampleCurve preserves model switch boundaries', () => {
    const pts = Array.from({ length: 800 }, (_, i) => ({
      stepIndex: i,
      timestamp: '2026-12-24T09:00:00Z',
      model: i >= 333 && i <= 335 ? 'gemini-flash-worker-agy' : 'gemini-pro-orchestrator-neon',
      inputTokens: 1000,
      cacheReadTokens: 10000,
      outputTokens: 100,
      contextTokens: 11000,
      isCheckpoint: false,
    }));
    const ds = downsampleCurve(pts);
    expect(ds.some((p) => p.model === 'gemini-flash-worker-agy')).toBe(true);
    expect(ds.some((p) => p.stepIndex === 332)).toBe(true);
    expect(ds.some((p) => p.stepIndex === 333)).toBe(true);
    expect(ds.some((p) => p.stepIndex === 335)).toBe(true);
    expect(ds.some((p) => p.stepIndex === 336)).toBe(true);
  });

  it('marks rewound contextCurve points as undone while keeping all tokens counted, and downsamples sparklines with checkpoints', () => {
    const appData = makeTmp();
    const cid = '44444444-5555-6666-7777-888888888888';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const lines = [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T09:00:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 100,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T09:01:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 2000,
        cache_read_tokens: 8000,
        output_tokens: 200,
      },
      // Rewind to step 2!
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T09:02:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 3000,
        cache_read_tokens: 7000,
        output_tokens: 300,
      },
    ];
    writeFileSync(join(logsDir, 'transcript.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

    const idx = new TranscriptIndexer(appData, 500_000);
    const stats = idx.getStats(cid);
    expect(stats.contextCurve).toHaveLength(3);
    expect(stats.contextCurve[0]!.undone).toBeUndefined();
    expect(stats.contextCurve[1]!.undone).toBe(true);
    expect(stats.contextCurve[2]!.undone).toBeUndefined();
    expect(stats.contextCurve.map((p) => p.seq)).toEqual([0, 1, 2]);
    // Quota accounting still includes ALL 3 turns
    expect(stats.cumulativeTokens.turns).toBe(3);
    expect(stats.cumulativeTokens.inputTokens).toBe(6000);
    expect(stats.cumulativeTokens.outputTokens).toBe(600);

    // Sparkline downsampler caps length and preserves checkpoints & undone transitions
    const many = Array.from({ length: 180 }, (_, i) => ({
      stepIndex: i,
      seq: i,
      timestamp: '2026-12-24T09:00:00Z',
      model: 'gemini-4-neon-high',
      inputTokens: 1000,
      cacheReadTokens: 10000,
      outputTokens: 100,
      contextTokens: 11000,
      isCheckpoint: i === 77,
      undone: i >= 120 && i <= 125 ? true : undefined,
    }));
    const spark = downsampleSparklineCurve(many, 60);
    expect(spark.length).toBeLessThan(many.length);
    expect(spark.some((p) => p.stepIndex === 77 && p.isCheckpoint)).toBe(true);
    expect(spark.some((p) => p.stepIndex === 120 && p.undone)).toBe(true);
  });
});
