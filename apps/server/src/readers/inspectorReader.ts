import { closeSync, createReadStream, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import type {
  AgentMessageItem,
  BrainArtifact,
  ContextCompositionCategory,
  ContextCompositionCategoryKey,
  ContextCompositionResponse,
  StepItem,
  StepMinimapItem,
  StepsResponse,
  TaskLogContentResponse,
  TaskLogSummary,
  ToolCallItem,
} from '@agy-dashboard/shared';
import { BLOCKED_SENSITIVE_NAMES, CONV_UUID_RE } from '../config.js';

const TASK_NAME_RE = /^task-[A-Za-z0-9_-]+\.log$/;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.txt']);
const MAX_PARSED_CACHE = 4;
const MAX_FULL_STEP_CHARS = 512_000;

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
  let pendingIdx = 0;
  let prevStepIndex: number | null = null;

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
      pendingIdx = 0;
    }
    prevStepIndex = step.stepIndex;

    if (step.type === 'PLANNER_RESPONSE') {
      pendingToolCalls = step.toolCalls;
      pendingIdx = 0;
    } else if (step.type === 'USER_INPUT') {
      pendingToolCalls = [];
      pendingIdx = 0;
    } else if (step.type === 'GENERIC' && pendingIdx < pendingToolCalls.length) {
      step.pairedToolCall = pendingToolCalls[pendingIdx] ?? null;
      pendingIdx += 1;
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
}

/**
 * Strictly ON-DEMAND reader. Keeps only a tiny bounded LRU cache (4 transcripts)
 * for instant pagination & sort-order toggles without blowing 24/7 idle RAM.
 */
export class InspectorReader {
  private appDataDir: string;
  private parsedCache = new Map<string, ParsedTranscriptCacheEntry>();

