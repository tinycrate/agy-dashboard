import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

interface FileCacheEntry<T> {
  mtimeMs: number;
  size: number;
  value: T;
}

const annotationsCache = new Map<string, FileCacheEntry<AnnotationMeta>>();
const subagentMetasCache = new Map<string, FileCacheEntry<SubagentMeta | null>>();
const projectsCache = new Map<string, FileCacheEntry<{ id: string; name: string; folderUris: string[] } | null>>();

export function clearSubagentReaderCaches(): void {
  annotationsCache.clear();
  subagentMetasCache.clear();
  projectsCache.clear();
}

function pruneCacheByPrefix<T>(cache: Map<string, FileCacheEntry<T>>, prefix: string, seen: Set<string>): void {
  for (const key of cache.keys()) {
    if (key.startsWith(prefix) && !seen.has(key)) {
      cache.delete(key);
    }
  }
}

export interface SubagentMeta {
  conversationId: string;
  parentConversationId: string;
  typeName: string;
  role: string;
  state: string;
  spawnStepIndex: number | null;
  workspaceUris: string[];
}

export interface AnnotationMeta {
  title: string | null;
  lastUserViewTime: string | null;
  markedAsUnread: boolean;
  planExecute: boolean;
  sideQuestionCascadeIds: string[];
}

export function parseAnnotationPbtxt(text: string): AnnotationMeta {
  const titleMatch = /title:\s*"((?:\\.|[^"\\])*)"/.exec(text);
  const viewMatch = /last_user_view_time:\s*\{\s*seconds:\s*(\d+)/.exec(text);
  const unreadMatch = /marked_as_unread:\s*(true|false)/.exec(text);
  const planMatch = /plan_execute:\s*(true|false)/.exec(text);
  const sideIds: string[] = [];
  const sideRe = /side_question_cascade_ids:\s*"([0-9a-f-]{8,})"/gi;
  let m: RegExpExecArray | null;
  while ((m = sideRe.exec(text)) !== null) {
    if (m[1]) sideIds.push(m[1]);
  }

  let title: string | null = null;
  if (titleMatch?.[1] !== undefined) {
    try {
      title = JSON.parse(`"${titleMatch[1]}"`) as string;
    } catch {
      title = titleMatch[1];
    }
  }

  let lastUserViewTime: string | null = null;
  if (viewMatch?.[1]) {
    const secs = Number.parseInt(viewMatch[1], 10);
    if (Number.isFinite(secs) && secs > 0) {
      lastUserViewTime = new Date(secs * 1000).toISOString();
    }
  }

  return {
    title,
    lastUserViewTime,
    markedAsUnread: unreadMatch?.[1] === 'true',
    planExecute: planMatch?.[1] === 'true',
    sideQuestionCascadeIds: [...new Set(sideIds)],
  };
}

export function readAllAnnotations(appDataDir: string): Map<string, AnnotationMeta> {
  const map = new Map<string, AnnotationMeta>();
  const dir = join(appDataDir, 'annotations');
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  const seen = new Set<string>();
  if (!existsSync(dir)) {
    pruneCacheByPrefix(annotationsCache, prefix, seen);
    return map;
  }
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.pbtxt')) continue;
      const cid = file.slice(0, -'.pbtxt'.length);
      const filePath = join(dir, file);
      try {
        const st = statSync(filePath);
        seen.add(filePath);
        const cached = annotationsCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          map.set(cid, cached.value);
          continue;
        }
        const text = readFileSync(filePath, 'utf-8');
        const value = parseAnnotationPbtxt(text);
        annotationsCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value });
        map.set(cid, value);
      } catch {
        // skip unreadable file
      }
    }
  } catch {
    // ignore
  }
  pruneCacheByPrefix(annotationsCache, prefix, seen);
  return map;
}

export function readAllSubagentMetas(appDataDir: string): Map<string, SubagentMeta> {
  const map = new Map<string, SubagentMeta>();
  const brainDir = join(appDataDir, 'brain');
  const prefix = brainDir.endsWith(sep) ? brainDir : brainDir + sep;
  const seen = new Set<string>();
  if (!existsSync(brainDir)) {
    pruneCacheByPrefix(subagentMetasCache, prefix, seen);
    return map;
  }

  try {
    for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const subDir = join(brainDir, entry.name, '.system_generated', 'subagents');
      if (!existsSync(subDir)) continue;
      try {
        for (const f of readdirSync(subDir)) {
          if (!f.endsWith('.json')) continue;
          const filePath = join(subDir, f);
          try {
            const st = statSync(filePath);
            seen.add(filePath);
            const cached = subagentMetasCache.get(filePath);
            if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
              if (cached.value) map.set(cached.value.conversationId, cached.value);
              continue;
            }
            const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as {
              conversationId?: string;
              subagentDescriptor?: { typeName?: string; role?: string };
              state?: string;
              spawnStepIndex?: number;
              workspaceUris?: string[];
            };
            const cid = raw.conversationId;
            if (!cid) {
              subagentMetasCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value: null });
              continue;
            }
            const value: SubagentMeta = {
              conversationId: cid,
              parentConversationId: entry.name,
              typeName: raw.subagentDescriptor?.typeName || '',
              role: raw.subagentDescriptor?.role || '',
              state: raw.state || '',
              spawnStepIndex: typeof raw.spawnStepIndex === 'number' ? raw.spawnStepIndex : null,
              workspaceUris: Array.isArray(raw.workspaceUris) ? raw.workspaceUris : [],
            };
            subagentMetasCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value });
            map.set(cid, value);
          } catch {
            // ignore bad subagent json (try caching stat to avoid re-parsing unchanged corrupt file)
            try {
              const st = statSync(filePath);
              seen.add(filePath);
              subagentMetasCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value: null });
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }
  } catch {
    // ignore
  }
  pruneCacheByPrefix(subagentMetasCache, prefix, seen);
  return map;
}

export function readAllProjects(configDir: string): Map<string, { id: string; name: string; folderUris: string[] }> {
  const map = new Map<string, { id: string; name: string; folderUris: string[] }>();
  const dir = join(configDir, 'projects');
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  const seen = new Set<string>();
  if (!existsSync(dir)) {
    pruneCacheByPrefix(projectsCache, prefix, seen);
    return map;
  }
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const filePath = join(dir, file);
      try {
        const st = statSync(filePath);
        seen.add(filePath);
        const cached = projectsCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          if (cached.value) map.set(cached.value.id, cached.value);
          continue;
        }
        const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as {
          id?: string;
          name?: string;
          projectResources?: {
            resources?: Array<{
              gitFolder?: { folderUri?: string };
              folder?: { folderUri?: string };
              folderUri?: string;
            }>;
          };
        };
        if (!raw.id) {
          projectsCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value: null });
          continue;
        }
        const uris: string[] = [];
        for (const r of raw.projectResources?.resources ?? []) {
          const u = r.gitFolder?.folderUri || r.folder?.folderUri || r.folderUri;
          if (u && !uris.includes(u)) uris.push(u);
        }
        const value = {
          id: raw.id,
          name: raw.name || raw.id,
          folderUris: uris,
        };
        projectsCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value });
        map.set(raw.id, value);
      } catch {
        try {
          const st = statSync(filePath);
          seen.add(filePath);
          projectsCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value: null });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  pruneCacheByPrefix(projectsCache, prefix, seen);
  return map;
}
