import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ContextMetrics, ContextPoint, QuotaHitEvent, TokenTotals } from '@agy-dashboard/shared';
import { getModelInfo } from '@agy-dashboard/shared';
import { IncrementalFileTailer } from './tailer.js';

export const QUOTA_RE = /RESOURCE_EXHAUSTED|exhausted your capacity|rate.?limit|\b429\b|too many requests|quota exceeded/i;
const FILE_TOUCH_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const MAX_CURVE_POINTS = 500;
const MAX_TOUCHED_FILES = 200;

export interface TurnLedgerEntry {
  tsMs: number;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  isCheckpoint: boolean;
  isQuotaError: boolean;
}

export interface TranscriptStats {
  conversationId: string;
  stepCount: number;
  lastStepAt: string | null;
  lastStepMs: number;
  lastStepType: string | null;
  lastStepStatus: string | null;
  lastErrorText: string | null;
  latestModel: string | null;
  modelsUsed: string[];
  modelsUsedSet: Set<string>;
  contextMetrics: ContextMetrics;
  cumulativeTokens: TokenTotals;
  contextCurve: ContextPoint[];
  turnLedger: TurnLedgerEntry[];
  touchedFiles: string[];
  touchedFilesSet: Set<string>;
  errorCount: number;
  quotaHitCount: number;
  quotaHits: QuotaHitEvent[];
  latestActivity: string | null;
  activeBackgroundTask: string | null;
  turnEndedCleanly: boolean;
  pendingBgTasks: Map<string, string>;
  hasTranscript: boolean;
}

function emptyStats(conversationId: string, softCompactionLimit: number): TranscriptStats {
  return {
    conversationId,
    stepCount: 0,
    lastStepAt: null,
    lastStepMs: 0,
    lastStepType: null,
    lastStepStatus: null,
    lastErrorText: null,
    latestModel: null,
    modelsUsed: [],
    modelsUsedSet: new Set(),
    contextMetrics: {
      currentContextTokens: 0,
      latestInputTokens: 0,
      latestCacheReadTokens: 0,
      latestOutputTokens: 0,
      contextLimit: 1_000_000,
      softCompactionLimit,
      utilizationPct: 0,
      cacheHitPct: 0,
      compactionCount: 0,
    },
    cumulativeTokens: {
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      nonCachedAndOutput: 0,
      turns: 0,
    },
    contextCurve: [],
    turnLedger: [],
    touchedFiles: [],
    touchedFilesSet: new Set(),
    errorCount: 0,
    quotaHitCount: 0,
    quotaHits: [],
    latestActivity: null,
    activeBackgroundTask: null,
    turnEndedCleanly: true,
    pendingBgTasks: new Map(),
    hasTranscript: false,
  };
}

export function unwrapArgString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed;
    } catch {
      s = s.slice(1, -1);
    }
  }
  return s;
}

interface RawStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  content?: string;
  error?: string;
  exit_code?: number;
  tool_calls?: Array<{
    name?: string;
    args?: Record<string, unknown>;
  }>;
}

function downsampleCurve(points: ContextPoint[]): ContextPoint[] {
  if (points.length <= MAX_CURVE_POINTS) return points;
  const keep: ContextPoint[] = [];
  const stride = Math.ceil(points.length / (MAX_CURVE_POINTS - 20));
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    if (i === 0 || i === points.length - 1 || p.isCheckpoint || i % stride === 0) {
      keep.push(p);
    }
  }
  return keep;
}

export class TranscriptIndexer {
  private appDataDir: string;
  private softCompactionLimit: number;
  private tailer = new IncrementalFileTailer(2048);
  private statsMap = new Map<string, TranscriptStats>();

  constructor(appDataDir: string, softCompactionLimit: number) {
    this.appDataDir = appDataDir;
    this.softCompactionLimit = softCompactionLimit;
  }

