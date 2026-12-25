import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ContextMetrics,
  ContextPoint,
  ErrorEventItem,
  ModelCacheHitStats,
  QuotaHitEvent,
  TokenTotals,
} from '@agy-dashboard/shared';
import {
  estimateTokenCostUsd,
  getModelCatalogVersion,
  getModelInfo,
} from '@agy-dashboard/shared';
import { IncrementalFileTailer } from './tailer.js';

export const QUOTA_RE = /RESOURCE_EXHAUSTED|exhausted your capacity|rate.?limit|\b429\b|too many requests|quota exceeded/i;
const FILE_TOUCH_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const MAX_CURVE_POINTS = 600;
const MAX_TOUCHED_FILES = 200;
const MAX_ERRORS = 100;
const MAX_QUOTA_HITS = 200;

export interface TurnLedgerEntry {
  stepIndex: number;
  tsMs: number;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  isCheckpoint: boolean;
  isQuotaError: boolean;
}

interface ModelHitAgg {
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export interface TranscriptStats {
  conversationId: string;
  stepCount: number;
  firstStepAt: string | null;
  firstStepMs: number;
  lastStepAt: string | null;
  lastStepMs: number;
  lastStepType: string | null;
  lastStepStatus: string | null;
  lastErrorText: string | null;
  latestModel: string | null;
  modelsUsed: string[];
  modelsUsedSet: Set<string>;
  modelHitAgg: Map<string, ModelHitAgg>;
  cacheHitByModel: ModelCacheHitStats[];
  contextMetrics: ContextMetrics;
  cumulativeTokens: TokenTotals;
  contextCurve: ContextPoint[];
  turnLedger: TurnLedgerEntry[];
  touchedFiles: string[];
  touchedFilesSet: Set<string>;
  errorCount: number;
  consecutiveErrorCount: number;
  errors: ErrorEventItem[];
  quotaHitCount: number;
  quotaHits: QuotaHitEvent[];
  latestActivity: string | null;
  activeBackgroundTask: string | null;
  turnEndedCleanly: boolean;
  pendingBgTasks: Map<string, string>;
  hasTranscript: boolean;
  lastCatalogVersion: number;
  lineSeq: number;
  lastSeenStepIndex: number | null;
}

function emptyStats(conversationId: string, softCompactionLimit: number): TranscriptStats {
  return {
    conversationId,
    stepCount: 0,
    firstStepAt: null,
    firstStepMs: 0,
    lastStepAt: null,
    lastStepMs: 0,
    lastStepType: null,
    lastStepStatus: null,
    lastErrorText: null,
    latestModel: null,
    modelsUsed: [],
    modelsUsedSet: new Set(),
    modelHitAgg: new Map(),
    cacheHitByModel: [],
    contextMetrics: {
      currentContextTokens: 0,
      latestInputTokens: 0,
      latestCacheReadTokens: 0,
      latestOutputTokens: 0,
      contextLimit: 512_000,
      softCompactionLimit: Math.min(softCompactionLimit, 512_000),
      utilizationPct: 0,
      cacheHitPct: 0,
      latestTurnCacheHitPct: 0,
      compactionCount: 0,
      justCompacted: false,
      lastCheckpointSummaryTokens: null,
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
    consecutiveErrorCount: 0,
    errors: [],
    quotaHitCount: 0,
    quotaHits: [],
    latestActivity: null,
    activeBackgroundTask: null,
    turnEndedCleanly: true,
    pendingBgTasks: new Map(),
    hasTranscript: false,
    lastCatalogVersion: 0,
    lineSeq: -1,
    lastSeenStepIndex: null,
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
  } else if (s.startsWith('"')) {
    s = s
      .slice(1)
      .replace(/\s*<truncated\s+\d+\s+bytes>\s*$/i, '')
      .replace(/\\([nrt"\\])/g, (_, ch: string) =>
        ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch,
      );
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

export function downsampleSparklineCurve(points: ContextPoint[], maxPoints = 60): ContextPoint[] {
  if (points.length <= maxPoints) return points;
  const keep: ContextPoint[] = [];
  const budget = Math.max(2, maxPoints - 10);
  const stride = Math.max(1, Math.ceil(points.length / budget));
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const prev = i > 0 ? points[i - 1]! : null;
    const next = i < points.length - 1 ? points[i + 1]! : null;
    const isSwitchBoundary =
      (prev !== null && p.model !== prev.model) || (next !== null && p.model !== next.model);
    const isUndoneTransition =
      (prev !== null && Boolean(p.undone) !== Boolean(prev.undone)) ||
      (next !== null && Boolean(p.undone) !== Boolean(next.undone));
    if (
      i === 0 ||
      i === points.length - 1 ||
      p.isCheckpoint ||
      isSwitchBoundary ||
      isUndoneTransition ||
      i % stride === 0
    ) {
      keep.push(p);
    }
  }
  return keep;
}

export function downsampleCurve(points: ContextPoint[]): ContextPoint[] {
  if (points.length <= MAX_CURVE_POINTS) return points;
  const keep: ContextPoint[] = [];
  const stride = Math.ceil(points.length / (MAX_CURVE_POINTS - 40));
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const prev = i > 0 ? points[i - 1]! : null;
    const next = i < points.length - 1 ? points[i + 1]! : null;
    const isSwitchBoundary =
      (prev !== null && p.model !== prev.model) || (next !== null && p.model !== next.model);
    const isUndoneTransition =
      (prev !== null && Boolean(p.undone) !== Boolean(prev.undone)) ||
      (next !== null && Boolean(p.undone) !== Boolean(next.undone));
    if (
      i === 0 ||
      i === points.length - 1 ||
      p.isCheckpoint ||
      isSwitchBoundary ||
      isUndoneTransition ||
      i % stride === 0
    ) {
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

  private recomputeDerived(stats: TranscriptStats): void {
    const modelInfo = getModelInfo(stats.latestModel, this.softCompactionLimit);
    stats.contextMetrics.contextLimit = modelInfo.contextLimit;
    stats.contextMetrics.softCompactionLimit = modelInfo.softCompactionLimit;
    stats.contextMetrics.utilizationPct =
      modelInfo.contextLimit > 0
        ? Math.round((stats.contextMetrics.currentContextTokens / modelInfo.contextLimit) * 1000) / 10
        : 0;

    // Overall cumulative cache hit % (excludes CHECKPOINT compaction steps so uncached summaries don't distort hit %)
    let hitInp = 0;
    let hitCr = 0;
    const byModel: ModelCacheHitStats[] = [];
    for (const [model, agg] of stats.modelHitAgg.entries()) {
      hitInp += agg.inputTokens;
      hitCr += agg.cacheReadTokens;
      const prompt = agg.inputTokens + agg.cacheReadTokens;
      byModel.push({
        model,
        turns: agg.turns,
        inputTokens: agg.inputTokens,
        cacheReadTokens: agg.cacheReadTokens,
        outputTokens: agg.outputTokens,
        nonCachedAndOutput: agg.inputTokens + agg.outputTokens,
        cacheHitPct: prompt > 0 ? Math.round((agg.cacheReadTokens / prompt) * 1000) / 10 : 0,
        estimatedUsd: estimateTokenCostUsd(model, agg.inputTokens, agg.cacheReadTokens, agg.outputTokens),
      });
    }
    byModel.sort((a, b) => b.turns - a.turns || b.nonCachedAndOutput - a.nonCachedAndOutput);
    stats.cacheHitByModel = byModel;

    const totalCtx = hitInp + hitCr;
    stats.contextMetrics.cacheHitPct = totalCtx > 0 ? Math.round((hitCr / totalCtx) * 1000) / 10 : 0;

    if (stats.pendingBgTasks.size > 0) {
      const values = [...stats.pendingBgTasks.values()];
      stats.activeBackgroundTask = values[values.length - 1] ?? null;
    } else {
      stats.activeBackgroundTask = null;
    }
    stats.lastCatalogVersion = getModelCatalogVersion();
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
    const catVer = getModelCatalogVersion();
    if (delta.mode === 'unchanged') {
      const existing = this.statsMap.get(conversationId);
      if (existing) {
        if (existing.lastCatalogVersion !== catVer) {
          this.recomputeDerived(existing);
        }
        return existing;
      }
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

    if (stats.contextCurve.length > MAX_CURVE_POINTS * 1.15) {
      stats.contextCurve = downsampleCurve(stats.contextCurve);
    }

    this.recomputeDerived(stats);
    return stats;
  }

  getAllStats(): Map<string, TranscriptStats> {
    return this.statsMap;
  }

  prune(activeIds: Set<string>): void {
    for (const id of this.statsMap.keys()) {
      if (!activeIds.has(id)) {
        this.statsMap.delete(id);
        this.tailer.delete(
          join(this.appDataDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'),
        );
      }
    }
  }

  private applyStep(stats: TranscriptStats, step: RawStep): void {
    stats.lineSeq += 1;
    const idx = typeof step.step_index === 'number' ? step.step_index : stats.stepCount;
    // Detect rewind: mark prior contextCurve points >= idx as undone while preserving total quota accounting
    if (stats.lastSeenStepIndex !== null && idx <= stats.lastSeenStepIndex) {
      for (let i = stats.contextCurve.length - 1; i >= 0; i--) {
        const pt = stats.contextCurve[i]!;
        if (pt.stepIndex >= idx && !pt.undone) {
          pt.undone = true;
        }
      }
    }
    stats.lastSeenStepIndex = idx;
    stats.stepCount = Math.max(stats.stepCount, idx + 1);
    const createdAt = typeof step.created_at === 'string' ? step.created_at : null;
    if (createdAt) {
      const ms = Date.parse(createdAt);
      if (Number.isFinite(ms)) {
        if (stats.firstStepAt === null || ms < stats.firstStepMs) {
          stats.firstStepAt = createdAt;
          stats.firstStepMs = ms;
        }
        stats.lastStepAt = createdAt;
        stats.lastStepMs = ms;
      }
    }
    const type = typeof step.type === 'string' ? step.type : 'UNKNOWN';
    const status = typeof step.status === 'string' ? step.status : 'DONE';
    const exitCode = typeof step.exit_code === 'number' ? step.exit_code : null;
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
      stats.consecutiveErrorCount += 1;
      const snippet = (errText || `Step #${idx} returned status ${status}`).replace(/\s+/g, ' ').slice(0, 200);
      stats.lastErrorText = errText.slice(0, 300);
      stats.errors.push({
        stepIndex: idx,
        timestamp: createdAt ?? new Date(stats.lastStepMs || Date.now()).toISOString(),
        model: model ?? stats.latestModel,
        status,
        exitCode,
        snippet,
        isQuota: isQuotaErr,
      });
      if (stats.errors.length > MAX_ERRORS) {
        stats.errors.splice(0, stats.errors.length - MAX_ERRORS);
      }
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
        if (stats.quotaHits.length > MAX_QUOTA_HITS) {
          stats.quotaHits.splice(0, stats.quotaHits.length - MAX_QUOTA_HITS);
        }
      }
    } else if (type === 'PLANNER_RESPONSE' || type === 'USER_INPUT') {
      stats.lastErrorText = null;
      stats.consecutiveErrorCount = 0;
    }

    if (type === 'PLANNER_RESPONSE' || isCheckpoint) {
      const ctxTokens = inp + cr;
      const effectiveModel = model ?? stats.latestModel ?? 'unknown';

      if (type === 'PLANNER_RESPONSE') {
        stats.cumulativeTokens.turns += 1;
        let mAgg = stats.modelHitAgg.get(effectiveModel);
        if (!mAgg) {
          mAgg = { turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
          stats.modelHitAgg.set(effectiveModel, mAgg);
        }
        mAgg.turns += 1;
        mAgg.inputTokens += inp;
        mAgg.cacheReadTokens += cr;
        mAgg.outputTokens += out;
      }
      stats.cumulativeTokens.inputTokens += inp;
      stats.cumulativeTokens.cacheReadTokens += cr;
      stats.cumulativeTokens.outputTokens += out;
      stats.cumulativeTokens.nonCachedAndOutput += inp + out;

      if (isCheckpoint) {
        stats.contextMetrics.compactionCount += 1;
        stats.contextMetrics.justCompacted = true;
        stats.contextMetrics.lastCheckpointSummaryTokens = out;
        // Do NOT spike currentContextTokens to pre-compaction input+cache_read; show compact summary size until next turn
        stats.contextMetrics.currentContextTokens = out;
        stats.contextMetrics.latestInputTokens = 0;
        stats.contextMetrics.latestCacheReadTokens = 0;
        stats.contextMetrics.latestOutputTokens = out;
        stats.contextMetrics.latestTurnCacheHitPct = 0;
      } else if (ctxTokens > 0 || out > 0) {
        stats.contextMetrics.justCompacted = false;
        stats.contextMetrics.currentContextTokens = ctxTokens;
        stats.contextMetrics.latestInputTokens = inp;
        stats.contextMetrics.latestCacheReadTokens = cr;
        stats.contextMetrics.latestOutputTokens = out;
        stats.contextMetrics.latestTurnCacheHitPct =
          ctxTokens > 0 ? Math.round((cr / ctxTokens) * 1000) / 10 : 0;
      }

      if (ctxTokens > 0 || out > 0) {
        stats.contextCurve.push({
          stepIndex: idx,
          seq: stats.lineSeq,
          timestamp: createdAt ?? new Date(stats.lastStepMs || Date.now()).toISOString(),
          model: effectiveModel,
          inputTokens: inp,
          cacheReadTokens: cr,
          outputTokens: out,
          contextTokens: ctxTokens,
          isCheckpoint,
        });
      }

      stats.turnLedger.push({
        stepIndex: idx,
        tsMs: stats.lastStepMs || Date.now(),
        model: effectiveModel,
        inputTokens: inp,
        cacheReadTokens: cr,
        outputTokens: out,
        isCheckpoint,
        isQuotaError: isQuotaErr,
      });
    } else if (isQuotaErr) {
      stats.turnLedger.push({
        stepIndex: idx,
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
            const targetTaskId = unwrapArgString(tc.args?.TaskId);
            if (targetTaskId) {
              stats.pendingBgTasks.delete(targetTaskId);
            } else {
              stats.pendingBgTasks.clear();
            }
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
