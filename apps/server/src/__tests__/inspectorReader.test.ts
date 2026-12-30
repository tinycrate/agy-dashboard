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

  it('remaps host-prefixed and brain-relative media paths and emits clean artifact URLs', () => {
    const mountRoot = makeTmp();
    const appData = join(mountRoot, 'data-gemini', 'antigravity-cli');
    const cid = '33333333-4444-5555-6666-777777777777';
    const uploadDir = join(appData, 'brain', cid, '.user_uploaded');
    mkdirSync(uploadDir, { recursive: true });
    const realPic = join(uploadDir, 'pic.png');
    const realArtifact = join(appData, 'brain', cid, 'preview.png');
    writeFileSync(realPic, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(realArtifact, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const reader = new InspectorReader(appData);
    const hostPath = `/home/agy/.gemini/antigravity-cli/brain/${cid}/.user_uploaded/pic.png`;
    const relPath = `${cid}/.user_uploaded/pic.png`;

    expect(reader.resolveSafeBrainImage(hostPath)?.realPath).toBe(reader.resolveSafeBrainImage(realPic)?.realPath);
    expect(reader.resolveSafeBrainImage(relPath)?.contentType).toBe('image/png');

    const artifacts = reader.listArtifacts(cid, '/agy-dash')!;
    const imgArtifact = artifacts.find((a) => a.name === 'preview.png')!;
    expect(imgArtifact.url).toBe(`/agy-dash/api/media?path=${encodeURIComponent(`${cid}/preview.png`)}`);
    expect(imgArtifact.url).not.toContain('data-gemini');

    // Filenames containing literal ".." and Windows-style backslash host paths resolve cleanly
    const winPic = join(uploadDir, 'win.png');
    const dotDotPng = join(appData, 'brain', cid, 'v1..v2.png');
    const dotDotMd = join(appData, 'brain', cid, 'diff..note.md');
    writeFileSync(winPic, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(dotDotPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(dotDotMd, '# diff note');

    const winHostPath = `C:\\Users\\dev\\.gemini\\antigravity-cli\\brain\\${cid}\\.user_uploaded\\win.png`;
    expect(reader.resolveSafeBrainImage(winHostPath)?.realPath).toBe(reader.resolveSafeBrainImage(winPic)?.realPath);
    expect(reader.resolveSafeBrainImage(`${cid}/v1..v2.png`)?.contentType).toBe('image/png');
    expect(reader.readArtifactContent(cid, 'diff..note.md')?.content).toBe('# diff note');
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

describe('InspectorReader unified messages & getFullMessage', () => {
  const CONV_ID = '11111111-1111-4111-8111-111111111111';
  const PEER_A = '22222222-2222-4222-8222-222222222222';
  const PEER_B = '33333333-3333-4333-8333-333333333333';
  const WORKER_X = '44444444-4444-4444-8444-444444444444';

  function writeJsonl(filePath: string, rows: Record<string, unknown>[]) {
    writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }

  it('merges user/agent prose, outgoing tool calls, batched SYSTEM_MESSAGE, disk dedup, and stubs', () => {
    const appData = makeTmp();
    const logsDir = join(appData, 'brain', CONV_ID, '.system_generated', 'logs');
    const msgDir = join(appData, 'brain', CONV_ID, '.system_generated', 'messages');
    const undeliveredDir = join(msgDir, 'undelivered');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(undeliveredDir, { recursive: true });

    const longDiskContent = `Full peer report: ${'A'.repeat(2500)}`;

    const compactSteps = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-27T08:00:00Z',
        content: '<USER_REQUEST>Build the feature</USER_REQUEST>\n<ADDITIONAL_METADATA>meta info</ADDITIONAL_METADATA>',
        media: [{ path: '/tmp/shot.png' }],
      },
      // Tools-only turn (should NOT emit agent_reply, only send_message + invoke_subagent)
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T08:00:05Z',
        model: 'gemini-4-argon',
        content: '',
        tool_calls: [
          { name: 'send_message', args: { Recipient: JSON.stringify(PEER_A), Message: JSON.stringify('Check tests please') } },
          {
            name: 'invoke_subagent',
            args: {
              Role: JSON.stringify('Auditor'),
              TypeName: JSON.stringify('research'),
              Model: JSON.stringify('gemini-4-hydrogen'),
              Prompt: JSON.stringify('Audit the module'),
            },
          },
        ],
        truncated_fields: ['tool_calls'],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-27T08:00:06Z',
        content: `Message sent to "${PEER_A}".\nCompleted At: 2026-12-27T08:00:06Z`,
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-27T08:00:07Z',
        content: `Created the following subagent:\n{\n  "conversationId": "${PEER_B}",\n  "name": "auditor"\n}`,
      },
      // Content + tool_calls turn (SHOULD emit agent_reply with hasToolCalls: true)
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T08:00:10Z',
        model: 'gemini-4-argon',
        content: 'Working on the audit now.',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.ts' } }],
      },
      // Rewound/undone step (excluded by default)
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T08:00:11Z',
        content: 'Rewound draft reply',
      },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T08:00:12Z',
        content: 'Final reply after rewind',
      },
      // Batched SYSTEM_MESSAGE containing BOTH a peer message (nanosecond disk match) and a task notice
      {
        step_index: 6,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-27T08:00:21Z',
        content:
          `[Message] timestamp=2026-12-27T08:00:20Z sender=${PEER_A} priority=MESSAGE_PRIORITY_HIGH content=Full peer report: truncated...\n\n` +
          `[Message] timestamp=2026-12-27T08:00:20Z sender=${CONV_ID}/task-7 priority=MESSAGE_PRIORITY_NORMAL content=Task finished ok`,
        truncated_fields: ['content'],
      },
    ];
    writeJsonl(join(logsDir, 'transcript.jsonl'), compactSteps);

    // Disk message matching peer A with nanosecond timestamp & full untruncated content
    writeFileSync(
      join(msgDir, 'disk-peer-a.json'),
      JSON.stringify({
        id: 'disk-peer-a',
        sender: PEER_A,
        recipient: CONV_ID,
        priority: 'MESSAGE_PRIORITY_HIGH',
        timestamp: '2026-12-27T08:00:20.987654321Z',
        content: longDiskContent,
        renderDetails: { messageTitle: 'Peer A Report' },
        sourceMetadata: { conversationId: PEER_A, stepIndex: 42 },
      }),
    );
    // Delivered blank user protobuf stub (MUST be skipped)
    writeFileSync(
      join(msgDir, 'stub-delivered.json'),
      JSON.stringify({
        id: 'stub-delivered',
        sender: 'user',
        recipient: CONV_ID,
        timestamp: '2026-12-27T08:00:01.000Z',
        stepPayload: 'base64stub==',
      }),
    );
    // Undelivered blank user protobuf stub (MUST be shown as queued)
    writeFileSync(
      join(msgDir, 'stub-queued.json'),
      JSON.stringify({
        id: 'stub-queued',
        sender: 'user',
        recipient: CONV_ID,
        timestamp: '2026-12-27T08:00:30.000Z',
        stepPayload: 'base64queued==',
      }),
    );
    writeFileSync(join(undeliveredDir, 'stub-queued.json'), '{}');

    // Unread system notice only on disk
    writeFileSync(
      join(msgDir, 'sys-notice.json'),
      JSON.stringify({
        id: 'sys-notice',
        sender: 'system',
        recipient: CONV_ID,
        timestamp: '2026-12-27T08:00:25.000Z',
        content: '[board] the latest message is #3',
      }),
    );

    writeFileSync(
      join(msgDir, 'read.json'),
      JSON.stringify({ 'disk-peer-a': true }),
    );

    const reader = new InspectorReader(appData);
    const res = reader.listUnifiedMessages(CONV_ID, { order: 'asc' })!;

    // Verify rewound step excluded & delivered stub skipped
    expect(res.messages.some((m) => m.content.includes('Rewound draft reply'))).toBe(false);
    expect(res.messages.some((m) => m.id === 'stub-delivered')).toBe(false);

    // Total counts:
    // user_agent: user_input (step 0) + agent_reply (step 4) + agent_reply (step 5 final) + queued stub = 4
    // peer: send_message (PEER_A) + invoke_subagent (PEER_B) + disk-peer-a (deduped!) = 3
    // task: task-7 = 1
    // system: sys-notice = 1
    expect(res.counts.all).toBe(9);
    expect(res.counts.user_agent).toBe(4);
    expect(res.counts.peer).toBe(3);
    expect(res.counts.task).toBe(1);
    expect(res.counts.system).toBe(1);
    expect(res.counts.conversations).toBe(7); // user_agent + peer
    expect(res.counts.undelivered).toBe(1); // stub-queued
    expect(res.counts.unread).toBe(1); // sys-notice (read: false, not undelivered)

    // User input preserves raw envelope (for Raw view + client-side Quoted/Metadata parsing) and keeps mediaCount
    const userMsg = res.messages.find((m) => m.id === 'step:0')!;
    expect(userMsg.content).toContain('<USER_REQUEST>Build the feature</USER_REQUEST>');
    expect(userMsg.content).toContain('<ADDITIONAL_METADATA>meta info</ADDITIONAL_METADATA>');
    expect(userMsg.mediaCount).toBe(1);

    // Tools-only turn does not emit step:1 agent_reply; content+tool_calls turn emits hasToolCalls: true
    expect(res.messages.find((m) => m.id === 'step:1')).toBeUndefined();
    const progressMsg = res.messages.find((m) => m.id === 'step:4')!;
    expect(progressMsg.kind).toBe('agent_reply');
    expect(progressMsg.hasToolCalls).toBe(true);
    expect(progressMsg.model).toBe('gemini-4-argon');

    // Outgoing invoke_subagent extracts spawned conversationId from paired GENERIC result
    const spawnMsg = res.messages.find((m) => m.kind === 'invoke_subagent')!;
    expect(spawnMsg.peerId).toBe(PEER_B);
    expect(spawnMsg.peerName).toBe('Auditor');
    expect(spawnMsg.title).toBe('Spawned Auditor');
    expect(spawnMsg.truncated).toBe(true);

    // Deduplicated disk + transcript peer message inherits BOTH disk metadata & local stepIndex/seq + caps preview
    const peerMsg = res.messages.find((m) => m.id === 'disk-peer-a')!;
    expect(peerMsg.channel).toBe('peer');
    expect(peerMsg.direction).toBe('received');
    expect(peerMsg.peerId).toBe(PEER_A);
    expect(peerMsg.peerStepIndex).toBe(42);
    expect(peerMsg.stepIndex).toBe(6);
    expect(peerMsg.seq).toBe(7);
    expect(peerMsg.title).toBe('Peer A Report');
    expect(peerMsg.read).toBe(true);
    expect(peerMsg.content.length).toBe(2000);
    expect(peerMsg.contentLength).toBe(longDiskContent.length);
    expect(peerMsg.truncated).toBe(true);

    // Task notification extracted from the same batched SYSTEM_MESSAGE step
    const taskMsg = res.messages.find((m) => m.kind === 'task_notification')!;
    expect(taskMsg.channel).toBe('task');
    expect(taskMsg.stepIndex).toBe(6);

    // Queued user stub kept with friendly title
    const queuedMsg = res.messages.find((m) => m.id === 'stub-queued')!;
    expect(queuedMsg.channel).toBe('user_agent');
    expect(queuedMsg.undelivered).toBe(true);
    expect(queuedMsg.title).toBe('Queued user message (pending delivery)');

    // Peer summary includes labels and counts
    const peerASummary = res.peers.find((p) => p.peerId === PEER_A)!;
    expect(peerASummary.sentCount).toBe(1);
    expect(peerASummary.receivedCount).toBe(1);
    const peerBSummary = res.peers.find((p) => p.peerId === PEER_B)!;
    expect(peerBSummary.label).toBe('Auditor');
    expect(peerBSummary.sentCount).toBe(1);

    // Filters: includeUndone=true surfaces rewound reply
    const withUndone = reader.listUnifiedMessages(CONV_ID, { includeUndone: true })!;
    expect(withUndone.counts.all).toBe(10);
    expect(withUndone.messages.some((m) => m.undone && m.content.includes('Rewound draft reply'))).toBe(true);

    // Filters: channel=conversations, direction=sent, peerId, unreadOnly, search, pagination
    expect(reader.listUnifiedMessages(CONV_ID, { channel: 'conversations' })!.total).toBe(7);
    expect(reader.listUnifiedMessages(CONV_ID, { channel: 'task,system' })!.total).toBe(2);
    expect(reader.listUnifiedMessages(CONV_ID, { direction: 'sent' })!.total).toBe(4);
    expect(reader.listUnifiedMessages(CONV_ID, { peerId: PEER_A })!.total).toBe(2);
    expect(reader.listUnifiedMessages(CONV_ID, { unreadOnly: true })!.total).toBe(2); // sys-notice + stub-queued
    expect(reader.listUnifiedMessages(CONV_ID, { search: 'auditor' })!.total).toBe(1);
    const page = reader.listUnifiedMessages(CONV_ID, { order: 'desc', offset: 1, limit: 2 })!;
    expect(page.total).toBe(9);
    expect(page.messages).toHaveLength(2);
    expect(page.offset).toBe(1);
    expect(page.limit).toBe(2);

    // Disk cache invalidation when read.json updates
    const readJsonPath = join(msgDir, 'read.json');
    const future = new Date(Date.now() + 2000);
    writeFileSync(readJsonPath, JSON.stringify({ 'disk-peer-a': true, 'sys-notice': true }));
    utimesSync(readJsonPath, future, future);
    expect(reader.listUnifiedMessages(CONV_ID, { unreadOnly: true })!.total).toBe(1);
  });

  it('enriches swarm outgoing tool calls & incoming board notifications and lazily expands full messages', async () => {
    const appData = makeTmp();
    const logsDir = join(appData, 'brain', CONV_ID, '.system_generated', 'logs');
    const msgDir = join(appData, 'brain', CONV_ID, '.system_generated', 'messages');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(msgDir, { recursive: true });

    const fullSendMsg = `Full outgoing brief: ${'B'.repeat(3000)}`;
    const fullPostMsg = `Full board post: ${'C'.repeat(2800)}`;
    const fullSwarmBrief = `Full worker brief: ${'D'.repeat(2600)}`;

    const compactSteps = [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T09:00:00Z',
        content: '',
        tool_calls: [
          { name: 'swarm', args: { action: JSON.stringify('add'), name: JSON.stringify('modeler'), brief: JSON.stringify('truncated brief...') } },
          { name: 'swarm', args: { action: JSON.stringify('add'), name: JSON.stringify('empty'), brief: JSON.stringify('   ') } },
          { name: 'post_message', args: { text: JSON.stringify('truncated post...') } },
          { name: 'send_message', args: { Recipient: JSON.stringify(PEER_A), Message: JSON.stringify('truncated send...') } },
        ],
        truncated_fields: ['tool_calls'],
      },
      {
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-27T09:00:10Z',
        content:
          '[Message] timestamp=2026-12-27T09:00:09Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #12\n\n' +
          '[Message] timestamp=2026-12-27T09:00:09Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #99',
      },
    ];
    const fullSteps = [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T09:00:00Z',
        content: '',
        tool_calls: [
          { name: 'swarm', args: { action: JSON.stringify('add'), name: JSON.stringify('modeler'), brief: JSON.stringify(fullSwarmBrief) } },
          { name: 'swarm', args: { action: JSON.stringify('add'), name: JSON.stringify('empty'), brief: JSON.stringify('   ') } },
          { name: 'post_message', args: { text: JSON.stringify(fullPostMsg) } },
          { name: 'send_message', args: { Recipient: JSON.stringify(PEER_A), Message: JSON.stringify(fullSendMsg) } },
        ],
      },
      compactSteps[1]!,
    ];
    writeJsonl(join(logsDir, 'transcript.jsonl'), compactSteps);
    writeJsonl(join(logsDir, 'transcript_full.jsonl'), fullSteps);

    writeFileSync(
      join(msgDir, 'swarm-notif-12.json'),
      JSON.stringify({
        id: 'swarm-notif-12',
        sender: 'system',
        recipient: CONV_ID,
        timestamp: '2026-12-27T09:00:09.123456789Z',
        content: '[swarm] new board message #12',
        sourceMetadata: { conversationId: WORKER_X, stepIndex: 117 },
      }),
    );

    const boardMsg12Text = 'Rigged mesh delivered and verified!';
    const swarmCtx = {
      swarmId: 'swarm-1',
      selfAgentName: 'coordinator',
      boardMessages: [
        { seq: 11, agent: 'coordinator', text: 'truncated post...', time: '2026-12-27T09:00:01Z', channel: 'mesh', mentions: [] },
        { seq: 12, agent: 'modeler', text: boardMsg12Text, time: '2026-12-27T09:00:09Z', channel: 'delivery', mentions: [] },
      ],
      boardById: new Map([
        [12, { seq: 12, agent: 'modeler', text: boardMsg12Text, time: '2026-12-27T09:00:09Z', channel: 'delivery', mentions: [] }],
      ]),
      memberConvByName: new Map([['modeler', WORKER_X]]),
    };

    const reader = new InspectorReader(appData);
    const res = reader.listUnifiedMessages(CONV_ID, { order: 'asc' }, swarmCtx)!;

    // Empty swarm add brief is skipped
    expect(res.messages.filter((m) => m.kind === 'swarm_add')).toHaveLength(1);
    const swarmAdd = res.messages.find((m) => m.kind === 'swarm_add')!;
    expect(swarmAdd.peerName).toBe('modeler');
    expect(swarmAdd.peerId).toBe(WORKER_X);
    expect(swarmAdd.title).toBeNull();
    expect(swarmAdd.swarmAuthor).toBe('coordinator');
    expect(swarmAdd.swarmChannel).toBe('general');
    expect(swarmAdd.truncated).toBe(true);

    const swarmPost = res.messages.find((m) => m.kind === 'swarm_post')!;
    expect(swarmPost.recipient).toBe('swarm-board');
    expect(swarmPost.title).toBeNull();
    expect(swarmPost.swarmAuthor).toBe('coordinator');
    expect(swarmPost.swarmChannel).toBe('mesh');
    expect(swarmPost.swarmBoardId).toBe(11);
    expect(swarmPost.channel).toBe('peer');

    // Enriched board message #12
    const board12 = res.messages.find((m) => m.swarmBoardId === 12)!;
    expect(board12.id).toBe('swarm-notif-12');
    expect(board12.channel).toBe('peer');
    expect(board12.kind).toBe('swarm_board_message');
    expect(board12.peerName).toBe('modeler');
    expect(board12.peerId).toBe(WORKER_X);
    expect(board12.peerStepIndex).toBe(117);
    expect(board12.title).toBeNull();
    expect(board12.swarmAuthor).toBe('modeler');
    expect(board12.swarmChannel).toBe('delivery');
    expect(board12.content).toBe(boardMsg12Text);
    expect(board12.truncated).toBe(false);

    // Missing board message #99 still classified as swarm_board_message with original text
    const board99 = res.messages.find((m) => m.swarmBoardId === 99)!;
    expect(board99.channel).toBe('peer');
    expect(board99.kind).toBe('swarm_board_message');
    expect(board99.title).toBeNull();
    expect(board99.swarmChannel).toBe('general');
    expect(board99.content).toBe('[swarm] new board message #99');

    // Lazy full message expand from transcript_full.jsonl
    const fullAddRes = await reader.getFullMessage(CONV_ID, 'step:0:tc:0', swarmCtx);
    expect(fullAddRes?.content).toBe(fullSwarmBrief);
    expect(fullAddRes?.truncated).toBe(false);

    const fullPostRes = await reader.getFullMessage(CONV_ID, 'step:0:tc:2', swarmCtx);
    expect(fullPostRes?.content).toBe(fullPostMsg);

    const fullSendRes = await reader.getFullMessage(CONV_ID, 'step:0:tc:3', swarmCtx);
    expect(fullSendRes?.content).toBe(fullSendMsg);

    // Disk message lookup enriches swarm board content
    const fullBoardRes = await reader.getFullMessage(CONV_ID, 'swarm-notif-12', swarmCtx);
    expect(fullBoardRes?.content).toBe(boardMsg12Text);

    // Unknown id returns null
    expect(await reader.getFullMessage(CONV_ID, 'nonexistent-id', swarmCtx)).toBeNull();
  });

  it('computes pagination offset and focusMessageId when focusStep is provided', () => {
    const appData = makeTmp();
    const logsDir = join(appData, 'brain', CONV_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const rows = Array.from({ length: 6 }, (_, i) => ({
      step_index: i,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: `2026-12-27T10:00:0${i}Z`,
      content: `<USER_REQUEST>msg ${i}</USER_REQUEST>`,
    }));
    writeJsonl(join(logsDir, 'transcript.jsonl'), rows);

    const reader = new InspectorReader(appData);
    // order=desc => [5, 4, 3, 2, 1, 0]; step 1 is at idx 4 => with limit 2, offset = 4
    const focused = reader.listUnifiedMessages(CONV_ID, { order: 'desc', limit: 2, focusStep: 1 })!;
    expect(focused.offset).toBe(4);
    expect(focused.focusMessageId).toBe('step:1');
    expect(focused.messages.map((m) => m.stepIndex)).toEqual([1, 0]);
  });

  it('groups thinking traces and summarized tool calls into work_trace items when includeWork is true', async () => {
    const appData = makeTmp();
    const logsDir = join(appData, 'brain', CONV_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const longThinking = `Deep reasoning: ${'T'.repeat(2400)}`;
    const compactRows = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-27T10:00:00Z',
        content: '<USER_REQUEST>Update sidebar</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T10:00:02Z',
        model: 'gemini-4-neon-high',
        thinking: longThinking.slice(0, 2000),
        truncated_fields: ['thinking'],
        tool_calls: [
          { name: 'read_file', args: { Path: '/workspace/app/SwarmsPage.tsx', StartLine: 10, EndLine: 50 } },
          { name: 'edit_file', args: { Path: '/workspace/app/SwarmsPage.tsx' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-27T10:00:05Z',
        content: 'Showing lines 10-50 of 500',
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-27T10:00:10Z',
        content: 'Applied 2 edits (2 replacements) in /workspace/app/SwarmsPage.tsx (+15/-2 lines).',
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T10:00:12Z',
        tool_calls: [{ name: 'run_command', args: { toolSummary: 'Build web bundle', CommandLine: 'pnpm build' } }],
      },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'ERROR',
        exit_code: 1,
        created_at: '2026-12-27T10:00:20Z',
        content: 'Build failed',
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T10:00:25Z',
        thinking: 'Summarizing result for user',
        content: 'All done!',
      },
      {
        step_index: 7,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-27T10:01:00Z',
        content: '<USER_REQUEST>Quick question</USER_REQUEST>',
      },
      {
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-27T10:01:05Z',
        thinking: 'Direct reply thought',
        content: 'Quick answer',
      },
    ];
    const fullRows = compactRows.map((r) =>
      r.step_index === 1 ? { ...r, thinking: longThinking, truncated_fields: [] } : r,
    );
    writeJsonl(join(logsDir, 'transcript.jsonl'), compactRows);
    writeJsonl(join(logsDir, 'transcript_full.jsonl'), fullRows);

    const reader = new InspectorReader(appData);

    // Without includeWork: work_trace excluded, counts.work still reports 2, counts.all excludes work
    const withoutWork = reader.listUnifiedMessages(CONV_ID, { channel: 'conversations', order: 'asc' })!;
    expect(withoutWork.counts.all).toBe(4);
    expect(withoutWork.counts.work).toBe(2);
    expect(withoutWork.messages.map((m) => m.kind)).toEqual([
      'user_input',
      'agent_reply',
      'user_input',
      'agent_reply',
    ]);

    // With includeWork: interleaved chronologically (including same-timestamp thought before direct reply!)
    const withWork = reader.listUnifiedMessages(CONV_ID, {
      channel: 'conversations',
      includeWork: true,
      order: 'asc',
    })!;
    expect(withWork.messages.map((m) => m.kind)).toEqual([
      'user_input',
      'work_trace',
      'agent_reply',
      'user_input',
      'work_trace',
      'agent_reply',
    ]);

    const work1 = withWork.messages[1]!.workTrace!;
    expect(withWork.messages[1]!.id).toBe('work:1');
    expect(work1.startStepIndex).toBe(1);
    expect(work1.endStepIndex).toBe(6);
    expect(work1.durationMs).toBe(23_000);
    expect(work1.summary).toBe('Explored 1 file, edited 1 file, ran 1 command');
    expect(work1.errorCount).toBe(1);
    expect(work1.thoughts).toHaveLength(2);
    expect(work1.thoughts[0]!.truncated).toBe(true);
    expect(work1.tools).toEqual([
      expect.objectContaining({ verb: 'Analyzed', label: 'SwarmsPage.tsx #L10-50', category: 'read' }),
      expect.objectContaining({ verb: 'Edited', label: 'SwarmsPage.tsx', addedLines: 15, removedLines: 2, category: 'edit' }),
      expect.objectContaining({ verb: 'Ran', label: 'Build web bundle', isError: true, category: 'command' }),
    ]);

    // Second work block is a thought-only card right before direct reply step 8
    const work2 = withWork.messages[4]!.workTrace!;
    expect(work2.tools).toHaveLength(0);
    expect(work2.thoughts).toHaveLength(1);
    expect(work2.summary).toBe('Thought');

    // Search matches tool filenames and thinking text
    const searchHit = reader.listUnifiedMessages(CONV_ID, {
      channel: 'conversations',
      includeWork: true,
      search: 'SwarmsPage.tsx',
    })!;
    expect(searchHit.messages).toHaveLength(1);
    expect(searchHit.messages[0]!.kind).toBe('work_trace');

    // focusStep on step 8 prefers agent_reply over the thought-only work_trace on the same step
    const focusReply = reader.listUnifiedMessages(CONV_ID, {
      channel: 'conversations',
      includeWork: true,
      focusStep: 8,
    })!;
    expect(focusReply.focusMessageId).toBe('step:8');

    // Lazy full thought expand via thought:<seq>
    const fullThought = await reader.getFullMessage(CONV_ID, 'thought:1');
    expect(fullThought?.content).toBe(longThinking);
    expect(fullThought?.truncated).toBe(false);
  });

  it('keeps interrupting queued USER_INPUT in causal transcript order even when its created_at precedes finishing tools', () => {
    const appData = makeTmp();
    const logsDir = join(appData, 'brain', CONV_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeJsonl(join(logsDir, 'transcript.jsonl'), [
      { step_index: 10, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T10:25:21Z', content: '<USER_REQUEST>First prompt</USER_REQUEST>' },
      { step_index: 11, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-27T10:25:22Z', tool_calls: [{ name: 'edit_file', args: { Path: '/a.ts' } }] },
      { step_index: 12, type: 'GENERIC', status: 'DONE', created_at: '2026-12-27T10:26:01Z', content: 'Made 1 replacement (+1/-0 lines).' },
      // Queued by user at 10:25:50Z (before step 12 finished at 10:26:01Z), delivered at step 13
      { step_index: 13, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T10:25:50Z', content: '<USER_REQUEST>Clarification mid-run</USER_REQUEST>' },
      { step_index: 14, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-27T10:26:05Z', tool_calls: [{ name: 'run_command', args: { toolSummary: 'Build' } }] },
      { step_index: 15, type: 'GENERIC', status: 'DONE', created_at: '2026-12-27T10:26:10Z', content: 'ok' },
      { step_index: 16, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-27T10:26:12Z', content: 'Done!' },
    ]);

    const reader = new InspectorReader(appData);
    const asc = reader.listUnifiedMessages(CONV_ID, { channel: 'conversations', includeWork: true, order: 'asc' })!;
    expect(asc.messages.map((m) => m.id)).toEqual(['step:0', 'work:1', 'step:3', 'work:4', 'step:6']);

    const desc = reader.listUnifiedMessages(CONV_ID, { channel: 'conversations', includeWork: true, order: 'desc' })!;
    expect(desc.messages.map((m) => m.id)).toEqual(['step:6', 'work:4', 'step:3', 'work:1', 'step:0']);
  });

  it('maps GENERIC sourceMetadata.stepIndex back to owning PLANNER_RESPONSE step for both peerStepIndex and focusStep', () => {
    const appData = makeTmp();
    const PEER_ID = '54fc328e-085a-4e8a-8dcc-748af74fecde';
    const convLogs = join(appData, 'brain', CONV_ID, '.system_generated', 'logs');
    const convMsgs = join(appData, 'brain', CONV_ID, '.system_generated', 'messages');
    const peerLogs = join(appData, 'brain', PEER_ID, '.system_generated', 'logs');
    mkdirSync(convLogs, { recursive: true });
    mkdirSync(convMsgs, { recursive: true });
    mkdirSync(peerLogs, { recursive: true });

    // Peer transcript with a rewind, a single send_message (offset 1), and a parallel tool call (offset 2)
    writeJsonl(join(peerLogs, 'transcript.jsonl'), [
      { step_index: 1020, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-25T19:45:00Z', tool_calls: [{ name: 'read_file', args: { Path: '/old.ts' } }] },
      { step_index: 1021, type: 'GENERIC', status: 'DONE', created_at: '2026-12-25T19:45:01Z', content: 'old result' },
      // Rewound back to 1020
      { step_index: 1020, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-25T19:45:10Z', tool_calls: [{ name: 'read_file', args: { Path: '/a.ts' } }, { name: 'send_message', args: { Recipient: CONV_ID, Message: 'Parallel report' } }] },
      { step_index: 1021, type: 'GENERIC', status: 'DONE', created_at: '2026-12-25T19:45:11Z', content: 'read ok' },
      { step_index: 1022, type: 'GENERIC', status: 'DONE', created_at: '2026-12-25T19:45:12Z', content: 'Message sent' },
      { step_index: 1023, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-25T19:45:48Z', tool_calls: [{ name: 'send_message', args: { Recipient: CONV_ID, Message: 'Single report' } }] },
      { step_index: 1024, type: 'GENERIC', status: 'DONE', created_at: '2026-12-25T19:45:52Z', content: 'Message sent' },
    ]);

    writeJsonl(join(convLogs, 'transcript.jsonl'), [
      {
        step_index: 1495,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-25T19:45:12Z',
        content: `[Message] timestamp=2026-12-25T19:45:12Z sender=${PEER_ID} priority=MESSAGE_PRIORITY_HIGH content=Parallel report`,
      },
      {
        step_index: 1496,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-25T19:45:53Z',
        content: `[Message] timestamp=2026-12-25T19:45:53Z sender=${PEER_ID} priority=MESSAGE_PRIORITY_HIGH content=Single report`,
      },
    ]);

    writeFileSync(
      join(convMsgs, 'msg-parallel.json'),
      JSON.stringify({
        id: 'msg-parallel',
        sender: PEER_ID,
        recipient: CONV_ID,
        priority: 'MESSAGE_PRIORITY_HIGH',
        timestamp: '2026-12-25T19:45:12Z',
        content: 'Parallel report',
        sourceMetadata: { conversationId: PEER_ID, stepIndex: 1022 },
      }),
    );
    writeFileSync(
      join(convMsgs, 'msg-single.json'),
      JSON.stringify({
        id: 'msg-single',
        sender: PEER_ID,
        recipient: CONV_ID,
        priority: 'MESSAGE_PRIORITY_HIGH',
        timestamp: '2026-12-25T19:45:53Z',
        content: 'Single report',
        sourceMetadata: { conversationId: PEER_ID, stepIndex: 1024 },
      }),
    );

    const reader = new InspectorReader(appData);
    // Cold peer lookup via lightweight peerStepMapCache
    const resCold = reader.listUnifiedMessages(CONV_ID, { channel: 'peer', order: 'asc' })!;
    expect(resCold.messages.find((m) => m.id === 'msg-parallel')?.peerStepIndex).toBe(1020);
    expect(resCold.messages.find((m) => m.id === 'msg-single')?.peerStepIndex).toBe(1023);

    // Direct focusStep targeting GENERIC result steps (1022 and 1024) resolves to the owning send_message cards
    const focusParallel = reader.listUnifiedMessages(PEER_ID, {
      channel: 'peer',
      includeWork: true,
      focusStep: 1022,
    })!;
    expect(focusParallel.focusMessageId).toBe('step:2:tc:1');
    expect(focusParallel.messages.find((m) => m.id === focusParallel.focusMessageId)?.stepIndex).toBe(1020);

    const focusSingle = reader.listUnifiedMessages(PEER_ID, {
      channel: 'peer',
      includeWork: true,
      focusStep: 1024,
    })!;
    expect(focusSingle.focusMessageId).toBe('step:5:tc:0');
    expect(focusSingle.messages.find((m) => m.id === focusSingle.focusMessageId)?.stepIndex).toBe(1023);

    // Warm peer lookup via parsedCache returns the exact same mapped steps
    const resWarm = reader.listUnifiedMessages(CONV_ID, { channel: 'peer', order: 'asc' })!;
    expect(resWarm.messages.find((m) => m.id === 'msg-parallel')?.peerStepIndex).toBe(1020);
    expect(resWarm.messages.find((m) => m.id === 'msg-single')?.peerStepIndex).toBe(1023);
  });
});
