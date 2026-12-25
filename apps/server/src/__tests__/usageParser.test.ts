import { parseAgyUsageOutput } from '@agy-dashboard/shared';
import { describe, expect, it } from 'vitest';

describe('parseAgyUsageOutput', () => {
  it('parses the full agy usage --json command.data.groups wrapper into all 4 buckets', () => {
    const sample = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      response:
        'Gemini Models\tWeekly Limit Remaining\t31%\t2026-12-29T16:49:13Z\nGemini Models\tFive Hour Limit Remaining\t93%\t2026-12-24T20:33:21Z\n',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  description: 'You have used some of your weekly limit, it will fully refresh in 5 days.',
                  window: 'weekly',
                  remaining_fraction: 0.3135508596897125,
                  reset_time: '2026-12-29T16:49:13Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  description: 'You have used some of your 5-hour limit, it will fully refresh in 4 hours, 28 minutes.',
                  window: '5h',
                  remaining_fraction: 0.9341729879379272,
                  reset_time: '2026-12-24T20:33:21Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 1,
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    });

    const buckets = parseAgyUsageOutput(sample);
    expect(buckets).toHaveLength(4);
    expect(buckets.map((b) => b.id)).toEqual(['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly']);
    expect(buckets[0]!.remainingPct).toBeCloseTo(93.4, 1);
    expect(buckets[0]!.resetAt).toBe('2026-12-24T20:33:21.000Z');
    expect(buckets[1]!.remainingPct).toBeCloseTo(31.4, 1);
    expect(buckets[1]!.windowHours).toBe(168);
    expect(buckets[1]!.resetAt).toBe('2026-12-29T16:49:13.000Z');
    expect(buckets[2]!.pool).toBe('3p');
    expect(buckets[2]!.remainingPct).toBe(100);
    expect(buckets[2]!.resetAt).toBeNull();
  });

  it('parses tab-separated plain text output from agy usage', () => {
    const tsv = [
      'Gemini Models\tWeekly Limit Remaining\t31%\t2026-12-29T16:49:13Z',
      'Gemini Models\tFive Hour Limit Remaining\t93%\t2026-12-24T20:33:21Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
      'Claude and GPT models\tFive Hour Limit Remaining\t88%\t2026-12-24T21:00:00Z',
    ].join('\n');

    const buckets = parseAgyUsageOutput(tsv);
    expect(buckets).toHaveLength(4);
    expect(buckets[0]).toMatchObject({ pool: 'gemini', windowHours: 5, remainingPct: 93, resetAt: '2026-12-24T20:33:21.000Z' });
    expect(buckets[1]).toMatchObject({ pool: 'gemini', windowHours: 168, remainingPct: 31, resetAt: '2026-12-29T16:49:13.000Z' });
    expect(buckets[2]).toMatchObject({ pool: '3p', windowHours: 5, remainingPct: 88, resetAt: '2026-12-24T21:00:00.000Z' });
    expect(buckets[3]).toMatchObject({ pool: '3p', windowHours: 168, remainingPct: 100, resetAt: null });
  });

  it('parses multi-line UI/TUI copy-paste with headings and relative reset phrases', () => {
    const now = Date.parse('2026-12-24T16:00:00Z');
    const pasted = [
      'Gemini Models',
      'Five Hour Limit Remaining: 90% (resets in 4 hours, 30 minutes)',
      'Weekly Limit Remaining: 40% (refreshes in 5 days)',
      'Claude and GPT models',
      '5-hour limit remaining 75% in 2h 15m',
    ].join('\n');

    const buckets = parseAgyUsageOutput(pasted, now);
    expect(buckets).toHaveLength(3);
    expect(buckets[0]!.remainingPct).toBe(90);
    expect(buckets[0]!.resetAt).toBe('2026-12-24T20:30:00.000Z');
    expect(buckets[1]!.remainingPct).toBe(40);
    expect(buckets[1]!.resetAt).toBe('2026-12-29T16:00:00.000Z');
    expect(buckets[2]!.pool).toBe('3p');
    expect(buckets[2]!.resetAt).toBe('2026-12-24T18:15:00.000Z');
  });

  it('treats remaining_pct=1 as 1% (not 100%) and scales remainingFraction by 100', () => {
    const sample = JSON.stringify({
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', window: '5h', remaining_pct: 1 },
            { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5 },
          ],
        },
      ],
    });
    const buckets = parseAgyUsageOutput(sample);
    expect(buckets.find((b) => b.id === 'gemini-5h')?.remainingPct).toBe(1);
    expect(buckets.find((b) => b.id === 'gemini-weekly')?.remainingPct).toBe(50);
  });
});
