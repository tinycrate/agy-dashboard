import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AnalyticsWindow,
  ChildConversationSummary,
  ConversationDetail,
  ConversationRelation,
  ConversationSummary,
  HealthzResponse,
  ModelCacheHitStats,
  ModelsCatalogResponse,
  ProjectInfo,
  PulseAlert,
  PulseRange,
  PulseResponse,
  QuotaAttributionResponse,
  QuotaHitEvent,
  QuotaPool,
  SearchHit,
  SearchResponse,
  SwarmBoardMessage,
  SwarmDetail,
  SwarmSummary,
  SystemHealthResponse,
  TokenTotals,
  TreeCacheHitStats,
  UsageAnalyticsKpis,
  UsageAnalyticsResponse,
} from '@agy-dashboard/shared';
import { estimateTokenCostUsd, getModelInfo, normalizeUtcIso, parseTimeRange } from '@agy-dashboard/shared';
import type { AppConfig } from './config.js';
import { CONV_UUID_RE } from './config.js';
import {
  compute5hVelocityAndRollOff,
  computeCacheTtlInsights,
  computeQuotaAttribution,
  computeUsageAnalytics,
} from './readers/analyticsEngine.js';
import { HealthReader } from './readers/healthReader.js';
import { InspectorReader, type SwarmMessageContext } from './readers/inspectorReader.js';
import { ModelCatalogManager } from './readers/modelCatalog.js';
import { readAllAnnotations, readAllProjects, readAllSubagentMetas } from './readers/subagentReader.js';
import { SwarmReader } from './readers/swarmReader.js';
import { downsampleSparklineCurve, TranscriptIndexer, type TranscriptStats } from './readers/transcriptIndex.js';
import { WalSnapshotReader } from './readers/walSnapshot.js';

const STALL_THRESHOLD_MS = 4 * 60 * 1000;
const RUNAWAY_BURN_10M = 1_500_000;
const RUNAWAY_TURNS_10M = 15;
const ANALYTICS_CACHE_TTL_MS = 5_000;
const PULSE_CACHE_TTL_MS = 2_000;
const MAX_AGG_CACHE_ENTRIES = 24;

interface AggCacheEntry<T> {
  stateVersion: number;
  cachedAtMs: number;
  value: T;
}

function setBoundedAggCache<T>(map: Map<string, AggCacheEntry<T>>, key: string, entry: AggCacheEntry<T>): void {
  map.delete(key);
  map.set(key, entry);
  while (map.size > MAX_AGG_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
    else break;
  }
}

interface KpiAccum {
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput: number;
  hitInp: number;
  hitCr: number;
  compactions: number;
  quotaHits: number;
  estimatedUsd: number;
  usdGemini: number;
  usd3p: number;
}

function createKpiAccum(): KpiAccum {
  return {
    turns: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    nonCachedAndOutput: 0,
    hitInp: 0,
    hitCr: 0,
    compactions: 0,
    quotaHits: 0,
    estimatedUsd: 0,
    usdGemini: 0,
    usd3p: 0,
  };
}

function finalizeKpiAccum(acc: KpiAccum): UsageAnalyticsKpis {
  const totalPrompt = acc.hitInp + acc.hitCr;
  return {
    turns: acc.turns,
    inputTokens: acc.inputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    outputTokens: acc.outputTokens,
    nonCachedAndOutput: acc.nonCachedAndOutput,
    totalTokens: acc.inputTokens + acc.cacheReadTokens + acc.outputTokens,
    cacheHitPct: totalPrompt > 0 ? Math.round((acc.hitCr / totalPrompt) * 1000) / 10 : 0,
    compactions: acc.compactions,
    quotaHits: acc.quotaHits,
    estimatedUsd: acc.estimatedUsd,
    usdByPool: { gemini: acc.usdGemini, '3p': acc.usd3p },
  };
}

function emptyTokens(): TokenTotals {
  return { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, nonCachedAndOutput: 0, turns: 0 };
}

function addTokens(dst: TokenTotals, src: TokenTotals): void {
  dst.inputTokens += src.inputTokens;
  dst.cacheReadTokens += src.cacheReadTokens;
  dst.outputTokens += src.outputTokens;
  dst.nonCachedAndOutput += src.nonCachedAndOutput;
  dst.turns += src.turns;
}

