import { createHash } from 'node:crypto';
import { existsSync, accessSync, constants, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AnalyticsWindow,
  ConversationDetail,
  ConversationRelation,
  ConversationSummary,
  HealthzResponse,
  ProjectInfo,
  PulseAlert,
  PulseResponse,
  QuotaHitEvent,
  SearchHit,
  SearchResponse,
  SwarmBoardMessage,
  SwarmDetail,
  SwarmSummary,
  SystemHealthResponse,
  TokenTotals,
  UsageAnalyticsResponse,
} from '@agy-dashboard/shared';
import type { AppConfig } from './config.js';
import { computeUsageAnalytics } from './readers/analyticsEngine.js';
import { HealthReader } from './readers/healthReader.js';
import { InspectorReader } from './readers/inspectorReader.js';
import { readAllAnnotations, readAllProjects, readAllSubagentMetas } from './readers/subagentReader.js';
import { SwarmReader } from './readers/swarmReader.js';
import { TranscriptIndexer } from './readers/transcriptIndex.js';
import { WalSnapshotReader } from './readers/walSnapshot.js';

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

export class DashboardState {
  public readonly config: AppConfig;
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
  private projects: ProjectInfo[] = [];

  private sseListeners = new Set<(stateVersion: number) => void>();
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(config: AppConfig) {
    this.config = config;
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

  refresh(): boolean {
    const nowIso = new Date().toISOString();
    this.lastPollAt = nowIso;

    const rawRows = this.walReader.listSummaries();
    const annotations = readAllAnnotations(this.config.appDataDir);
    const subagentMetas = readAllSubagentMetas(this.config.appDataDir);
    const projectsMap = readAllProjects(this.config.configDir);

    // Collect union of conversation IDs across SQLite, subagents, and brain/
    const rowById = new Map<string, (typeof rawRows)[number]>();
    for (const r of rawRows) rowById.set(r.conversation_id, r);

    const allIds = new Set<string>(rowById.keys());
    for (const cid of subagentMetas.keys()) allIds.add(cid);
    const brainDir = join(this.config.appDataDir, 'brain');
    if (existsSync(brainDir)) {
      try {
        for (const e of readdirSync(brainDir, { withFileTypes: true })) {
          if (e.isDirectory() && !e.name.startsWith('.') && e.name.length >= 8) {
            allIds.add(e.name);
          }
        }
      } catch {
        // ignore
      }
    }

    // Update all transcript indexes
    for (const cid of allIds) {
      this.transcriptIndexer.getStats(cid);
    }

    // Read swarms (also updates worker transcripts)
    const swarmResult = this.swarmReader.readAll(this.transcriptIndexer, this.config.basePath);
    this.swarmSummaries = swarmResult.summaries;
    this.swarmDetails = swarmResult.details;
    this.swarmBoards = swarmResult.boards;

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

    for (const cid of allIds) {
      const row = rowById.get(cid);
      const ann = annotations.get(cid);
      const sub = subagentMetas.get(cid);
      const tStats = this.transcriptIndexer.getStats(cid);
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

      const status: ConversationSummary['status'] =
        row?.status === 'CASCADE_RUN_STATUS_RUNNING'
          ? 'RUNNING'
          : row?.status === 'CASCADE_RUN_STATUS_IDLE'
            ? 'IDLE'
            : Boolean(tStats.activeBackgroundTask) && !row?.killed
              ? 'RUNNING'
              : 'IDLE';

      const title =
        ann?.title ||
        row?.title ||
        (swarmWorker ? `@${swarmWorker.agentName}` : '') ||
        sub?.role ||
        row?.agent_name ||
        row?.preview?.slice(0, 60) ||
        `Chat ${cid.slice(0, 8)}`;

      const lastModifiedTime =
        tStats.lastStepAt && tStats.lastStepAt > (row?.last_modified_time ?? '')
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
        killed: Boolean(row?.killed || sub?.state === 'SUBAGENT_STATE_KILLED'),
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
        lastModifiedTime,
        lastUserInputTime: row?.last_user_input_time ?? null,
        markedAsUnread: Boolean(ann?.markedAsUnread),
        planExecute: Boolean(ann?.planExecute),
        latestModel: tStats.latestModel,
        modelsUsed: [...tStats.modelsUsed],
        latestActivity: tStats.activeBackgroundTask || tStats.latestActivity,
        activeBackgroundTask: tStats.activeBackgroundTask,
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

    // Refresh remote control log tail
    const rc = this.healthReader.getRemoteControlSnapshot();

    // Hash state fingerprint for SSE change detection
    const h = createHash('sha1');
    h.update(`${this.conversations.length}|${this.swarmSummaries.length}|${rc.transport}|${rc.activeMeshSessions}|${rc.quotaErrors.length}`);
    for (const c of this.conversations.slice(0, 30)) {
      h.update(`|${c.id}:${c.status}:${c.stepCount}:${c.contextMetrics.currentContextTokens}:${c.latestModel}:${c.errorCount}`);
    }
    for (const s of this.swarmSummaries) {
      h.update(`|sw:${s.id}:${s.headSeq}:${s.activeCount}:${s.stuckCount}:${s.errorCount}:${s.totalUnread}`);
    }
    const digest = h.digest('hex');
    if (digest !== this.lastHash) {
      this.lastHash = digest;
      this.stateVersion += 1;
      for (const listener of this.sseListeners) {
        try {
          listener(this.stateVersion);
        } catch {
          // ignore
        }
      }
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
    const children = summary.childIds
      .map((cid) => this.convById.get(cid))
      .filter((c): c is ConversationSummary => Boolean(c))
      .sort((a, b) => (a.spawnStepIndex ?? 999999) - (b.spawnStepIndex ?? 999999));
    const sideQuestions = summary.sideQuestionIds
      .map((cid) => this.convById.get(cid))
      .filter((c): c is ConversationSummary => Boolean(c));

    return {
      ...summary,
      contextCurve: tStats.contextCurve,
      touchedFiles: tStats.touchedFiles,
      quotaHits: tStats.quotaHits.map((q) => ({ ...q, conversationTitle: summary.title })),
      children,
      sideQuestions,
    };
  }

  getSwarms(): SwarmSummary[] {
    return this.swarmSummaries;
  }

  getSwarmDetail(id: string): SwarmDetail | null {
    return this.swarmDetails.get(id) ?? null;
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

  getAnalytics(window: AnalyticsWindow): UsageAnalyticsResponse {
    const rc = this.healthReader.getRemoteControlSnapshot();
    const extraQuota: QuotaHitEvent[] = rc.quotaErrors.map((e, i) => ({
      conversationId: 'cli-log',
      conversationTitle: 'cli.log',
      stepIndex: i,
      timestamp: e.timestamp,
      model: null,
      snippet: e.message,
      source: 'cli_log',
    }));
    return computeUsageAnalytics(
      this.conversations,
      this.transcriptIndexer.getAllStats(),
      window,
      Date.now(),
      extraQuota,
    );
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
    const updater = this.healthReader.readUpdater();
    const crashes = this.healthReader.readCrashes();
    const presenceCount = this.healthReader.readPresenceCount();
    const remoteControl = this.healthReader.getRemoteControlSnapshot();
    const settings = this.healthReader.readSettings();
    const mcpServers = this.healthReader.readMcpServers();

    return {
      daemon,
      updater,
      presenceCount,
      crashes,
      remoteControl,
      projects: this.projects,
      settings,
      mcpServers,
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

  getPulse(): PulseResponse {
    const health = this.getSystemHealth();
    const w5 = this.getAnalytics('5h');
    const w24 = this.getAnalytics('24h');

    const alerts: PulseAlert[] = [];
    if (w24.kpis.quotaHits > 0 || health.remoteControl.quotaErrors.length > 0) {
      alerts.push({
        id: 'quota-alert',
        kind: 'quota',
        severity: 'high',
        title: `Quota / 429 activity detected`,
        detail: `${w24.kpis.quotaHits} transcript event(s) in 24h · ${health.remoteControl.quotaErrors.length} log line(s)`,
        href: '/analytics',
      });
    }
    for (const sw of this.swarmSummaries) {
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
    if (health.remoteControl.transport === 'webchannel') {
      alerts.push({
        id: 'webchannel-fallback',
        kind: 'webchannel',
        severity: 'low',
        title: 'Remote control on Boq WebChannel fallback',
        detail: 'WebRTC DataChannel is currently detached or unavailable.',
        href: '/system',
      });
    }
    if (health.crashes.length > 0) {
      const latest = health.crashes[0]!;
      alerts.push({
        id: 'crash-alert',
        kind: 'crash',
        severity: 'med',
        title: `${health.crashes.length} crash log(s) recorded`,
        detail: `Latest: ${latest.name}`,
        href: '/system',
      });
    }
    if (health.updater.success === true && /restart/i.test(health.updater.message ?? '')) {
      alerts.push({
        id: 'update-restart',
        kind: 'update',
        severity: 'low',
        title: 'CLI update ready',
        detail: health.updater.message || 'Restart CLI to apply update.',
        href: '/system',
      });
    }

    const activeSessions = this.conversations.filter((c) => c.status === 'RUNNING');
    const hotSessions = this.conversations
      .filter((c) => c.contextMetrics.currentContextTokens > 0)
      .sort((a, b) => b.contextMetrics.utilizationPct - a.contextMetrics.utilizationPct)
      .slice(0, 8);

    const activeSwarms = this.swarmSummaries.filter((s) => s.activeCount > 0 || s.waitingCount > 0).length;

    return {
      generatedAt: new Date().toISOString(),
      daemon: health.daemon,
      transport: health.remoteControl.transport,
      activeMeshSessions: health.remoteControl.activeMeshSessions,
      counts: {
        totalConversations: this.conversations.length,
        mainConversations: this.conversations.filter((c) => c.relation === 'main').length,
        runningConversations: activeSessions.length,
        subagents: this.conversations.filter((c) => c.relation === 'subagent' || c.relation === 'swarm_worker').length,
        swarms: this.swarmSummaries.length,
        activeSwarms,
      },
      window5h: w5.kpis,
      window24h: w24.kpis,
      alerts,
      activeSessions: activeSessions.slice(0, 12),
      hotSessions,
      recentSwarms: this.swarmSummaries.slice(0, 6),
    };
  }
}
