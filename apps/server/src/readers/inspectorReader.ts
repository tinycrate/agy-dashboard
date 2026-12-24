import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import type {
  AgentMessageItem,
  BrainArtifact,
  StepItem,
  StepsResponse,
  TaskLogContentResponse,
  TaskLogSummary,
  ToolCallItem,
} from '@agy-dashboard/shared';
import { BLOCKED_SENSITIVE_NAMES } from '../config.js';

const CONV_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const TASK_NAME_RE = /^task-[A-Za-z0-9_-]+\.log$/;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.txt']);

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function sanitizeStep(raw: Record<string, unknown>): StepItem {
  const rawCalls = Array.isArray(raw.tool_calls) ? raw.tool_calls : [];
  const toolCalls: ToolCallItem[] = rawCalls.map((c) => {
    const obj = (c ?? {}) as { name?: unknown; args?: unknown };
    return {
      name: typeof obj.name === 'string' ? obj.name : 'unknown',
      args: obj.args && typeof obj.args === 'object' ? (obj.args as Record<string, unknown>) : {},
    };
  });

  const media = Array.isArray(raw.media) ? raw.media : [];
  const mediaPaths = media
    .map((m) => (typeof m === 'string' ? m : (m as { path?: string })?.path || ''))
    .filter(Boolean);

  return {
    stepIndex: typeof raw.step_index === 'number' ? raw.step_index : 0,
    source: typeof raw.source === 'string' ? raw.source : 'UNKNOWN',
    type: typeof raw.type === 'string' ? raw.type : 'UNKNOWN',
    status: typeof raw.status === 'string' ? raw.status : 'DONE',
    createdAt: typeof raw.created_at === 'string' ? raw.created_at : null,
    model: typeof raw.model === 'string' ? raw.model : null,
    inputTokens: typeof raw.input_tokens === 'number' ? raw.input_tokens : null,
    cacheReadTokens: typeof raw.cache_read_tokens === 'number' ? raw.cache_read_tokens : null,
    outputTokens: typeof raw.output_tokens === 'number' ? raw.output_tokens : null,
    content: typeof raw.content === 'string' ? raw.content : '',
    thinking: typeof raw.thinking === 'string' ? raw.thinking : null,
    toolCalls,
    error: typeof raw.error === 'string' ? raw.error : null,
    exitCode: typeof raw.exit_code === 'number' ? raw.exit_code : null,
    mediaCount: media.length,
    mediaPaths,
    truncatedFields: Array.isArray(raw.truncated_fields)
      ? raw.truncated_fields.filter((x): x is string => typeof x === 'string')
      : [],
  };
}

/**
 * Strictly ON-DEMAND reader. Nothing here is cached in the background poller,
 * keeping 24/7 idle RAM bounded even when transcripts and task logs grow large.
 */
export class InspectorReader {
  private appDataDir: string;

  constructor(appDataDir: string) {
    this.appDataDir = appDataDir;
  }

  private assertValidConvId(convId: string): boolean {
    return CONV_ID_RE.test(convId) && !convId.includes('..');
  }

  private brainRootReal(): string | null {
    try {
      const real = realpathSync(join(this.appDataDir, 'brain'));
      return real.endsWith(sep) ? real : real + sep;
    } catch {
      return null;
    }
  }

  resolveSafeBrainFile(targetPath: string): { realPath: string; contentType: string } | null {
    if (!targetPath || targetPath.includes('\0') || targetPath.includes('..')) return null;
    const baseName = targetPath.split(/[\\/]/).pop() ?? '';
    if (BLOCKED_SENSITIVE_NAMES.has(baseName)) return null;

    const root = this.brainRootReal();
    if (!root) return null;

    try {
      const candidate = resolve(targetPath);
      const real = realpathSync(candidate);
      if (!real.startsWith(root)) return null;
      const st = statSync(real);
      if (!st.isFile()) return null;
      const ext = extname(real).toLowerCase();
      return {
        realPath: real,
        contentType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
      };
    } catch {
      return null;
    }
  }