export function computeTreeCacheHitRollups(convById: Map<string, ConversationSummary>): void {
  const collectDescendants = (rootId: string): ConversationSummary[] => {
    const seen = new Set<string>([rootId]);
    const out: ConversationSummary[] = [];
    const queue: string[] = [];
    const root = convById.get(rootId);
    if (!root) return out;
    for (const cid of [...root.childIds, ...root.sideQuestionIds]) {
      if (!seen.has(cid)) {
        seen.add(cid);
        queue.push(cid);
      }
    }
    while (queue.length > 0) {
      const id = queue.shift()!;
      const node = convById.get(id);
      if (!node) continue;
      out.push(node);
      for (const cid of [...node.childIds, ...node.sideQuestionIds]) {
        if (!seen.has(cid)) {
          seen.add(cid);
          queue.push(cid);
        }
      }
    }
    return out;
  };

  for (const c of convById.values()) {
    const descendants = collectDescendants(c.id);
    if (descendants.length === 0) {
      delete c.treeCacheHit;
      continue;
    }

    const descByModelMap = new Map<string, ModelCacheHitStats>();
    let descendantSessionCount = 0;
    let descendantsTurns = 0;
    let descendantsInputTokens = 0;
    let descendantsCacheReadTokens = 0;

    for (const d of descendants) {
      let dTurns = 0;
      for (const m of d.cacheHitByModel) {
        if (m.turns <= 0) continue;
        dTurns += m.turns;
        descendantsTurns += m.turns;
        descendantsInputTokens += m.inputTokens;
        descendantsCacheReadTokens += m.cacheReadTokens;

        const existing = descByModelMap.get(m.model);
        if (existing) {
          existing.turns += m.turns;
          existing.inputTokens += m.inputTokens;
          existing.cacheReadTokens += m.cacheReadTokens;
          existing.outputTokens += m.outputTokens;
          existing.nonCachedAndOutput += m.nonCachedAndOutput;
          existing.estimatedUsd += m.estimatedUsd;
        } else {
          descByModelMap.set(m.model, { ...m });
        }
      }
      if (dTurns > 0) descendantSessionCount += 1;
    }

    if (descendantSessionCount === 0 || descendantsTurns === 0) {
      delete c.treeCacheHit;
      continue;
    }

    const descendantsByModel: ModelCacheHitStats[] = [];
    for (const agg of descByModelMap.values()) {
      const prompt = agg.inputTokens + agg.cacheReadTokens;
      agg.cacheHitPct = prompt > 0 ? Math.round((agg.cacheReadTokens / prompt) * 1000) / 10 : 0;
      descendantsByModel.push(agg);
    }
    descendantsByModel.sort((a, b) => b.turns - a.turns || b.nonCachedAndOutput - a.nonCachedAndOutput);

    let selfTurns = 0;
    let selfInputTokens = 0;
    let selfCacheReadTokens = 0;
    for (const m of c.cacheHitByModel) {
      if (m.turns <= 0) continue;
      selfTurns += m.turns;
      selfInputTokens += m.inputTokens;
      selfCacheReadTokens += m.cacheReadTokens;
    }

    const treeTurns = selfTurns + descendantsTurns;
    const treeInputTokens = selfInputTokens + descendantsInputTokens;
    const treeCacheReadTokens = selfCacheReadTokens + descendantsCacheReadTokens;
    const treePrompt = treeInputTokens + treeCacheReadTokens;
    const descPrompt = descendantsInputTokens + descendantsCacheReadTokens;

    const rollup: TreeCacheHitStats = {
      cacheHitPct: treePrompt > 0 ? Math.round((treeCacheReadTokens / treePrompt) * 1000) / 10 : 0,
      turns: treeTurns,
      inputTokens: treeInputTokens,
      cacheReadTokens: treeCacheReadTokens,
      sessionCount: descendantSessionCount + (selfTurns > 0 ? 1 : 0),
      descendantSessionCount,
      descendantsCacheHitPct: descPrompt > 0 ? Math.round((descendantsCacheReadTokens / descPrompt) * 1000) / 10 : 0,
      descendantsTurns,
      descendantsInputTokens,
      descendantsCacheReadTokens,
      descendantsByModel,
    };
    c.treeCacheHit = rollup;
  }
}

export class DashboardState {
  public readonly config: AppConfig;
  public readonly modelCatalog: ModelCatalogManager;
  public readonly walReader: WalSnapshotReader;
  public readonly transcriptIndexer: TranscriptIndexer;
  public readonly swarmReader: SwarmReader;
  public readonly healthReader: HealthReader;
  public readonly inspector: InspectorReader;

  public readonly startedAtMs = Date.now();
  public stateVersion = 0;
  public lastPollAt = new Date().toISOString();
  private lastHash = '';

  private conversations: ConversationSummary[] = [];
  private convById = new Map<string, ConversationSummary>();
  private swarmSummaries: SwarmSummary[] = [];
  private swarmDetails = new Map<string, SwarmDetail>();
  private swarmBoards = new Map<string, SwarmBoardMessage[]>();
  private workerToSwarm = new Map<string, { swarmId: string; swarmTitle: string; agentName: string }>();
  private projects: ProjectInfo[] = [];

  private sseListeners = new Set<(stateVersion: number) => void>();
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private analyticsCache = new Map<string, AggCacheEntry<UsageAnalyticsResponse>>();
  private pulseCache = new Map<string, AggCacheEntry<PulseResponse>>();

  constructor(config: AppConfig) {
    this.config = config;
    this.modelCatalog = new ModelCatalogManager(config.modelCatalogOverridePath);
    this.walReader = new WalSnapshotReader(config.appDataDir, config.snapTmpDir);
    this.transcriptIndexer = new TranscriptIndexer(config.appDataDir, config.compactionSoftLimit);
    this.swarmReader = new SwarmReader(config.appDataDir);
    this.healthReader = new HealthReader(config.appDataDir, config.configDir);
    this.inspector = new InspectorReader(config.appDataDir);
  }

