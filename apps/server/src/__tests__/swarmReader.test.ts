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
    // Bug #10: space-separated UTC timestamps normalized to ISO UTC
    expect(detail.lastMessageAt).toBe('2026-12-24T08:05:00.000Z');
    expect(detail.screenshots[0]!.time).toBe('2026-12-24T08:05:00.000Z');
  });
});
