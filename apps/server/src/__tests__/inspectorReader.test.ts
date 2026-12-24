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
    const cid = 'conv-12345678';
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
});