  isGeminiReadable(): boolean {
    try {
      accessSync(this.config.appDataDir, constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  notifyStateChange(): void {
    this.stateVersion += 1;
    this.analyticsCache.clear();
    this.pulseCache.clear();
    for (const listener of this.sseListeners) {
      try {
        listener(this.stateVersion);
      } catch {
        // ignore
      }
    }
  }

  refresh(): boolean {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.lastPollAt = nowIso;

    const rawRows = this.walReader.listSummaries();
    const annotations = readAllAnnotations(this.config.appDataDir);
    const subagentMetas = readAllSubagentMetas(this.config.appDataDir);
    const projectsMap = readAllProjects(this.config.configDir);

    // Collect union of conversation IDs across SQLite, subagents, and UUID-only brain/ dirs
    const rowById = new Map<string, (typeof rawRows)[number]>();
    for (const r of rawRows) {
      if (CONV_UUID_RE.test(r.conversation_id)) {
        rowById.set(r.conversation_id, r);
      }
    }

    const allIds = new Set<string>(rowById.keys());
    for (const cid of subagentMetas.keys()) {
      if (CONV_UUID_RE.test(cid)) allIds.add(cid);
    }
    const brainDir = join(this.config.appDataDir, 'brain');
    if (existsSync(brainDir)) {
      try {
        for (const e of readdirSync(brainDir, { withFileTypes: true })) {
          // Strict UUID filter skips tempmediaStorage and any other internal directories (Bug #4)
          if (e.isDirectory() && CONV_UUID_RE.test(e.name)) {
            allIds.add(e.name);
          }
        }
      } catch {
        // ignore
      }
    }

    // Update all transcript indexes and reuse in second pass
    const statsById = new Map<string, TranscriptStats>();
    for (const cid of allIds) {
      statsById.set(cid, this.transcriptIndexer.getStats(cid));
    }

    const isAuthoritativeDb = this.walReader.mode === 'wal-snapshot';

    // Read swarms (also updates worker transcripts)
    const swarmResult = this.swarmReader.readAll(this.transcriptIndexer, this.config.basePath, {
      rowById,
      isAuthoritativeDb,
    });
    this.swarmSummaries = swarmResult.summaries;
    this.swarmDetails = swarmResult.details;
    this.swarmBoards = swarmResult.boards;
    this.workerToSwarm = swarmResult.workerToSwarm;

    // Prune deleted conversations from transcript index cache
    this.transcriptIndexer.prune(allIds);

    // Build side_question parent lookup from annotations
    const sideParentById = new Map<string, string>();
    for (const [parentId, ann] of annotations.entries()) {
      for (const sideId of ann.sideQuestionCascadeIds) {
        sideParentById.set(sideId, parentId);
      }
    }

    // First pass: construct ConversationSummary objects
    const convById = new Map<string, ConversationSummary>();
    const projectCounts = new Map<string, number>();
    const tenMinCutoff = nowMs - 10 * 60_000;

    for (const cid of allIds) {
      const row = rowById.get(cid);
      const ann = annotations.get(cid);
      const sub = subagentMetas.get(cid);
      const tStats = statsById.get(cid) ?? this.transcriptIndexer.getStats(cid);
      const swarmWorker = swarmResult.workerToSwarm.get(cid);
      const ownSwarm = swarmResult.details.get(cid);
      const isCoordinator = ownSwarm?.coordinatorConvId === cid;

      const parentId =
        sub?.parentConversationId ||
        (row?.parent_conversation_id ? row.parent_conversation_id : null) ||
        sideParentById.get(cid) ||
        null;

      let relation: ConversationRelation = 'main';
      if (sideParentById.has(cid)) {
        relation = 'side_question';
      } else if (swarmWorker && !isCoordinator) {
        relation = 'swarm_worker';
      } else if (parentId || sub) {
        relation = 'subagent';
      }

      const projectId = row?.project_id || '';
      const proj = projectsMap.get(projectId);
      const projectName = proj?.name || (row?.workspace_uris[0]?.split('/').pop() ?? '') || 'Unassigned';
      if (projectId) {
        projectCounts.set(projectId, (projectCounts.get(projectId) ?? 0) + 1);
      }

      const killed = Boolean(row?.killed || sub?.state === 'SUBAGENT_STATE_KILLED');
      const dbConfirmedFullyIdle =
        isAuthoritativeDb &&
        row?.status === 'CASCADE_RUN_STATUS_IDLE' &&
        !row.not_fully_idle;
      const activeBackgroundTask = killed || dbConfirmedFullyIdle ? null : tStats.activeBackgroundTask;

      const status: ConversationSummary['status'] =
        killed
          ? 'IDLE'
          : row?.status === 'CASCADE_RUN_STATUS_RUNNING'
            ? 'RUNNING'
            : row?.status === 'CASCADE_RUN_STATUS_IDLE'
              ? 'IDLE'
              : Boolean(activeBackgroundTask)
                ? 'RUNNING'
                : 'IDLE';

      const stalledAgeMs =
        status === 'RUNNING' && !activeBackgroundTask && tStats.lastStepMs > 0
          ? nowMs - tStats.lastStepMs
          : 0;
      const stalled = status === 'RUNNING' && !activeBackgroundTask && stalledAgeMs >= STALL_THRESHOLD_MS;
      const stalledForSec = stalled ? Math.floor(stalledAgeMs / 1000) : null;

      let burn10m = 0;
      if (status === 'RUNNING' || nowMs - tStats.lastStepMs <= 15 * 60_000) {
        for (let i = tStats.turnLedger.length - 1; i >= 0; i--) {
          const entry = tStats.turnLedger[i]!;
          if (entry.tsMs < tenMinCutoff) break;
          burn10m += entry.inputTokens + entry.outputTokens;
        }
      }

      const isMultiModel =
        tStats.modelsUsed.length > 1 ||
        tStats.modelsUsed.some((m) => /orchestrator|worker/i.test(m)) ||
        Boolean(ann?.planExecute);

      const title =
        ann?.title ||
        row?.title ||
        (swarmWorker ? `@${swarmWorker.agentName}` : '') ||
        sub?.role ||
        row?.agent_name ||
        row?.preview?.slice(0, 60) ||
        `Chat ${cid.slice(0, 8)}`;

      const rowModifiedMs = row?.last_modified_time ? Date.parse(row.last_modified_time) : NaN;
      const stepModifiedMs = tStats.lastStepAt ? Date.parse(tStats.lastStepAt) : NaN;
      const lastModifiedTime =
        tStats.lastStepAt &&
        Number.isFinite(stepModifiedMs) &&
        (!Number.isFinite(rowModifiedMs) || stepModifiedMs > rowModifiedMs)
          ? tStats.lastStepAt
          : row?.last_modified_time || tStats.lastStepAt || new Date(0).toISOString();

      const summary: ConversationSummary = {
        id: cid,
        title,
        preview: row?.preview || '',
        projectId,
        projectName,
        workspaceUris: row?.workspace_uris.length ? row.workspace_uris : sub?.workspaceUris ?? [],
        status,
        notFullyIdle: Boolean(row?.not_fully_idle),
        killed,
        parentConversationId: parentId,
        rootConversationId: cid, // resolved in second pass
        relation,
        agentName: row?.agent_name || swarmWorker?.agentName || null,
        subagentRole: sub?.role || null,
        subagentTypeName: sub?.typeName || null,
        subagentState: sub?.state || null,
        spawnStepIndex: sub?.spawnStepIndex ?? null,
        nestingDepth: row?.nesting_depth ?? (parentId ? 1 : 0),
        stepCount: Math.max(row?.step_count ?? 0, tStats.stepCount),
        firstStepAt: tStats.firstStepAt,
        lastStepAt: tStats.lastStepAt,
        lastModifiedTime,
        lastUserInputTime: row?.last_user_input_time ?? null,
        markedAsUnread: Boolean(ann?.markedAsUnread),
        planExecute: Boolean(ann?.planExecute),
        isMultiModel,
        latestModel: tStats.latestModel,
        modelsUsed: [...tStats.modelsUsed],
        cacheHitByModel: tStats.cacheHitByModel.map((x) => ({ ...x })),
        latestActivity: killed ? null : activeBackgroundTask || tStats.latestActivity,
        activeBackgroundTask,
        stalled,
        stalledForSec,
        consecutiveErrorCount: tStats.consecutiveErrorCount,
        burn10mNonCachedAndOutput: burn10m,
        contextMetrics: { ...tStats.contextMetrics },
        cumulativeTokens: { ...tStats.cumulativeTokens },
        rolledUpTokens: { ...tStats.cumulativeTokens },
        errorCount: tStats.errorCount,
        quotaHitCount: tStats.quotaHitCount,
        hasSwarm: Boolean(isCoordinator),
        swarmId: isCoordinator ? ownSwarm!.id : swarmWorker?.swarmId ?? null,
        swarmTitle: isCoordinator ? ownSwarm!.title : swarmWorker?.swarmTitle ?? null,
        childIds: [],
        sideQuestionIds: [],
      };
      convById.set(cid, summary);
    }

    // Second pass: link parent <-> children, side questions, and root IDs
    for (const c of convById.values()) {
      let root = c;
      const visited = new Set<string>([c.id]);
      while (root.parentConversationId && convById.has(root.parentConversationId)) {
        if (visited.has(root.parentConversationId)) break;
        visited.add(root.parentConversationId);
        root = convById.get(root.parentConversationId)!;
      }
      c.rootConversationId = root.id;
      c.nestingDepth = Math.max(0, visited.size - 1);

      if (c.parentConversationId && convById.has(c.parentConversationId)) {
        const parent = convById.get(c.parentConversationId)!;
        if (c.relation === 'side_question') {
          parent.sideQuestionIds.push(c.id);
        } else {
          parent.childIds.push(c.id);
        }
      }
    }

    // Third pass: roll up descendant tokens into parents
    const rolledUpMemo = new Map<string, TokenTotals>();
    const computeRollup = (id: string, stack = new Set<string>()): TokenTotals => {
      if (rolledUpMemo.has(id)) return rolledUpMemo.get(id)!;
      const c = convById.get(id);
      if (!c) return emptyTokens();
      const total = { ...c.cumulativeTokens };
      stack.add(id);
      for (const childId of [...c.childIds, ...c.sideQuestionIds]) {
        if (!stack.has(childId)) {
          addTokens(total, computeRollup(childId, stack));
        }
      }
      stack.delete(id);
      rolledUpMemo.set(id, total);
      c.rolledUpTokens = total;
      return total;
    };
    for (const id of convById.keys()) computeRollup(id);
    computeTreeCacheHitRollups(convById);

    this.conversations = [...convById.values()].sort((a, b) =>
      b.lastModifiedTime.localeCompare(a.lastModifiedTime),
    );
    this.convById = convById;

    this.projects = [...projectsMap.values()]
      .map((p) => ({
        id: p.id,
        name: p.name,
        folderUris: p.folderUris,
        conversationCount: projectCounts.get(p.id) ?? 0,
      }))
      .sort((a, b) => b.conversationCount - a.conversationCount || a.name.localeCompare(b.name));

    // Refresh remote control log tail using daemon info
    const daemon = this.healthReader.readDaemon();
    const updater = this.healthReader.readUpdater(daemon.startedAt, daemon.version);
    const crashes = this.healthReader.readCrashes(daemon.pid);
    const rc = this.healthReader.getRemoteControlSnapshot(daemon);
    const updatePending =
      updater.success === true &&
      /restart/i.test(updater.message ?? '') &&
      !updater.appliedByRestart;

    // Hash state fingerprint for SSE change detection
    const h = createHash('sha1');
    h.update(
      `${this.conversations.length}|${this.swarmSummaries.length}|${daemon.online ? 1 : 0}|${daemon.pid ?? ''}|${crashes.length}|${updatePending ? 1 : 0}|${rc.transport}|${rc.activeMeshSessions}|${rc.quotaErrors.length}|${rc.streamTimeouts.length}`,
    );
    for (const c of this.conversations.slice(0, 30)) {
      h.update(
        `|${c.id}:${c.status}:${c.stepCount}:${c.contextMetrics.currentContextTokens}:${c.contextMetrics.justCompacted ? 1 : 0}:${c.latestModel}:${c.errorCount}:${c.stalled ? 1 : 0}`,
      );
    }
    for (const s of this.swarmSummaries) {
      h.update(`|sw:${s.id}:${s.headSeq}:${s.activeCount}:${s.stuckCount}:${s.errorCount}:${s.totalUnread}`);
    }
    const digest = h.digest('hex');
    if (digest !== this.lastHash) {
      this.lastHash = digest;
      this.notifyStateChange();
      return true;
    }
    return false;
  }

  startPolling(): void {
    if (this.closed) return;
    this.refresh();
    const scheduleNext = () => {
      if (this.closed) return;
      const delay = this.sseListeners.size > 0 ? this.config.pollActiveMs : this.config.pollIdleMs;
      this.timer = setTimeout(() => {
        try {
          this.refresh();
        } catch {
          // Never crash 24/7 loop on transient read error
        }
        scheduleNext();
      }, delay);
      this.timer.unref?.();
    };
    scheduleNext();
  }

  stop(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.walReader.closeDb();
  }

  subscribe(listener: (stateVersion: number) => void): () => void {
    this.sseListeners.add(listener);
    return () => {
      this.sseListeners.delete(listener);
    };
  }

  getHealthz(): HealthzResponse {
    const readable = this.isGeminiReadable();
    const daemon = this.healthReader.readDaemon();
    return {
      ok: readable,
      uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)),
      geminiReadable: readable,
      conversationsIndexed: this.conversations.length,
      swarmsIndexed: this.swarmSummaries.length,
      version: daemon.version,
    };
  }

  getConversations(filters?: {
    project?: string;
    status?: string;
    hasSwarm?: boolean;
    includeSubagents?: boolean;
  }): ConversationSummary[] {
    let list = this.conversations;
    if (filters?.project) {
      list = list.filter((c) => c.projectId === filters.project || c.projectName === filters.project);
    }
    if (filters?.status === 'RUNNING' || filters?.status === 'IDLE') {
      list = list.filter((c) => c.status === filters.status);
    }
    if (filters?.hasSwarm) {
      list = list.filter((c) => c.hasSwarm);
    }
    if (filters?.includeSubagents === false) {
      list = list.filter((c) => c.relation === 'main');
    }
    return list;
  }

  getConversationDetail(id: string): ConversationDetail | null {
    const summary = this.convById.get(id);
    if (!summary) return null;
    const tStats = this.transcriptIndexer.getStats(id);
    const allStats = this.transcriptIndexer.getAllStats();
    const attachCurve = (c: ConversationSummary): ChildConversationSummary => {
      const cStats = allStats.get(c.id) ?? this.transcriptIndexer.getStats(c.id);
      return {
        ...c,
        contextCurve: downsampleSparklineCurve(cStats.contextCurve, 60),
      };
    };
    const children = summary.childIds
      .map((cid) => this.convById.get(cid))
      .filter((c): c is ConversationSummary => Boolean(c))
      .sort((a, b) => (a.spawnStepIndex ?? 999999) - (b.spawnStepIndex ?? 999999))
      .map(attachCurve);
    const sideQuestions = summary.sideQuestionIds
      .map((cid) => this.convById.get(cid))
      .filter((c): c is ConversationSummary => Boolean(c))
      .map(attachCurve);

    const cacheTtl = computeCacheTtlInsights([summary], allStats, null);
    const allTreeConvs = [summary, ...children, ...sideQuestions];
    const treeCacheTtl =
      children.length + sideQuestions.length > 0
        ? computeCacheTtlInsights(allTreeConvs, allStats, null)
        : undefined;

    return {
      ...summary,
      contextCurve: tStats.contextCurve,
      touchedFiles: tStats.touchedFiles,
      errors: [...tStats.errors].reverse(),
      quotaHits: tStats.quotaHits.map((q) => ({ ...q, conversationTitle: summary.title })),
      children,
      sideQuestions,
      cacheTtl,
      treeCacheTtl,
    };
  }

  getSwarms(): SwarmSummary[] {
    return this.swarmSummaries;
  }

  getSwarmDetail(id: string): SwarmDetail | null {
    return this.swarmDetails.get(id) ?? null;
  }

  getSwarmContextForConversation(convId: string): SwarmMessageContext | undefined {
    const workerInfo = this.workerToSwarm.get(convId);
    const detail = this.swarmDetails.get(convId) ?? (workerInfo ? this.swarmDetails.get(workerInfo.swarmId) : undefined);
    if (!detail) return undefined;
    const messages = this.swarmBoards.get(detail.id) ?? [];
    const boardById = new Map<number, SwarmBoardMessage>();
    for (const msg of messages) {
      boardById.set(msg.seq, msg);
    }
    const memberConvByName = new Map<string, string>();
    for (const member of detail.members) {
      if (member.name && member.conversationId) {
        memberConvByName.set(member.name, member.conversationId);
        memberConvByName.set(member.name.toLowerCase(), member.conversationId);
      }
    }
    const selfAgentName =
      workerInfo?.agentName || (detail.coordinatorConvId === convId ? 'coordinator' : null);
    return {
      swarmId: detail.id,
      boardById,
      memberConvByName,
      selfAgentName,
      boardMessages: messages,
    };
  }

  getSwarmBoard(id: string, opts?: { channel?: string; agent?: string; q?: string; limit?: number; beforeSeq?: number }) {
    const detail = this.swarmDetails.get(id);
    if (!detail) return null;
    let msgs = this.swarmBoards.get(id) ?? [];
    if (opts?.channel && opts.channel !== 'all') {
      msgs = msgs.filter((m) => m.channel === opts.channel);
    }
    if (opts?.agent) {
      const a = opts.agent.toLowerCase();
      msgs = msgs.filter((m) => m.agent.toLowerCase() === a);
    }
    if (opts?.q) {
      const ql = opts.q.toLowerCase();
      msgs = msgs.filter((m) => m.text.toLowerCase().includes(ql) || m.agent.toLowerCase().includes(ql));
    }
    if (typeof opts?.beforeSeq === 'number') {
      msgs = msgs.filter((m) => m.seq < opts.beforeSeq!);
    }
    const limit = Math.max(1, Math.min(300, opts?.limit ?? 150));
    const sliced = msgs.slice(-limit);
    return {
      swarmId: detail.id,
      headSeq: detail.headSeq,
      channels: detail.channels,
      messages: sliced,
    };
  }

  getAnalytics(window: AnalyticsWindow, tzOffsetMin = 0): UsageAnalyticsResponse {
    const nowMs = Date.now();
    const cacheKey = `${window}:${tzOffsetMin}`;
    const cached = this.analyticsCache.get(cacheKey);
    if (
      cached &&
      cached.stateVersion === this.stateVersion &&
      nowMs - cached.cachedAtMs < ANALYTICS_CACHE_TTL_MS
    ) {
      this.analyticsCache.delete(cacheKey);
      this.analyticsCache.set(cacheKey, cached);
      return cached.value;
    }

    const daemon = this.healthReader.readDaemon();
    const rc = this.healthReader.getRemoteControlSnapshot(daemon);
    const extraQuota: QuotaHitEvent[] = rc.quotaErrors.map((e, i) => ({
      conversationId: 'cli-log',
      conversationTitle: 'cli.log',
      stepIndex: i,
      timestamp: e.timestamp,
      model: null,
      snippet: e.message,
      source: 'cli_log',
    }));
    const result = computeUsageAnalytics(
      this.conversations,
      this.transcriptIndexer.getAllStats(),
      window,
      nowMs,
      extraQuota,
      tzOffsetMin,
    );
    setBoundedAggCache(this.analyticsCache, cacheKey, {
      stateVersion: this.stateVersion,
      cachedAtMs: nowMs,
      value: result,
    });
    return result;
  }

  getQuotaAttribution(opts: {
    pool: QuotaPool;
    windowHours: number;
    resetAtMs: number;
    remainingPct: number;
  }): QuotaAttributionResponse {
    return computeQuotaAttribution(this.conversations, this.transcriptIndexer.getAllStats(), {
      ...opts,
      nowMs: Date.now(),
    });
  }

  getModelsCatalog(): ModelsCatalogResponse {
    const observed = new Map<string, number>();
    for (const stats of this.transcriptIndexer.getAllStats().values()) {
      for (const m of stats.cacheHitByModel) {
        observed.set(m.model, (observed.get(m.model) ?? 0) + m.turns);
      }
      for (const m of stats.modelsUsed) {
        if (!observed.has(m)) observed.set(m, 0);
      }
    }
    return this.modelCatalog.getResponse(observed);
  }

  search(query: string): SearchResponse {
    const q = query.trim();
    if (!q) return { query: '', source: 'index', hits: [] };

    const ql = q.toLowerCase();
    const hits: SearchHit[] = [];
    const seen = new Set<string>();

    // 1. SQLite FTS5
    const ftsHits = this.walReader.searchFts(q, 25);
    for (const fh of ftsHits) {
      const conv = this.convById.get(fh.conversationId);
      seen.add(fh.conversationId);
      hits.push({
        conversationId: fh.conversationId,
        title: conv?.title || fh.title || fh.conversationId.slice(0, 8),
        projectName: conv?.projectName || fh.project || 'Unassigned',
        relation: conv?.relation ?? 'main',
        latestModel: conv?.latestModel ?? null,
        status: conv?.status ?? 'IDLE',
        lastModifiedTime: conv?.lastModifiedTime ?? new Date(0).toISOString(),
        snippet: fh.snippet || conv?.preview || '',
        source: 'fts',
      });
    }

    // 2. Live in-memory metadata & model search
    for (const c of this.conversations) {
      if (seen.has(c.id)) continue;
      const inMeta =
        c.title.toLowerCase().includes(ql) ||
        c.preview.toLowerCase().includes(ql) ||
        c.projectName.toLowerCase().includes(ql) ||
        (c.agentName?.toLowerCase().includes(ql) ?? false) ||
        (c.subagentRole?.toLowerCase().includes(ql) ?? false) ||
        c.id.toLowerCase().includes(ql);
      const inModel = c.modelsUsed.some((m) => m.toLowerCase().includes(ql));
      if (inMeta || inModel) {
        seen.add(c.id);
        hits.push({
          conversationId: c.id,
          title: c.title,
          projectName: c.projectName,
          relation: c.relation,
          latestModel: c.latestModel,
          status: c.status,
          lastModifiedTime: c.lastModifiedTime,
          snippet: inModel && !inMeta ? `Model: ${c.modelsUsed.join(', ')}` : c.preview.slice(0, 140),
          source: inModel && !inMeta ? 'model' : 'metadata',
        });
      }
      if (hits.length >= 40) break;
    }

    return {
      query: q,
      source: this.walReader.mode === 'wal-snapshot' ? 'fts+index' : 'index',
      hits: hits.sort((a, b) => b.lastModifiedTime.localeCompare(a.lastModifiedTime)).slice(0, 40),
    };
  }

  getSystemHealth(): SystemHealthResponse {
    const daemon = this.healthReader.readDaemon();
    const updater = this.healthReader.readUpdater(daemon.startedAt, daemon.version);
    const crashes = this.healthReader.readCrashes(daemon.pid);
    const presenceCount = this.healthReader.readPresenceCount();
    const remoteControl = this.healthReader.getRemoteControlSnapshot(daemon);
    const settings = this.healthReader.readSettings();
    const mcp = this.healthReader.readMcpServers(this.projects);

    return {
      daemon,
      updater,
      presenceCount,
      crashes,
      remoteControl,
      projects: this.projects,
      settings,
      mcpServers: mcp.servers,
      mcpMeta: {
        unmountedWorkspaces: mcp.unmountedWorkspaces,
      },
      collector: {
        geminiDirReadable: this.isGeminiReadable(),
        conversationsIndexed: this.conversations.length,
        swarmsIndexed: this.swarmSummaries.length,
        sqliteMode: this.walReader.mode,
        lastPollAt: this.lastPollAt,
        memoryRssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
        uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)),
        softCompactionLimit: this.config.compactionSoftLimit,
      },
    };
  }

  private computePulseKpis(rangeCutoffMs: number | null, nowMs: number, reuse24h: boolean): {
    w5Kpis: UsageAnalyticsKpis;
    w24Kpis: UsageAnalyticsKpis;
    wRangeKpis: UsageAnalyticsKpis;
  } {
    const cut5h = nowMs - 5 * 3600_000;
    const cut24h = nowMs - 24 * 3600_000;
    const acc5 = createKpiAccum();
    const acc24 = createKpiAccum();
    const accRange = reuse24h ? acc24 : createKpiAccum();

    for (const stats of this.transcriptIndexer.getAllStats().values()) {
      for (const entry of stats.turnLedger) {
        if (entry.tsMs > nowMs) continue;
        const in5 = entry.tsMs >= cut5h;
        const in24 = in5 || entry.tsMs >= cut24h;
        const inRange = !reuse24h && (rangeCutoffMs === null || entry.tsMs >= rangeCutoffMs);
        if (!in5 && !in24 && !inRange) continue;

        const isActiveTurn = !entry.isCheckpoint && (entry.inputTokens > 0 || entry.cacheReadTokens > 0 || entry.outputTokens > 0);
        const nonCachedOut = entry.inputTokens + entry.outputTokens;
        const usd = estimateTokenCostUsd(entry.model, entry.inputTokens, entry.cacheReadTokens, entry.outputTokens);
        const is3p = getModelInfo(entry.model).quotaPool === '3p';

        const addTo = (acc: KpiAccum) => {
          if (entry.isQuotaError) acc.quotaHits += 1;
          if (entry.isCheckpoint) acc.compactions += 1;
          if (isActiveTurn) {
            acc.turns += 1;
            acc.hitInp += entry.inputTokens;
            acc.hitCr += entry.cacheReadTokens;
          }
          acc.inputTokens += entry.inputTokens;
          acc.cacheReadTokens += entry.cacheReadTokens;
          acc.outputTokens += entry.outputTokens;
          acc.nonCachedAndOutput += nonCachedOut;
          acc.estimatedUsd += usd;
          if (is3p) acc.usd3p += usd;
          else acc.usdGemini += usd;
        };

        if (in5) addTo(acc5);
        if (in24) addTo(acc24);
        if (inRange) addTo(accRange);
      }
    }

    const w5Kpis = finalizeKpiAccum(acc5);
    const w24Kpis = finalizeKpiAccum(acc24);
    const wRangeKpis = reuse24h ? w24Kpis : finalizeKpiAccum(accRange);
    return { w5Kpis, w24Kpis, wRangeKpis };
  }

  private getPulseHealth() {
    const daemon = this.healthReader.readDaemon();
    const updater = this.healthReader.readUpdater(daemon.startedAt, daemon.version);
    const crashes = this.healthReader.readCrashes(daemon.pid);
    const remoteControl = this.healthReader.getRemoteControlSnapshot(daemon);
    return { daemon, updater, crashes, remoteControl };
  }

  getPulse(range: PulseRange = '7d'): PulseResponse {
    const nowMs = Date.now();
    const parsedRange = parseTimeRange(range) ?? parseTimeRange('7d')!;
    const normalizedRange = parsedRange.range;

    const cached = this.pulseCache.get(normalizedRange);
    if (
      cached &&
      cached.stateVersion === this.stateVersion &&
      nowMs - cached.cachedAtMs < PULSE_CACHE_TTL_MS
    ) {
      this.pulseCache.delete(normalizedRange);
      this.pulseCache.set(normalizedRange, cached);
      return cached.value;
    }

    const span = parsedRange.durationMs;
    const cutoffMs = span !== null ? nowMs - span : null;

    const health = this.getPulseHealth();
    const allStats = this.transcriptIndexer.getAllStats();
    const { w5Kpis, w24Kpis, wRangeKpis } = this.computePulseKpis(cutoffMs, nowMs, normalizedRange === '24h');
    const velocity5h = compute5hVelocityAndRollOff(allStats, nowMs);

    const convsInRange = this.conversations.filter((c) => {
      if (c.status === 'RUNNING') return true;
      if (cutoffMs === null) return true;
      const ms = Date.parse(c.lastModifiedTime);
      return Number.isFinite(ms) && ms >= cutoffMs;
    });

    const swarmsInRange = this.swarmSummaries.filter((s) => {
      if (s.activeCount > 0) return true;
      if (cutoffMs === null) return true;
      const ts = normalizeUtcIso(s.lastMessageAt) || normalizeUtcIso(s.createdAt);
      if (!ts) return false;
      const ms = Date.parse(ts);
      return Number.isFinite(ms) && ms >= cutoffMs;
    });

    const alerts: PulseAlert[] = [];
    if (w24Kpis.quotaHits > 0 || health.remoteControl.quotaErrors.length > 0) {
      alerts.push({
        id: 'quota-alert',
        kind: 'quota',
        severity: 'high',
        title: `Quota / 429 activity detected`,
        detail: `${w24Kpis.quotaHits} transcript event(s) in 24h · ${health.remoteControl.quotaErrors.length} log line(s)`,
        href: '/analytics',
      });
    }

    // FR #6: Stalled agent / stream timeout detector
    for (const c of convsInRange) {
      if (c.status === 'RUNNING' && c.stalled) {
        const mins = Math.max(1, Math.round((c.stalledForSec ?? 0) / 60));
        alerts.push({
          id: `stalled-${c.id}`,
          kind: 'stalled',
          severity: 'med',
          title: `Stalled / possible stream timeout: ${c.title}`,
          detail: `RUNNING with no transcript activity for ${mins}m.`,
          href: `/sessions/${c.id}`,
        });
      }
    }

    // FR #7: Runaway error loop / burn spike detector
    const tenMinCutoff = nowMs - 10 * 60_000;
    for (const c of convsInRange) {
      if (c.status !== 'RUNNING') continue;
      const stats = allStats.get(c.id);
      if (!stats) continue;
      let turns10m = 0;
      for (let i = stats.turnLedger.length - 1; i >= 0; i--) {
        if (stats.turnLedger[i]!.tsMs < tenMinCutoff) break;
        if (!stats.turnLedger[i]!.isCheckpoint) turns10m += 1;
      }
      if (c.consecutiveErrorCount >= 3 || (c.burn10mNonCachedAndOutput >= RUNAWAY_BURN_10M && turns10m >= RUNAWAY_TURNS_10M)) {
        alerts.push({
          id: `loop-${c.id}`,
          kind: 'loop',
          severity: 'high',
          title: `Runaway loop / burn spike: ${c.title}`,
          detail:
            c.consecutiveErrorCount >= 3
              ? `${c.consecutiveErrorCount} consecutive errors recorded.`
              : `${Math.round(c.burn10mNonCachedAndOutput / 1000)}K non-cached+out across ${turns10m} turns in 10m.`,
          href: `/sessions/${c.id}`,
        });
      }
    }

    for (const sw of swarmsInRange) {
      if (sw.stuckCount > 0 || sw.errorCount > 0) {
        alerts.push({
          id: `sw-alert-${sw.id}`,
          kind: sw.errorCount > 0 ? 'error' : 'stuck',
          severity: sw.errorCount > 0 ? 'high' : 'med',
          title: `Swarm attention: ${sw.title}`,
          detail: `${sw.errorCount} error/quota · ${sw.stuckCount} stuck worker(s)`,
          href: `/swarms/${sw.id}`,
        });
      }
    }

    // Bug #2: Routine per-tab WebRTC disconnects no longer raise false-positive WebChannel alerts!

    // Bug #3: Only alert on NON-EMPTY crash logs (ignore Go's 0-byte active crash sink)
    const realCrashes = health.crashes.filter((c) => c.sizeBytes > 0);
    if (realCrashes.length > 0) {
      const latest = realCrashes[0]!;
      alerts.push({
        id: 'crash-alert',
        kind: 'crash',
        severity: 'med',
        title: `${realCrashes.length} crash log(s) recorded`,
        detail: `Latest: ${latest.name}`,
        href: '/system',
      });
    }

    // Bug #1: Suppress stale "restart CLI" alert when daemon already restarted after update_status.json mtime
    if (
      health.updater.success === true &&
      /restart/i.test(health.updater.message ?? '') &&
      !health.updater.appliedByRestart
    ) {
      const shortUtc = (iso: string | null) =>
        iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : 'unknown time';
      const pending = health.updater.pendingVersion;
      const title =
        pending && health.daemon.version
          ? `CLI update ready (v${health.daemon.version} → v${pending})`
          : pending
            ? `CLI update ready (v${pending})`
            : 'CLI update ready';
      const detailParts: string[] = [];
      if (health.daemon.version) {
        detailParts.push(
          `Running v${health.daemon.version}${health.daemon.startedAt ? ` (started ${shortUtc(health.daemon.startedAt)})` : ''}`,
        );
      }
      if (health.updater.updatedAt) {
        detailParts.push(
          pending
            ? `v${pending} ready since ${shortUtc(health.updater.updatedAt)}`
            : `newer update written ${shortUtc(health.updater.updatedAt)}`,
        );
      }
      const detail =
        detailParts.length > 0
          ? `${detailParts.join(' · ')} — restart CLI to apply.`
          : health.updater.message || 'Restart CLI to apply update.';
      alerts.push({
        id: 'update-restart',
        kind: 'update',
        severity: 'low',
        title,
        detail,
        href: '/system',
      });
    }

    const activeSessions = convsInRange.filter((c) => c.status === 'RUNNING');
    // Bugs #12 & #17: Exclude killed workers and freshly compacted sessions from hot context ranking
    const hotSessions = convsInRange
      .filter(
        (c) =>
          !c.killed &&
          !c.contextMetrics.justCompacted &&
          c.contextMetrics.currentContextTokens > 0,
      )
      .sort((a, b) => b.contextMetrics.utilizationPct - a.contextMetrics.utilizationPct)
      .slice(0, 8);

    const activeSwarms = swarmsInRange.filter((s) => s.activeCount > 0 || s.waitingCount > 0).length;

    const result: PulseResponse = {
      generatedAt: new Date(nowMs).toISOString(),
      range: normalizedRange,
      daemon: health.daemon,
      transport: health.remoteControl.transport,
      activeMeshSessions: health.remoteControl.activeMeshSessions,
      counts: {
        totalConversations: convsInRange.length,
        mainConversations: convsInRange.filter((c) => c.relation === 'main').length,
        runningConversations: activeSessions.length,
        subagents: convsInRange.filter((c) => c.relation === 'subagent' || c.relation === 'swarm_worker').length,
        swarms: swarmsInRange.length,
        activeSwarms,
      },
      window5h: w5Kpis,
      velocity5h,
      window24h: w24Kpis,
      windowRange: wRangeKpis,
      alerts,
      activeSessions: activeSessions.slice(0, 12),
      hotSessions,
      recentSwarms: swarmsInRange.slice(0, 6),
    };
    setBoundedAggCache(this.pulseCache, normalizedRange, {
      stateVersion: this.stateVersion,
      cachedAtMs: nowMs,
      value: result,
    });
    return result;
  }
}
