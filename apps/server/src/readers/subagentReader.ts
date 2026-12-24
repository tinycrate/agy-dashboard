import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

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
  if (!existsSync(dir)) return map;
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.pbtxt')) continue;
      const cid = file.slice(0, -'.pbtxt'.length);
      try {
        const text = readFileSync(join(dir, file), 'utf-8');
        map.set(cid, parseAnnotationPbtxt(text));
      } catch {
        // skip unreadable file
      }
    }
  } catch {
    // ignore
  }
  return map;
}

export function readAllSubagentMetas(appDataDir: string): Map<string, SubagentMeta> {
  const map = new Map<string, SubagentMeta>();
  const brainDir = join(appDataDir, 'brain');
  if (!existsSync(brainDir)) return map;

  try {
    for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const subDir = join(brainDir, entry.name, '.system_generated', 'subagents');
      if (!existsSync(subDir)) continue;
      try {
        for (const f of readdirSync(subDir)) {
          if (!f.endsWith('.json')) continue;
          try {
            const raw = JSON.parse(readFileSync(join(subDir, f), 'utf-8')) as {
              conversationId?: string;
              subagentDescriptor?: { typeName?: string; role?: string };
              state?: string;
              spawnStepIndex?: number;
              workspaceUris?: string[];
            };
            const cid = raw.conversationId;
            if (!cid) continue;
            map.set(cid, {
              conversationId: cid,
              parentConversationId: entry.name,
              typeName: raw.subagentDescriptor?.typeName || '',
              role: raw.subagentDescriptor?.role || '',
              state: raw.state || '',
              spawnStepIndex: typeof raw.spawnStepIndex === 'number' ? raw.spawnStepIndex : null,
              workspaceUris: Array.isArray(raw.workspaceUris) ? raw.workspaceUris : [],
            });
          } catch {
            // ignore bad subagent json
          }
        }
      } catch {
        // ignore unreadable dir
      }
    }
  } catch {
    // ignore
  }
  return map;
}

export function readAllProjects(configDir: string): Map<string, { id: string; name: string; folderUris: string[] }> {
  const map = new Map<string, { id: string; name: string; folderUris: string[] }>();
  const dir = join(configDir, 'projects');
  if (!existsSync(dir)) return map;
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(readFileSync(join(dir, file), 'utf-8')) as {
          id?: string;
          name?: string;
          projectResources?: {
            resources?: Array<{ gitFolder?: { folderUri?: string }; folder?: { folderUri?: string } }>;
          };
        };
        if (!raw.id) continue;
        const uris: string[] = [];
        for (const r of raw.projectResources?.resources ?? []) {
          const u = r.gitFolder?.folderUri || r.folder?.folderUri;
          if (u) uris.push(u);
        }
        map.set(raw.id, {
          id: raw.id,
          name: raw.name || raw.id,
          folderUris: uris,
        });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return map;
}
