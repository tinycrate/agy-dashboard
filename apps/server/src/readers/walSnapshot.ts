import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeUtcIso } from '@agy-dashboard/shared';
import { CONV_UUID_RE } from '../config.js';

export interface RawConversationRow {
  conversation_id: string;
  title: string;
  preview: string;
  step_count: number;
  last_modified_time: string;
  workspace_uris: string[];
  status: string;
  source: string;
  project_id: string;
  agent_name: string;
  parent_conversation_id: string;
  nesting_depth: number;
  killed: boolean;
  not_fully_idle: boolean;
  last_user_input_time: string | null;
}

export interface FtsSearchHit {
  conversationId: string;
  title: string;
  workspace: string;
  project: string;
  snippet: string;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function normalizeIsoTimestamp(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return new Date(0).toISOString();
  return normalizeUtcIso(raw) ?? raw.trim();
}

/**
 * Zero-interference WAL SQLite reader.
 * Copies conversation_summaries.db (+ -wal, -shm) into SNAP_TMP_DIR whenever
 * mtime/size changes, then opens ONLY the copy with Node 22's built-in
 * node:sqlite DatabaseSync. agy's live database is never opened or locked.
 */
export class WalSnapshotReader {
  private appDataDir: string;
  private snapTmpDir: string;
  private snapDbPath: string;
  private lastSig = '';
  private db: DatabaseSync | null = null;
  public mode: 'wal-snapshot' | 'fallback' = 'fallback';

  constructor(appDataDir: string, snapTmpDir: string) {
    this.appDataDir = appDataDir;
    this.snapTmpDir = snapTmpDir;
    this.snapDbPath = join(snapTmpDir, 'conversation_summaries.snap.db');
  }

  private srcDbPath(): string {
    return join(this.appDataDir, 'conversation_summaries.db');
  }

  private fileSig(path: string): string {
    try {
      const s = statSync(path);
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return 'missing';
    }
  }

  private refreshSnapshot(): boolean {
    const src = this.srcDbPath();
    if (!existsSync(src)) {
      this.closeDb();
      this.mode = 'fallback';
      return false;
    }

    const sig = [
      this.fileSig(src),
      this.fileSig(`${src}-wal`),
      this.fileSig(`${src}-shm`),
    ].join('|');

    if (sig === this.lastSig && this.db) {
      return true;
    }

    try {
      mkdirSync(this.snapTmpDir, { recursive: true });
      this.closeDb();

      for (const ext of ['', '-wal', '-shm']) {
        const dst = `${this.snapDbPath}${ext}`;
        const srcFile = `${src}${ext}`;
        if (existsSync(srcFile)) {
          copyFileSync(srcFile, dst);
        } else if (existsSync(dst)) {
          rmSync(dst, { force: true });
        }
      }

      this.db = new DatabaseSync(this.snapDbPath, { readOnly: true });
      this.lastSig = sig;
      this.mode = 'wal-snapshot';
      return true;
    } catch {
      // Fallback: try reading without WAL/SHM in case of a mid-checkpoint race
      try {
        this.closeDb();
        for (const ext of ['-wal', '-shm']) {
          const dst = `${this.snapDbPath}${ext}`;
          if (existsSync(dst)) rmSync(dst, { force: true });
        }
        copyFileSync(src, this.snapDbPath);
        this.db = new DatabaseSync(this.snapDbPath, { readOnly: true });
        // Force retry with a clean WAL/SHM snapshot on the next poll
        this.lastSig = '';
        this.mode = 'wal-snapshot';
        return true;
      } catch {
        this.closeDb();
        this.mode = 'fallback';
        return false;
      }
    }
  }

  listSummaries(): RawConversationRow[] {
    if (this.refreshSnapshot() && this.db) {
      try {
        const cols = new Set<string>(
          (this.db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>).map(
            (r) => r.name,
          ),
        );
        const sel = (name: string, fallback: string) => (cols.has(name) ? name : `${fallback} AS ${name}`);
        const sql = `
          SELECT
            ${sel('conversation_id', "''")},
            ${sel('title', "''")},
            ${sel('preview', "''")},
            ${sel('step_count', '0')},
            ${sel('last_modified_time', "''")},
            ${sel('workspace_uris', "'[]'")},
            ${sel('status', "'CASCADE_RUN_STATUS_IDLE'")},
            ${sel('source', "''")},
            ${sel('project_id', "''")},
            ${sel('agent_name', "''")},
            ${sel('parent_conversation_id', "''")},
            ${sel('nesting_depth', '0')},
            ${sel('killed', '0')},
            ${sel('not_fully_idle', '0')},
            ${sel('last_user_input_time', 'NULL')}
          FROM conversation_summaries
          ORDER BY last_modified_time DESC
        `;
        const rows = this.db.prepare(sql).all() as Array<Record<string, unknown>>;
        return rows
          .filter((r) => typeof r.conversation_id === 'string' && r.conversation_id.length > 0)
          .map((r) => ({
            conversation_id: String(r.conversation_id),
            title: String(r.title ?? ''),
            preview: String(r.preview ?? ''),
            step_count: Number(r.step_count ?? 0) || 0,
            last_modified_time: normalizeIsoTimestamp(r.last_modified_time),
            workspace_uris: parseJsonStringArray(r.workspace_uris),
            status: String(r.status ?? 'CASCADE_RUN_STATUS_IDLE'),
            source: String(r.source ?? ''),
            project_id: String(r.project_id ?? ''),
            agent_name: String(r.agent_name ?? ''),
            parent_conversation_id: String(r.parent_conversation_id ?? ''),
            nesting_depth: Number(r.nesting_depth ?? 0) || 0,
            killed: Boolean(Number(r.killed ?? 0)),
            not_fully_idle: Boolean(Number(r.not_fully_idle ?? 0)),
            last_user_input_time: r.last_user_input_time ? normalizeIsoTimestamp(r.last_user_input_time) : null,
          }));
      } catch {
        this.mode = 'fallback';
      }
    }

    return this.listFallback();
  }