  constructor(appDataDir: string) {
    this.appDataDir = appDataDir;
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

  private loadParsed(convId: string): { steps: StepItem[]; minimap: StepMinimapItem[]; undoneCount: number } {
    const path = join(this.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(path)) {
      return { steps: [], minimap: [], undoneCount: 0 };
    }
    let sig = '';
    try {
      const st = statSync(path);
      sig = `${convId}:${st.size}:${st.mtimeMs}`;
    } catch {
      return { steps: [], minimap: [], undoneCount: 0 };
    }

    const cached = this.parsedCache.get(convId);
    if (cached && cached.sig === sig) {
      // Refresh LRU position
      this.parsedCache.delete(convId);
      this.parsedCache.set(convId, cached);
      return cached;
    }

    const parsed = parseTranscriptAscending(readFileSync(path, 'utf-8'));
    this.parsedCache.set(convId, { sig, ...parsed });
    while (this.parsedCache.size > MAX_PARSED_CACHE) {
      const oldestKey = this.parsedCache.keys().next().value;
      if (oldestKey !== undefined) this.parsedCache.delete(oldestKey);
      else break;
    }
    return parsed;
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
    const fullPath = join(this.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (!existsSync(fullPath)) {
      return { conversationId: convId, totalSteps: 0, offset: 0, limit: 1, steps: [], isFull: true };
    }

    const input = createReadStream(fullPath, { encoding: 'utf-8' });
    const rl = createInterface({ input, crlfDelay: Infinity });
    let lastMatch: { obj: Record<string, unknown>; lineIdx: number } | null = null;
    let lineIdx = -1;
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
        if (seq !== undefined) {
          if (lineIdx === seq) {
            const step = sanitizeStep(obj, lineIdx);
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
              isFull: true,
            };
          }
          continue;
        }
        if (obj.step_index === stepIndex) {
          lastMatch = { obj, lineIdx };
        }
      }
      if (lastMatch) {
        const step = sanitizeStep(lastMatch.obj, lastMatch.lineIdx);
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
          isFull: true,
        };
      }
      return { conversationId: convId, totalSteps: 0, offset: 0, limit: 1, steps: [], isFull: true };
    } finally {
      rl.close();
      input.destroy();
    }
  }

  async getContextComposition(convId: string): Promise<ContextCompositionResponse | null> {
    if (!this.assertValidConvId(convId)) return null;
    const logsDir = join(this.appDataDir, 'brain', convId, '.system_generated', 'logs');
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    const compactPath = join(logsDir, 'transcript.jsonl');
    const hasFull = existsSync(fullPath);
    const hasCompact = !hasFull && existsSync(compactPath);
    const sourceFile: 'transcript_full' | 'transcript' = hasFull ? 'transcript_full' : 'transcript';

    if (!hasFull && !hasCompact) {
      return {
        conversationId: convId,
        actualContextTokens: 0,
        estimatedTranscriptTokens: 0,
        sinceCheckpointStep: null,
        sourceFile,
        mediaCount: 0,
        categories: [],
      };
    }

    interface LightRecord {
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
    }

    const records: LightRecord[] = [];
    let pendingIsSkill: boolean[] = [];
    let pendingIdx = 0;
    let prevStepIndex: number | null = null;

    const targetPath = hasFull ? fullPath : compactPath;
    const input = createReadStream(targetPath, { encoding: 'utf-8' });
    const rl = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const stepIndex = typeof obj.step_index === 'number' ? obj.step_index : 0;
        const type = typeof obj.type === 'string' ? obj.type : 'UNKNOWN';

        if (prevStepIndex !== null && stepIndex <= prevStepIndex) {
          pendingIsSkill = [];
          pendingIdx = 0;
        }
        prevStepIndex = stepIndex;

        const contentChars = typeof obj.content === 'string' ? obj.content.length : 0;
        const errorChars = typeof obj.error === 'string' ? obj.error.length : 0;
        const thinkingChars = typeof obj.thinking === 'string' ? obj.thinking.length : 0;
        const mediaCount = Array.isArray(obj.media) ? obj.media.length : 0;
        const inputTokens = typeof obj.input_tokens === 'number' ? obj.input_tokens : 0;
        const cacheReadTokens = typeof obj.cache_read_tokens === 'number' ? obj.cache_read_tokens : 0;
        const outputTokens = typeof obj.output_tokens === 'number' ? obj.output_tokens : 0;

        let toolArgsChars = 0;
        if (type === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
          const skillsFlags: boolean[] = [];
          for (const tc of obj.tool_calls) {
            const rec = (tc ?? {}) as { name?: unknown; args?: unknown };
            const name = typeof rec.name === 'string' ? rec.name : 'unknown';
            skillsFlags.push(isSkillReadCall(name, rec.args));
            try {
              toolArgsChars += JSON.stringify(tc).length;
            } catch {
              toolArgsChars += name.length;
            }
          }
          pendingIsSkill = skillsFlags;
          pendingIdx = 0;
        }

        let isSkillOutput = false;
        if (type === 'GENERIC' && pendingIdx < pendingIsSkill.length) {
          isSkillOutput = Boolean(pendingIsSkill[pendingIdx]);
          pendingIdx += 1;
        }

        records.push({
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
      return {
        conversationId: convId,
        actualContextTokens: 0,
        estimatedTranscriptTokens: 0,
        sinceCheckpointStep: null,
        sourceFile,
        mediaCount: 0,
        categories: [],
      };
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
    for (const r of slice) {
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

    return {
      conversationId: convId,
      actualContextTokens,
      estimatedTranscriptTokens,
      sinceCheckpointStep,
      sourceFile,
      mediaCount,
      categories,
    };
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
      stepIndex?: number;
      seq?: number;
      full?: boolean;
    },
  ): StepsResponse | null {
    if (!this.assertValidConvId(convId)) return null;

    const { steps: allPaired, minimap: allMinimap, undoneCount } = this.loadParsed(convId);
    const includeUndone = Boolean(opts.includeUndone);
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
    const errorsOnly = Boolean(opts.errorsOnly);
    const includeNonZeroExits = opts.includeNonZeroExits !== false;

    const baseSteps = includeUndone ? allPaired : allPaired.filter((s) => !s.undone);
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
        const hay = `${s.content} ${s.thinking ?? ''} ${s.error ?? ''} ${JSON.stringify(s.toolCalls)} ${JSON.stringify(s.pairedToolCall ?? '')}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    });

    const order: 'asc' | 'desc' = opts.order === 'desc' ? 'desc' : 'asc';
    const ordered = order === 'desc' ? [...filtered].reverse() : filtered;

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