  getSteps(
    convId: string,
    opts: { offset?: number; limit?: number; type?: string; search?: string; stepIndex?: number; full?: boolean },
  ): StepsResponse | null {
    if (!this.assertValidConvId(convId)) return null;
    const useFull = Boolean(opts.full && typeof opts.stepIndex === 'number');
    const fileName = useFull ? 'transcript_full.jsonl' : 'transcript.jsonl';
    const path = join(this.appDataDir, 'brain', convId, '.system_generated', 'logs', fileName);
    if (!existsSync(path)) {
      return { conversationId: convId, totalSteps: 0, offset: 0, limit: 50, steps: [], isFull: useFull };
    }

    const rawText = readFileSync(path, 'utf-8');
    const lines = rawText.split('\n');
    const parsed: StepItem[] = [];
    const typeFilter = opts.type?.trim().toUpperCase() || '';
    const searchLower = opts.search?.trim().toLowerCase() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof opts.stepIndex === 'number') {
        if (obj.step_index === opts.stepIndex) {
          return {
            conversationId: convId,
            totalSteps: 1,
            offset: 0,
            limit: 1,
            steps: [sanitizeStep(obj)],
            isFull: useFull,
          };
        }
        continue;
      }
      if (typeFilter && String(obj.type ?? '').toUpperCase() !== typeFilter) continue;
      if (searchLower) {
        const hay = `${obj.content ?? ''} ${obj.thinking ?? ''} ${JSON.stringify(obj.tool_calls ?? '')}`.toLowerCase();
        if (!hay.includes(searchLower)) continue;
      }
      parsed.push(sanitizeStep(obj));
    }

    if (typeof opts.stepIndex === 'number') {
      return { conversationId: convId, totalSteps: 0, offset: 0, limit: 1, steps: [], isFull: useFull };
    }

    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const offset = Math.max(0, opts.offset ?? Math.max(0, parsed.length - limit));
    return {
      conversationId: convId,
      totalSteps: parsed.length,
      offset,
      limit,
      steps: parsed.slice(offset, offset + limit),
      isFull: false,
    };
  }

  listTasks(convId: string): TaskLogSummary[] | null {
    if (!this.assertValidConvId(convId)) return null;
    const dir = join(this.appDataDir, 'brain', convId, '.system_generated', 'tasks');
    if (!existsSync(dir)) return [];
    const out: TaskLogSummary[] = [];
    try {
      for (const name of readdirSync(dir)) {
        if (!TASK_NAME_RE.test(name)) continue;
        try {
          const st = statSync(join(dir, name));
          if (!st.isFile()) continue;
          out.push({ name, sizeBytes: st.size, mtime: st.mtime.toISOString() });
        } catch {
          // ignore
        }
      }
    } catch {
      return [];
    }
    return out.sort((a, b) => b.mtime.localeCompare(a.mtime));
  }

  readTaskLog(convId: string, name: string, tailBytes = 65_536): TaskLogContentResponse | null {
    if (!this.assertValidConvId(convId) || !TASK_NAME_RE.test(name)) return null;
    const fullPath = join(this.appDataDir, 'brain', convId, '.system_generated', 'tasks', name);
    const safe = this.resolveSafeBrainFile(fullPath);
    if (!safe) return null;

    let fd = -1;
    try {
      fd = openSync(safe.realPath, 'r');
      const st = fstatSync(fd);
      const maxBytes = Math.max(1024, Math.min(512_000, tailBytes));
      const start = Math.max(0, st.size - maxBytes);
      const length = st.size - start;
      const buf = Buffer.allocUnsafe(length);
      let readTotal = 0;
      while (readTotal < length) {
        const n = readSync(fd, buf, readTotal, length - readTotal, start + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      return {
        conversationId: convId,
        name,
        sizeBytes: st.size,
        truncated: start > 0,
        offsetBytes: start,
        content: buf.subarray(0, readTotal).toString('utf-8'),
      };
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

  listMessages(convId: string): AgentMessageItem[] | null {
    if (!this.assertValidConvId(convId)) return null;
    const msgDir = join(this.appDataDir, 'brain', convId, '.system_generated', 'messages');
    if (!existsSync(msgDir)) return [];

    let readMap: Record<string, boolean> = {};
    const readJsonPath = join(msgDir, 'read.json');
    if (existsSync(readJsonPath)) {
      try {
        readMap = JSON.parse(readFileSync(readJsonPath, 'utf-8')) as Record<string, boolean>;
      } catch {
        readMap = {};
      }
    }

    const undeliveredSet = new Set<string>();
    const undeliveredDir = join(msgDir, 'undelivered');
    if (existsSync(undeliveredDir)) {
      try {
        for (const f of readdirSync(undeliveredDir)) {
          undeliveredSet.add(f.replace(/\.json$/, ''));
        }
      } catch {
        // ignore
      }
    }

    const items: AgentMessageItem[] = [];
    try {
      for (const f of readdirSync(msgDir)) {
        if (!f.endsWith('.json') || f === 'read.json') continue;
        try {
          const raw = JSON.parse(readFileSync(join(msgDir, f), 'utf-8')) as {
            id?: string;
            sender?: string;
            recipient?: string;
            priority?: string;
            timestamp?: string;
            content?: string;
            renderDetails?: { messageTitle?: string };
          };
          const id = raw.id || f.slice(0, -5);
          items.push({
            id,
            sender: raw.sender || 'unknown',
            recipient: raw.recipient || convId,
            priority: raw.priority || 'MESSAGE_PRIORITY_NORMAL',
            timestamp: raw.timestamp || '',
            title: raw.renderDetails?.messageTitle ?? null,
            content: raw.content || '',
            read: Boolean(readMap[id]),
            undelivered: undeliveredSet.has(id),
          });
        } catch {
          // ignore
        }
      }
    } catch {
      return [];
    }

    return items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  listArtifacts(convId: string, basePathPrefix = ''): BrainArtifact[] | null {
    if (!this.assertValidConvId(convId)) return null;
    const convBrain = join(this.appDataDir, 'brain', convId);
    if (!existsSync(convBrain)) return [];

    const artifacts: BrainArtifact[] = [];
    const walk = (dir: string, relPrefix: string, depth: number) => {
      if (depth > 3 || artifacts.length >= 250) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.') && e.name !== '.system_generated') continue;
        if (e.name === 'scratch' || e.name === 'node_modules') continue;
        const abs = join(dir, e.name);
        const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;

        if (e.isDirectory()) {
          if (e.name === '.system_generated') {
            const mediaDir = join(abs, 'logs', 'media');
            if (existsSync(mediaDir)) walk(mediaDir, '.system_generated/logs/media', depth + 1);
            continue;
          }
          walk(abs, rel, depth + 1);
          continue;
        }
        if (!e.isFile()) continue;
        const ext = extname(e.name).toLowerCase();
        const kind: BrainArtifact['kind'] = MARKDOWN_EXTS.has(ext)
          ? 'markdown'
          : IMAGE_EXTS.has(ext)
            ? 'image'
            : 'other';
        if (kind === 'other') continue;
        try {
          const st = statSync(abs);
          artifacts.push({
            relPath: rel,
            name: e.name,
            kind,
            sizeBytes: st.size,
            mtime: st.mtime.toISOString(),
            url:
              kind === 'image'
                ? `${basePathPrefix}/api/media?path=${encodeURIComponent(abs)}`
                : `${basePathPrefix}/api/conversations/${encodeURIComponent(convId)}/artifacts/content?path=${encodeURIComponent(rel)}`,
          });
        } catch {
          // ignore
        }
      }
    };

    walk(convBrain, '', 0);
    return artifacts.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'markdown' ? -1 : 1;
      return b.mtime.localeCompare(a.mtime);
    });
  }

  readArtifactContent(convId: string, relPath: string): { content: string; contentType: string } | null {
    if (!this.assertValidConvId(convId) || !relPath || relPath.includes('..') || relPath.startsWith('/')) {
      return null;
    }
    const target = join(this.appDataDir, 'brain', convId, relPath);
    const safe = this.resolveSafeBrainFile(target);
    if (!safe) return null;
    const ext = extname(safe.realPath).toLowerCase();
    if (!MARKDOWN_EXTS.has(ext)) return null;
    const raw = readFileSync(safe.realPath, 'utf-8');
    return {
      content: raw.slice(0, 512_000),
      contentType: safe.contentType,
    };
  }
}
