import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';

const ANCHOR_BYTES = 64;

interface FileCursor {
  ino: number;
  size: number;
  mtimeMs: number;
  readOffset: number;
  headAnchor: Buffer;
  tailAnchor: Buffer;
  remainder: Buffer;
  emittedTrailingLine: string | null;
}

export interface TailDeltaResult {
  mode: 'missing' | 'unchanged' | 'append' | 'reset';
  lines: string[];
  size: number;
  ino: number;
  mtimeMs: number;
}

function readExact(fd: number, length: number, position: number): Buffer | null {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) return null;
    total += n;
  }
  return buf;
}

function splitCompleteLines(buf: Buffer): { lines: string[]; remainder: Buffer; completeBytes: number } {
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) {
    return { lines: [], remainder: Buffer.from(buf), completeBytes: 0 };
  }
  const completeBytes = lastNl + 1;
  const lines: string[] = [];
  for (let pos = 0; pos < completeBytes; ) {
    const nl = buf.indexOf(0x0a, pos);
    const end = nl < 0 ? completeBytes : nl;
    if (end > pos) {
      const line = buf.toString('utf-8', pos, end).trim();
      if (line) lines.push(line);
    }
    pos = end + 1;
  }
  return {
    lines,
    remainder: Buffer.from(buf.subarray(completeBytes)),
    completeBytes,
  };
}

function nextTailAnchor(prevAnchor: Buffer, completeSlice: Buffer): Buffer {
  if (completeSlice.length >= ANCHOR_BYTES) {
    return Buffer.from(completeSlice.subarray(completeSlice.length - ANCHOR_BYTES));
  }
  const combined = Buffer.concat([prevAnchor, completeSlice]);
  return Buffer.from(combined.subarray(Math.max(0, combined.length - ANCHOR_BYTES)));
}

function nextHeadAnchor(prevHead: Buffer, completeSlice: Buffer): Buffer {
  if (prevHead.length >= ANCHOR_BYTES || completeSlice.length === 0) return prevHead;
  const combined = Buffer.concat([prevHead, completeSlice]);
  return Buffer.from(combined.subarray(0, Math.min(ANCHOR_BYTES, combined.length)));
}

/**
 * O(delta) append-only file tailer modeled on Antigravity's swarm_board
 * board_cache.mjs. Verifies inode, head anchor, tail anchor, and any prior
 * un-newlined remainder so rotations, truncations, or in-place rewrites
 * transparently fall back to a full/tail reset.
 */
export class IncrementalFileTailer {
  private cursors = new Map<string, FileCursor>();
  private maxEntries: number;

  constructor(maxEntries = 1024) {
    this.maxEntries = maxEntries;
  }

  private setCursor(key: string, cursor: FileCursor): void {
    this.cursors.delete(key);
    this.cursors.set(key, cursor);
    if (this.cursors.size > this.maxEntries) {
      const oldest = this.cursors.keys().next().value;
      if (oldest !== undefined) this.cursors.delete(oldest);
    }
  }

  delete(filePath: string): void {
    this.cursors.delete(filePath);
  }

  clear(): void {
    this.cursors.clear();
  }

  readDelta(
    filePath: string,
    opts?: { coldStartMaxBytes?: number; includeTrailing?: boolean },
  ): TailDeltaResult {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      this.cursors.delete(filePath);
      return { mode: 'missing', lines: [], size: -1, ino: 0, mtimeMs: 0 };
    }

    const prev = this.cursors.get(filePath);
    if (prev && prev.ino === st.ino && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
      this.setCursor(filePath, prev);
      return { mode: 'unchanged', lines: [], size: st.size, ino: st.ino, mtimeMs: st.mtimeMs };
    }

    if (prev && prev.ino === st.ino && st.size >= prev.size && prev.readOffset <= st.size) {
      const appended = this.tryReadAppend(filePath, prev);
      if (appended) {
        this.setCursor(filePath, appended.cursor);
        return {
          mode: 'append',
          lines: appended.lines,
          size: appended.cursor.size,
          ino: appended.cursor.ino,
          mtimeMs: appended.cursor.mtimeMs,
        };
      }
    }