  getStats(conversationId: string): TranscriptStats {
    const path = join(
      this.appDataDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    if (!existsSync(path)) {
      const existing = this.statsMap.get(conversationId);
      if (existing && !existing.hasTranscript) return existing;
      const fresh = emptyStats(conversationId, this.softCompactionLimit);
      this.statsMap.set(conversationId, fresh);
      return fresh;
    }

    const delta = this.tailer.readDelta(path, { includeTrailing: true });
    if (delta.mode === 'unchanged') {
      const existing = this.statsMap.get(conversationId);
      if (existing) return existing;
    }

    let stats = this.statsMap.get(conversationId);
    if (!stats || delta.mode === 'reset') {
      stats = emptyStats(conversationId, this.softCompactionLimit);
      this.statsMap.set(conversationId, stats);
    }
    stats.hasTranscript = true;

    for (const line of delta.lines) {
      let step: RawStep;
      try {
        step = JSON.parse(line) as RawStep;
      } catch {
        continue;
      }
      this.applyStep(stats, step);
    }

    if (stats.contextCurve.length > MAX_CURVE_POINTS * 1.2) {
      stats.contextCurve = downsampleCurve(stats.contextCurve);
    }

    // Recompute utilization % with current model info
    const modelInfo = getModelInfo(stats.latestModel, this.softCompactionLimit);
    stats.contextMetrics.contextLimit = modelInfo.contextLimit;
    stats.contextMetrics.softCompactionLimit = modelInfo.softCompactionLimit;
    stats.contextMetrics.utilizationPct =
      modelInfo.contextLimit > 0
        ? Math.round((stats.contextMetrics.currentContextTokens / modelInfo.contextLimit) * 1000) / 10
        : 0;
    const totalCtx = stats.cumulativeTokens.inputTokens + stats.cumulativeTokens.cacheReadTokens;
    stats.contextMetrics.cacheHitPct =
      totalCtx > 0 ? Math.round((stats.cumulativeTokens.cacheReadTokens / totalCtx) * 1000) / 10 : 0;

    // Derive active background task
    if (stats.pendingBgTasks.size > 0) {
      const values = [...stats.pendingBgTasks.values()];
      stats.activeBackgroundTask = values[values.length - 1] ?? null;
    } else {
      stats.activeBackgroundTask = null;
    }

    return stats;
  }

  getAllStats(): Map<string, TranscriptStats> {
    return this.statsMap;
  }

  private applyStep(stats: TranscriptStats, step: RawStep): void {
    const idx = typeof step.step_index === 'number' ? step.step_index : stats.stepCount;
    stats.stepCount = Math.max(stats.stepCount, idx + 1);
    const createdAt = typeof step.created_at === 'string' ? step.created_at : null;
    if (createdAt) {
      const ms = Date.parse(createdAt);
      if (Number.isFinite(ms)) {
        stats.lastStepAt = createdAt;
        stats.lastStepMs = ms;
      }
    }
    const type = typeof step.type === 'string' ? step.type : 'UNKNOWN';
    const status = typeof step.status === 'string' ? step.status : 'DONE';
    stats.lastStepType = type;
    stats.lastStepStatus = status;

    const model = typeof step.model === 'string' && step.model.trim() ? step.model.trim() : null;
    if (model) {
      stats.latestModel = model;
      if (!stats.modelsUsedSet.has(model)) {
        stats.modelsUsedSet.add(model);
        stats.modelsUsed.push(model);
      }
    }

    const inp = Number(step.input_tokens ?? 0) || 0;
    const cr = Number(step.cache_read_tokens ?? 0) || 0;
    const out = Number(step.output_tokens ?? 0) || 0;
    const isCheckpoint = type === 'CHECKPOINT';

    const errText =
      (typeof step.error === 'string' && step.error) ||
      (type === 'ERROR_MESSAGE' && typeof step.content === 'string' ? step.content : '') ||
      (status === 'ERROR' && typeof step.content === 'string' ? step.content : '');

    const isQuotaErr = Boolean(errText && QUOTA_RE.test(errText));
    if (errText || status === 'ERROR') {
      stats.errorCount += 1;
      stats.lastErrorText = errText.slice(0, 300);
      if (isQuotaErr) {
        stats.quotaHitCount += 1;
        stats.quotaHits.push({
          conversationId: stats.conversationId,
          conversationTitle: '',
          stepIndex: idx,
          timestamp: createdAt ?? new Date(stats.lastStepMs || Date.now()).toISOString(),
          model: model ?? stats.latestModel,
          snippet: errText.replace(/\s+/g, ' ').slice(0, 180),
          source: 'transcript',
        });
      }
    } else if (type === 'PLANNER_RESPONSE') {
      stats.lastErrorText = null;
    }

    if (type === 'PLANNER_RESPONSE' || isCheckpoint) {
      const ctxTokens = inp + cr;
      if (type === 'PLANNER_RESPONSE') {
        stats.cumulativeTokens.turns += 1;
      }
      stats.cumulativeTokens.inputTokens += inp;
      stats.cumulativeTokens.cacheReadTokens += cr;
      stats.cumulativeTokens.outputTokens += out;
      stats.cumulativeTokens.nonCachedAndOutput += inp + out;

      if (ctxTokens > 0 || out > 0) {
        stats.contextMetrics.currentContextTokens = ctxTokens;
        stats.contextMetrics.latestInputTokens = inp;
        stats.contextMetrics.latestCacheReadTokens = cr;
        stats.contextMetrics.latestOutputTokens = out;
        stats.contextCurve.push({
          stepIndex: idx,
          timestamp: createdAt ?? new Date(stats.lastStepMs || Date.now()).toISOString(),
          model: model ?? stats.latestModel ?? 'unknown',
          inputTokens: inp,
          cacheReadTokens: cr,
          outputTokens: out,
          contextTokens: ctxTokens,
          isCheckpoint,
        });
      }

      if (isCheckpoint) {
        stats.contextMetrics.compactionCount += 1;
      }

      stats.turnLedger.push({
        tsMs: stats.lastStepMs || Date.now(),
        model: model ?? stats.latestModel ?? 'unknown',
        inputTokens: inp,
        cacheReadTokens: cr,
        outputTokens: out,
        isCheckpoint,
        isQuotaError: isQuotaErr,
      });
    } else if (isQuotaErr) {
      stats.turnLedger.push({
        tsMs: stats.lastStepMs || Date.now(),
        model: model ?? stats.latestModel ?? 'unknown',
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        isCheckpoint: false,
        isQuotaError: true,
      });
    }

    // Track activity, tool calls, touched files, and turn completion
    if (type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length === 0) {
        stats.turnEndedCleanly = true;
        stats.latestActivity = null;
      } else {
        stats.turnEndedCleanly = false;
        const lastCall = calls[calls.length - 1];
        const callName = typeof lastCall?.name === 'string' ? lastCall.name : '';
        const summary = unwrapArgString(lastCall?.args?.toolSummary);
        stats.latestActivity = summary ? `${callName}: ${summary}` : callName || 'Running tools';

        for (const tc of calls) {
          const name = typeof tc.name === 'string' ? tc.name : '';
          if (FILE_TOUCH_TOOLS.has(name) && tc.args) {
            const fp = unwrapArgString(tc.args.Path ?? tc.args.TargetFile ?? tc.args.path);
            if (fp && !stats.touchedFilesSet.has(fp) && stats.touchedFiles.length < MAX_TOUCHED_FILES) {
              stats.touchedFilesSet.add(fp);
              stats.touchedFiles.push(fp);
            }
          }
          if (name === 'swarm_wait' || (name === 'swarm' && unwrapArgString(tc.args?.action) === 'wait')) {
            stats.turnEndedCleanly = true;
            stats.latestActivity = null;
          }
          if (name === 'manage_task' && unwrapArgString(tc.args?.Action) === 'kill') {
            stats.pendingBgTasks.clear();
          }
        }
      }
    } else if (type === 'GENERIC') {
      const content = typeof step.content === 'string' ? step.content : '';
      const taskMatch = /task id:\s*([^\s\n]+)/i.exec(content);
      if (status === 'RUNNING' && content.includes('running as a background task') && taskMatch?.[1]) {
        stats.pendingBgTasks.set(taskMatch[1], taskMatch[1].split('/').pop() ?? 'background task');
      } else if (/"status"\s*:\s*"parked"/.test(content)) {
        stats.turnEndedCleanly = true;
        stats.latestActivity = null;
      }
    } else if (type === 'SYSTEM_MESSAGE') {
      const content = typeof step.content === 'string' ? step.content : '';
      const taskMatch = /Task id "([^"]+)" finished/i.exec(content);
      if (taskMatch?.[1]) {
        stats.pendingBgTasks.delete(taskMatch[1]);
      } else if (/background task.*(finished|completed|stopped|cancelled|exited)/i.test(content)) {
        stats.pendingBgTasks.clear();
      }
    } else if (type === 'USER_INPUT') {
      stats.turnEndedCleanly = false;
      stats.latestActivity = 'Processing user prompt';
    }
  }
}
