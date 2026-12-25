import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { WalSnapshotReader } from '../readers/walSnapshot.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-wal-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) {
    const d = temps.pop()!;
    try {
      chmodSync(d, 0o755);
    } catch {
      // ignore
    }
    rmSync(d, { recursive: true, force: true });
  }
});

describe('WalSnapshotReader', () => {
  it('reads WAL-mode SQLite DB + FTS5 via snapshot copy without touching source dir', () => {
    const srcDir = makeTmp();
    const snapDir = makeTmp();
    const dbPath = join(srcDir, 'conversation_summaries.db');

    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT
      );
      CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id UNINDEXED, title, workspace, project, user_body, agent_body
      );
      INSERT INTO conversation_summaries VALUES (
        'conv-11111111', 'Frenda Test', 'Testing WAL snapshot', 42,
        '2026-12-24T10:00:00Z', '["file:///workspace/demo"]', 'CASCADE_RUN_STATUS_RUNNING'
      );
      INSERT INTO conversations_fts VALUES (
        'conv-11111111', 'Frenda Test', 'demo', 'Demo', 'Build dashboard', 'Read-only WAL verified'
      );
    `);
    db.close();

    const reader = new WalSnapshotReader(srcDir, snapDir);
    const rows = reader.listSummaries();
    expect(reader.mode).toBe('wal-snapshot');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.conversation_id).toBe('conv-11111111');
    expect(rows[0]!.workspace_uris).toEqual(['file:///workspace/demo']);

    const hits = reader.searchFts('WAL');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.conversationId).toBe('conv-11111111');
    reader.closeDb();
  });

  it('falls back gracefully when conversation_summaries.db is missing', () => {
    const srcDir = makeTmp();
    const snapDir = makeTmp();
    const reader = new WalSnapshotReader(srcDir, snapDir);
    const rows = reader.listSummaries();
    expect(reader.mode).toBe('fallback');
    expect(rows).toEqual([]);
  });

  it('normalizes space-separated timestamps as UTC ISO strings', () => {
    const srcDir = makeTmp();
    const snapDir = makeTmp();
    const dbPath = join(srcDir, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        last_modified_time TEXT
      );
      INSERT INTO conversation_summaries VALUES ('11111111-2222-3333-4444-555555555555', '2026-12-24 10:00:00');
    `);
    db.close();

    const reader = new WalSnapshotReader(srcDir, snapDir);
    const rows = reader.listSummaries();
    expect(rows[0]!.last_modified_time).toBe('2026-12-24T10:00:00.000Z');
    reader.closeDb();
  });
});
