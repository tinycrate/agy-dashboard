import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InspectorReader } from '../readers/inspectorReader.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-insp-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('InspectorReader pairing, order=desc, errorsOnly & minimap (Bug #13, FR #10)', () => {
  it('pairs tool calls in ascending order BEFORE reversing for order=desc and returns chronological minimap', () => {
    const appData = makeTmp();
    const cid = '11111111-2222-3333-4444-555555555555';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const steps = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-24T10:00:00Z', content: 'Run checks' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T10:00:01Z',
        model: 'gemini-4-neon-high',
        tool_calls: [
          { name: 'read_file', args: { Path: '/a.ts' } },
          { name: 'run_command', args: { CommandLine: 'npm test' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-24T10:00:02Z',
        content: 'Created At: 2026-12-24T10:00:02Z\nCompleted At: 2026-12-24T10:00:05Z\nok',
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-24T10:00:06Z',
        exit_code: 1,
        content: 'test failed',
      },
    ];
    writeFileSync(join(logsDir, 'transcript.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`);

    const reader = new InspectorReader(appData);
    const desc = reader.getSteps(cid, { order: 'desc', limit: 10, includeMinimap: true })!;
    expect(desc.steps.map((s) => s.stepIndex)).toEqual([3, 2, 1, 0]);
    // Critical: Step #3 MUST be paired with run_command (2nd tool call), Step #2 with read_file (1st)!
    expect(desc.steps[0]!.pairedToolCall?.name).toBe('run_command');
    expect(desc.steps[1]!.pairedToolCall?.name).toBe('read_file');
    expect(desc.steps[1]!.durationMs).toBe(3000);
    // Minimap MUST stay strictly chronological left-to-right regardless of order=desc
    expect(desc.minimap!.map((m) => m.stepIndex)).toEqual([0, 1, 2, 3]);

    const errs = reader.getSteps(cid, { order: 'desc', errorsOnly: true })!;
    expect(errs.steps.map((s) => s.stepIndex)).toEqual([3]);
  });

  it('streams transcript_full.jsonl via getFullStep and restricts resolveSafeBrainImage to images', async () => {
    const appData = makeTmp();
    const cid = '22222222-3333-4444-5555-666666666666';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'first' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'full-match-body', thinking: 'deep thought' }),
      ].join('\n') + '\n',
    );
    const mdPath = join(appData, 'brain', cid, 'notes.md');
    const pngPath = join(appData, 'brain', cid, 'shot.png');
    writeFileSync(mdPath, '# secret note');
    writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const reader = new InspectorReader(appData);
    const full = await reader.getFullStep(cid, 1);
    expect(full?.isFull).toBe(true);
    expect(full?.steps).toHaveLength(1);
    expect(full?.steps[0]?.content).toBe('full-match-body');
    expect(full?.steps[0]?.thinking).toBe('deep thought');

    const miss = await reader.getFullStep(cid, 999);
    expect(miss?.steps).toEqual([]);

    expect(reader.resolveSafeBrainFile(mdPath)).not.toBeNull();
    expect(reader.resolveSafeBrainImage(mdPath)).toBeNull();
    expect(reader.resolveSafeBrainImage(pngPath)?.contentType).toBe('image/png');
    expect(reader.getSteps('not-a-uuid', { limit: 10 })).toBeNull();
  });

  it('detects rewound/undone steps with seq, rewindGroup, tool-pairing reset, and exact getFullStep revision', async () => {
    const appData = makeTmp();
    const cid = '33333333-4444-5555-6666-777777777777';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'start' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'old-plan-1',
        tool_calls: [{ name: 'old_tool', args: {} }],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'old-result-2' }),
      // Rewind back to step_index 1!
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'new-plan-1' }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'new-generic-no-tool-2' }),
    ];
    writeFileSync(join(logsDir, 'transcript.jsonl'), lines.join('\n') + '\n');
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.join('\n') + '\n');

    const reader = new InspectorReader(appData);

    // Default excludes undone steps, reports undoneCount=2
    const activeOnly = reader.getSteps(cid, { order: 'asc', includeMinimap: true })!;
    expect(activeOnly.undoneCount).toBe(2);
    expect(activeOnly.steps.map((s) => s.seq)).toEqual([0, 3, 4]);
    expect(activeOnly.steps[1]!.content).toBe('new-plan-1');
    // Tool-call pairing MUST have reset on rewind so step seq=4 does NOT inherit old_tool!
    expect(activeOnly.steps[2]!.pairedToolCall).toBeNull();
    expect(activeOnly.minimap!.map((m) => m.seq)).toEqual([0, 3, 4]);

    // includeUndone=true returns all 5 rows with exact seq & rewindGroup
    const all = reader.getSteps(cid, { order: 'asc', includeUndone: true, includeMinimap: true })!;
    expect(all.undoneCount).toBe(2);
    expect(all.steps).toHaveLength(5);
    expect(all.steps[1]!.seq).toBe(1);
    expect(all.steps[1]!.undone).toBe(true);
    expect(all.steps[1]!.rewindGroup).toBe(1);
    expect(all.steps[2]!.seq).toBe(2);
    expect(all.steps[2]!.undone).toBe(true);
    expect(all.steps[2]!.rewindGroup).toBe(1);
    expect(all.steps[2]!.pairedToolCall?.name).toBe('old_tool');
    expect(all.steps[3]!.undone).toBeUndefined();
    expect(all.minimap!.filter((m) => m.undone)).toHaveLength(2);

    // getFullStep without seq returns the LAST (active) revision
    const activeFull = await reader.getFullStep(cid, 1);
    expect(activeFull?.steps[0]?.seq).toBe(3);
    expect(activeFull?.steps[0]?.content).toBe('new-plan-1');

    // getFullStep with explicit seq=1 returns the EXACT undone revision
    const undoneFull = await reader.getFullStep(cid, 1, 1);
    expect(undoneFull?.steps[0]?.seq).toBe(1);
    expect(undoneFull?.steps[0]?.content).toBe('old-plan-1');

    // getMinimap respects includeUndone
    expect(reader.getMinimap(cid)?.minimap).toHaveLength(3);
    expect(reader.getMinimap(cid)?.undoneCount).toBe(2);
    expect(reader.getMinimap(cid, { includeUndone: true })?.minimap).toHaveLength(5);
  });

  it('splits executionErrorCount and nonZeroExitCount and respects includeNonZeroExits', () => {
    const appData = makeTmp();
    const cid = '55555555-6666-7777-8888-999999999999';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'run tests' }),
      JSON.stringify({ step_index: 1, type: 'ERROR_MESSAGE', status: 'ERROR', content: 'boom' }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', exit_code: 1, content: 'grep miss' }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', exit_code: 2, content: 'rg miss' }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'ERROR', exit_code: 1, content: 'both err and exit' }),
    ];
    writeFileSync(join(logsDir, 'transcript.jsonl'), lines.join('\n') + '\n');

    const reader = new InspectorReader(appData);
    const all = reader.getSteps(cid, { order: 'asc' })!;
    expect(all.executionErrorCount).toBe(2); // step 1 & step 4
    expect(all.nonZeroExitCount).toBe(2);    // step 2 & step 3

    const strictErrs = reader.getSteps(cid, { order: 'asc', errorsOnly: true, includeNonZeroExits: false })!;
    expect(strictErrs.steps.map((s) => s.stepIndex)).toEqual([1, 4]);
    expect(strictErrs.executionErrorCount).toBe(2);
    expect(strictErrs.nonZeroExitCount).toBe(2);

    const withExits = reader.getSteps(cid, { order: 'asc', errorsOnly: true, includeNonZeroExits: true })!;
    expect(withExits.steps.map((s) => s.stepIndex)).toEqual([1, 2, 3, 4]);

    // Default when omitted stays backwards-compatible (includes non-zero exits)
    const defaultErrs = reader.getSteps(cid, { order: 'asc', errorsOnly: true })!;
    expect(defaultErrs.steps.map((s) => s.stepIndex)).toEqual([1, 2, 3, 4]);
  });
});
