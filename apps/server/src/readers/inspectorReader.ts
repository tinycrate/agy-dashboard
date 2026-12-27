import { closeSync, createReadStream, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type {
  AgentMessageItem,
  BrainArtifact,
  ContextBrowserItem,
  ContextCompositionCategory,
  ContextCompositionCategoryKey,
  ContextCompositionResponse,
  ContextMcpOverheadInfo,
  ContextRuleInfo,
  FullMessageResponse,
  MessageChannel,
  MessageDirection,
  MessageKind,
  MessagesPeerSummary,
  MessagesResponse,
  ResolveMessageStepResponse,
  StepItem,
  StepMinimapItem,
  StepsResponse,
  SwarmBoardMessage,
  TaskLogContentResponse,
  TaskLogSummary,
  ToolCallItem,
  UnifiedMessageItem,
  WorkToolCategory,
  WorkTraceData,
  WorkTraceThoughtItem,
  WorkTraceToolItem,
} from '@agy-dashboard/shared';
import { BLOCKED_SENSITIVE_NAMES, CONV_UUID_RE } from '../config.js';
import { unwrapArgString } from './transcriptIndex.js';

const TASK_NAME_RE = /^task-[A-Za-z0-9_-]+\.log$/;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.txt']);
const MAX_PARSED_CACHE = 4;
const MAX_DISK_MESSAGES_CACHE = 4;
const MAX_PEER_STEP_MAP_CACHE = 64;
const MAX_FULL_STEP_CHARS = 512_000;
const MESSAGE_PREVIEW_MAX_CHARS = 2_000;
const SYSTEM_MESSAGE_HEADER_RE = /\[Message\]\s+timestamp=([^\s\]]+)\s+sender=([^\s\]]+)(?:\s+priority=([^\s\]]+))?\s+content=/gi;
const SWARM_BOARD_NOTIF_RE = /^\[swarm\]\s+new board message #(\d+)/i;
const TASK_SENDER_RE = /^(?:[0-9a-f-]+[/])?task-[A-Za-z0-9_-]+$/i;
const SPAWNED_CONV_ID_RE = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const STEP_MSG_ID_RE = /^step:(\d+)$/;
const STEP_TC_MSG_ID_RE = /^step:(\d+):tc:(\d+)$/;
const STEP_SYS_MSG_ID_RE = /^step:(\d+):sys:(\d+)$/;
const THOUGHT_MSG_ID_RE = /^thought:(\d+)$/;
const EDIT_LINES_RE = /\(\+(\d+)\/-(\d+)\s+lines?\)/i;
const THOUGHT_PREVIEW_MAX_CHARS = 2_000;

export interface SwarmMessageContext {
  swarmId: string;
  boardById: Map<number, SwarmBoardMessage>;
  memberConvByName: Map<string, string>;
  selfAgentName?: string | null;
  boardMessages?: SwarmBoardMessage[];
}

export interface ListUnifiedMessagesOptions {
  channel?: string;
  direction?: 'all' | 'sent' | 'received';
  peerId?: string;
  unreadOnly?: boolean;
  includeUndone?: boolean;
  includeWork?: boolean;
  search?: string;
  order?: 'asc' | 'desc';
  offset?: number;
  limit?: number;
  focusStep?: number;
  focusBoardSeq?: number;
}

