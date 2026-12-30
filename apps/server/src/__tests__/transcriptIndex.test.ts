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

  it('tracks one-shot timer fire, TimerCondition cancellation, and avoids false clears on command notifications', () => {
    const appData = makeTmp();
    const cid = 'bddfb3b3-d79a-4c90-8e5f-f168324ee892';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const file = join(logsDir, 'transcript.jsonl');
    const write = (steps: unknown[]) =>
      writeFileSync(file, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`);

    const idx = new TranscriptIndexer(appData, 500_000);

    // 1. One-shot timer starts then fires via SYSTEM_MESSAGE with sender=<cid>/task-35 (no "finished" text)
    const steps: unknown[] = [
      {
        step_index: 34,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-29T16:47:40Z',
        tool_calls: [
          { name: 'schedule', args: { DurationSeconds: '12', Prompt: '"check status"' } },
          { name: 'swarm_wait', args: { mentions_only: 'true', since: '20' } },
        ],
      },
      {
        step_index: 35,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T16:47:41Z',
        content: `Created At: 2026-12-29T16:47:41Z\nTool is running as a background task with task id: ${cid}/task-35\nTask Description: Timer: 12s, Prompt: check status`,
      },
      {
        step_index: 36,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-29T16:47:42Z',
        content: 'Waiting for a message.',
      },
    ];
    write(steps);
    expect(idx.getStats(cid).activeBackgroundTask).toBe('task-35');
    expect(idx.getStats(cid).pendingBgTasks.get(`${cid}/task-35`)?.kind).toBe('timer');

    steps.push({
      step_index: 37,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-29T16:47:54Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T16:47:54Z sender=${cid}/task-35 priority=MESSAGE_PRIORITY_HIGH content=check status\n</SYSTEM_MESSAGE>`,
    });
    write(steps);
    expect(idx.getStats(cid).activeBackgroundTask).toBeNull();
    expect(idx.getStats(cid).pendingBgTasks.size).toBe(0);

    // 2. TimerCondition cancelled when target task finishes via Task id "..." finished (like c51db618 task-127 / task-120)
    steps.push(
      {
        step_index: 40,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-29T16:50:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 60 && echo done"' } }],
      },
      {
        step_index: 41,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T16:50:01Z',
        content: `Tool is running as a background task with task id: ${cid}/task-120\nTask Description: sleep 60 && echo done`,
      },
      {
        step_index: 42,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-29T16:50:02Z',
        tool_calls: [
          {
            name: 'schedule',
            args: {
              DurationSeconds: '240',
              Prompt: '"check task-120"',
              TimerCondition: `"${cid}/task-120"`,
            },
          },
        ],
      },
      {
        step_index: 43,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T16:50:03Z',
        content: `Tool is running as a background task with task id: ${cid}/task-127\nTask Description: Timer: 4m, Prompt: check task-120`,
      },
      {
        step_index: 44,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-29T16:50:04Z',
        tool_calls: [
          {
            name: 'schedule',
            args: {
              DurationSeconds: '300',
              Prompt: '"any message timer"',
              TimerCondition: '"any"',
            },
          },
        ],
      },
      {
        step_index: 45,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T16:50:05Z',
        content: `Tool is running as a background task with task id: ${cid}/task-128\nTask Description: Timer: 5m, Prompt: any message timer`,
      },
    );
    write(steps);
    expect(idx.getStats(cid).pendingBgTasks.size).toBe(3);

    // NotificationTimeoutSeconds must NOT clear command task-120
    steps.push({
      step_index: 46,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-29T16:50:30Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T16:50:30Z sender=${cid}/task-120 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 30s: sleep 60 && echo done\n</SYSTEM_MESSAGE>`,
    });
    write(steps);
    // task-120 is STILL running; task-128 ("any") is cancelled by the message from task-120; task-127 waits on task-120 finish?
    // Actually per coordinator rule, sender=task-120 also cancels timerCondition=task-120 when a message arrives from task-120.
    expect(idx.getStats(cid).pendingBgTasks.has(`${cid}/task-120`)).toBe(true);
    expect(idx.getStats(cid).pendingBgTasks.has(`${cid}/task-128`)).toBe(false);
    expect(idx.getStats(cid).activeBackgroundTask).toBe('task-120');

    // Re-add task-129 with TimerCondition: task-120 and verify Task id "..." finished (NO [Message] wrapper) cancels both
    steps.push(
      {
        step_index: 47,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-29T16:50:31Z',
        tool_calls: [
          {
            name: 'schedule',
            args: {
              DurationSeconds: '240',
              Prompt: '"check task-120 again"',
              TimerCondition: `"${cid}/task-120"`,
            },
          },
        ],
      },
      {
        step_index: 48,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T16:50:32Z',
        content: `Tool is running as a background task with task id: ${cid}/task-129\nTask Description: Timer: 4m, Prompt: check task-120 again`,
      },
      {
        step_index: 49,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-29T16:51:00Z',
        content: `Task id "${cid}/task-120" finished with result:\ndone`,
      },
    );
    write(steps);
    expect(idx.getStats(cid).pendingBgTasks.size).toBe(0);
    expect(idx.getStats(cid).activeBackgroundTask).toBeNull();

    // 3. US spelling "was canceled with result:" without manage_task(kill)
    steps.push(
      {
        step_index: 50,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-29T16:52:00Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"node server.js"' } }],
      },
      {
        step_index: 51,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T16:52:01Z',
        content: `Tool is running as a background task with task id: ${cid}/task-208\nTask Description: node server.js`,
      },
    );
    write(steps);
    expect(idx.getStats(cid).activeBackgroundTask).toBe('task-208');

    steps.push({
      step_index: 52,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-29T16:52:10Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T16:52:10Z sender=${cid}/task-208 priority=MESSAGE_PRIORITY_LOW content=Task id "${cid}/task-208" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>`,
    });
    write(steps);
    expect(idx.getStats(cid).activeBackgroundTask).toBeNull();
    expect(idx.getStats(cid).pendingBgTasks.size).toBe(0);
  });

  it('excludes daemon run_command and cron tasks from activeBackgroundTask and handles cron MaxIterations and manage_task(list)', () => {
    const appData = makeTmp();
    const cid = 'c51db618-9516-42a1-b591-ca953fe71acd';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const file = join(logsDir, 'transcript.jsonl');
    const write = (steps: unknown[]) =>
      writeFileSync(file, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`);

    const idx = new TranscriptIndexer(appData, 500_000);

    // Multi-tool turn: non-daemon + daemon run_command + daemon cron + finite cron
    const steps: unknown[] = [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-29T10:00:00Z',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"pnpm dev --host 127.0.0.1"', IsDaemon: true } },
          { name: 'run_command', args: { CommandLine: '"pnpm build"', IsDaemon: false } },
          { name: 'schedule', args: { CronExpression: '"*/3 * * * *"', Prompt: '"poll"', IsDaemon: 'true' } },
          { name: 'schedule', args: { CronExpression: '"*/1 * * * *"', Prompt: '"check"', MaxIterations: '2' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T10:00:01Z',
        content: `Tool is running as a background task with task id: ${cid}/task-daemon\nTask Description: pnpm dev --host 127.0.0.1`,
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T10:00:02Z',
        content: `Tool is running as a background task with task id: ${cid}/task-cron-daemon\nTask Description: Cron: */3 * * * *, Prompt: poll`,
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T10:00:03Z',
        content: `Tool is running as a background task with task id: ${cid}/task-cron-2\nTask Description: Cron: */1 * * * *, Prompt: check`,
      },
    ];
    write(steps);

    let stats = idx.getStats(cid);
    expect(stats.pendingBgTasks.get(`${cid}/task-daemon`)?.kind).toBe('daemon');
    expect(stats.pendingBgTasks.get(`${cid}/task-cron-daemon`)?.kind).toBe('daemon');
    expect(stats.pendingBgTasks.get(`${cid}/task-cron-2`)?.kind).toBe('cron');
    expect(stats.pendingBgTasks.get(`${cid}/task-cron-2`)?.maxIterations).toBe(2);
    // Neither daemon nor cron makes activeBackgroundTask non-null
    expect(stats.activeBackgroundTask).toBeNull();

    // Cron iteration 1 keeps task-cron-2; iteration 2 removes it
    steps.push({
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-29T10:01:00Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T10:01:00Z sender=${cid}/task-cron-2 priority=MESSAGE_PRIORITY_HIGH content=check (iteration 1)\n</SYSTEM_MESSAGE>`,
    });
    write(steps);
    expect(idx.getStats(cid).pendingBgTasks.has(`${cid}/task-cron-2`)).toBe(true);

    steps.push({
      step_index: 6,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-29T10:02:00Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-29T10:02:00Z sender=${cid}/task-cron-2 priority=MESSAGE_PRIORITY_HIGH content=check (iteration 2)\n</SYSTEM_MESSAGE>`,
    });
    write(steps);
    expect(idx.getStats(cid).pendingBgTasks.has(`${cid}/task-cron-2`)).toBe(false);

    // Add two normal commands; verify truncated manage_task(list) does NOT prune, valid subset prunes, and empty clears
    steps.push(
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-29T10:03:00Z',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"sleep 10"' } },
          { name: 'run_command', args: { CommandLine: '"sleep 20"' } },
        ],
      },
      {
        step_index: 8,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T10:03:01Z',
        content: `Tool is running as a background task with task id: ${cid}/task-a\nTask Description: sleep 10`,
      },
      {
        step_index: 9,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-29T10:03:02Z',
        content: `Tool is running as a background task with task id: ${cid}/task-b\nTask Description: sleep 20`,
      },
      {
        step_index: 10,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-29T10:03:03Z',
        content: `You have 1 background task(s) currently running:\n[{"taskId":"${cid}/task-a","status":"RUNNI`,
      },
    );
    write(steps);
    stats = idx.getStats(cid);
    expect(stats.pendingBgTasks.has(`${cid}/task-a`)).toBe(true);
    expect(stats.pendingBgTasks.has(`${cid}/task-b`)).toBe(true);

    // Valid subset JSON prunes task-b (and daemon/cron not in list)
    steps.push({
      step_index: 11,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-29T10:03:04Z',
      content: `Created At: 2026-12-29T10:03:04Z\nCompleted At: 2026-12-29T10:03:04Z\nYou have 1 background task(s) currently running:\n[{"taskId":"${cid}/task-a","description":"sleep 10"}]`,
    });
    write(steps);
    stats = idx.getStats(cid);
    expect([...stats.pendingBgTasks.keys()]).toEqual([`${cid}/task-a`]);
    expect(stats.activeBackgroundTask).toBe('task-a');

    // read_file / run_command output containing manage_task strings must NOT clear or prune active tasks
    steps.push(
      {
        step_index: 12,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-29T10:03:05Z',
        content: `Created At: 2026-12-29T10:03:05Z\nCompleted At: 2026-12-29T10:03:05Z\nShowing lines 1-50 of 50\nNo background tasks are currently running.`,
      },
      {
        step_index: 13,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-29T10:03:06Z',
        content: `Created At: 2026-12-29T10:03:06Z\nCompleted At: 2026-12-29T10:03:06Z\nCommand exited with code 0.\n\nCommand output:\nTask "${cid}/task-a" cancelled.\nYou have 0 background task(s) currently running:\n[]`,
      },
    );
    write(steps);
    stats = idx.getStats(cid);
    expect([...stats.pendingBgTasks.keys()]).toEqual([`${cid}/task-a`]);
    expect(stats.activeBackgroundTask).toBe('task-a');

    // Empty list clears all (with optional AGY Created At / Completed At header)
    steps.push({
      step_index: 14,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-29T10:03:07Z',
      content: 'Created At: 2026-12-29T10:03:07Z\nCompleted At: 2026-12-29T10:03:07Z\nNo background tasks are currently running.',
    });
    write(steps);
    stats = idx.getStats(cid);
    expect(stats.pendingBgTasks.size).toBe(0);
    expect(stats.activeBackgroundTask).toBeNull();
  });
});
