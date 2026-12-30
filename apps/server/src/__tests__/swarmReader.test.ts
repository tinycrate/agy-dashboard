import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SwarmReader } from '../readers/swarmReader.js';
import { TranscriptIndexer } from '../readers/transcriptIndex.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-swarm-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('SwarmReader', () => {
  it('parses members, board mentions, unread counts, plan threads, and safe screenshots', () => {
    const appData = makeTmp();
    const coordId = 'coord-11111111';
    const workerId = 'work-22222222';
    const swarmDir = join(appData, 'brain', coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(join(appData, 'brain', workerId), { recursive: true });
    const imgPath = join(appData, 'brain', workerId, 'shot.png');
    writeFileSync(imgPath, 'fake-png');

    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: coordId, created_at: '2026-12-24T08:00:00Z' }),
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Demo Swarm',
        members: {
          coordinator: {
            conversation_id: coordId,
            role: 'coordinator',
            model: 'gemini-4-neon-high',
            last_read_seq: 2,
            killed: false,
          },
          builder: {
            conversation_id: workerId,
            role: 'worker',
            model: 'gemini-4-hydrogen-low',
            last_read_seq: 1,
            killed: false,
          },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, 'plan.json'),
      JSON.stringify({
        goal: { title: 'Ship demo', line: 'Build and verify.' },
        tasks: { builder: 'Implement feature' },
        threads: [{ id: 't1', title: 'Core', goal: 'Build it', tasks: ['builder'] }],
      }),
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', text: '@builder please implement', time: '2026-12-24 08:01:00' }),
        JSON.stringify({
          seq: 2,
          agent: 'builder',
          text: `@coordinator done!\nScreenshot: ${imgPath} | Hero verified`,
          time: '2026-12-24 08:05:00',
        }),
      ].join('\n') + '\n',
    );

    const reader = new SwarmReader(appData);
    const res = reader.readAll(new TranscriptIndexer(appData, 500_000));
    expect(res.summaries).toHaveLength(1);
    const detail = res.details.get(coordId)!;
    expect(detail.title).toBe('Demo Swarm');
    expect(detail.headSeq).toBe(2);
    expect(detail.totalUnread).toBe(1);
    expect(detail.mentionEdges).toEqual([
      { from: 'coordinator', to: 'builder', count: 1 },
      { from: 'builder', to: 'coordinator', count: 1 },
    ]);
    expect(detail.screenshots).toHaveLength(1);
    expect(detail.screenshots[0]!.caption).toBe('Hero verified');
    expect(detail.screenshots[0]!.url).toBe(`/api/media?path=${encodeURIComponent(`${workerId}/shot.png`)}`);
    expect(detail.screenshots[0]!.url).not.toContain(appData);
    // Bug #10: space-separated UTC timestamps normalized to ISO UTC
    expect(detail.lastMessageAt).toBe('2026-12-24T08:05:00.000Z');
    expect(detail.screenshots[0]!.time).toBe('2026-12-24T08:05:00.000Z');
  });

  it('reconciles bg task liveness with authoritative DB idle status, suppresses killed currentActivity, and preserves stuck', () => {
    const appData = makeTmp();
    const coordId = 'coord-99999999';
    const workerFiredTimer = 'work-fired-timer';
    const workerLeakedBg = 'work-leaked-bg';
    const workerKilled = 'work-killed';
    const workerStuck = 'work-stuck';

    const swarmDir = join(appData, 'brain', coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: coordId, created_at: '2026-12-29T08:00:00Z' }),
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Liveness Swarm',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator', last_read_seq: 0, killed: false },
          'fired-timer': { conversation_id: workerFiredTimer, role: 'worker', last_read_seq: 0, killed: false },
          'leaked-bg': { conversation_id: workerLeakedBg, role: 'worker', last_read_seq: 0, killed: false },
          'killed-bg': { conversation_id: workerKilled, role: 'worker', last_read_seq: 0, killed: true },
          'stuck-worker': { conversation_id: workerStuck, role: 'worker', last_read_seq: 0, killed: false },
        },
      }),
    );

    const writeTranscript = (cid: string, steps: unknown[]) => {
      const dir = join(appData, 'brain', cid, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`);
    };

    const oldTs = '2026-12-28T08:00:00Z';

    // Worker 1: swarm_wait + timer that fired
    writeTranscript(workerFiredTimer, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: oldTs,
        tool_calls: [
          { name: 'schedule', args: { DurationSeconds: '12', Prompt: '"check"' } },
          { name: 'swarm_wait', args: { mentions_only: 'true', since: '0' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: oldTs,
        content: `Tool is running as a background task with task id: ${workerFiredTimer}/task-35\nTask Description: Timer: 12s, Prompt: check`,
      },
      {
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: oldTs,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${oldTs} sender=${workerFiredTimer}/task-35 priority=MESSAGE_PRIORITY_HIGH content=check\n</SYSTEM_MESSAGE>`,
      },
    ]);

    // Worker 2: orphaned command bg task + clean swarm_wait
    writeTranscript(workerLeakedBg, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: oldTs,
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"sleep 999"' } },
          { name: 'swarm_wait', args: { mentions_only: 'true', since: '0' } },
        ],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: oldTs,
        content: `Tool is running as a background task with task id: ${workerLeakedBg}/task-99\nTask Description: sleep 999`,
      },
    ]);

    // Worker 3: killed with lingering bg task
    writeTranscript(workerKilled, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: oldTs,
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"blender --bg"' } }],
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: oldTs,
        content: `Tool is running as a background task with task id: ${workerKilled}/task-127\nTask Description: blender --bg`,
      },
    ]);

    // Worker 4: crashed mid-turn (turnEndedCleanly: false) >10m ago
    writeTranscript(workerStuck, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: oldTs,
        tool_calls: [{ name: 'read_file', args: { Path: '/a.ts' } }],
      },
    ]);

    const rowById = new Map([
      [workerLeakedBg, { status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: false }],
      [workerStuck, { status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: false }],
    ]);

    const reader = new SwarmReader(appData);
    const idx = new TranscriptIndexer(appData, 500_000);

    // Authoritative DB mode suppresses leaked-bg to waiting, clears killed currentActivity, preserves stuck
    const authRes = reader.readAll(idx, '', { rowById, isAuthoritativeDb: true });
    const authMembers = new Map(authRes.details.get(coordId)!.members.map((m) => [m.name, m]));

    expect(authMembers.get('fired-timer')!.state).toBe('waiting');
    expect(authMembers.get('fired-timer')!.currentActivity).toBeNull();
    expect(authMembers.get('leaked-bg')!.state).toBe('waiting');
    expect(authMembers.get('leaked-bg')!.currentActivity).toBeNull();
    expect(authMembers.get('killed-bg')!.state).toBe('killed');
    expect(authMembers.get('killed-bg')!.currentActivity).toBeNull();
    expect(authMembers.get('stuck-worker')!.state).toBe('stuck');
    expect(authRes.details.get(coordId)!.activeCount).toBe(0);
    expect(authRes.details.get(coordId)!.stuckCount).toBe(1);

    // Fallback (non-authoritative) DB mode does NOT suppress leaked-bg
    const fbRes = reader.readAll(idx, '', { rowById, isAuthoritativeDb: false });
    const fbMembers = new Map(fbRes.details.get(coordId)!.members.map((m) => [m.name, m]));
    expect(fbMembers.get('leaked-bg')!.state).toBe('working');
    expect(fbMembers.get('leaked-bg')!.currentActivity).toBe('task-99');
  });

  it('remaps host-prefixed Docker screenshot paths to brain-relative media URLs', () => {
    const mountRoot = makeTmp();
    const appData = join(mountRoot, 'data-gemini', 'antigravity-cli');
    const coordId = '11111111-aaaa-bbbb-cccc-111111111111';
    const workerId = '22222222-aaaa-bbbb-cccc-222222222222';
    const swarmDir = join(appData, 'brain', coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(join(appData, 'brain', workerId), { recursive: true });
    writeFileSync(join(appData, 'brain', workerId, 'docker-shot.png'), 'fake-png');
    writeFileSync(join(appData, 'brain', workerId, 'note.md'), '# not image');

    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: coordId, created_at: '2026-12-24T08:00:00Z' }),
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Mounted Swarm',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator', last_read_seq: 1, killed: false },
          worker: { conversation_id: workerId, role: 'worker', last_read_seq: 1, killed: false },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      JSON.stringify({
        seq: 1,
        agent: 'worker',
        text: `Screenshot: /home/agy/.gemini/antigravity-cli/brain/${workerId}/docker-shot.png | Remapped\nScreenshot: /home/agy/.gemini/antigravity-cli/brain/${workerId}/note.md | Blocked`,
        time: '2026-12-24T08:05:00Z',
      }) + '\n',
    );

    const reader = new SwarmReader(appData);
    const res = reader.readAll(new TranscriptIndexer(appData, 500_000), '/agy-dash');
    const detail = res.details.get(coordId)!;
    expect(detail.screenshots).toHaveLength(1);
    expect(detail.screenshots[0]!.url).toBe(`/agy-dash/api/media?path=${encodeURIComponent(`${workerId}/docker-shot.png`)}`);
    expect(detail.screenshots[0]!.url).not.toContain('data-gemini');
    expect(detail.screenshots[0]!.url).not.toContain('/home/agy');
  });
});