  private listFallback(): RawConversationRow[] {
    const map = new Map<string, RawConversationRow>();

    // Fallback 1: cache/conversation_metadata.json
    const metaPath = join(this.appDataDir, 'cache', 'conversation_metadata.json');
    if (existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf-8')) as {
          conversations?: Record<
            string,
            {
              last_modified_time?: string;
              summary?: {
                ID?: string;
                Title?: string;
                Preview?: string;
                NumSteps?: number;
                UpdatedAt?: string;
                WorkspaceURIs?: string[];
                ProjectID?: string;
                AgentName?: string;
              };
            }
          >;
        };
        for (const [id, entry] of Object.entries(parsed.conversations ?? {})) {
          const s = entry.summary;
          map.set(id, {
            conversation_id: s?.ID || id,
            title: s?.Title || '',
            preview: s?.Preview || '',
            step_count: Number(s?.NumSteps ?? 0) || 0,
            last_modified_time: normalizeIsoTimestamp(s?.UpdatedAt || entry.last_modified_time || ''),
            workspace_uris: Array.isArray(s?.WorkspaceURIs) ? s.WorkspaceURIs : [],
            status: 'CASCADE_RUN_STATUS_IDLE',
            source: '',
            project_id: s?.ProjectID || '',
            agent_name: s?.AgentName || '',
            parent_conversation_id: '',
            nesting_depth: 0,
            killed: false,
            not_fully_idle: false,
            last_user_input_time: null,
          });
        }
      } catch {
        // ignore
      }
    }

    // Fallback 2: brain/ directory listing (UUID directories only — skips tempmediaStorage etc.)
    const brainDir = join(this.appDataDir, 'brain');
    if (existsSync(brainDir)) {
      try {
        for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !CONV_UUID_RE.test(entry.name)) continue;
          if (!map.has(entry.name)) {
            let mtime = new Date(0).toISOString();
            try {
              mtime = statSync(join(brainDir, entry.name)).mtime.toISOString();
            } catch {
              // ignore
            }
            map.set(entry.name, {
              conversation_id: entry.name,
              title: '',
              preview: '',
              step_count: 0,
              last_modified_time: mtime,
              workspace_uris: [],
              status: 'CASCADE_RUN_STATUS_IDLE',
              source: '',
              project_id: '',
              agent_name: '',
              parent_conversation_id: '',
              nesting_depth: 0,
              killed: false,
              not_fully_idle: false,
              last_user_input_time: null,
            });
          }
        }
      } catch {
        // ignore
      }
    }

    return [...map.values()].sort((a, b) => b.last_modified_time.localeCompare(a.last_modified_time));
  }

  searchFts(query: string, limit = 25): FtsSearchHit[] {
    const clean = query.trim();
    if (!clean || !this.refreshSnapshot() || !this.db) return [];

    // Quote each token safely for FTS5 prefix search
    const tokens = clean
      .split(/\s+/)
      .map((t) => t.replace(/["'()*^:]/g, '').trim())
      .filter(Boolean);
    if (tokens.length === 0) return [];
    const ftsQuery = tokens.map((t) => `"${t}"*`).join(' ');

    try {
      const sql = `
        SELECT
          conversation_id,
          title,
          workspace,
          project,
          snippet(conversations_fts, -1, '', '', '…', 24) AS snippet
        FROM conversations_fts
        WHERE conversations_fts MATCH ?
        LIMIT ?
      `;
      const rows = this.db.prepare(sql).all(ftsQuery, limit) as Array<{
        conversation_id?: string;
        title?: string;
        workspace?: string;
        project?: string;
        snippet?: string;
      }>;
      const seen = new Set<string>();
      const out: FtsSearchHit[] = [];
      for (const r of rows) {
        const cid = String(r.conversation_id ?? '');
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        out.push({
          conversationId: cid,
          title: String(r.title ?? ''),
          workspace: String(r.workspace ?? ''),
          project: String(r.project ?? ''),
          snippet: String(r.snippet ?? '').replace(/\s+/g, ' ').trim(),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  closeDb(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }
}