    return this.readFresh(filePath, opts?.coldStartMaxBytes, opts?.includeTrailing);
  }

  private tryReadAppend(
    filePath: string,
    prev: FileCursor,
  ): { cursor: FileCursor; lines: string[] } | null {
    let fd = -1;
    try {
      fd = openSync(filePath, 'r');
      const fs = fstatSync(fd);
      if (fs.ino !== prev.ino || fs.size < prev.size || prev.readOffset > fs.size) return null;

      if (prev.headAnchor.length > 0) {
        const head = readExact(fd, prev.headAnchor.length, 0);
        if (!head || !head.equals(prev.headAnchor)) return null;
      }
      if (prev.tailAnchor.length > 0) {
        const tail = readExact(fd, prev.tailAnchor.length, prev.readOffset - prev.tailAnchor.length);
        if (!tail || !tail.equals(prev.tailAnchor)) return null;
      }

      const slice = readExact(fd, fs.size - prev.readOffset, prev.readOffset);
      if (!slice) return null;

      if (
        prev.remainder.length > 0 &&
        (slice.length < prev.remainder.length ||
          !slice.subarray(0, prev.remainder.length).equals(prev.remainder))
      ) {
        return null;
      }

      const { lines, remainder, completeBytes } = splitCompleteLines(slice);
      if (prev.emittedTrailingLine !== null && lines.length > 0 && lines[0] === prev.emittedTrailingLine) {
        lines.shift();
      }
      const completeSlice = slice.subarray(0, completeBytes);
      const cursor: FileCursor = {
        ino: fs.ino,
        size: fs.size,
        mtimeMs: fs.mtimeMs,
        readOffset: prev.readOffset + completeBytes,
        headAnchor: nextHeadAnchor(prev.headAnchor, completeSlice),
        tailAnchor: completeBytes > 0 ? nextTailAnchor(prev.tailAnchor, completeSlice) : prev.tailAnchor,
        remainder,
        emittedTrailingLine: completeBytes > 0 ? null : prev.emittedTrailingLine,
      };
      return { cursor, lines };
    } catch {
      return null;
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  private readFresh(
    filePath: string,
    coldStartMaxBytes?: number,
    includeTrailing?: boolean,
  ): TailDeltaResult {
    let fd = -1;
    try {
      fd = openSync(filePath, 'r');
      const fs = fstatSync(fd);
      let startPos = 0;
      let dropFirstPartial = false;
      if (coldStartMaxBytes && fs.size > coldStartMaxBytes) {
        startPos = fs.size - coldStartMaxBytes;
        dropFirstPartial = true;
      }
      const raw = readExact(fd, fs.size - startPos, startPos);
      if (!raw) {
        return { mode: 'missing', lines: [], size: -1, ino: 0, mtimeMs: 0 };
      }

      let usable = raw;
      let droppedBytes = 0;
      if (dropFirstPartial) {
        const firstNl = raw.indexOf(0x0a);
        if (firstNl >= 0) {
          droppedBytes = firstNl + 1;
          usable = raw.subarray(droppedBytes);
        }
      }

      const { lines, remainder, completeBytes } = splitCompleteLines(usable);
      const completeSlice = usable.subarray(0, completeBytes);
      const headRaw = readExact(fd, Math.min(ANCHOR_BYTES, fs.size), 0) ?? Buffer.alloc(0);
      const finalLines = [...lines];
      let emittedTrailingLine: string | null = null;
      if (includeTrailing && remainder.length > 0) {
        const tailStr = remainder.toString('utf-8').trim();
        if (tailStr) {
          finalLines.push(tailStr);
          emittedTrailingLine = tailStr;
        }
      }

      const cursor: FileCursor = {
        ino: fs.ino,
        size: fs.size,
        mtimeMs: fs.mtimeMs,
        readOffset: startPos + droppedBytes + completeBytes,
        headAnchor: headRaw,
        tailAnchor: completeBytes > 0 ? nextTailAnchor(Buffer.alloc(0), completeSlice) : Buffer.alloc(0),
        remainder,
        emittedTrailingLine,
      };
      this.setCursor(filePath, cursor);

      return { mode: 'reset', lines: finalLines, size: fs.size, ino: fs.ino, mtimeMs: fs.mtimeMs };
    } catch {
      this.cursors.delete(filePath);
      return { mode: 'missing', lines: [], size: -1, ino: 0, mtimeMs: 0 };
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }
}