const SWARM_CHANNEL_TAG_RE = /^\[#([A-Za-z0-9_-]+)\]\s*/;

function matchSwarmBoardEntry(
  swarmCtx: SwarmMessageContext | undefined,
  author: string | null | undefined,
  text: string,
  timestamp: string,
): SwarmBoardMessage | undefined {
  const list = swarmCtx?.boardMessages;
  if (!list || list.length === 0) return undefined;
  const authorLower = author?.trim().toLowerCase() || '';
  const stripped = text.trim().replace(SWARM_CHANNEL_TAG_RE, '').trim();
  const prefix = stripped.slice(0, 48).toLowerCase();
  const refMs = parseTimestampMs(timestamp);

  const candidates = authorLower
    ? list.filter((m) => m.agent.toLowerCase() === authorLower)
    : list;
  if (candidates.length === 0) return undefined;

  if (prefix) {
    const textHits = candidates.filter((m) => {
      const mNorm = m.text.trim().toLowerCase();
      return mNorm.startsWith(prefix) || prefix.startsWith(mNorm.slice(0, Math.min(48, mNorm.length)));
    });
    if (textHits.length === 1) return textHits[0]!;
    if (textHits.length > 1 && refMs > 0) {
      return textHits.sort(
        (a, b) => Math.abs(parseTimestampMs(a.time) - refMs) - Math.abs(parseTimestampMs(b.time) - refMs),
      )[0];
    }
    if (textHits.length > 1) return textHits[0]!;
    return undefined;
  }

  if (refMs > 0) {
    const close = candidates
      .map((m) => ({ m, diff: Math.abs(parseTimestampMs(m.time) - refMs) }))
      .filter((x) => Number.isFinite(x.diff) && x.diff <= 30_000)
      .sort((a, b) => a.diff - b.diff);
    if (close.length > 0) return close[0]!.m;
  }
  return undefined;
}

interface DiskMessageRecord {
  id: string;
  sender: string;
  recipient: string;
  priority: string;
  timestamp: string;
  title: string | null;
  content: string;
  read: boolean;
  undelivered: boolean;
  sourceConversationId: string | null;
  sourceStepIndex: number | null;
}

interface DiskMessagesCacheEntry {
  sig: string;
  items: DiskMessageRecord[];
  byId: Map<string, DiskMessageRecord>;
}

interface ParsedSystemMessageBlock {
  timestamp: string;
  sender: string;
  priority: string;
  content: string;
}

function parseSystemMessageBlocks(raw: string): ParsedSystemMessageBlock[] {
  if (!raw) return [];
  const matches = [...raw.matchAll(SYSTEM_MESSAGE_HEADER_RE)];
  if (matches.length === 0) return [];
  const blocks: ParsedSystemMessageBlock[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    const bodyStart = (m.index ?? 0) + m[0].length;
    const bodyEnd = i + 1 < matches.length ? (matches[i + 1]!.index ?? raw.length) : raw.length;
    blocks.push({
      timestamp: m[1] ?? '',
      sender: m[2] ?? 'system',
      priority: m[3] ?? 'MESSAGE_PRIORITY_NORMAL',
      content: raw.slice(bodyStart, bodyEnd).trim(),
    });
  }
  return blocks;
}

function timestampKey19(ts: string): string {
  return ts ? ts.slice(0, 19) : '';
}

function parseTimestampMs(ts: string): number {
  if (!ts) return 0;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function lookupSwarmMemberId(swarmCtx: SwarmMessageContext | undefined, name: string): string | null {
  if (!swarmCtx || !name) return null;
  return (
    swarmCtx.memberConvByName.get(name) ??
    swarmCtx.memberConvByName.get(name.toLowerCase()) ??
    null
  );
}

function parseChannelFilter(raw?: string): Set<MessageChannel> | null {
  if (!raw) return null;
  const tokens = raw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0 || tokens.includes('all')) return null;
  const allowed = new Set<MessageChannel>();
  for (const t of tokens) {
    if (t === 'conversations') {
      allowed.add('user_agent');
      allowed.add('peer');
    } else if (t === 'user_agent' || t === 'peer' || t === 'task' || t === 'system') {
      allowed.add(t);
    }
  }
  return allowed.size > 0 ? allowed : null;
}

function isMessageToolCall(tc: ToolCallItem): boolean {
  if (tc.name === 'send_message' || tc.name === 'invoke_subagent' || tc.name === 'post_message') {
    return true;
  }
  if (tc.name === 'swarm' && unwrapArgString(tc.args?.action).trim() === 'add') {
    return unwrapArgString(tc.args?.brief).trim().length > 0;
  }
  return false;
}

function truncateLine(text: string, maxLen: number): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function summarizeWorkToolCall(
  tc: ToolCallItem,
  step: StepItem,
  resStep: StepItem | undefined,
  resMeta: { stepIndex: number; seq: number; toolName: string; isError?: boolean; completedAt?: string } | undefined,
): WorkTraceToolItem {
  const name = tc.name;
  const args = tc.args ?? {};
  const isError = Boolean(
    resMeta?.isError ||
      (resStep && (Boolean(resStep.error) || (resStep.exitCode !== null && resStep.exitCode !== 0))),
  );

  let category: WorkToolCategory = 'other';
  let verb = 'Called';
  let label = name;
  let addedLines: number | undefined;
  let removedLines: number | undefined;

  if (name === 'read_file' || name === 'view_file') {
    category = 'read';
    verb = 'Analyzed';
    const rawPath = unwrapArgString(args.Path ?? args.AbsolutePath ?? args.path).trim();
    const file = rawPath ? basename(rawPath) : 'file';
    const startRaw = Number(args.StartLine ?? args.start_line);
    const endRaw = Number(args.EndLine ?? args.end_line);
    const lineSuffix =
      Number.isFinite(startRaw) && startRaw > 0 && Number.isFinite(endRaw) && endRaw >= startRaw
        ? ` #L${startRaw}-${endRaw}`
        : Number.isFinite(startRaw) && startRaw > 0
          ? ` #L${startRaw}`
          : '';
    label = `${file}${lineSuffix}`;
  } else if (name === 'edit_file' || name === 'replace_file_content' || name === 'multi_replace_file_content') {
    category = 'edit';
    verb = 'Edited';
    const rawPath = unwrapArgString(args.Path ?? args.TargetFile ?? args.path).trim();
    label = rawPath ? basename(rawPath) : 'file';
    if (resStep?.content) {
      const m = EDIT_LINES_RE.exec(resStep.content);
      if (m) {
        const add = Number.parseInt(m[1]!, 10);
        const rem = Number.parseInt(m[2]!, 10);
        if (Number.isFinite(add)) addedLines = add;
        if (Number.isFinite(rem)) removedLines = rem;
      }
    }
  } else if (name === 'write_file' || name === 'write_to_file') {
    category = 'write';
    verb = args.Append ? 'Appended' : args.Overwrite ? 'Wrote' : 'Created';
    const rawPath = unwrapArgString(args.Path ?? args.TargetFile ?? args.path).trim();
    label = rawPath ? basename(rawPath) : 'file';
  } else if (name === 'run_command') {
    category = 'command';
    verb = 'Ran';
    const summary = unwrapArgString(args.toolSummary).trim();
    const cmd = unwrapArgString(args.CommandLine ?? args.command).trim();
    label = summary ? truncateLine(summary, 80) : cmd ? truncateLine(cmd, 72) : 'command';
  } else if (name === 'manage_task') {
    category = 'task';
    const action = unwrapArgString(args.Action).trim().toLowerCase();
    const taskId = unwrapArgString(args.TaskId).trim();
    const shortTask = taskId.includes('/') ? taskId.split('/').pop()! : taskId;
    if (action === 'status') {
      verb = 'Checked';
      label = shortTask ? `task ${shortTask}` : 'task status';
    } else if (action === 'kill') {
      verb = 'Killed';
      label = shortTask ? `task ${shortTask}` : 'task';
    } else if (action === 'list') {
      verb = 'Listed';
      label = 'background tasks';
    } else if (action === 'send_input') {
      verb = 'Sent input';
      label = shortTask ? `to ${shortTask}` : 'to task';
    } else {
      verb = 'Managed';
      label = shortTask || action || 'task';
    }
  } else if (name === 'search_web') {
    category = 'search';
    verb = 'Searched';
    const q = unwrapArgString(args.query ?? args.Query).trim();
    label = q ? truncateLine(q, 72) : 'web';
  } else if (name === 'grep_search' || name === 'find_by_name') {
    category = 'search';
    verb = name === 'find_by_name' ? 'Found' : 'Searched';
    const q = unwrapArgString(args.Query ?? args.Pattern ?? args.query).trim();
    label = q ? truncateLine(q, 72) : 'files';
  } else if (name === 'list_dir') {
    category = 'read';
    verb = 'Listed';
    const p = unwrapArgString(args.DirectoryPath ?? args.Path).trim();
    label = p ? basename(p) : 'directory';
  } else if (name === 'update_steps') {
    category = 'other';
    verb = 'Updated';
    const stepsArr = Array.isArray(args.steps) ? args.steps : null;
    label = stepsArr ? `checklist (${stepsArr.length} steps)` : 'checklist';
  } else if (name === 'define_subagent' || name === 'manage_subagents') {
    category = 'other';
    verb = name === 'define_subagent' ? 'Defined' : 'Managed';
    const target = unwrapArgString(args.Name ?? args.Action).trim();
    label = target ? `subagent ${target}` : 'subagents';
  } else if (name === 'schedule') {
    category = 'other';
    verb = 'Scheduled';
    const expr = unwrapArgString(args.CronExpression).trim();
    const prompt = unwrapArgString(args.Prompt).trim();
    label = expr || (prompt ? truncateLine(prompt, 64) : 'timer');
  } else if (name === 'swarm') {
    category = 'other';
    verb = 'Swarm';
    const action = unwrapArgString(args.action).trim();
    const target = unwrapArgString(args.name ?? args.title).trim();
    label = [action, target].filter(Boolean).join(' ') || 'action';
  }

  return {
    stepIndex: step.stepIndex,
    seq: step.seq,
    toolName: name,
    category,
    verb,
    label,
    ...(addedLines !== undefined ? { addedLines } : {}),
    ...(removedLines !== undefined ? { removedLines } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function buildWorkSummary(tools: WorkTraceToolItem[], thoughts: WorkTraceThoughtItem[]): string {
  if (tools.length === 0) {
    return thoughts.length > 1 ? `Thought (${thoughts.length})` : 'Thought';
  }
  const counts: Record<WorkToolCategory, number> = {
    read: 0,
    edit: 0,
    write: 0,
    command: 0,
    task: 0,
    search: 0,
    other: 0,
  };
  for (const t of tools) counts[t.category] += 1;

  const parts: string[] = [];
  if (counts.read > 0) parts.push(`explored ${counts.read} file${counts.read > 1 ? 's' : ''}`);
  if (counts.search > 0) parts.push(`ran ${counts.search} search${counts.search > 1 ? 'es' : ''}`);
  if (counts.edit > 0) parts.push(`edited ${counts.edit} file${counts.edit > 1 ? 's' : ''}`);
  if (counts.write > 0) parts.push(`wrote ${counts.write} file${counts.write > 1 ? 's' : ''}`);
  if (counts.command > 0) parts.push(`ran ${counts.command} command${counts.command > 1 ? 's' : ''}`);
  if (counts.task > 0) parts.push(`managed ${counts.task} task${counts.task > 1 ? 's' : ''}`);
  if (counts.other > 0) parts.push(`${counts.other} action${counts.other > 1 ? 's' : ''}`);
  if (parts.length === 0) return 'Worked';
  const joined = parts.join(', ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

function classifyReceivedMessage(params: {
  sender: string;
  recipient: string;
  content: string;
  title: string | null;
  sourceConversationId: string | null;
  sourceStepIndex: number | null;
  undelivered: boolean;
  read: boolean;
  swarmCtx?: SwarmMessageContext;
}): {
  skip: boolean;
  channel: MessageChannel;
  kind: MessageKind;
  peerId: string | null;
  peerName: string | null;
  peerStepIndex: number | null;
  title: string | null;
  content: string;
  swarmBoardId: number | null;
  swarmChannel: string | null;
  swarmAuthor: string | null;
  fromSwarmBoard: boolean;
} {
  const { sender, content, title, sourceConversationId, sourceStepIndex, undelivered, swarmCtx } = params;
  const trimmedContent = content.trim();

  if (sender === 'user' && !trimmedContent) {
    if (!undelivered) {
      return {
        skip: true,
        channel: 'user_agent',
        kind: 'user_input',
        peerId: null,
        peerName: null,
        peerStepIndex: null,
        title: null,
        content: '',
        swarmBoardId: null,
        swarmChannel: null,
        swarmAuthor: null,
        fromSwarmBoard: false,
      };
    }
    return {
      skip: false,
      channel: 'user_agent',
      kind: 'user_input',
      peerId: null,
      peerName: null,
      peerStepIndex: null,
      title: 'Queued user message (pending delivery)',
      content: '',
      swarmBoardId: null,
      swarmChannel: null,
      swarmAuthor: null,
      fromSwarmBoard: false,
    };
  }

  const swarmMatch = SWARM_BOARD_NOTIF_RE.exec(trimmedContent);
  if (swarmMatch?.[1]) {
    const boardId = Number.parseInt(swarmMatch[1], 10);
    const boardMsg = swarmCtx?.boardById.get(boardId);
    if (boardMsg) {
      const memberName = boardMsg.agent;
      return {
        skip: false,
        channel: 'peer',
        kind: 'swarm_board_message',
        peerId: lookupSwarmMemberId(swarmCtx, memberName) ?? sourceConversationId,
        peerName: memberName,
        peerStepIndex: sourceStepIndex,
        title: null,
        content: boardMsg.text,
        swarmBoardId: boardId,
        swarmChannel: boardMsg.channel || 'general',
        swarmAuthor: memberName,
        fromSwarmBoard: true,
      };
    }
    return {
      skip: false,
      channel: 'peer',
      kind: 'swarm_board_message',
      peerId: sourceConversationId,
      peerName: null,
      peerStepIndex: sourceStepIndex,
      title: null,
      content,
      swarmBoardId: boardId,
      swarmChannel: 'general',
      swarmAuthor: null,
      fromSwarmBoard: false,
    };
  }

  if (sender === 'user') {
    return {
      skip: false,
      channel: 'user_agent',
      kind: 'user_input',
      peerId: null,
      peerName: null,
      peerStepIndex: null,
      title,
      content,
      swarmBoardId: null,
      swarmChannel: null,
      swarmAuthor: null,
      fromSwarmBoard: false,
    };
  }

  if (CONV_UUID_RE.test(sender)) {
    return {
      skip: false,
      channel: 'peer',
      kind: 'peer_message',
      peerId: sender,
      peerName: null,
      peerStepIndex: sourceStepIndex,
      title,
      content,
      swarmBoardId: null,
      swarmChannel: null,
      swarmAuthor: null,
      fromSwarmBoard: false,
    };
  }

  if (TASK_SENDER_RE.test(sender)) {
    return {
      skip: false,
      channel: 'task',
      kind: 'task_notification',
      peerId: null,
      peerName: null,
      peerStepIndex: null,
      title,
      content,
      swarmBoardId: null,
      swarmChannel: null,
      swarmAuthor: null,
      fromSwarmBoard: false,
    };
  }

  return {
    skip: false,
    channel: 'system',
    kind: 'system_notice',
    peerId: sourceConversationId && CONV_UUID_RE.test(sourceConversationId) ? sourceConversationId : null,
    peerName: null,
    peerStepIndex: sourceStepIndex,
    title,
    content,
    swarmBoardId: null,
    swarmChannel: null,
    swarmAuthor: null,
    fromSwarmBoard: false,
  };
}

const CONTEXT_COMPOSITION_META: Record<ContextCompositionCategoryKey, { label: string; color: string }> = {
  system_overhead: { label: 'System / Schemas / Rules', color: '#64748b' },
  skills: { label: 'Skills', color: '#2dd4bf' },
  checkpoint_summary: { label: 'Compaction Summary', color: '#f59e0b' },
  system_messages: { label: 'System Messages', color: '#34d399' },
  user_input: { label: 'User Prompts', color: '#60a5fa' },
  assistant_text: { label: 'Assistant Text', color: '#8ab4f8' },
  thinking: { label: 'Thinking', color: '#c084fc' },
  tool_calls: { label: 'Tool Calls', color: '#38bdf8' },
  tool_outputs: { label: 'Tool Outputs', color: '#fb923c' },
};

const CONTEXT_COMPOSITION_ORDER: ContextCompositionCategoryKey[] = [
  'system_overhead',
  'skills',
  'checkpoint_summary',
  'system_messages',
  'user_input',
  'assistant_text',
  'thinking',
  'tool_calls',
  'tool_outputs',
];

function isSkillReadCall(name: string, args: unknown): boolean {
  if (name !== 'read_file' && name !== 'view_file') return false;
  if (!args || typeof args !== 'object') return false;
  const rec = args as Record<string, unknown>;
  const raw = rec.Path ?? rec.AbsolutePath ?? rec.path ?? rec.file_path ?? '';
  const pathStr = typeof raw === 'string' ? raw : '';
  const lower = pathStr.toLowerCase();
  return lower.includes('skill.md') || lower.includes('/skills/') || lower.includes('\\skills\\');
}

const MAX_RULE_BYTES = 65_536;
const MAX_RULE_CHARS = 16_000;
const MAX_COMPOSITION_CACHE = 8;
const CONTEXT_RULES_CACHE_TTL_MS = 5_000;
const MAX_CONTEXT_RULES_CACHE = 16;

function lineMayHaveStepIndex(line: string, stepIndex: number): boolean {
  const target = String(stepIndex);
  let pos = 0;
  while ((pos = line.indexOf('"step_index"', pos)) !== -1) {
    let i = pos + 12; // '"step_index"'.length
    while (i < line.length && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i += 1;
    if (line.charCodeAt(i) !== 58) { // ':'
      pos = i;
      continue;
    }
    i += 1;
    while (i < line.length && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i += 1;
    if (line.startsWith(target, i)) {
      const after = line.charCodeAt(i + target.length);
      if (!(after >= 48 && after <= 57) && after !== 46) {
        return true;
      }
    }
    pos = i;
  }
  return false;
}

function collapsePreview(raw: string, max = 160): string {
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1)}…`;
}

function getToolArgString(args: unknown): { key: string; value: string } | null {
  if (!args || typeof args !== 'object') return null;
  const rec = args as Record<string, unknown>;
  for (const key of ['Path', 'TargetFile', 'AbsolutePath', 'path', 'file_path', 'CommandLine', 'toolSummary', 'query', 'Query', 'Url', 'url']) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) return { key, value: v.trim() };
  }
  return null;
}

function extractToolTarget(name: string, args: unknown): string {
  const found = getToolArgString(args);
  if (!found) return '';
  if (found.key === 'CommandLine') return collapsePreview(found.value, 50);
  if (found.key === 'Path' || found.key === 'TargetFile' || found.key === 'AbsolutePath' || found.key === 'path' || found.key === 'file_path') {
    return basename(found.value) || found.value;
  }
  if (name === 'run_command') return collapsePreview(found.value, 50);
  return collapsePreview(found.value, 50);
}

function extractSkillLabel(pathStr: string): string {
  if (!pathStr) return 'unknown';
  const normalized = pathStr.replace(/\\/g, '/');
  const base = basename(normalized);
  if (base.toLowerCase() === 'skill.md') {
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length >= 2) return parts[parts.length - 2]!;
  }
  return base || pathStr;
}

function extractUserInputSummary(content: string): { title: string; preview: string } {
  let cleaned = content;
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(cleaned);
  if (reqMatch?.[1]) {
    cleaned = reqMatch[1];
  } else {
    cleaned = cleaned
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
      .replace(/<USER_REQUEST>|<\/USER_REQUEST>/gi, ' ');
  }
  const preview = collapsePreview(cleaned, 160);
  const title = collapsePreview(cleaned, 72) || 'User prompt';
  return { title, preview };
}

function extractSystemMessageSummary(content: string): { title: string; subtitle?: string; preview: string } {
  const preview = collapsePreview(content, 160);
  if (content.includes('[Message]')) {
    const senderMatch = /sender=([^\s\]]+)/i.exec(content);
    const bodyMatch = /content=([\s\S]+)/i.exec(content);
    return {
      title: bodyMatch?.[1] ? `Subagent message: ${collapsePreview(bodyMatch[1], 56)}` : 'Subagent message',
      ...(senderMatch?.[1] ? { subtitle: senderMatch[1] } : {}),
      preview,
    };
  }
  const taskMatch = /Task id "([^"]+)" finished/i.exec(content);
  if (taskMatch?.[1]) {
    return {
      title: 'Background task finished',
      subtitle: taskMatch[1],
      preview,
    };
  }
  return {
    title: 'System message',
    preview,
  };
}

function toFsPath(uriOrPath: string): string | null {
  if (!uriOrPath) return null;
  if (uriOrPath.startsWith('file://')) {
    try {
      return fileURLToPath(uriOrPath);
    } catch {
      return null;
    }
  }
  return uriOrPath;
}

function readBoundedUtf8(filePath: string, maxBytes: number): { text: string; truncatedByBytes: boolean } {
  const fd = openSync(filePath, 'r');
  try {
    const st = fstatSync(fd);
    const toRead = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      text: buf.subarray(0, offset).toString('utf-8'),
      truncatedByBytes: st.size > maxBytes,
    };
  } finally {
    closeSync(fd);
  }
}

export function readContextRules(geminiDir: string, workspacePaths: string[] = []): ContextRuleInfo[] {
  const rules: ContextRuleInfo[] = [];
  const seenReal = new Set<string>();
  const prefixWsName = workspacePaths.length > 1;

  const pushRuleFile = (
    filePath: string,
    allowedRoot: string,
    scope: 'global' | 'workspace',
    relPath: string,
  ) => {
    try {
      if (!existsSync(filePath) || !existsSync(allowedRoot)) return;
      const realRoot = realpathSync(allowedRoot);
      const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
      const real = realpathSync(filePath);
      if (!real.startsWith(rootPrefix)) return;
      if (seenReal.has(real)) return;
      const st = statSync(real);
      if (!st.isFile()) return;
      seenReal.add(real);

      const { text: raw, truncatedByBytes } = readBoundedUtf8(real, MAX_RULE_BYTES);
      const truncated = raw.length > MAX_RULE_CHARS || truncatedByBytes
        ? `${raw.slice(0, MAX_RULE_CHARS)}\n\n… [truncated at ${MAX_RULE_CHARS.toLocaleString()} chars]`
        : raw;
      const chars = raw.length;
      rules.push({
        name: basename(filePath),
        scope,
        relPath,
        chars,
        estimatedTokens: Math.round(chars / 4),
        preview: collapsePreview(raw, 160),
        content: truncated,
      });
    } catch {
      // gracefully ignore unreadable/unmounted paths
    }
  };

  // 1. Global rules: <geminiDir>/config/rules/*.md
  const globalRulesDir = join(geminiDir, 'config', 'rules');
  try {
    if (existsSync(globalRulesDir)) {
      const entries = readdirSync(globalRulesDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.md')) continue;
        pushRuleFile(
          join(globalRulesDir, ent.name),
          globalRulesDir,
          'global',
          `config/rules/${ent.name}`,
        );
      }
    }
  } catch {
    // ignore
  }

  // 2. Workspace rules: AGENTS.md, GEMINI.md, .agents/rules/*.md
  for (const rawWs of workspacePaths) {
    const wsRoot = toFsPath(rawWs);
    if (!wsRoot) continue;
    try {
      if (!existsSync(wsRoot)) continue;
      const wsLabel = basename(wsRoot);
      const fmtRel = (rel: string) => (prefixWsName && wsLabel ? `${wsLabel}/${rel}` : rel);
      for (const fname of ['AGENTS.md', 'GEMINI.md']) {
        const fp = join(wsRoot, fname);
        pushRuleFile(fp, wsRoot, 'workspace', fmtRel(fname));
      }
      const wsRulesDir = join(wsRoot, '.agents', 'rules');
      if (existsSync(wsRulesDir)) {
        const entries = readdirSync(wsRulesDir, { withFileTypes: true });
        for (const ent of entries) {
          if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.md')) continue;
          const fp = join(wsRulesDir, ent.name);
          const rel = relative(wsRoot, fp) || `.agents/rules/${ent.name}`;
          pushRuleFile(fp, wsRoot, 'workspace', fmtRel(rel));
        }
      }
    } catch {
      // ignore unmounted workspace
    }
  }

  return rules;
}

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

function sanitizeStep(raw: Record<string, unknown>, seq = 0): StepItem {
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
    seq,
    source: typeof raw.source === 'string' ? raw.source : 'UNKNOWN',
    type: typeof raw.type === 'string' ? raw.type : 'UNKNOWN',
    status: typeof raw.status === 'string' ? raw.status : 'DONE',
    createdAt: typeof raw.created_at === 'string' ? raw.created_at : null,
    durationMs: null,
    model: typeof raw.model === 'string' ? raw.model : null,
    inputTokens: typeof raw.input_tokens === 'number' ? raw.input_tokens : null,
    cacheReadTokens: typeof raw.cache_read_tokens === 'number' ? raw.cache_read_tokens : null,
    outputTokens: typeof raw.output_tokens === 'number' ? raw.output_tokens : null,
    content: typeof raw.content === 'string' ? raw.content : '',
    thinking: typeof raw.thinking === 'string' ? raw.thinking : null,
    toolCalls,
    pairedToolCall: null,
    error: typeof raw.error === 'string' ? raw.error : null,
    exitCode: typeof raw.exit_code === 'number' ? raw.exit_code : null,
    mediaCount: media.length,
    mediaPaths,
    truncatedFields: Array.isArray(raw.truncated_fields)
      ? raw.truncated_fields.filter((x): x is string => typeof x === 'string')
      : [],
  };
}

function parseGenericDurationMs(content: string): number | null {
  if (!content) return null;
  const createdM = /Created At:\s*(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/i.exec(content);
  const completedM = /Completed At:\s*(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/i.exec(content);
  if (!createdM?.[1] || !completedM?.[1]) return null;
  const a = Date.parse(createdM[1]);
  const b = Date.parse(completedM[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return Math.min(600_000, b - a);
}

function shortSummaryOf(step: StepItem): string {
  if (step.pairedToolCall) {
    return step.pairedToolCall.name;
  }
  if (step.toolCalls.length > 0) {
    const names = step.toolCalls.map((c) => c.name).slice(0, 3).join(', ');
    return step.toolCalls.length > 3 ? `${names} +${step.toolCalls.length - 3}` : names;
  }
  const text = (step.error || step.content || '').replace(/\s+/g, ' ').trim();
  return text.slice(0, 80);
}

function isExecutionError(step: StepItem): boolean {
  return Boolean(step.error || step.type === 'ERROR_MESSAGE' || step.status === 'ERROR');
}

function isNonZeroExit(step: StepItem): boolean {
  return Boolean(!isExecutionError(step) && step.exitCode !== null && step.exitCode !== 0);
}

function isStepError(step: StepItem): boolean {
  return isExecutionError(step) || isNonZeroExit(step);
}

function parseTranscriptAscending(rawText: string): {
  steps: StepItem[];
  minimap: StepMinimapItem[];
  undoneCount: number;
} {
  const lines = rawText.split('\n');
  const steps: StepItem[] = [];

  // CRITICAL: Pair PLANNER_RESPONSE.tool_calls[] -> subsequent GENERIC steps in ascending order FIRST!
  // Reset pending tool calls on rewind so tool pairing never bleeds across rewound revisions.
  let pendingToolCalls: ToolCallItem[] = [];
  let pendingPlannerStep: StepItem | null = null;
  let pendingIdx = 0;
  let prevStepIndex: number | null = null;
  const bgTaskOriginById = new Map<string, { stepIndex: number; seq: number }>();

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const step = sanitizeStep(obj, lineIdx);
    if (prevStepIndex !== null && step.stepIndex <= prevStepIndex) {
      pendingToolCalls = [];
      pendingPlannerStep = null;
      pendingIdx = 0;
      for (const [tid, origin] of bgTaskOriginById) {
        if (origin.stepIndex >= step.stepIndex) bgTaskOriginById.delete(tid);
      }
    }
    prevStepIndex = step.stepIndex;

    if (step.type === 'PLANNER_RESPONSE') {
      pendingToolCalls = step.toolCalls;
      pendingPlannerStep = step;
      pendingIdx = 0;
    } else if (step.type === 'USER_INPUT') {
      pendingToolCalls = [];
      pendingPlannerStep = null;
      pendingIdx = 0;
    } else if (step.type === 'GENERIC') {
      if (pendingIdx < pendingToolCalls.length) {
        const paired = pendingToolCalls[pendingIdx] ?? null;
        step.pairedToolCall = paired;
        if (paired && pendingPlannerStep) {
          step.pairedPlannerStepIndex = pendingPlannerStep.stepIndex;
          step.pairedPlannerSeq = pendingPlannerStep.seq;
          step.pairedOriginLabel = 'Called by';
          const completedM = step.content
            ? /Completed At:\s*(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/i.exec(step.content)
            : null;
          const completedAt = completedM?.[1] ?? step.createdAt ?? undefined;
          (pendingPlannerStep.pairedResultSteps ??= []).push({
            stepIndex: step.stepIndex,
            seq: step.seq,
            toolName: paired.name,
            ...(isStepError(step) ? { isError: true } : {}),
            ...(completedAt ? { completedAt } : {}),
          });
        }
        pendingIdx += 1;
      }
      if (step.content && (step.status === 'RUNNING' || step.content.includes('running as a background task'))) {
        const taskMatch = /task id:\s*([^\s\n]+)/i.exec(step.content);
        if (taskMatch?.[1]) {
          bgTaskOriginById.set(taskMatch[1], { stepIndex: step.stepIndex, seq: step.seq });
        }
      }
    } else if (step.type === 'SYSTEM_MESSAGE' && step.content) {
      const doneMatch = /Task id "([^"]+)" finished/i.exec(step.content);
      if (doneMatch?.[1]) {
        const origin = bgTaskOriginById.get(doneMatch[1]);
        if (origin) {
          step.pairedPlannerStepIndex = origin.stepIndex;
          step.pairedPlannerSeq = origin.seq;
          step.pairedOriginLabel = 'Started by';
        }
      }
    }
    steps.push(step);
  }

  // O(N) reverse pass: any step whose stepIndex >= minActive seen later is undone/rewound
  let minActive = Infinity;
  let undoneCount = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]!.stepIndex >= minActive) {
      steps[i]!.undone = true;
      undoneCount += 1;
    } else {
      minActive = steps[i]!.stepIndex;
    }
  }

  // Assign contiguous rewindGroup (1, 2, ...) to each consecutive run of undone steps
  let groupId = 0;
  let inUndoneRun = false;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.undone) {
      if (!inUndoneRun) {
        groupId += 1;
        inUndoneRun = true;
      }
      steps[i]!.rewindGroup = groupId;
    } else {
      inUndoneRun = false;
    }
  }

  // Compute durations (GENERIC Created/Completed preferred; else delta to next step)
  const minimap: StepMinimapItem[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    let dur: number | null = s.type === 'GENERIC' ? parseGenericDurationMs(s.content) : null;
    if (dur === null && i < steps.length - 1 && s.createdAt && steps[i + 1]!.createdAt) {
      const a = Date.parse(s.createdAt);
      const b = Date.parse(steps[i + 1]!.createdAt!);
      if (Number.isFinite(a) && Number.isFinite(b) && b >= a) {
        dur = Math.min(300_000, b - a);
      }
    }
    s.durationMs = dur;

    const isHandoff =
      s.type === 'CHECKPOINT' ||
      s.toolCalls.some((c) => c.name === 'exit_plan_mode' || c.name === 'enter_plan_mode') ||
      (s.pairedToolCall?.name === 'exit_plan_mode' || s.pairedToolCall?.name === 'enter_plan_mode');

    minimap.push({
      stepIndex: s.stepIndex,
      seq: s.seq,
      ...(s.undone ? { undone: true, rewindGroup: s.rewindGroup } : {}),
      type: s.type,
      model: s.model,
      status: s.status,
      exitCode: s.exitCode,
      createdAt: s.createdAt,
      durationMs: dur,
      isError: isStepError(s),
      isHandoff,
      summary: shortSummaryOf(s),
    });
  }

  return { steps, minimap, undoneCount };
}

interface ParsedTranscriptCacheEntry {
  sig: string;
  steps: StepItem[];
  minimap: StepMinimapItem[];
  undoneCount: number;
  searchTextBySeq: Map<number, string>;
}

interface CompositionCacheEntry {
  sig: string;
  data: ContextCompositionResponse;
}

interface ContextRulesCacheEntry {
  cachedAtMs: number;
  rules: ContextRuleInfo[];
}

function parseResultToPlannerStepMap(raw: string): Map<number, number> {
  const entries: Array<{ stepIndex: number; plannerStepIndex: number | null }> = [];
  let prevStepIndex: number | null = null;
  let pendingToolCount = 0;
  let pendingPlannerStepIndex: number | null = null;
  let pendingIdx = 0;

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: { step_index?: unknown; type?: unknown; tool_calls?: unknown };
    try {
      obj = JSON.parse(trimmed) as { step_index?: unknown; type?: unknown; tool_calls?: unknown };
    } catch {
      continue;
    }
    if (typeof obj.step_index !== 'number' || !Number.isFinite(obj.step_index)) continue;
    const stepIndex = obj.step_index;
    const stepType = typeof obj.type === 'string' ? obj.type : '';

    if (prevStepIndex !== null && stepIndex <= prevStepIndex) {
      pendingToolCount = 0;
      pendingPlannerStepIndex = null;
      pendingIdx = 0;
    }
    prevStepIndex = stepIndex;

    let plannerStepIndex: number | null = null;
    if (stepType === 'PLANNER_RESPONSE') {
      pendingToolCount = Array.isArray(obj.tool_calls) ? obj.tool_calls.length : 0;
      pendingPlannerStepIndex = stepIndex;
      pendingIdx = 0;
    } else if (stepType === 'USER_INPUT') {
      pendingToolCount = 0;
      pendingPlannerStepIndex = null;
      pendingIdx = 0;
    } else if (stepType === 'GENERIC') {
      if (pendingIdx < pendingToolCount && pendingPlannerStepIndex !== null) {
        plannerStepIndex = pendingPlannerStepIndex;
      }
      pendingIdx += 1;
    }
    entries.push({ stepIndex, plannerStepIndex });
  }

  // O(N) reverse pass: prefer active (non-undone) steps, matching parseTranscriptAscending
  const map = new Map<number, number>();
  let minActive = Infinity;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.stepIndex >= minActive) continue;
    minActive = e.stepIndex;
    if (e.plannerStepIndex !== null) {
      map.set(e.stepIndex, e.plannerStepIndex);
    }
  }
  return map;
}

/**
 * Strictly ON-DEMAND reader. Keeps only a tiny bounded LRU cache (4 transcripts)
 * for instant pagination & sort-order toggles without blowing 24/7 idle RAM.
 */
export class InspectorReader {
  private appDataDir: string;
  private parsedCache = new Map<string, ParsedTranscriptCacheEntry>();
  private diskMessagesCache = new Map<string, DiskMessagesCacheEntry>();
  private compositionCache = new Map<string, CompositionCacheEntry>();
  private contextRulesCache = new Map<string, ContextRulesCacheEntry>();
  private peerStepMapCache = new Map<string, { sig: string; map: Map<number, number> }>();

  constructor(appDataDir: string) {
    this.appDataDir = appDataDir;
  }

  private getCachedContextRules(geminiDir: string, workspacePaths: string[]): ContextRuleInfo[] {
    const key = `${geminiDir}\0${workspacePaths.join('\0')}`;
    const nowMs = Date.now();
    const cached = this.contextRulesCache.get(key);
    if (cached && nowMs - cached.cachedAtMs < CONTEXT_RULES_CACHE_TTL_MS) {
      this.contextRulesCache.delete(key);
      this.contextRulesCache.set(key, cached);
      return cached.rules;
    }
    const rules = readContextRules(geminiDir, workspacePaths);
    this.contextRulesCache.delete(key);
    this.contextRulesCache.set(key, { cachedAtMs: nowMs, rules });
    while (this.contextRulesCache.size > MAX_CONTEXT_RULES_CACHE) {
      const oldest = this.contextRulesCache.keys().next().value;
      if (oldest !== undefined) this.contextRulesCache.delete(oldest);
      else break;
    }
    return rules;
  }

  private assertValidConvId(convId: string): boolean {
    return CONV_UUID_RE.test(convId) && !convId.includes('..');
  }

  private brainRootReal(): string | null {
    try {
      const real = realpathSync(join(this.appDataDir, 'brain'));
      return real.endsWith(sep) ? real : real + sep;
    } catch {
      return null;
    }
  }

  private resolveSourceStepIndex(peerConvId: string | null, rawStepIndex: number | null): number | null {
    if (!peerConvId || rawStepIndex === null || !this.assertValidConvId(peerConvId)) {
      return rawStepIndex;
    }
    const transcriptPath = join(
      this.appDataDir,
      'brain',
      peerConvId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    if (!existsSync(transcriptPath)) return rawStepIndex;
    let sig = '';
    try {
      const st = statSync(transcriptPath);
      sig = `${peerConvId}:${st.size}:${st.mtimeMs}`;
    } catch {
      return rawStepIndex;
    }

    const parsed = this.parsedCache.get(peerConvId);
    if (parsed && parsed.sig === sig) {
      let fallback: StepItem | undefined;
      for (const s of parsed.steps) {
        if (s.stepIndex !== rawStepIndex) continue;
        if (!s.undone) {
          return s.type === 'GENERIC' && typeof s.pairedPlannerStepIndex === 'number'
            ? s.pairedPlannerStepIndex
            : rawStepIndex;
        }
        fallback ??= s;
      }
      if (fallback && fallback.type === 'GENERIC' && typeof fallback.pairedPlannerStepIndex === 'number') {
        return fallback.pairedPlannerStepIndex;
      }
      return rawStepIndex;
    }

    const cached = this.peerStepMapCache.get(peerConvId);
    if (cached && cached.sig === sig) {
      this.peerStepMapCache.delete(peerConvId);
      this.peerStepMapCache.set(peerConvId, cached);
      return cached.map.get(rawStepIndex) ?? rawStepIndex;
    }

    let map: Map<number, number>;
    try {
      map = parseResultToPlannerStepMap(readFileSync(transcriptPath, 'utf-8'));
    } catch {
      return rawStepIndex;
    }
    this.peerStepMapCache.set(peerConvId, { sig, map });
    while (this.peerStepMapCache.size > MAX_PEER_STEP_MAP_CACHE) {
      const oldestKey = this.peerStepMapCache.keys().next().value;
      if (oldestKey !== undefined) this.peerStepMapCache.delete(oldestKey);
      else break;
    }
    return map.get(rawStepIndex) ?? rawStepIndex;
  }

  private loadParsed(convId: string): {
    steps: StepItem[];
    minimap: StepMinimapItem[];
    undoneCount: number;
    searchTextBySeq: Map<number, string>;
  } {
    const path = join(this.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(path)) {
      return { steps: [], minimap: [], undoneCount: 0, searchTextBySeq: new Map() };
    }
    let sig = '';
    try {
      const st = statSync(path);
      sig = `${convId}:${st.size}:${st.mtimeMs}`;
    } catch {
      return { steps: [], minimap: [], undoneCount: 0, searchTextBySeq: new Map() };
    }

    const cached = this.parsedCache.get(convId);
    if (cached && cached.sig === sig) {
      // Refresh LRU position
      this.parsedCache.delete(convId);
      this.parsedCache.set(convId, cached);
      return cached;
    }

    const parsed = parseTranscriptAscending(readFileSync(path, 'utf-8'));
    const searchTextBySeq = new Map<number, string>();
    for (const s of parsed.steps) {
      searchTextBySeq.set(
        s.seq,
        `${s.content} ${s.thinking ?? ''} ${s.error ?? ''} ${JSON.stringify(s.toolCalls)} ${JSON.stringify(s.pairedToolCall ?? '')}`.toLowerCase(),
      );
    }
    const entry: ParsedTranscriptCacheEntry = { sig, ...parsed, searchTextBySeq };
    this.parsedCache.set(convId, entry);
    while (this.parsedCache.size > MAX_PARSED_CACHE) {
      const oldestKey = this.parsedCache.keys().next().value;
      if (oldestKey !== undefined) this.parsedCache.delete(oldestKey);
      else break;
    }
    return entry;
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

  resolveSafeBrainImage(targetPath: string): { realPath: string; contentType: string } | null {
    const safe = this.resolveSafeBrainFile(targetPath);
    if (!safe) return null;
    const ext = extname(safe.realPath).toLowerCase();
    if (!IMAGE_EXTS.has(ext)) return null;
    return safe;
  }

  async getFullStep(convId: string, stepIndex: number, seq?: number): Promise<StepsResponse | null> {
    if (!this.assertValidConvId(convId)) return null;
    if (seq === undefined && !Number.isFinite(stepIndex)) return null;
    const logsDir = join(this.appDataDir, 'brain', convId, '.system_generated', 'logs');
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    const compactPath = join(logsDir, 'transcript.jsonl');
    const hasFull = existsSync(fullPath);
    const hasCompact = !hasFull && existsSync(compactPath);
    if (!hasFull && !hasCompact) {
      return { conversationId: convId, totalSteps: 0, offset: 0, limit: 1, steps: [], isFull: true };
    }
    const usedFullFile = hasFull;
    const targetPath = hasFull ? fullPath : compactPath;

    const buildFullResponse = (obj: Record<string, unknown>, idx: number): StepsResponse => {
      const step = sanitizeStep(obj, idx);
      if (step.content.length > MAX_FULL_STEP_CHARS) {
        step.content = `${step.content.slice(0, MAX_FULL_STEP_CHARS)}\n\n… [truncated at ${MAX_FULL_STEP_CHARS.toLocaleString()} chars]`;
      }
      if (step.thinking && step.thinking.length > MAX_FULL_STEP_CHARS) {
        step.thinking = `${step.thinking.slice(0, MAX_FULL_STEP_CHARS)}\n\n… [truncated at ${MAX_FULL_STEP_CHARS.toLocaleString()} chars]`;
      }
      return {
        conversationId: convId,
        totalSteps: 1,
        offset: 0,
        limit: 1,
        steps: [step],
        isFull: usedFullFile,
      };
    };

    const verifyStepIndex = Number.isFinite(stepIndex) && stepIndex >= 0;

    // Fast path when seq is provided: skip JSON.parse for lines 0..seq-1 and stop immediately on match
    if (seq !== undefined) {
      let mismatchFallback = false;
      const input = createReadStream(targetPath, { encoding: 'utf-8' });
      const rl = createInterface({ input, crlfDelay: Infinity });
      let lineIdx = -1;
      try {
        for await (const line of rl) {
          lineIdx += 1;
          if (lineIdx < seq) continue;
          if (lineIdx === seq) {
            if (!line.trim()) {
              mismatchFallback = verifyStepIndex;
              break;
            }
            let obj: Record<string, unknown>;
            try {
              obj = JSON.parse(line) as Record<string, unknown>;
            } catch {
              mismatchFallback = verifyStepIndex;
              break;
            }
            if (!verifyStepIndex || obj.step_index === stepIndex) {
              return buildFullResponse(obj, lineIdx);
            }
            mismatchFallback = true;
            break;
          }
          break;
        }
      } finally {
        rl.close();
        input.destroy();
      }
      if (!mismatchFallback) {
        return { conversationId: convId, totalSteps: 0, offset: 0, limit: 1, steps: [], isFull: usedFullFile };
      }
    }

    // Lookup by stepIndex (or mismatch fallback): pre-filter raw lines before calling JSON.parse
    const input = createReadStream(targetPath, { encoding: 'utf-8' });
    const rl = createInterface({ input, crlfDelay: Infinity });
    let lastMatch: { obj: Record<string, unknown>; lineIdx: number } | null = null;
    let lineIdx = -1;
    try {
      for await (const line of rl) {
        lineIdx += 1;
        if (!line.trim()) continue;
        if (!lineMayHaveStepIndex(line, stepIndex)) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (obj.step_index === stepIndex) {
          lastMatch = { obj, lineIdx };
        }
      }
      if (lastMatch) {
        return buildFullResponse(lastMatch.obj, lastMatch.lineIdx);
      }
      return { conversationId: convId, totalSteps: 0, offset: 0, limit: 1, steps: [], isFull: usedFullFile };
    } finally {
      rl.close();
      input.destroy();
    }
  }

  async getContextComposition(
    convId: string,
    opts?: {
      includeItems?: boolean;
      geminiDir?: string;
      workspacePaths?: string[];
      activeMcpServers?: ContextMcpOverheadInfo[];
    },
  ): Promise<ContextCompositionResponse | null> {
    if (!this.assertValidConvId(convId)) return null;
    const includeItems = Boolean(opts?.includeItems);
    const logsDir = join(this.appDataDir, 'brain', convId, '.system_generated', 'logs');
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    const compactPath = join(logsDir, 'transcript.jsonl');
    const hasFull = existsSync(fullPath);
    const hasCompact = !hasFull && existsSync(compactPath);
    const sourceFile: 'transcript_full' | 'transcript' = hasFull ? 'transcript_full' : 'transcript';

    const rules = includeItems && opts?.geminiDir
      ? this.getCachedContextRules(opts.geminiDir, opts.workspacePaths ?? [])
      : undefined;
    const activeMcpServers = includeItems ? (opts?.activeMcpServers ?? []) : undefined;

    if (!hasFull && !hasCompact) {
      return {
        conversationId: convId,
        actualContextTokens: 0,
        estimatedTranscriptTokens: 0,
        sinceCheckpointStep: null,
        sourceFile,
        mediaCount: 0,
        categories: [],
        ...(includeItems ? { items: [], rules: rules ?? [], activeMcpServers: activeMcpServers ?? [] } : {}),
      };
    }

    const formatFromCached = (cachedData: ContextCompositionResponse): ContextCompositionResponse => {
      if (includeItems) {
        return {
          ...cachedData,
          rules: rules ?? [],
          activeMcpServers: activeMcpServers ?? [],
        };
      }
      const { items: _items, ...summary } = cachedData;
      return summary;
    };

    const targetPath = hasFull ? fullPath : compactPath;
    let fileSig = '';
    try {
      const st = statSync(targetPath);
      fileSig = `${st.size}:${st.mtimeMs}:${sourceFile}`;
    } catch {
      fileSig = '';
    }
    if (fileSig) {
      const cached = this.compositionCache.get(convId);
      if (cached && cached.sig === fileSig) {
        // Refresh LRU order
        this.compositionCache.delete(convId);
        this.compositionCache.set(convId, cached);
        return formatFromCached(cached.data);
      }
    }

    // Always collect items once per (convId, fileSig) so includeItems=false and includeItems=true share one parse
    const collectItems = true;

    interface LightRecord {
      seq: number;
      stepIndex: number;
      type: string;
      contentChars: number;
      errorChars: number;
      thinkingChars: number;
      toolArgsChars: number;
      mediaCount: number;
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      isSkillOutput: boolean;
      undone?: boolean;
      items?: ContextBrowserItem[];
    }

    interface PendingCallMeta {
      name: string;
      isSkill: boolean;
      target: string;
      fullPath: string;
    }

    const records: LightRecord[] = [];
    let pendingCalls: PendingCallMeta[] = [];
    let pendingIdx = 0;
    let prevStepIndex: number | null = null;
    let lineIdx = -1;

    const input = createReadStream(targetPath, { encoding: 'utf-8' });
    const rl = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        lineIdx += 1;
        if (!line.trim()) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const seq = lineIdx;
        const stepIndex = typeof obj.step_index === 'number' ? obj.step_index : 0;
        const type = typeof obj.type === 'string' ? obj.type : 'UNKNOWN';
        const timestamp = typeof obj.created_at === 'string' ? obj.created_at : null;
        const model = typeof obj.model === 'string' ? obj.model : undefined;
        const exitCode = typeof obj.exit_code === 'number' ? obj.exit_code : null;

        if (prevStepIndex !== null && stepIndex <= prevStepIndex) {
          pendingCalls = [];
          pendingIdx = 0;
        }
        prevStepIndex = stepIndex;

        const content = typeof obj.content === 'string' ? obj.content : '';
        const errorStr = typeof obj.error === 'string' ? obj.error : '';
        const thinkingStr = typeof obj.thinking === 'string' ? obj.thinking : '';
        const contentChars = content.length;
        const errorChars = errorStr.length;
        const thinkingChars = thinkingStr.length;
        const mediaCount = Array.isArray(obj.media) ? obj.media.length : 0;
        const inputTokens = typeof obj.input_tokens === 'number' ? obj.input_tokens : 0;
        const cacheReadTokens = typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : 0;
        const outputTokens = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0;

        let toolArgsChars = 0;
        let toolCallNames: string[] = [];
        let toolCallCount = 0;
        let toolCallsPreview = '';
        if (type === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
          const nextPending: PendingCallMeta[] = [];
          const previewParts: string[] = [];
          for (const tc of obj.tool_calls) {
            const rec = (tc ?? {}) as { name?: unknown; args?: unknown };
            const name = typeof rec.name === 'string' ? rec.name : 'unknown';
            const isSkill = isSkillReadCall(name, rec.args);
            const argObj = rec.args && typeof rec.args === 'object' ? (rec.args as Record<string, unknown>) : null;
            const rawPath = argObj
              ? (argObj.Path ?? argObj.AbsolutePath ?? argObj.path ?? argObj.file_path ?? '')
              : '';
            const fullArgPath = typeof rawPath === 'string' ? rawPath : '';
            const target = extractToolTarget(name, rec.args);
            nextPending.push({ name, isSkill, target, fullPath: fullArgPath });
            if (collectItems) {
              toolCallNames.push(name);
              previewParts.push(target ? `${name}(${target})` : name);
            }
            try {
              toolArgsChars += JSON.stringify(tc).length;
            } catch {
              toolArgsChars += name.length;
            }
          }
          toolCallCount = nextPending.length;
          if (collectItems) {
            toolCallsPreview = collapsePreview(previewParts.join(' · '), 160);
          }
          pendingCalls = nextPending;
          pendingIdx = 0;
        }

        let paired: PendingCallMeta | null = null;
        if (type === 'GENERIC' && pendingIdx < pendingCalls.length) {
          paired = pendingCalls[pendingIdx]!;
          pendingIdx += 1;
        }
        const isSkillOutput = Boolean(paired?.isSkill);

        const recItems: ContextBrowserItem[] | undefined = collectItems ? [] : undefined;
        if (recItems) {
          if (type === 'CHECKPOINT' && contentChars > 0) {
            recItems.push({
              id: `${seq}:checkpoint_summary`,
              seq,
              stepIndex,
              category: 'checkpoint_summary',
              title: 'Compaction Summary',
              subtitle: `Step #${stepIndex}`,
              preview: collapsePreview(content, 160),
              estimatedTokens: Math.round(contentChars / 4),
              chars: contentChars,
              timestamp,
            });
          } else if (type === 'USER_INPUT' && contentChars > 0) {
            const ui = extractUserInputSummary(content);
            recItems.push({
              id: `${seq}:user_input`,
              seq,
              stepIndex,
              category: 'user_input',
              title: ui.title,
              preview: ui.preview,
              estimatedTokens: Math.round(contentChars / 4),
              chars: contentChars,
              timestamp,
              ...(mediaCount > 0 ? { mediaCount } : {}),
            });
          } else if (type === 'SYSTEM_MESSAGE' && contentChars > 0) {
            const sm = extractSystemMessageSummary(content);
            recItems.push({
              id: `${seq}:system_messages`,
              seq,
              stepIndex,
              category: 'system_messages',
              title: sm.title,
              ...(sm.subtitle ? { subtitle: sm.subtitle } : {}),
              preview: sm.preview,
              estimatedTokens: Math.round(contentChars / 4),
              chars: contentChars,
              timestamp,
            });
          } else if (type === 'PLANNER_RESPONSE') {
            if (contentChars > 0) {
              recItems.push({
                id: `${seq}:assistant_text`,
                seq,
                stepIndex,
                category: 'assistant_text',
                title: 'Assistant reply',
                ...(model ? { subtitle: model } : {}),
                preview: collapsePreview(content, 160),
                estimatedTokens: Math.round(contentChars / 4),
                chars: contentChars,
                timestamp,
              });
            }
            if (thinkingChars > 0) {
              recItems.push({
                id: `${seq}:thinking`,
                seq,
                stepIndex,
                category: 'thinking',
                title: 'Thinking',
                ...(model ? { subtitle: model } : {}),
                preview: collapsePreview(thinkingStr, 160),
                estimatedTokens: Math.round(thinkingChars / 4),
                chars: thinkingChars,
                timestamp,
              });
            }
            if (toolArgsChars > 0) {
              const shownNames = toolCallNames.slice(0, 3).join(', ');
              const extraCount = toolCallNames.length - 3;
              const title = toolCallNames.length > 0
                ? `${shownNames}${extraCount > 0 ? ` +${extraCount} more` : ''}`
                : 'Tool calls';
              recItems.push({
                id: `${seq}:tool_calls`,
                seq,
                stepIndex,
                category: 'tool_calls',
                title,
                subtitle: `${toolCallCount} call${toolCallCount === 1 ? '' : 's'}`,
                preview: toolCallsPreview,
                estimatedTokens: Math.round(toolArgsChars / 4),
                chars: toolArgsChars,
                timestamp,
              });
            }
          } else if (type === 'GENERIC') {
            const totalChars = contentChars + errorChars;
            if (totalChars > 0) {
              const bodyText = content || errorStr;
              if (isSkillOutput) {
                const skillLabel = extractSkillLabel(paired?.fullPath || paired?.target || '');
                recItems.push({
                  id: `${seq}:skills`,
                  seq,
                  stepIndex,
                  category: 'skills',
                  title: `Skill: ${skillLabel}`,
                  ...(paired?.fullPath ? { subtitle: paired.fullPath } : {}),
                  preview: collapsePreview(bodyText, 160),
                  estimatedTokens: Math.round(totalChars / 4),
                  chars: totalChars,
                  timestamp,
                  ...(mediaCount > 0 ? { mediaCount } : {}),
                });
              } else {
                const title = paired
                  ? `${paired.name}${paired.target ? `: ${paired.target}` : ''}`
                  : 'Tool output';
                const subtitle = exitCode !== null && exitCode !== 0 ? `exit ${exitCode}` : undefined;
                recItems.push({
                  id: `${seq}:tool_outputs`,
                  seq,
                  stepIndex,
                  category: 'tool_outputs',
                  title,
                  ...(subtitle ? { subtitle } : {}),
                  preview: collapsePreview(bodyText, 160),
                  estimatedTokens: Math.round(totalChars / 4),
                  chars: totalChars,
                  timestamp,
                  ...(mediaCount > 0 ? { mediaCount } : {}),
                });
              }
            }
          }
        }

        records.push({
          seq,
          stepIndex,
          type,
          contentChars,
          errorChars,
          thinkingChars,
          toolArgsChars,
          mediaCount,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          isSkillOutput,
          ...(recItems && recItems.length > 0 ? { items: recItems } : {}),
        });
      }
    } finally {
      rl.close();
      input.destroy();
    }

    // O(N) reverse pass to discard rewound/undone steps
    let minActive = Infinity;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i]!.stepIndex >= minActive) {
        records[i]!.undone = true;
      } else {
        minActive = records[i]!.stepIndex;
      }
    }

    const active = records.filter((r) => !r.undone);
    if (active.length === 0) {
      const emptyData: ContextCompositionResponse = {
        conversationId: convId,
        actualContextTokens: 0,
        estimatedTranscriptTokens: 0,
        sinceCheckpointStep: null,
        sourceFile,
        mediaCount: 0,
        categories: [],
        items: [],
      };
      if (fileSig) {
        this.compositionCache.delete(convId);
        this.compositionCache.set(convId, { sig: fileSig, data: emptyData });
        while (this.compositionCache.size > MAX_COMPOSITION_CACHE) {
          const oldestKey = this.compositionCache.keys().next().value;
          if (oldestKey) this.compositionCache.delete(oldestKey);
          else break;
        }
      }
      return formatFromCached(emptyData);
    }

    let lastCpIdx = -1;
    for (let i = active.length - 1; i >= 0; i--) {
      if (active[i]!.type === 'CHECKPOINT') {
        lastCpIdx = i;
        break;
      }
    }
    const sinceCheckpointStep = lastCpIdx >= 0 ? active[lastCpIdx]!.stepIndex : null;
    const slice = lastCpIdx >= 0 ? active.slice(lastCpIdx) : active;

    let actualContextTokens = 0;
    for (let i = slice.length - 1; i >= 0; i--) {
      const r = slice[i]!;
      if (r.type === 'CHECKPOINT') {
        actualContextTokens = r.outputTokens;
        break;
      }
      if (r.type === 'PLANNER_RESPONSE' && r.inputTokens + r.cacheReadTokens > 0) {
        actualContextTokens = r.inputTokens + r.cacheReadTokens;
        break;
      }
    }

    const charsByKey: Record<ContextCompositionCategoryKey, number> = {
      tool_outputs: 0,
      system_overhead: 0,
      system_messages: 0,
      tool_calls: 0,
      assistant_text: 0,
      thinking: 0,
      checkpoint_summary: 0,
      skills: 0,
      user_input: 0,
    };
    const itemsByKey: Partial<Record<ContextCompositionCategoryKey, number>> = {};
    const incItem = (key: ContextCompositionCategoryKey) => {
      itemsByKey[key] = (itemsByKey[key] ?? 0) + 1;
    };

    let mediaCount = 0;
    const browserItems: ContextBrowserItem[] = [];
    for (const r of slice) {
      if (r.items) {
        browserItems.push(...r.items);
      }
      if (r.type === 'CHECKPOINT') {
        if (r.contentChars > 0) {
          charsByKey.checkpoint_summary += r.contentChars;
          incItem('checkpoint_summary');
        }
      } else if (r.type === 'USER_INPUT') {
        if (r.contentChars > 0) {
          charsByKey.user_input += r.contentChars;
          incItem('user_input');
        }
        mediaCount += r.mediaCount;
      } else if (r.type === 'PLANNER_RESPONSE') {
        if (r.contentChars > 0) {
          charsByKey.assistant_text += r.contentChars;
          incItem('assistant_text');
        }
        if (r.thinkingChars > 0) {
          charsByKey.thinking += r.thinkingChars;
          incItem('thinking');
        }
        if (r.toolArgsChars > 0) {
          charsByKey.tool_calls += r.toolArgsChars;
          incItem('tool_calls');
        }
      } else if (r.type === 'GENERIC') {
        const total = r.contentChars + r.errorChars;
        if (total > 0) {
          if (r.isSkillOutput) {
            charsByKey.skills += total;
            incItem('skills');
          } else {
            charsByKey.tool_outputs += total;
            incItem('tool_outputs');
          }
        }
        mediaCount += r.mediaCount;
      } else if (r.type === 'SYSTEM_MESSAGE') {
        if (r.contentChars > 0) {
          charsByKey.system_messages += r.contentChars;
          incItem('system_messages');
        }
      }
    }

    const transcriptKeys: ContextCompositionCategoryKey[] = [
      'tool_outputs',
      'system_messages',
      'tool_calls',
      'assistant_text',
      'thinking',
      'checkpoint_summary',
      'skills',
      'user_input',
    ];

    let estimatedTranscriptTokens = 0;
    const estByKey: Partial<Record<ContextCompositionCategoryKey, number>> = {};
    for (const k of transcriptKeys) {
      const est = Math.round(charsByKey[k] / 4);
      estByKey[k] = est;
      estimatedTranscriptTokens += est;
    }

    const overhead = Math.max(0, actualContextTokens - estimatedTranscriptTokens);
    estByKey.system_overhead = overhead;
    const denom = Math.max(actualContextTokens, estimatedTranscriptTokens, 1);

    const categories: ContextCompositionCategory[] = CONTEXT_COMPOSITION_ORDER
      .map((key) => {
        const estimatedTokens = estByKey[key] ?? 0;
        const meta = CONTEXT_COMPOSITION_META[key];
        return {
          key,
          label: meta.label,
          color: meta.color,
          estimatedTokens,
          pct: Math.round((estimatedTokens / denom) * 1000) / 10,
          ...(itemsByKey[key] !== undefined ? { itemCount: itemsByKey[key] } : {}),
        };
      })
      .filter((c) => c.estimatedTokens > 0);

    const baseData: ContextCompositionResponse = {
      conversationId: convId,
      actualContextTokens,
      estimatedTranscriptTokens,
      sinceCheckpointStep,
      sourceFile,
      mediaCount,
      categories,
      items: browserItems,
    };

    if (fileSig) {
      this.compositionCache.delete(convId);
      this.compositionCache.set(convId, { sig: fileSig, data: baseData });
      while (this.compositionCache.size > MAX_COMPOSITION_CACHE) {
        const oldestKey = this.compositionCache.keys().next().value;
        if (oldestKey) this.compositionCache.delete(oldestKey);
        else break;
      }
    }

    return formatFromCached(baseData);
  }

  getMinimap(
    convId: string,
    opts?: { includeUndone?: boolean },
  ): { minimap: StepMinimapItem[]; undoneCount: number } | null {
    if (!this.assertValidConvId(convId)) return null;
    const parsed = this.loadParsed(convId);
    const minimap = opts?.includeUndone ? parsed.minimap : parsed.minimap.filter((m) => !m.undone);
    return { minimap, undoneCount: parsed.undoneCount };
  }

  resolveMessageStep(
    targetConvId: string,
    opts: { direction: 'received' | 'sent'; peerId: string; timestamp?: string; snippet?: string },
  ): ResolveMessageStepResponse | null {
    if (!this.assertValidConvId(targetConvId) || !this.assertValidConvId(opts.peerId)) return null;
    const allSteps = this.loadParsed(targetConvId).steps;
    const norm = (raw: string) => raw.replace(/\s+/g, ' ').trim().toLowerCase();
    const normSnippet = opts.snippet ? norm(opts.snippet).slice(0, 80) : '';
    const targetMs = opts.timestamp ? Date.parse(opts.timestamp) : NaN;

    interface Candidate {
      step: StepItem;
      snippetMatch: boolean;
      timeDiffMs: number;
      signedDeltaMs: number;
    }

    const collectCandidates = (pool: StepItem[]): Candidate[] => {
      const out: Candidate[] = [];
      const peerLower = opts.peerId.toLowerCase();

      if (opts.direction === 'received') {
        for (const s of pool) {
          if (s.type !== 'SYSTEM_MESSAGE' || !s.content.includes('[Message]')) continue;
          const senderMatch = /sender=([^\s\]]+)/i.exec(s.content);
          if (!senderMatch?.[1] || senderMatch[1].toLowerCase() !== peerLower) continue;

          const tsMatch = /timestamp=([^ \n]+)/i.exec(s.content);
          const bodyMatch = /content=([\s\S]*)$/i.exec(s.content);
          const msgMs = tsMatch?.[1] ? Date.parse(tsMatch[1]) : (s.createdAt ? Date.parse(s.createdAt) : NaN);
          const signedDeltaMs = Number.isFinite(targetMs) && Number.isFinite(msgMs) ? msgMs - targetMs : NaN;
          const timeDiffMs = Number.isFinite(signedDeltaMs) ? Math.abs(signedDeltaMs) : Infinity;

          const normContent = bodyMatch?.[1] ? norm(bodyMatch[1]) : norm(s.content);
          const snippetMatch =
            normSnippet.length > 0 &&
            (normContent.startsWith(normSnippet) || (normSnippet.length >= 12 && normContent.includes(normSnippet)));

          out.push({ step: s, snippetMatch, timeDiffMs, signedDeltaMs });
        }
      } else {
        const resultBySeq = new Map<number, StepItem>();
        for (const s of pool) resultBySeq.set(s.seq, s);

        for (const s of pool) {
          if (s.type !== 'PLANNER_RESPONSE' || s.toolCalls.length === 0) continue;
          for (let idx = 0; idx < s.toolCalls.length; idx++) {
            const tc = s.toolCalls[idx]!;
            if (tc.name !== 'send_message') continue;
            const recipient = unwrapArgString(tc.args?.Recipient);
            if (!recipient || recipient.toLowerCase() !== peerLower) continue;

            const msgText = unwrapArgString(tc.args?.Message);
            const normMsg = norm(msgText);
            const snippetMatch =
              normSnippet.length > 0 &&
              (normMsg.startsWith(normSnippet) || (normSnippet.length >= 12 && normMsg.includes(normSnippet)));

            let refMs = s.createdAt ? Date.parse(s.createdAt) : NaN;
            const resMeta = s.pairedResultSteps?.[idx];
            if (resMeta?.completedAt) {
              const parsed = Date.parse(resMeta.completedAt);
              if (Number.isFinite(parsed)) refMs = parsed;
            } else if (resMeta) {
              const resStep = resultBySeq.get(resMeta.seq);
              const completedM = resStep?.content
                ? /Completed At:\s*(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/i.exec(resStep.content)
                : null;
              if (completedM?.[1]) {
                const parsed = Date.parse(completedM[1]);
                if (Number.isFinite(parsed)) refMs = parsed;
              }
            }
            const signedDeltaMs = Number.isFinite(targetMs) && Number.isFinite(refMs) ? refMs - targetMs : NaN;
            const timeDiffMs = Number.isFinite(signedDeltaMs) ? Math.abs(signedDeltaMs) : Infinity;
            out.push({ step: s, snippetMatch, timeDiffMs, signedDeltaMs });
          }
        }
      }
      return out;
    };

    const pickBest = (candidates: Candidate[]): StepItem | null => {
      if (candidates.length === 0) return null;
      const snippetHits = candidates.filter((c) => c.snippetMatch);
      if (snippetHits.length > 0) {
        const within60s = snippetHits.filter((c) => c.timeDiffMs <= 60_000);
        const ranked = (within60s.length > 0 ? within60s : snippetHits).sort((a, b) => a.timeDiffMs - b.timeDiffMs);
        return ranked[0]!.step;
      }
      const closeHits = candidates
        .filter((c) =>
          opts.direction === 'received'
            ? Number.isFinite(c.signedDeltaMs) && c.signedDeltaMs >= -5_000 && c.signedDeltaMs <= 60_000
            : c.timeDiffMs <= 15_000,
        )
        .sort((a, b) => a.timeDiffMs - b.timeDiffMs);
      return closeHits[0]?.step ?? null;
    };

    const activePool = allSteps.filter((s) => !s.undone);
    const best = pickBest(collectCandidates(activePool)) ?? pickBest(collectCandidates(allSteps.filter((s) => s.undone)));

    return {
      conversationId: targetConvId,
      matched: Boolean(best),
      stepIndex: best?.stepIndex ?? null,
      seq: best?.seq ?? null,
    };
  }

  getSteps(
    convId: string,
    opts: {
      offset?: number;
      limit?: number;
      type?: string;
      search?: string;
      errorsOnly?: boolean;
      includeNonZeroExits?: boolean;
      order?: 'asc' | 'desc';
      includeMinimap?: boolean;
      includeUndone?: boolean;
      undoneOnly?: boolean;
      stepIndex?: number;
      seq?: number;
      full?: boolean;
    },
  ): StepsResponse | null {
    if (!this.assertValidConvId(convId)) return null;

    const { steps: allPaired, minimap: allMinimap, undoneCount, searchTextBySeq } = this.loadParsed(convId);
    const includeUndone = Boolean(opts.includeUndone || opts.undoneOnly);
    const visibleMinimap = includeUndone ? allMinimap : allMinimap.filter((m) => !m.undone);

    if (opts.seq !== undefined) {
      const found = allPaired.find((s) => s.seq === opts.seq);
      return {
        conversationId: convId,
        totalSteps: found ? 1 : 0,
        offset: 0,
        limit: 1,
        steps: found ? [found] : [],
        minimap: opts.includeMinimap ? visibleMinimap : undefined,
        undoneCount,
        isFull: false,
      };
    }

    if (typeof opts.stepIndex === 'number') {
      // Prefer the last active (!undone) revision, falling back to the last matching stepIndex
      let found: StepItem | undefined;
      for (let i = allPaired.length - 1; i >= 0; i--) {
        const s = allPaired[i]!;
        if (s.stepIndex === opts.stepIndex && !s.undone) {
          found = s;
          break;
        }
      }
      if (!found) {
        for (let i = allPaired.length - 1; i >= 0; i--) {
          const s = allPaired[i]!;
          if (s.stepIndex === opts.stepIndex) {
            found = s;
            break;
          }
        }
      }
      return {
        conversationId: convId,
        totalSteps: found ? 1 : 0,
        offset: 0,
        limit: 1,
        steps: found ? [found] : [],
        minimap: opts.includeMinimap ? visibleMinimap : undefined,
        undoneCount,
        isFull: false,
      };
    }

    const typeFilter = opts.type?.trim().toUpperCase() || '';
    const searchLower = opts.search?.trim().toLowerCase() || '';
    const exactStepMatch = searchLower ? /^(?:#(\d+)|step\s*#?(\d+))$/.exec(searchLower) : null;
    const exactStepNum = exactStepMatch
      ? Number.parseInt(exactStepMatch[1] ?? exactStepMatch[2]!, 10)
      : null;
    const bareStepNum =
      exactStepNum === null && /^\d+$/.test(searchLower) ? Number.parseInt(searchLower, 10) : null;
    const errorsOnly = Boolean(opts.errorsOnly);
    const includeNonZeroExits = opts.includeNonZeroExits !== false;

    const baseSteps = opts.undoneOnly
      ? allPaired.filter((s) => s.undone)
      : includeUndone
        ? allPaired
        : allPaired.filter((s) => !s.undone);
    let executionErrorCount = 0;
    let nonZeroExitCount = 0;
    for (const s of baseSteps) {
      if (isExecutionError(s)) executionErrorCount += 1;
      else if (isNonZeroExit(s)) nonZeroExitCount += 1;
    }

    const filtered = baseSteps.filter((s) => {
      if (typeFilter && s.type.toUpperCase() !== typeFilter) return false;
      if (errorsOnly) {
        if (includeNonZeroExits ? !isStepError(s) : !isExecutionError(s)) return false;
      }
      if (searchLower) {
        if (exactStepNum !== null) {
          if (s.stepIndex !== exactStepNum) return false;
        } else if (bareStepNum !== null) {
          if (s.stepIndex !== bareStepNum) {
            const hay = searchTextBySeq.get(s.seq) ?? '';
            if (!hay.includes(searchLower)) return false;
          }
        } else {
          const hay = searchTextBySeq.get(s.seq) ?? '';
          if (!hay.includes(searchLower)) return false;
        }
      }
      return true;
    });

    const order: 'asc' | 'desc' = opts.order === 'desc' ? 'desc' : 'asc';
    let ordered = order === 'desc' ? [...filtered].reverse() : filtered;
    if (bareStepNum !== null && ordered.length > 1) {
      const exactHits = ordered.filter((s) => s.stepIndex === bareStepNum);
      if (exactHits.length > 0 && exactHits.length < ordered.length) {
        ordered = [...exactHits, ...ordered.filter((s) => s.stepIndex !== bareStepNum)];
      }
    }

    const limit = Math.max(1, Math.min(200, opts.limit ?? 80));
    const defaultOffset = order === 'desc' ? 0 : Math.max(0, ordered.length - limit);
    const offset = Math.max(0, opts.offset !== undefined && Number.isFinite(opts.offset) ? opts.offset : defaultOffset);

    return {
      conversationId: convId,
      totalSteps: ordered.length,
      offset,
      limit,
      order,
      steps: ordered.slice(offset, offset + limit),
      minimap: opts.includeMinimap ? visibleMinimap : undefined,
      undoneCount,
      executionErrorCount,
      nonZeroExitCount,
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

  private loadDiskMessages(convId: string): DiskMessagesCacheEntry {
    const msgDir = join(this.appDataDir, 'brain', convId, '.system_generated', 'messages');
    if (!existsSync(msgDir)) {
      this.diskMessagesCache.delete(convId);
      return { sig: '', items: [], byId: new Map() };
    }

    let dirMtimeMs = 0;
    let fileNames: string[] = [];
    try {
      dirMtimeMs = statSync(msgDir).mtimeMs;
      fileNames = readdirSync(msgDir).filter((f) => f.endsWith('.json') && f !== 'read.json');
    } catch {
      return { sig: '', items: [], byId: new Map() };
    }

    const readJsonPath = join(msgDir, 'read.json');
    let readMtimeMs = 0;
    try {
      if (existsSync(readJsonPath)) readMtimeMs = statSync(readJsonPath).mtimeMs;
    } catch {
      readMtimeMs = 0;
    }

    const undeliveredDir = join(msgDir, 'undelivered');
    let undeliveredMtimeMs = 0;
    let undeliveredFiles: string[] = [];
    try {
      if (existsSync(undeliveredDir)) {
        undeliveredMtimeMs = statSync(undeliveredDir).mtimeMs;
        undeliveredFiles = readdirSync(undeliveredDir);
      }
    } catch {
      undeliveredMtimeMs = 0;
      undeliveredFiles = [];
    }

    const sig = `${convId}:${dirMtimeMs}:${fileNames.length}:${readMtimeMs}:${undeliveredMtimeMs}:${undeliveredFiles.length}`;
    const cached = this.diskMessagesCache.get(convId);
    if (cached && cached.sig === sig) {
      this.diskMessagesCache.delete(convId);
      this.diskMessagesCache.set(convId, cached);
      return cached;
    }

    let readMap: Record<string, boolean> = {};
    if (readMtimeMs > 0) {
      try {
        readMap = JSON.parse(readFileSync(readJsonPath, 'utf-8')) as Record<string, boolean>;
      } catch {
        readMap = {};
      }
    }

    const undeliveredSet = new Set<string>();
    for (const f of undeliveredFiles) {
      undeliveredSet.add(f.replace(/\.json$/, ''));
    }

    const items: DiskMessageRecord[] = [];
    const byId = new Map<string, DiskMessageRecord>();
    for (const f of fileNames) {
      try {
        const raw = JSON.parse(readFileSync(join(msgDir, f), 'utf-8')) as {
          id?: string;
          sender?: string;
          recipient?: string;
          priority?: string;
          timestamp?: string;
          content?: string;
          renderDetails?: { messageTitle?: string };
          sourceMetadata?: { conversationId?: string; stepIndex?: number };
        };
        const id = raw.id || f.slice(0, -5);
        const rec: DiskMessageRecord = {
          id,
          sender: raw.sender || 'unknown',
          recipient: raw.recipient || convId,
          priority: raw.priority || 'MESSAGE_PRIORITY_NORMAL',
          timestamp: raw.timestamp || '',
          title: raw.renderDetails?.messageTitle ?? null,
          content: typeof raw.content === 'string' ? raw.content : '',
          read: Boolean(readMap[id]),
          undelivered: undeliveredSet.has(id),
          sourceConversationId:
            typeof raw.sourceMetadata?.conversationId === 'string'
              ? raw.sourceMetadata.conversationId
              : null,
          sourceStepIndex:
            typeof raw.sourceMetadata?.stepIndex === 'number'
              ? raw.sourceMetadata.stepIndex
              : null,
        };
        items.push(rec);
        byId.set(id, rec);
      } catch {
        // ignore malformed file
      }
    }

    items.sort((a, b) => parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp) || b.id.localeCompare(a.id));
    const entry: DiskMessagesCacheEntry = { sig, items, byId };
    this.diskMessagesCache.set(convId, entry);
    while (this.diskMessagesCache.size > MAX_DISK_MESSAGES_CACHE) {
      const oldestKey = this.diskMessagesCache.keys().next().value;
      if (oldestKey !== undefined) this.diskMessagesCache.delete(oldestKey);
      else break;
    }
    return entry;
  }

  listMessages(convId: string): AgentMessageItem[] | null {
    if (!this.assertValidConvId(convId)) return null;
    const disk = this.loadDiskMessages(convId);
    return disk.items.map((m) => ({
      id: m.id,
      sender: m.sender,
      recipient: m.recipient,
      priority: m.priority,
      timestamp: m.timestamp,
      title: m.title,
      content: m.content,
      read: m.read,
      undelivered: m.undelivered,
    }));
  }

  listUnifiedMessages(
    convId: string,
    opts?: ListUnifiedMessagesOptions,
    swarmCtx?: SwarmMessageContext,
  ): MessagesResponse | null {
    if (!this.assertValidConvId(convId)) return null;
    const includeUndone = Boolean(opts?.includeUndone);
    const { steps: allSteps } = this.loadParsed(convId);
    const disk = this.loadDiskMessages(convId);

    const stepBySeq = new Map<number, StepItem>();
    for (const s of allSteps) stepBySeq.set(s.seq, s);

    // Index disk messages by (ts19, sender) for exact deduplication against SYSTEM_MESSAGE blocks
    const diskByTsSender = new Map<string, DiskMessageRecord[]>();
    for (const d of disk.items) {
      const k = `${timestampKey19(d.timestamp)}\0${d.sender.toLowerCase()}`;
      const list = diskByTsSender.get(k);
      if (list) list.push(d);
      else diskByTsSender.set(k, [d]);
    }
    // Sort bucket oldest-first so FIFO matching aligns with chronological transcript order
    for (const list of diskByTsSender.values()) {
      list.sort((a, b) => parseTimestampMs(a.timestamp) - parseTimestampMs(b.timestamp) || a.id.localeCompare(b.id));
    }

    const usedDiskIds = new Set<string>();
    const claimDiskMessage = (ts: string, sender: string, snippet: string): DiskMessageRecord | undefined => {
      const k = `${timestampKey19(ts)}\0${sender.toLowerCase()}`;
      const bucket = diskByTsSender.get(k);
      if (!bucket || bucket.length === 0) return undefined;
      const available = bucket.filter((d) => !usedDiskIds.has(d.id));
      if (available.length === 0) return undefined;
      if (available.length > 1 && snippet) {
        const probe = snippet.trim().slice(0, 48).toLowerCase();
        if (probe) {
          const hit = available.find((d) => d.content.trim().toLowerCase().startsWith(probe));
          if (hit) {
            usedDiskIds.add(hit.id);
            return hit;
          }
        }
      }
      const picked = available[0]!;
      usedDiskIds.add(picked.id);
      return picked;
    };

    const collected: UnifiedMessageItem[] = [];
    const emitOrderById = new Map<string, number>();
    let emitSeq = 0;
    const pushItem = (item: UnifiedMessageItem) => {
      emitOrderById.set(item.id, emitSeq++);
      collected.push(item);
    };

    // Contiguous work-trace accumulator (thinking + non-message tool calls between visible messages)
    interface PendingWork {
      tools: WorkTraceToolItem[];
      thoughts: WorkTraceThoughtItem[];
      startStepIndex: number;
      endStepIndex: number;
      startSeq: number;
      endSeq: number;
      startMs: number;
      endMs: number;
      lastTimestamp: string;
      model: string | null;
      undone: boolean;
    }
    let pendingWork: PendingWork | null = null;

    const touchWorkTiming = (work: PendingWork, ts: string) => {
      const ms = parseTimestampMs(ts);
      if (ms > 0) {
        if (work.startMs === 0 || ms < work.startMs) work.startMs = ms;
        if (ms > work.endMs) work.endMs = ms;
        if (!work.lastTimestamp || ms >= parseTimestampMs(work.lastTimestamp)) {
          work.lastTimestamp = ts;
        }
      }
    };

    const ensurePendingWork = (s: StepItem): PendingWork => {
      const isUndone = Boolean(s.undone);
      if (pendingWork && pendingWork.undone !== isUndone) {
        flushPendingWork();
      }
      if (!pendingWork) {
        pendingWork = {
          tools: [],
          thoughts: [],
          startStepIndex: s.stepIndex,
          endStepIndex: s.stepIndex,
          startSeq: s.seq,
          endSeq: s.seq,
          startMs: 0,
          endMs: 0,
          lastTimestamp: s.createdAt || '',
          model: s.model ?? null,
          undone: isUndone,
        };
      } else {
        if (s.stepIndex < pendingWork.startStepIndex) pendingWork.startStepIndex = s.stepIndex;
        if (s.stepIndex > pendingWork.endStepIndex) pendingWork.endStepIndex = s.stepIndex;
        if (s.seq < pendingWork.startSeq) pendingWork.startSeq = s.seq;
        if (s.seq > pendingWork.endSeq) pendingWork.endSeq = s.seq;
        if (s.model) pendingWork.model = s.model;
      }
      touchWorkTiming(pendingWork, s.createdAt || '');
      return pendingWork;
    };

    const flushPendingWork = () => {
      if (!pendingWork) return;
      const w = pendingWork;
      pendingWork = null;
      if (w.tools.length === 0 && w.thoughts.length === 0) return;
      const errorCount = w.tools.reduce((acc, t) => acc + (t.isError ? 1 : 0), 0);
      const summary = buildWorkSummary(w.tools, w.thoughts);
      const durationMs = w.startMs > 0 && w.endMs > w.startMs ? w.endMs - w.startMs : null;
      const workTrace: WorkTraceData = {
        durationMs,
        startStepIndex: w.startStepIndex,
        endStepIndex: w.endStepIndex,
        summary,
        tools: w.tools,
        thoughts: w.thoughts,
        errorCount,
      };
      pushItem({
        id: `work:${w.startSeq}`,
        channel: 'work',
        direction: 'sent',
        kind: 'work_trace',
        timestamp: w.lastTimestamp,
        sender: 'agent',
        recipient: 'agent',
        peerId: null,
        peerStepIndex: null,
        title: summary,
        content: '',
        contentLength: 0,
        truncated: false,
        stepIndex: w.startStepIndex,
        seq: w.startSeq,
        ...(w.undone ? { undone: true } : {}),
        ...(w.model ? { model: w.model } : {}),
        workTrace,
      });
    };

    // Process active steps first so disk messages always bind to non-undone transcript steps when both exist
    const orderedSteps = [
      ...allSteps.filter((s) => !s.undone),
      ...(includeUndone ? allSteps.filter((s) => s.undone) : []),
    ];
    // Map paired GENERIC tool-result stepIndex -> emitted message card id (sourceMetadata.stepIndex points to the GENERIC step)
    const resultStepToMsgId = new Map<number, string>();
    const recordResultStep = (resMeta: { stepIndex: number } | undefined, msgId: string) => {
      if (resMeta && !resultStepToMsgId.has(resMeta.stepIndex)) {
        resultStepToMsgId.set(resMeta.stepIndex, msgId);
      }
    };

    let prevUndonePhase = false;
    for (const s of orderedSteps) {
      const isUndone = Boolean(s.undone);
      if (isUndone !== prevUndonePhase) {
        flushPendingWork();
        prevUndonePhase = isUndone;
      }
      const stepTs = s.createdAt || '';

      if (s.type === 'GENERIC') {
        const curWork = pendingWork as PendingWork | null;
        if (curWork && curWork.undone === isUndone) {
          if (s.stepIndex > curWork.endStepIndex) curWork.endStepIndex = s.stepIndex;
          if (s.seq > curWork.endSeq) curWork.endSeq = s.seq;
          touchWorkTiming(curWork, stepTs);
        }
        continue;
      }

      if (s.type === 'USER_INPUT') {
        flushPendingWork();
        const rawUserContent = s.content;
        const contentTruncated = s.truncatedFields.includes('content');
        pushItem({
          id: `step:${s.seq}`,
          channel: 'user_agent',
          direction: 'received',
          kind: 'user_input',
          timestamp: stepTs,
          sender: 'user',
          recipient: 'agent',
          peerId: null,
          peerStepIndex: null,
          title: null,
          content: rawUserContent,
          contentLength: rawUserContent.length,
          truncated: contentTruncated,
          stepIndex: s.stepIndex,
          seq: s.seq,
          ...(isUndone ? { undone: true } : {}),
          ...(s.mediaCount > 0 ? { mediaCount: s.mediaCount } : {}),
          ...(s.mediaPaths.length > 0 ? { mediaPaths: s.mediaPaths } : {}),
        });
        continue;
      }

      if (s.type === 'PLANNER_RESPONSE') {
        // 1. Capture thinking trace BEFORE any reply or message tool call emitted by this step
        if (s.thinking && s.thinking.trim().length > 0) {
          const w = ensurePendingWork(s);
          const rawThought = s.thinking.trim();
          const thoughtTruncated =
            s.truncatedFields.includes('thinking') || rawThought.length > THOUGHT_PREVIEW_MAX_CHARS;
          w.thoughts.push({
            stepIndex: s.stepIndex,
            seq: s.seq,
            text:
              rawThought.length > THOUGHT_PREVIEW_MAX_CHARS
                ? rawThought.slice(0, THOUGHT_PREVIEW_MAX_CHARS)
                : rawThought,
            charCount: rawThought.length,
            truncated: thoughtTruncated,
            ...(s.model ? { model: s.model } : {}),
          });
        }

        // 2. Capture non-message tool calls into pending work
        for (let idx = 0; idx < s.toolCalls.length; idx++) {
          const tc = s.toolCalls[idx]!;
          if (isMessageToolCall(tc)) continue;
          const resMeta = s.pairedResultSteps?.[idx];
          const resStep = resMeta ? stepBySeq.get(resMeta.seq) : undefined;
          const w = ensurePendingWork(s);
          w.tools.push(summarizeWorkToolCall(tc, s, resStep, resMeta));
          if (resMeta?.completedAt) touchWorkTiming(w, resMeta.completedAt);
          if (resStep) {
            if (resStep.stepIndex > w.endStepIndex) w.endStepIndex = resStep.stepIndex;
            if (resStep.seq > w.endSeq) w.endSeq = resStep.seq;
            touchWorkTiming(w, resStep.createdAt || '');
          }
        }

        // 3. Emit visible reply prose (flush work first so work appears right before the reply)
        const contentTruncated = s.truncatedFields.includes('content');
        if (s.content.trim().length > 0) {
          flushPendingWork();
          pushItem({
            id: `step:${s.seq}`,
            channel: 'user_agent',
            direction: 'sent',
            kind: 'agent_reply',
            timestamp: stepTs,
            sender: 'agent',
            recipient: 'user',
            peerId: null,
            peerStepIndex: null,
            title: null,
            content: s.content,
            contentLength: s.content.length,
            truncated: contentTruncated,
            stepIndex: s.stepIndex,
            seq: s.seq,
            ...(isUndone ? { undone: true } : {}),
            ...(s.model ? { model: s.model } : {}),
            ...(s.toolCalls.length > 0 ? { hasToolCalls: true } : {}),
          });
        }

        // 4. Emit communication tool calls (flush work first so work precedes sent peer/swarm message)
        const tcTruncated = s.truncatedFields.includes('tool_calls');
        for (let idx = 0; idx < s.toolCalls.length; idx++) {
          const tc = s.toolCalls[idx]!;
          if (!isMessageToolCall(tc)) continue;
          const resMeta = s.pairedResultSteps?.[idx];
          const tcTs = stepTs || resMeta?.completedAt || '';

          if (tc.name === 'send_message') {
            flushPendingWork();
            const recipient = unwrapArgString(tc.args?.Recipient).trim();
            const message = unwrapArgString(tc.args?.Message);
            const peerId = CONV_UUID_RE.test(recipient) ? recipient : null;
            const msgId = `step:${s.seq}:tc:${idx}`;
            recordResultStep(resMeta, msgId);
            pushItem({
              id: msgId,
              channel: 'peer',
              direction: 'sent',
              kind: 'send_message',
              timestamp: tcTs,
              sender: 'agent',
              recipient: recipient || 'peer',
              peerId,
              peerStepIndex: null,
              title: null,
              content: message,
              contentLength: message.length,
              truncated: tcTruncated,
              stepIndex: s.stepIndex,
              seq: s.seq,
              ...(isUndone ? { undone: true } : {}),
            });
          } else if (tc.name === 'invoke_subagent') {
            flushPendingWork();
            const prompt = unwrapArgString(tc.args?.Prompt);
            const role = unwrapArgString(tc.args?.Role).trim();
            const typeName = unwrapArgString(tc.args?.TypeName).trim();
            const model = unwrapArgString(tc.args?.Model).trim() || null;
            let peerId: string | null = null;
            if (resMeta) {
              const resStep = stepBySeq.get(resMeta.seq);
              const convMatch = resStep?.content ? SPAWNED_CONV_ID_RE.exec(resStep.content) : null;
              if (convMatch?.[1]) peerId = convMatch[1];
            }
            const peerName = role || typeName || null;
            const title = role ? `Spawned ${role}` : `Spawned ${typeName || 'subagent'}`;
            const msgId = `step:${s.seq}:tc:${idx}`;
            recordResultStep(resMeta, msgId);
            pushItem({
              id: msgId,
              channel: 'peer',
              direction: 'sent',
              kind: 'invoke_subagent',
              timestamp: tcTs,
              sender: 'agent',
              recipient: peerId || peerName || 'subagent',
              peerId,
              ...(peerName ? { peerName } : {}),
              peerStepIndex: null,
              title,
              content: prompt,
              contentLength: prompt.length,
              truncated: tcTruncated,
              stepIndex: s.stepIndex,
              seq: s.seq,
              ...(isUndone ? { undone: true } : {}),
              ...(model ? { model } : {}),
            });
          } else if (tc.name === 'post_message') {
            flushPendingWork();
            const text = unwrapArgString(tc.args?.text);
            const explicitChannel = unwrapArgString(tc.args?.channel).trim();
            const chanTagMatch = SWARM_CHANNEL_TAG_RE.exec(text.trim());
            const selfAuthor = swarmCtx?.selfAgentName ?? null;
            const matchedBoard = matchSwarmBoardEntry(swarmCtx, selfAuthor, text, tcTs);
            const swarmChannel =
              matchedBoard?.channel || explicitChannel || chanTagMatch?.[1] || 'general';
            const msgId = `step:${s.seq}:tc:${idx}`;
            recordResultStep(resMeta, msgId);
            pushItem({
              id: msgId,
              channel: 'peer',
              direction: 'sent',
              kind: 'swarm_post',
              timestamp: tcTs,
              sender: 'agent',
              recipient: 'swarm-board',
              peerId: null,
              peerStepIndex: null,
              title: null,
              content: text,
              contentLength: text.length,
              truncated: tcTruncated,
              stepIndex: s.stepIndex,
              seq: s.seq,
              ...(isUndone ? { undone: true } : {}),
              swarmAuthor: selfAuthor,
              swarmChannel,
              ...(matchedBoard ? { swarmBoardId: matchedBoard.seq } : {}),
            });
          } else if (tc.name === 'swarm' && unwrapArgString(tc.args?.action).trim() === 'add') {
            const name = unwrapArgString(tc.args?.name).trim();
            const brief = unwrapArgString(tc.args?.brief);
            if (!brief.trim()) continue;
            flushPendingWork();
            const model = unwrapArgString(tc.args?.model).trim() || null;
            const peerId = lookupSwarmMemberId(swarmCtx, name);
            const selfAuthor = swarmCtx?.selfAgentName ?? null;
            const matchedBoard = matchSwarmBoardEntry(swarmCtx, selfAuthor, brief, tcTs);
            const msgId = `step:${s.seq}:tc:${idx}`;
            recordResultStep(resMeta, msgId);
            pushItem({
              id: msgId,
              channel: 'peer',
              direction: 'sent',
              kind: 'swarm_add',
              timestamp: tcTs,
              sender: 'agent',
              recipient: peerId || (name ? `@${name}` : 'swarm-worker'),
              peerId,
              ...(name ? { peerName: name } : {}),
              peerStepIndex: null,
              title: null,
              content: brief,
              contentLength: brief.length,
              truncated: tcTruncated,
              stepIndex: s.stepIndex,
              seq: s.seq,
              ...(isUndone ? { undone: true } : {}),
              ...(model ? { model } : {}),
              swarmAuthor: selfAuthor,
              swarmChannel: matchedBoard?.channel || 'general',
              ...(matchedBoard ? { swarmBoardId: matchedBoard.seq } : {}),
            });
          }
        }
        continue;
      }

      if (s.type === 'SYSTEM_MESSAGE') {
        const blocks = parseSystemMessageBlocks(s.content);
        const contentTruncated = s.truncatedFields.includes('content');

        if (blocks.length > 0) {
          for (let idx = 0; idx < blocks.length; idx++) {
            const block = blocks[idx]!;
            const diskMatch = claimDiskMessage(block.timestamp, block.sender, block.content);
            const rawContent = diskMatch ? diskMatch.content : block.content;
            const classified = classifyReceivedMessage({
              sender: diskMatch?.sender ?? block.sender,
              recipient: diskMatch?.recipient ?? 'agent',
              content: rawContent,
              title: diskMatch?.title ?? null,
              sourceConversationId: diskMatch?.sourceConversationId ?? null,
              sourceStepIndex: diskMatch?.sourceStepIndex ?? null,
              undelivered: diskMatch?.undelivered ?? false,
              read: diskMatch?.read ?? true,
              swarmCtx,
            });
            if (classified.skip) continue;

            // Only flush work on visible conversation/peer interrupts (task notifications mid-work shouldn't split a work run)
            if (classified.channel === 'user_agent' || classified.channel === 'peer') {
              flushPendingWork();
            }

            const isTruncatedFromTranscript = !diskMatch && !classified.fromSwarmBoard && contentTruncated;
            pushItem({
              id: diskMatch ? diskMatch.id : `step:${s.seq}:sys:${idx}`,
              channel: classified.channel,
              direction: 'received',
              kind: classified.kind,
              timestamp: diskMatch?.timestamp || block.timestamp || stepTs,
              sender: diskMatch?.sender ?? block.sender,
              recipient: diskMatch?.recipient ?? 'agent',
              peerId: classified.peerId,
              ...(classified.peerName ? { peerName: classified.peerName } : {}),
              peerStepIndex: classified.peerStepIndex,
              title: classified.title,
              content: classified.content,
              contentLength: classified.content.length,
              truncated: isTruncatedFromTranscript,
              stepIndex: s.stepIndex,
              seq: s.seq,
              ...(isUndone ? { undone: true } : {}),
              priority: diskMatch?.priority ?? block.priority,
              ...(diskMatch ? { read: diskMatch.read, undelivered: diskMatch.undelivered } : {}),
              ...(classified.swarmBoardId !== null ? { swarmBoardId: classified.swarmBoardId } : {}),
              ...(classified.swarmChannel !== null ? { swarmChannel: classified.swarmChannel } : {}),
              ...(classified.swarmAuthor !== null ? { swarmAuthor: classified.swarmAuthor } : {}),
            });
          }
        } else if (s.content.trim().length > 0) {
          const classified = classifyReceivedMessage({
            sender: 'system',
            recipient: 'agent',
            content: s.content,
            title: null,
            sourceConversationId: null,
            sourceStepIndex: null,
            undelivered: false,
            read: true,
            swarmCtx,
          });
          if (!classified.skip) {
            if (classified.channel === 'user_agent' || classified.channel === 'peer') {
              flushPendingWork();
            }
            pushItem({
              id: `step:${s.seq}:sys:0`,
              channel: classified.channel,
              direction: 'received',
              kind: classified.kind,
              timestamp: stepTs,
              sender: 'system',
              recipient: 'agent',
              peerId: classified.peerId,
              ...(classified.peerName ? { peerName: classified.peerName } : {}),
              peerStepIndex: classified.peerStepIndex,
              title: classified.title,
              content: classified.content,
              contentLength: classified.content.length,
              truncated: !classified.fromSwarmBoard && contentTruncated,
              stepIndex: s.stepIndex,
              seq: s.seq,
              ...(isUndone ? { undone: true } : {}),
              ...(classified.swarmBoardId !== null ? { swarmBoardId: classified.swarmBoardId } : {}),
              ...(classified.swarmChannel !== null ? { swarmChannel: classified.swarmChannel } : {}),
              ...(classified.swarmAuthor !== null ? { swarmAuthor: classified.swarmAuthor } : {}),
            });
          }
        }
      }
    }
    flushPendingWork();

    // Emit any disk messages not yet matched to an active transcript step (undelivered or rewound-only)
    for (const d of disk.items) {
      if (usedDiskIds.has(d.id)) continue;
      const classified = classifyReceivedMessage({
        sender: d.sender,
        recipient: d.recipient,
        content: d.content,
        title: d.title,
        sourceConversationId: d.sourceConversationId,
        sourceStepIndex: d.sourceStepIndex,
        undelivered: d.undelivered,
        read: d.read,
        swarmCtx,
      });
      if (classified.skip) continue;
      pushItem({
        id: d.id,
        channel: classified.channel,
        direction: 'received',
        kind: classified.kind,
        timestamp: d.timestamp,
        sender: d.sender,
        recipient: d.recipient,
        peerId: classified.peerId,
        ...(classified.peerName ? { peerName: classified.peerName } : {}),
        peerStepIndex: classified.peerStepIndex,
        title: classified.title,
        content: classified.content,
        contentLength: classified.content.length,
        truncated: false,
        stepIndex: null,
        seq: null,
        priority: d.priority,
        read: d.read,
        undelivered: d.undelivered,
        ...(classified.swarmBoardId !== null ? { swarmBoardId: classified.swarmBoardId } : {}),
        ...(classified.swarmChannel !== null ? { swarmChannel: classified.swarmChannel } : {}),
        ...(classified.swarmAuthor !== null ? { swarmAuthor: classified.swarmAuthor } : {}),
      });
    }

    // Compute counts and peer summaries on the includeUndone-scoped list (before filters)
    const counts = {
      all: 0,
      conversations: 0,
      user_agent: 0,
      peer: 0,
      task: 0,
      system: 0,
      work: 0,
      sent: 0,
      received: 0,
      unread: 0,
      undelivered: 0,
    };

    const peerMap = new Map<string, MessagesPeerSummary>();
    for (const m of collected) {
      if (m.channel === 'work') {
        counts.work += 1;
        continue;
      }
      counts.all += 1;
      counts[m.channel] += 1;
      if (m.channel === 'user_agent' || m.channel === 'peer') counts.conversations += 1;
      counts[m.direction] += 1;
      if (m.undelivered === true) counts.undelivered += 1;
      else if (m.read === false) counts.unread += 1;

      if (m.peerId) {
        let agg = peerMap.get(m.peerId);
        if (!agg) {
          agg = {
            peerId: m.peerId,
            label: m.peerName ?? null,
            sentCount: 0,
            receivedCount: 0,
            lastTimestamp: m.timestamp,
          };
          peerMap.set(m.peerId, agg);
        }
        if (m.direction === 'sent') agg.sentCount += 1;
        else agg.receivedCount += 1;
        if (parseTimestampMs(m.timestamp) >= parseTimestampMs(agg.lastTimestamp)) {
          agg.lastTimestamp = m.timestamp;
          if (m.peerName) agg.label = m.peerName;
        } else if (!agg.label && m.peerName) {
          agg.label = m.peerName;
        }
      }
    }

    const peers = [...peerMap.values()].sort(
      (a, b) => parseTimestampMs(b.lastTimestamp) - parseTimestampMs(a.lastTimestamp) || a.peerId.localeCompare(b.peerId),
    );

    // Apply filters
    const allowedChannels = parseChannelFilter(opts?.channel);
    const includeWork = Boolean(opts?.includeWork);
    const channelAllowsWork =
      !allowedChannels || allowedChannels.has('user_agent') || allowedChannels.has('peer');
    const dirFilter: 'all' | MessageDirection =
      opts?.direction === 'sent' || opts?.direction === 'received' ? opts.direction : 'all';
    const peerFilterLower = opts?.peerId?.trim().toLowerCase() || '';
    const unreadOnly = Boolean(opts?.unreadOnly);
    const searchLower = opts?.search?.trim().toLowerCase() || '';

    const filtered = collected.filter((m) => {
      if (m.channel === 'work') {
        if (!includeWork || !channelAllowsWork) return false;
        if (dirFilter === 'received') return false;
        if (peerFilterLower || unreadOnly) return false;
        if (searchLower) {
          const wt = m.workTrace;
          if (!wt) return false;
          const matched =
            wt.summary.toLowerCase().includes(searchLower) ||
            wt.tools.some(
              (t) =>
                t.label.toLowerCase().includes(searchLower) ||
                t.verb.toLowerCase().includes(searchLower) ||
                t.toolName.toLowerCase().includes(searchLower),
            ) ||
            wt.thoughts.some((th) => th.text.toLowerCase().includes(searchLower));
          if (!matched) return false;
        }
        return true;
      }

      if (allowedChannels && !allowedChannels.has(m.channel)) return false;
      if (dirFilter !== 'all' && m.direction !== dirFilter) return false;
      if (peerFilterLower && (!m.peerId || m.peerId.toLowerCase() !== peerFilterLower)) return false;
      if (unreadOnly && m.read !== false && m.undelivered !== true) return false;
      if (searchLower) {
        const matched =
          (m.title?.toLowerCase().includes(searchLower) ?? false) ||
          m.content.toLowerCase().includes(searchLower) ||
          m.sender.toLowerCase().includes(searchLower) ||
          m.recipient.toLowerCase().includes(searchLower) ||
          (m.peerName?.toLowerCase().includes(searchLower) ?? false);
        if (!matched) return false;
      }
      return true;
    });

    const order: 'asc' | 'desc' = opts?.order === 'asc' ? 'asc' : 'desc';
    // Enforce monotonic effective timestamps across transcript-backed items so queued/interrupting
    // user or system messages with an earlier enqueue timestamp stay in exact causal transcript order,
    // while keeping strict transitivity with disk-only (seq === null) messages.
    const effectiveMsById = new Map<string, number>();
    let lastTranscriptMs = 0;
    for (const m of collected) {
      const rawMs = parseTimestampMs(m.timestamp);
      if (m.seq !== null) {
        const monoMs = rawMs > lastTranscriptMs ? rawMs : lastTranscriptMs;
        lastTranscriptMs = monoMs;
        effectiveMsById.set(m.id, monoMs);
      } else {
        effectiveMsById.set(m.id, rawMs);
      }
    }
    filtered.sort((a, b) => {
      const diff = (effectiveMsById.get(a.id) ?? 0) - (effectiveMsById.get(b.id) ?? 0);
      const cmp =
        diff !== 0
          ? diff
          : (emitOrderById.get(a.id) ?? 0) - (emitOrderById.get(b.id) ?? 0);
      return order === 'desc' ? -cmp : cmp;
    });

    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    let offset = Math.max(0, opts?.offset !== undefined && Number.isFinite(opts.offset) ? opts.offset : 0);
    let focusMessageId: string | null = null;
    if (opts?.focusStep !== undefined && Number.isFinite(opts.focusStep) && opts.offset === undefined) {
      let idx = filtered.findIndex((m) => m.kind !== 'work_trace' && m.stepIndex === opts.focusStep);
      if (idx < 0) {
        const mappedMsgId = resultStepToMsgId.get(opts.focusStep);
        if (mappedMsgId) {
          idx = filtered.findIndex((m) => m.id === mappedMsgId);
        }
      }
      if (idx < 0) {
        idx = filtered.findIndex(
          (m) =>
            m.workTrace !== undefined &&
            opts.focusStep! >= m.workTrace.startStepIndex &&
            opts.focusStep! <= m.workTrace.endStepIndex,
        );
      }
      if (idx >= 0) {
        offset = Math.floor(idx / limit) * limit;
        focusMessageId = filtered[idx]!.id;
      }
    } else if (
      opts?.focusBoardSeq !== undefined &&
      Number.isFinite(opts.focusBoardSeq) &&
      opts.offset === undefined
    ) {
      let idx = filtered.findIndex(
        (m) => m.swarmBoardId === opts.focusBoardSeq && m.direction === 'sent',
      );
      if (idx < 0) {
        idx = filtered.findIndex((m) => m.swarmBoardId === opts.focusBoardSeq);
      }
      if (idx >= 0) {
        offset = Math.floor(idx / limit) * limit;
        focusMessageId = filtered[idx]!.id;
      }
    }

    const paged = filtered.slice(offset, offset + limit).map((m) => {
      const resolvedPeerStep =
        m.peerId && m.peerStepIndex !== null
          ? this.resolveSourceStepIndex(m.peerId, m.peerStepIndex)
          : m.peerStepIndex;
      const needsTrunc = m.content.length > MESSAGE_PREVIEW_MAX_CHARS;
      const needsPeerStep = resolvedPeerStep !== m.peerStepIndex;
      if (!needsTrunc && !needsPeerStep) return m;
      return {
        ...m,
        ...(needsPeerStep ? { peerStepIndex: resolvedPeerStep } : {}),
        ...(needsTrunc
          ? { content: m.content.slice(0, MESSAGE_PREVIEW_MAX_CHARS), truncated: true }
          : {}),
      };
    });

    return {
      conversationId: convId,
      total: filtered.length,
      offset,
      limit,
      order,
      counts,
      peers,
      messages: paged,
      ...(swarmCtx?.swarmId ? { swarmId: swarmCtx.swarmId } : {}),
      ...(focusMessageId ? { focusMessageId } : {}),
    };
  }

  async getFullMessage(
    convId: string,
    msgId: string,
    swarmCtx?: SwarmMessageContext,
  ): Promise<FullMessageResponse | null> {
    if (!this.assertValidConvId(convId) || !msgId || msgId.includes('..') || msgId.includes('/') || msgId.includes('\\')) {
      return null;
    }

    const capResponse = (raw: string): FullMessageResponse => {
      if (raw.length > MAX_FULL_STEP_CHARS) {
        return {
          conversationId: convId,
          id: msgId,
          content: `${raw.slice(0, MAX_FULL_STEP_CHARS)}\n\n… [truncated at ${MAX_FULL_STEP_CHARS.toLocaleString()} chars]`,
          truncated: true,
        };
      }
      return {
        conversationId: convId,
        id: msgId,
        content: raw,
        truncated: false,
      };
    };

    const thoughtMatch = THOUGHT_MSG_ID_RE.exec(msgId);
    if (thoughtMatch) {
      const seq = Number.parseInt(thoughtMatch[1]!, 10);
      const fullRes = await this.getFullStep(convId, -1, seq);
      const step = fullRes?.steps[0];
      if (!step || !step.thinking) return null;
      return capResponse(step.thinking);
    }

    const tcMatch = STEP_TC_MSG_ID_RE.exec(msgId);
    if (tcMatch) {
      const seq = Number.parseInt(tcMatch[1]!, 10);
      const tcIdx = Number.parseInt(tcMatch[2]!, 10);
      const fullRes = await this.getFullStep(convId, -1, seq);
      const step = fullRes?.steps[0];
      const tc = step?.toolCalls[tcIdx];
      if (!step || !tc) return null;
      let content: string | null = null;
      if (tc.name === 'send_message') content = unwrapArgString(tc.args?.Message);
      else if (tc.name === 'invoke_subagent') content = unwrapArgString(tc.args?.Prompt);
      else if (tc.name === 'post_message') content = unwrapArgString(tc.args?.text);
      else if (tc.name === 'swarm') content = unwrapArgString(tc.args?.brief);
      if (content === null) return null;
      return capResponse(content);
    }

    const sysMatch = STEP_SYS_MSG_ID_RE.exec(msgId);
    if (sysMatch) {
      const seq = Number.parseInt(sysMatch[1]!, 10);
      const sysIdx = Number.parseInt(sysMatch[2]!, 10);
      const fullRes = await this.getFullStep(convId, -1, seq);
      const step = fullRes?.steps[0];
      if (!step) return null;
      const blocks = parseSystemMessageBlocks(step.content);
      let body: string | null = null;
      if (blocks.length > 0) {
        body = blocks[sysIdx]?.content ?? null;
      } else if (sysIdx === 0) {
        body = step.content;
      }
      if (body === null) return null;
      const swarmMatch = SWARM_BOARD_NOTIF_RE.exec(body.trim());
      if (swarmMatch?.[1]) {
        const boardMsg = swarmCtx?.boardById.get(Number.parseInt(swarmMatch[1], 10));
        if (boardMsg) return capResponse(boardMsg.text);
      }
      return capResponse(body);
    }

    const stepMatch = STEP_MSG_ID_RE.exec(msgId);
    if (stepMatch) {
      const seq = Number.parseInt(stepMatch[1]!, 10);
      const fullRes = await this.getFullStep(convId, -1, seq);
      const step = fullRes?.steps[0];
      if (!step) return null;
      return capResponse(step.content);
    }

    // Otherwise look up disk message by id
    const disk = this.loadDiskMessages(convId).byId.get(msgId);
    if (!disk) return null;
    const swarmMatch = SWARM_BOARD_NOTIF_RE.exec(disk.content.trim());
    if (swarmMatch?.[1]) {
      const boardMsg = swarmCtx?.boardById.get(Number.parseInt(swarmMatch[1], 10));
      if (boardMsg) return capResponse(boardMsg.text);
    }
    return capResponse(disk.content);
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
