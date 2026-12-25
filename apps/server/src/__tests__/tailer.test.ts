import { mkdtempSync, appendFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { IncrementalFileTailer } from '../readers/tailer.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-tailer-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('IncrementalFileTailer', () => {
  it('reads initial lines, handles incremental appends, and skips unchanged files', () => {
    const dir = makeTmp();
    const file = join(dir, 'log.jsonl');
    writeFileSync(file, '{"a":1}\n{"a":2}\n');

    const t = new IncrementalFileTailer();
    const r1 = t.readDelta(file);
    expect(r1.mode).toBe('reset');
    expect(r1.lines).toEqual(['{"a":1}', '{"a":2}']);

    const r2 = t.readDelta(file);
    expect(r2.mode).toBe('unchanged');
    expect(r2.lines).toEqual([]);

    appendFileSync(file, '{"a":3}\n');
    const r3 = t.readDelta(file);
    expect(r3.mode).toBe('append');
    expect(r3.lines).toEqual(['{"a":3}']);
  });

  it('holds torn trailing line until completed by newline', () => {
    const dir = makeTmp();
    const file = join(dir, 'torn.jsonl');
    writeFileSync(file, '{"seq":1}\n{"seq":2');

    const t = new IncrementalFileTailer();
    const r1 = t.readDelta(file);
    expect(r1.lines).toEqual(['{"seq":1}']);

    appendFileSync(file, '}\n');
    const r2 = t.readDelta(file);
    expect(r2.mode).toBe('append');
    expect(r2.lines).toEqual(['{"seq":2}']);
  });

  it('resets cleanly on truncation and inode replacement', () => {
    const dir = makeTmp();
    const file = join(dir, 'rot.log');
    writeFileSync(file, 'line-one-padded-content\nline-two-padded-content\n');

    const t = new IncrementalFileTailer();
    expect(t.readDelta(file).lines).toHaveLength(2);

    // Truncate
    writeFileSync(file, 'short\n');
    const rTrunc = t.readDelta(file);
    expect(rTrunc.mode).toBe('reset');
    expect(rTrunc.lines).toEqual(['short']);

    // Replace inode via rename
    const other = join(dir, 'new.log');
    writeFileSync(other, 'rotated-a\nrotated-b\n');
    renameSync(other, file);
    const rRot = t.readDelta(file);
    expect(rRot.mode).toBe('reset');
    expect(rRot.lines).toEqual(['rotated-a', 'rotated-b']);
  });

  it('does not double-emit a complete trailing line when newline and next line are appended', () => {
    const dir = makeTmp();
    const file = join(dir, 'trailing-complete.jsonl');
    writeFileSync(file, '{"seq":1}');

    const t = new IncrementalFileTailer();
    const r1 = t.readDelta(file, { includeTrailing: true });
    expect(r1.mode).toBe('reset');
    expect(r1.lines).toEqual(['{"seq":1}']);

    appendFileSync(file, '\n{"seq":2}\n');
    const r2 = t.readDelta(file, { includeTrailing: true });
    expect(r2.mode).toBe('append');
    expect(r2.lines).toEqual(['{"seq":2}']);
  });

  it('emits a partial line once completed before newline even when includeTrailing is enabled', () => {
    const dir = makeTmp();
    const file = join(dir, 'trailing-partial.jsonl');
    writeFileSync(file, '{"seq":1');

    const t = new IncrementalFileTailer();
    const r1 = t.readDelta(file, { includeTrailing: false });
    expect(r1.mode).toBe('reset');
    expect(r1.lines).toEqual([]);

    appendFileSync(file, '}\n{"seq":2}\n');
    const r2 = t.readDelta(file, { includeTrailing: false });
    expect(r2.mode).toBe('append');
    expect(r2.lines).toEqual(['{"seq":1}', '{"seq":2}']);
  });
});
