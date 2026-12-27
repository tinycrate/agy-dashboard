import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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

    // undoneOnly=true isolates only rewound/undone steps while preserving undoneCount
    const undoneOnly = reader.getSteps(cid, { order: 'asc', undoneOnly: true, includeMinimap: true })!;
    expect(undoneOnly.undoneCount).toBe(2);
    expect(undoneOnly.totalSteps).toBe(2);
    expect(undoneOnly.steps.map((s) => s.seq)).toEqual([1, 2]);
    expect(undoneOnly.steps.every((s) => s.undone)).toBe(true);
    expect(undoneOnly.minimap).toHaveLength(5);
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

  it('computes on-demand context composition resetting at checkpoint, excluding undone turns, classifying skills, and computing residual overhead', async () => {
    const appData = makeTmp();
    const cid = '66666666-7777-8888-9999-aaaaaaaaaaaa';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const lines = [
      // Pre-checkpoint step (should be ignored after checkpoint #2)
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'x'.repeat(4000) }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'old', input_tokens: 500, cache_read_tokens: 0, output_tokens: 100 }),
      // Active checkpoint #2 (1000 chars = ~250 est tokens)
      JSON.stringify({ step_index: 2, type: 'CHECKPOINT', status: 'DONE', content: 'c'.repeat(400), output_tokens: 1000 }),
      // Rewound/undone step at step_index 3 (should be excluded!)
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'u'.repeat(8000) }),
      // Active revision starting at step_index 3
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', status: 'DONE', content: 'q'.repeat(200), media: [{ path: '/shot.png' }] }),
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'a'.repeat(120),
        thinking: 't'.repeat(80),
        input_tokens: 300,
        cache_read_tokens: 1700,
        output_tokens: 50,
        tool_calls: [
          { name: 'read_file', args: { Path: '/repo/.agents/skills/demo/SKILL.md' } },
          { name: 'run_command', args: { CommandLine: 'ls' } },
        ],
      }),
      // Paired with SKILL.md read -> skills
      JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'DONE', content: 's'.repeat(400) }),
      // Paired with run_command -> tool_outputs
      JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE', content: 'o'.repeat(600), media: [{ path: '/out.png' }] }),
      JSON.stringify({ step_index: 7, type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'm'.repeat(200) }),
    ];
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.join('\n') + '\n');

    const reader = new InspectorReader(appData);
    const comp = (await reader.getContextComposition(cid))!;
    expect(comp.sourceFile).toBe('transcript_full');
    expect(comp.sinceCheckpointStep).toBe(2);
    expect(comp.actualContextTokens).toBe(2000);
    expect(comp.mediaCount).toBe(2);

    const byKey = new Map(comp.categories.map((c) => [c.key, c]));
    expect(byKey.get('checkpoint_summary')?.estimatedTokens).toBe(100);
    expect(byKey.get('user_input')?.estimatedTokens).toBe(50);
    expect(byKey.get('assistant_text')?.estimatedTokens).toBe(30);
    expect(byKey.get('thinking')?.estimatedTokens).toBe(20);
    expect(byKey.get('skills')?.estimatedTokens).toBe(100);
    expect(byKey.get('tool_outputs')?.estimatedTokens).toBe(150);
    expect(byKey.get('system_messages')?.estimatedTokens).toBe(50);
    expect(byKey.get('tool_calls')?.estimatedTokens).toBeGreaterThan(0);

    const expectedResidual = 2000 - comp.estimatedTranscriptTokens;
    expect(expectedResidual).toBeGreaterThan(0);
    expect(byKey.get('system_overhead')?.estimatedTokens).toBe(expectedResidual);

    // Fixed left-to-right KV-prefix structural order (dsh-context convention)
    expect(comp.categories.map((c) => c.key)).toEqual([
      'system_overhead',
      'skills',
      'checkpoint_summary',
      'system_messages',
      'user_input',
      'assistant_text',
      'thinking',
      'tool_calls',
      'tool_outputs',
    ]);
    expect(byKey.get('checkpoint_summary')?.label).toBe('Compaction Summary');
    expect(byKey.get('user_input')?.label).toBe('User Prompts');
    expect(comp.items).toBeUndefined();

    // includeItems=true returns compact chronological browser items + local global rules
    const geminiDir = makeTmp();
    const rulesDir = join(geminiDir, 'config', 'rules');
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(join(rulesDir, 'storage.md'), '# Storage rules\nKeep SSD tidy.\n');
    // Symlink escaping config/rules must NOT be read
    const outsideSecret = join(makeTmp(), 'escape.md');
    writeFileSync(outsideSecret, '# Secret outside rules');
    symlinkSync(outsideSecret, join(rulesDir, 'escape.md'));

    // Two workspaces both containing AGENTS.md should prefix relPath with workspace basename
    const wsA = join(makeTmp(), 'repo-a');
    const wsB = join(makeTmp(), 'repo-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    writeFileSync(join(wsA, 'AGENTS.md'), '# Repo A agents');
    writeFileSync(join(wsB, 'AGENTS.md'), '# Repo B agents');

    const withItems = (await reader.getContextComposition(cid, {
      includeItems: true,
      geminiDir,
      workspacePaths: [wsA, wsB],
      activeMcpServers: [{ name: 'demo-mcp', scope: 'global', toolCount: 2, tools: ['a', 'b'] }],
    }))!;
    expect(withItems.items).toBeDefined();
    // Should exclude pre-checkpoint steps (0, 1) and undone step (seq=3)
    expect(withItems.items!.map((it) => `${it.seq}:${it.category}`)).toEqual([
      '2:checkpoint_summary',
      '4:user_input',
      '5:assistant_text',
      '5:thinking',
      '5:tool_calls',
      '6:skills',
      '7:tool_outputs',
      '8:system_messages',
    ]);
    expect(withItems.items!.find((it) => it.category === 'skills')?.title).toBe('Skill: demo');
    expect(withItems.rules!.map((r) => `${r.scope}:${r.relPath}`)).toEqual([
      'global:config/rules/storage.md',
      'workspace:repo-a/AGENTS.md',
      'workspace:repo-b/AGENTS.md',
    ]);
    expect(withItems.activeMcpServers).toHaveLength(1);
    expect(withItems.activeMcpServers![0]!.name).toBe('demo-mcp');

    // getFullStep falls back to transcript.jsonl when transcript_full.jsonl is absent (isFull: false)
    const fallbackCid = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
    const fbLogs = join(appData, 'brain', fallbackCid, '.system_generated', 'logs');
    mkdirSync(fbLogs, { recursive: true });
    writeFileSync(
      join(fbLogs, 'transcript.jsonl'),
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'compact-only' }) + '\n',
    );
    const fb = await reader.getFullStep(fallbackCid, 0, 0);
    expect(fb?.isFull).toBe(false);
    expect(fb?.steps[0]?.content).toBe('compact-only');

    expect(await reader.getContextComposition('not-a-uuid')).toBeNull();
  });

  it('pairs intra-session planner/result/background-task links and resolves cross-agent message steps', () => {
    const appData = makeTmp();
    const senderCid = '11111111-1111-1111-1111-111111111111';
    const recvCid = '22222222-2222-2222-2222-222222222222';
    mkdirSync(join(appData, 'brain', senderCid, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appData, 'brain', recvCid, '.system_generated', 'logs'), { recursive: true });

    writeFileSync(
      join(appData, 'brain', senderCid, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-25T10:00:00Z',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'npm test' } },
            {
              name: 'send_message',
              args: {
                Recipient: JSON.stringify(recvCid),
                Message: JSON.stringify('Please verify the build and report exact results.'),
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 1,
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: '2026-12-25T10:00:01Z',
          content: 'Tool is running as a background task with task id: task-42\nLogs: /tmp/task-42.log',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-25T10:00:02Z',
          content: 'Created At: 2026-12-25T10:00:02Z\nCompleted At: 2026-12-25T10:00:04Z\nMessage sent.',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-25T10:00:10Z',
          content: 'Task id "task-42" finished with result: exit 0',
        }),
      ].join('\n') + '\n',
    );

    writeFileSync(
      join(appData, 'brain', recvCid, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-25T10:00:05Z',
          content: `[Message] timestamp=2026-12-25T10:00:04Z sender=${senderCid} priority=MESSAGE_PRIORITY_HIGH content=Please verify the build and report exact results.`,
        }),
      ].join('\n') + '\n',
    );

    const reader = new InspectorReader(appData);
    const senderSteps = reader.getSteps(senderCid, { order: 'asc' })!.steps;
    expect(senderSteps[0]!.pairedResultSteps).toEqual([
      { stepIndex: 1, seq: 1, toolName: 'run_command', completedAt: '2026-12-25T10:00:01Z' },
      { stepIndex: 2, seq: 2, toolName: 'send_message', completedAt: '2026-12-25T10:00:04Z' },
    ]);
    expect(senderSteps[1]!.pairedPlannerStepIndex).toBe(0);
    expect(senderSteps[1]!.pairedPlannerSeq).toBe(0);
    expect(senderSteps[1]!.pairedOriginLabel).toBe('Called by');
    expect(senderSteps[3]!.pairedPlannerStepIndex).toBe(1);
    expect(senderSteps[3]!.pairedPlannerSeq).toBe(1);
    expect(senderSteps[3]!.pairedOriginLabel).toBe('Started by');

    const recvMatch = reader.resolveMessageStep(recvCid, {
      direction: 'received',
      peerId: senderCid,
      timestamp: '2026-12-25T10:00:04Z',
      snippet: 'Please verify the build',
    });
    expect(recvMatch).toEqual({ conversationId: recvCid, matched: true, stepIndex: 0, seq: 0 });

    const sentMatch = reader.resolveMessageStep(senderCid, {
      direction: 'sent',
      peerId: recvCid,
      timestamp: '2026-12-25T10:00:04Z',
      snippet: 'Please verify the build',
    });
    expect(sentMatch).toEqual({ conversationId: senderCid, matched: true, stepIndex: 0, seq: 0 });

    const noMatch = reader.resolveMessageStep(recvCid, {
      direction: 'received',
      peerId: senderCid,
      timestamp: '2026-12-25T12:00:00Z',
      snippet: 'completely unrelated text that never existed',
    });
    expect(noMatch).toEqual({ conversationId: recvCid, matched: false, stepIndex: null, seq: null });
    expect(reader.resolveMessageStep('bad-id', { direction: 'received', peerId: senderCid })).toBeNull();
  });

  it('unwraps truncated send_message args and matches using GENERIC Completed At when PLANNER_RESPONSE is 31s earlier', () => {
    const appData = makeTmp();
    const senderCid = 'aaaaaaaa-1111-2222-3333-444444444444';
    const recvCid = 'bbbbbbbb-1111-2222-3333-444444444444';
    mkdirSync(join(appData, 'brain', senderCid, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(appData, 'brain', recvCid, '.system_generated', 'logs'), { recursive: true });

    const truncatedArg = '"Please implement two crisp UX improvements:\\n\\n### 1. Clear expandable indicators\\n<truncated 2350 bytes>';
    const fullBody = 'Please implement two crisp UX improvements:\n\n### 1. Clear expandable indicators\nDetails follow.';

    writeFileSync(
      join(appData, 'brain', senderCid, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 10,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-25T16:46:36Z',
          tool_calls: [
            {
              name: 'send_message',
              args: {
                Recipient: JSON.stringify(recvCid),
                Message: truncatedArg,
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 11,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-25T16:47:07Z',
          content: 'Created At: 2026-12-25T16:47:07Z\nCompleted At: 2026-12-25T16:47:07Z\nMessage sent.',
        }),
      ].join('\n') + '\n',
    );

    writeFileSync(
      join(appData, 'brain', recvCid, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 5,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-25T16:47:08Z',
        content: `[Message] timestamp=2026-12-25T16:47:07Z sender=${senderCid} priority=MESSAGE_PRIORITY_HIGH content=${fullBody}`,
      }) + '\n',
    );

    const reader = new InspectorReader(appData);
    const senderSteps = reader.getSteps(senderCid, { order: 'asc' })!.steps;
    expect(senderSteps[0]!.pairedResultSteps?.[0]?.completedAt).toBe('2026-12-25T16:47:07Z');

    // Truncated snippet from frontend matches recipient even with exact Completed At timestamp
    const recvMatch = reader.resolveMessageStep(recvCid, {
      direction: 'received',
      peerId: senderCid,
      timestamp: '2026-12-25T16:47:07Z',
      snippet: 'Please implement two crisp UX improvements:\n\n### 1. Clear expandable indicators',
    });
    expect(recvMatch).toEqual({ conversationId: recvCid, matched: true, stepIndex: 5, seq: 0 });

    // Even without snippet match, widened received window ([-5s, +60s]) catches 31s gap from PLANNER_RESPONSE.created_at
    const recvTsFallback = reader.resolveMessageStep(recvCid, {
      direction: 'received',
      peerId: senderCid,
      timestamp: '2026-12-25T16:46:36Z',
    });
    expect(recvTsFallback).toEqual({ conversationId: recvCid, matched: true, stepIndex: 5, seq: 0 });

    // Reverse direction matches truncated send_message arg cleanly
    const sentMatch = reader.resolveMessageStep(senderCid, {
      direction: 'sent',
      peerId: recvCid,
      timestamp: '2026-12-25T16:47:07Z',
      snippet: fullBody,
    });
    expect(sentMatch).toEqual({ conversationId: senderCid, matched: true, stepIndex: 10, seq: 0 });
  });

  it('uses fast line-skipping in getFullStep and unified compositionCache across includeItems=false/true', async () => {
    const appData = makeTmp();
    const cid = '44444444-5555-6666-7777-888888888888';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const fullPath = join(logsDir, 'transcript_full.jsonl');

    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'prompt zero' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'reply one' }),
      JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'reply ten' }),
      '{ "step_index" : 11 , "type": "PLANNER_RESPONSE", "status": "DONE", "content": "spaced eleven" }',
      JSON.stringify({
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 100,
        cache_read_tokens: 200,
        output_tokens: 20,
        content: 'final twelve',
      }),
    ];
    writeFileSync(fullPath, `${lines.join('\n')}\n`);

    const reader = new InspectorReader(appData);

    // Fast path by seq
    const bySeq = (await reader.getFullStep(cid, 10, 2))!;
    expect(bySeq.steps).toHaveLength(1);
    expect(bySeq.steps[0]!.content).toBe('reply ten');

    // Mismatched stepIndex with seq falls back to scanning by stepIndex
    const byMismatch = (await reader.getFullStep(cid, 11, 0))!;
    expect(byMismatch.steps).toHaveLength(1);
    expect(byMismatch.steps[0]!.content).toBe('spaced eleven');

    // Lookup without seq finds exact stepIndex=1 (not 10, 11, or 12)
    const byIdx1 = (await reader.getFullStep(cid, 1))!;
    expect(byIdx1.steps).toHaveLength(1);
    expect(byIdx1.steps[0]!.content).toBe('reply one');

    // Fix mtime to whole seconds so ext4 nanosecond truncation doesn't invalidate the mtimeMs comparison in the test
    const fixedTime = new Date(1700000000 * 1000);
    utimesSync(fullPath, fixedTime, fixedTime);

    // Unified composition cache: includeItems=false populates cache used by includeItems=true
    const summaryFirst = (await reader.getContextComposition(cid))!;
    expect(summaryFirst.items).toBeUndefined();
    expect(summaryFirst.actualContextTokens).toBe(300);

    // Overwrite file content with EXACT same byte size & mtime: cache hit must return cached items without re-parsing
    const origStat = statSync(fullPath);
    writeFileSync(fullPath, 'X'.repeat(origStat.size));
    utimesSync(fullPath, fixedTime, fixedTime);

    const itemsFromCache = (await reader.getContextComposition(cid, { includeItems: true }))!;
    expect(itemsFromCache.items).toBeDefined();
    expect(itemsFromCache.items!.length).toBe(5);
    expect(itemsFromCache.items![0]!.preview).toContain('prompt zero');
  });

  it('skips malformed lines prior to seq in getFullStep fast path', async () => {
    const appData = makeTmp();
    const cid = '55555555-6666-7777-8888-999999999999';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      [
        '{corrupt json line 0',
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'target after corrupt' }),
      ].join('\n') + '\n',
    );
    const reader = new InspectorReader(appData);
    const res = (await reader.getFullStep(cid, 1, 1))!;
    expect(res.steps).toHaveLength(1);
    expect(res.steps[0]!.content).toBe('target after corrupt');
  });

  it('supports searching timeline steps by step number (#num, step num, and bare num prioritized first)', () => {
    const appData = makeTmp();
    const cid = '66666666-7777-8888-9999-aaaaaaaaaaaa';
    const logsDir = join(appData, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 5, type: 'USER_INPUT', status: 'DONE', content: 'mentions 42 in text' }),
        JSON.stringify({ step_index: 42, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'answer without digits' }),
        JSON.stringify({ step_index: 142, type: 'GENERIC', status: 'DONE', content: 'another 42 output' }),
      ].join('\n') + '\n',
    );
    const reader = new InspectorReader(appData);

    // Explicit #42 and "step 42" return only exact stepIndex 42
    expect(reader.getSteps(cid, { search: '#42', order: 'desc' })!.steps.map((s) => s.stepIndex)).toEqual([42]);
    expect(reader.getSteps(cid, { search: 'step 42', order: 'asc' })!.steps.map((s) => s.stepIndex)).toEqual([42]);

    // Bare "42" prioritizes stepIndex 42 first, followed by text matches containing "42"
    expect(reader.getSteps(cid, { search: '42', order: 'desc' })!.steps.map((s) => s.stepIndex)).toEqual([42, 142, 5]);
  });
});
