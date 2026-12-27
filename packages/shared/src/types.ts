import type { ModelCatalogEntry, ModelInfo, ModelOverridePatch, QuotaPool } from './models.js';

export type ConversationRelation =
  | 'main'
  | 'subagent'
  | 'side_question'
  | 'swarm_worker';

export type ConversationStatus = 'RUNNING' | 'IDLE';

export interface ContextMetrics {
  currentContextTokens: number;
  latestInputTokens: number;
  latestCacheReadTokens: number;
  latestOutputTokens: number;
  contextLimit: number;
  softCompactionLimit: number;
  utilizationPct: number;
  cacheHitPct: number;
  latestTurnCacheHitPct: number;
  compactionCount: number;
  justCompacted: boolean;
  lastCheckpointSummaryTokens: number | null;
}

export interface TokenTotals {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput: number;
  turns: number;
}

export interface ModelCacheHitStats {
  model: string;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput: number;
  cacheHitPct: number;
  estimatedUsd: number;
}

export interface TreeCacheHitStats {
  /** Weighted cache hit % across self + all descendants (excl. compactions) */
  cacheHitPct: number;
  /** Hit-eligible turns across self + all descendants */
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  /** Number of sessions in the tree (self + descendants) with >= 1 hit-eligible turn */
  sessionCount: number;
  /** Number of descendant sessions with >= 1 hit-eligible turn */
  descendantSessionCount: number;
  /** Weighted cache hit % across descendant sessions only (excl. self) */
  descendantsCacheHitPct: number;
  descendantsTurns: number;
  descendantsInputTokens: number;
  descendantsCacheReadTokens: number;
  /** Per-model cache hit stats aggregated across descendant sessions only */
  descendantsByModel: ModelCacheHitStats[];
}

export interface ContextPoint {
  stepIndex: number;
  seq?: number;
  timestamp: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  contextTokens: number;
  isCheckpoint: boolean;
  undone?: boolean;
}

export interface ErrorEventItem {
  stepIndex: number;
  timestamp: string;
  model: string | null;
  status: string;
  exitCode: number | null;
  snippet: string;
  isQuota: boolean;
}

export interface QuotaHitEvent {
  conversationId: string;
  conversationTitle: string;
  stepIndex: number;
  timestamp: string;
  model: string | null;
  snippet: string;
  source: 'transcript' | 'cli_log';
}

export interface ConversationSummary {
  id: string;
  title: string;
  preview: string;
  projectId: string;
  projectName: string;
  workspaceUris: string[];
  status: ConversationStatus;
  notFullyIdle: boolean;
  killed: boolean;
  parentConversationId: string | null;
  rootConversationId: string;
  relation: ConversationRelation;
  agentName: string | null;
  subagentRole: string | null;
  subagentTypeName: string | null;
  subagentState: string | null;
  spawnStepIndex: number | null;
  nestingDepth: number;
  stepCount: number;
  firstStepAt: string | null;
  lastStepAt: string | null;
  lastModifiedTime: string;
  lastUserInputTime: string | null;
  markedAsUnread: boolean;
  planExecute: boolean;
  isMultiModel: boolean;
  latestModel: string | null;
  modelsUsed: string[];
  cacheHitByModel: ModelCacheHitStats[];
  treeCacheHit?: TreeCacheHitStats;
  latestActivity: string | null;
  activeBackgroundTask: string | null;
  stalled: boolean;
  stalledForSec: number | null;
  consecutiveErrorCount: number;
  burn10mNonCachedAndOutput: number;
  contextMetrics: ContextMetrics;
  cumulativeTokens: TokenTotals;
  rolledUpTokens: TokenTotals;
  errorCount: number;
  quotaHitCount: number;
  hasSwarm: boolean;
  swarmId: string | null;
  swarmTitle: string | null;
  childIds: string[];
  sideQuestionIds: string[];
}

export interface ChildConversationSummary extends ConversationSummary {
  contextCurve: ContextPoint[];
}

export interface ConversationDetail extends ConversationSummary {
  contextCurve: ContextPoint[];
  touchedFiles: string[];
  errors: ErrorEventItem[];
  quotaHits: QuotaHitEvent[];
  children: ChildConversationSummary[];
  sideQuestions: ChildConversationSummary[];
  cacheTtl: CacheTtlInsights;
  treeCacheTtl?: CacheTtlInsights;
}

export interface ToolCallItem {
  name: string;
  args: Record<string, unknown>;
}

export interface StepItem {
  stepIndex: number;
  seq: number;
  undone?: boolean;
  rewindGroup?: number;
  source: string;
  type: string;
  status: string;
  createdAt: string | null;
  durationMs?: number | null;
  model: string | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  content: string;
  thinking: string | null;
  toolCalls: ToolCallItem[];
  pairedToolCall?: ToolCallItem | null;
  pairedPlannerStepIndex?: number;
  pairedPlannerSeq?: number;
  pairedOriginLabel?: string;
  pairedResultSteps?: Array<{ stepIndex: number; seq: number; toolName: string; isError?: boolean; completedAt?: string }>;
  error: string | null;
  exitCode: number | null;
  mediaCount: number;
  mediaPaths: string[];
  truncatedFields: string[];
}

export interface StepMinimapItem {
  stepIndex: number;
  seq: number;
  undone?: boolean;
  rewindGroup?: number;
  type: string;
  model: string | null;
  status: string;
  exitCode: number | null;
  createdAt: string | null;
  durationMs: number | null;
  isError: boolean;
  isHandoff: boolean;
  summary: string;
}

export interface StepsResponse {
  conversationId: string;
  totalSteps: number;
  offset: number;
  limit: number;
  order?: 'asc' | 'desc';
  steps: StepItem[];
  minimap?: StepMinimapItem[];
  undoneCount?: number;
  executionErrorCount?: number;
  nonZeroExitCount?: number;
  isFull?: boolean;
}

export interface TaskLogSummary {
  name: string;
  sizeBytes: number;
  mtime: string;
}

export interface TaskLogContentResponse {
  conversationId: string;
  name: string;
  sizeBytes: number;
  truncated: boolean;
  offsetBytes: number;
  content: string;
}

export interface AgentMessageItem {
  id: string;
  sender: string;
  recipient: string;
  priority: string;
  timestamp: string;
  title: string | null;
  content: string;
  read: boolean;
  undelivered: boolean;
}

export type MessageChannel = 'user_agent' | 'peer' | 'task' | 'system' | 'work';
export type MessageDirection = 'sent' | 'received';
export type MessageKind =
  | 'user_input'
  | 'agent_reply'
  | 'send_message'
  | 'invoke_subagent'
  | 'peer_message'
  | 'swarm_post'
  | 'swarm_add'
  | 'swarm_board_message'
  | 'task_notification'
  | 'system_notice'
  | 'work_trace';

export type WorkToolCategory = 'read' | 'edit' | 'write' | 'command' | 'task' | 'search' | 'other';

export interface WorkTraceToolItem {
  stepIndex: number;
  seq: number;
  toolName: string;
  category: WorkToolCategory;
  verb: string;
  label: string;
  addedLines?: number;
  removedLines?: number;
  isError?: boolean;
}

export interface WorkTraceThoughtItem {
  stepIndex: number;
  seq: number;
  text: string;
  charCount: number;
  truncated: boolean;
  model?: string | null;
}

export interface WorkTraceData {
  durationMs: number | null;
  startStepIndex: number;
  endStepIndex: number;
  summary: string;
  tools: WorkTraceToolItem[];
  thoughts: WorkTraceThoughtItem[];
  errorCount: number;
}

export interface UnifiedMessageItem {
  id: string;
  channel: MessageChannel;
  direction: MessageDirection;
  kind: MessageKind;
  timestamp: string;
  sender: string;
  recipient: string;
  peerId: string | null;
  peerName?: string | null;
  peerStepIndex: number | null;
  title: string | null;
  content: string;
  contentLength: number;
  truncated: boolean;
  stepIndex: number | null;
  seq: number | null;
  undone?: boolean;
  priority?: string;
  read?: boolean;
  undelivered?: boolean;
  model?: string | null;
  hasToolCalls?: boolean;
  mediaCount?: number;
  mediaPaths?: string[];
  swarmBoardId?: number | null;
  swarmChannel?: string | null;
  swarmAuthor?: string | null;
  workTrace?: WorkTraceData;
}

export interface MessagesPeerSummary {
  peerId: string;
  label?: string | null;
  sentCount: number;
  receivedCount: number;
  lastTimestamp: string;
}

export interface MessagesResponse {
  conversationId: string;
  total: number;
  offset: number;
  limit: number;
  order: 'asc' | 'desc';
  counts: {
    all: number;
    conversations: number;
    user_agent: number;
    peer: number;
    task: number;
    system: number;
    work: number;
    sent: number;
    received: number;
    unread: number;
    undelivered: number;
  };
  peers: MessagesPeerSummary[];
  messages: UnifiedMessageItem[];
  swarmId?: string | null;
  focusMessageId?: string | null;
}

export interface FullMessageResponse {
  conversationId: string;
  id: string;
  content: string;
  truncated: boolean;
}

export interface BrainArtifact {
  relPath: string;
  name: string;
  kind: 'markdown' | 'image' | 'other';
  sizeBytes: number;
  mtime: string;
  url: string;
}

export type SwarmMemberState =
  | 'working'
  | 'waiting'
  | 'killed'
  | 'stuck'
  | 'error'
  | 'quota';

export interface SwarmPlanThread {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

export interface SwarmPlan {
  goal: {
    title: string;
    line: string;
  };
  tasks: Record<string, string>;
  threads: SwarmPlanThread[];
}

export interface SwarmMember {
  name: string;
  conversationId: string;
  role: string;
  state: SwarmMemberState;
  desiredState: string;
  phase: string;
  model: string | null;
  desiredModel: string | null;
  appliedModel: string | null;
  workspaceMode: string;
  wakeMode: string;
  killed: boolean;
  lastReadSeq: number;
  unreadCount: number;
  currentActivity: string | null;
  lastStepAt: string | null;
  stepCount: number;
  contextMetrics: ContextMetrics | null;
  cumulativeTokens: TokenTotals | null;
  errorSnippet: string | null;
}

export interface SwarmBoardMessage {
  seq: number;
  agent: string;
  text: string;
  time: string;
  channel: string;
  mentions: string[];
}

export interface SwarmMentionEdge {
  from: string;
  to: string;
  count: number;
}

export interface SwarmScreenshot {
  seq: number;
  agent: string;
  time: string;
  path: string;
  caption: string;
  url: string;
}

export interface SwarmAttentionItem {
  id: string;
  kind: 'error' | 'quota' | 'stuck';
  severity: 'high' | 'med';
  member: string;
  conversationId: string;
  title: string;
  detail: string;
}

export interface SwarmSummary {
  id: string;
  coordinatorConvId: string;
  title: string;
  createdAt: string | null;
  backend: string;
  headSeq: number;
  memberCount: number;
  activeCount: number;
  waitingCount: number;
  killedCount: number;
  stuckCount: number;
  errorCount: number;
  totalUnread: number;
  channels: string[];
  planGoalTitle: string | null;
  lastMessageAt: string | null;
}

export interface SwarmDetail extends SwarmSummary {
  plan: SwarmPlan | null;
  members: SwarmMember[];
  mentionEdges: SwarmMentionEdge[];
  screenshots: SwarmScreenshot[];
  systemAttention: SwarmAttentionItem[];
}

export interface SwarmBoardResponse {
  swarmId: string;
  headSeq: number;
  channels: string[];
  messages: SwarmBoardMessage[];
}

export type AnalyticsWindow = string;
export type PulseRange = string;

export interface ParsedTimeRange {
  range: string;
  durationMs: number | null;
  label: string;
}

const MIN_TIME_RANGE_MS = 5 * 60_000;
const MAX_TIME_RANGE_MS = 365 * 86_400_000;
const TIME_RANGE_RE = /^(\d+)(m|h|d)$/i;

export function parseTimeRange(raw: string | undefined | null): ParsedTimeRange | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'all') {
    return { range: 'all', durationMs: null, label: 'All' };
  }
  const match = TIME_RANGE_RE.exec(trimmed);
  if (!match) return null;
  const amount = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2] as 'm' | 'h' | 'd';
  const unitMs = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  const durationMs = amount * unitMs;
  if (durationMs < MIN_TIME_RANGE_MS || durationMs > MAX_TIME_RANGE_MS) return null;
  const range = `${amount}${unit}`;
  return { range, durationMs, label: range };
}

export interface UsageBreakdownItem {
  key: string;
  label: string;
  color: string;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput: number;
  totalTokens: number;
  sharePct: number;
  cacheHitPct: number;
  estimatedUsd: number;
  estimatedUsdGemini: number;
  estimatedUsd3p: number;
  quotaPool?: QuotaPool;
}

export interface UsageTimelineBucket {
  bucketKey: string;
  label: string;
  tsMs: number;
  totalNonCachedAndOutput: number;
  totalOutput: number;
  totalTokens: number;
  totalUsd: number;
  turns: number;
  byFamily: Record<string, number>;
  byFamilyUsd: Record<string, number>;
  quotaHits: number;
}

export interface TopSessionUsage {
  conversationId: string;
  title: string;
  projectName: string;
  relation: ConversationRelation;
  latestModel: string | null;
  hasSwarm: boolean;
  childCount: number;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput: number;
  totalTokens: number;
  cacheHitPct: number;
  estimatedUsd: number;
  estimatedUsdGemini: number;
  estimatedUsd3p: number;
  compactions: number;
  quotaHits: number;
}

export interface CacheRetentionEvent {
  conversationId: string;
  conversationTitle: string;
  stepIndex: number;
  timestamp: string;
  model: string;
  provider: 'gemini' | 'claude' | 'other';
  gapMs: number;
  prevCtx: number;
  cacheReadTokens: number;
  outcome: 'warm' | 'partial' | 'miss';
  cause: 'warm' | 'idle_ttl' | 'short_gap_reroute' | 'sys_only_partial';
  reprefillTokens: number;
}

export interface CacheSurvivalBucket {
  key: string;
  label: string;
  minMs: number;
  maxMs: number | null;
  total: number;
  warm: number;
  survivalPct: number | null;
}

export interface CacheTtlInsights {
  kpis: {
    longestWarmHit: CacheRetentionEvent | null;
    evictionsIdleTtl: number;
    evictionsShortGap: number;
    evictionsSysOnlyPartial: number;
    reprefillTokens: number;
    reprefillUsd: number;
    safeWindowSummary: string;
  };
  bucketsByProvider: Record<'all' | 'gemini' | 'claude', CacheSurvivalBucket[]>;
  bucketsByModel: Array<{
    model: string;
    label: string;
    color: string;
    buckets: CacheSurvivalBucket[];
  }>;
  rugEvents: CacheRetentionEvent[];
  recentEvictions: CacheRetentionEvent[];
  longestWarmHits: CacheRetentionEvent[];
}

export interface RollOffEstimate {
  burnVelocity15mPerMin: number;
  burnVelocity15mOutputPerMin: number;
  burnVelocity15mUsdPerHr: number;
  /** Exact non-cached + output tokens aging out of the local 5h rolling window in the next 60 minutes. */
  next1hTokens: number;
  next1hUsd: number;
  /** ISO timestamp when the oldest turn in the 5h window ages out (oldestTurnMs + 5h). */
  rollOffStartsAt: string | null;
  /** Cumulative tokens aging out during the first 60 minutes starting at rollOffStartsAt. */
  firstHourTokens: number;
  firstHourUsd: number;
  /** Sliding 60-minute window within the last 5h with the highest non-cached + output burn. */
  peakHourStartDropAt: string | null;
  peakHourEndDropAt: string | null;
  peakHourTokens: number;
  peakHourUsd: number;
}

export interface UsageAnalyticsKpis {
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput: number;
  totalTokens: number;
  cacheHitPct: number;
  compactions: number;
  quotaHits: number;
  estimatedUsd: number;
  usdByPool: {
    gemini: number;
    '3p': number;
  };
}

export interface UsageAnalyticsResponse {
  window: AnalyticsWindow;
  generatedAt: string;
  cutoffAt: string | null;
  tzOffsetMin: number;
  kpis: UsageAnalyticsKpis;
  byModel: UsageBreakdownItem[];
  byProject: UsageBreakdownItem[];
  byOrigin: UsageBreakdownItem[];
  families: Array<{ key: string; label: string; color: string }>;
  timelineBuckets: UsageTimelineBucket[];
  quotaHitEvents: QuotaHitEvent[];
  topSessions: TopSessionUsage[];
  cacheTtl: CacheTtlInsights;
  velocity: RollOffEstimate;
}

export interface QuotaAttributionResponse {
  pool: QuotaPool;
  windowHours: number;
  windowStart: string;
  now: string;
  remainingPct: number;
  usedPct: number;
  localUsd: number;
  impliedPoolUsd: number | null;
  byModel: Array<{
    model: string;
    label: string;
    color: string;
    usd: number;
    shareOfUsedPct: number;
    shareOfPoolPct: number;
    turns: number;
  }>;
  bySession: Array<{
    conversationId: string;
    title: string;
    projectName: string;
    usd: number;
    shareOfUsedPct: number;
    shareOfPoolPct: number;
    turns: number;
  }>;
}

export interface ModelsCatalogResponse {
  entries: ModelCatalogEntry[];
  observedModels: Array<{
    id: string;
    turns: number;
    resolved: ModelInfo;
  }>;
  overrides: Record<string, ModelOverridePatch>;
  lastSyncedAt: string | null;
  serverWritable: boolean;
  syncError: string | null;
}

export interface UsageSnapshotResponse {
  cliSyncEnabled: boolean;
  snapshotPathConfigured: boolean;
  raw: unknown | null;
  fetchedAt: string | null;
}

export interface SearchHit {
  conversationId: string;
  title: string;
  projectName: string;
  relation: ConversationRelation;
  latestModel: string | null;
  status: ConversationStatus;
  lastModifiedTime: string;
  snippet: string;
  source: 'fts' | 'metadata' | 'model';
}

export interface SearchResponse {
  query: string;
  source: 'fts+index' | 'index';
  hits: SearchHit[];
}

export type RemoteControlTransport = 'webrtc' | 'webchannel' | 'idle' | 'unknown';

export interface RemoteControlLogEvent {
  timestamp: string;
  level: string;
  kind: 'webrtc' | 'webchannel' | 'mesh' | 'quota' | 'timeout' | 'error' | 'info';
  message: string;
}

export interface EnvironmentWarning {
  kind: string;
  label: string;
  detail: string;
  timestamp: string;
}

export interface ProjectInfo {
  id: string;
  name: string;
  folderUris: string[];
  conversationCount: number;
}

export interface McpServerInfo {
  name: string;
  toolCount: number;
  tools: string[];
  status: 'active' | 'cached_only';
  scope: 'global' | 'workspace' | 'plugin' | 'cache_only';
  sourcePath: string | null;
  transportSummary: string | null;
  cacheMtime: string | null;
}

export interface CrashFileInfo {
  name: string;
  sizeBytes: number;
  mtime: string;
  isEmptySink: boolean;
}

export interface SystemHealthResponse {
  daemon: {
    online: boolean;
    version: string | null;
    pid: number | null;
    startedAt: string | null;
    uptimeSec: number | null;
    mode: string | null;
    protocolVersion: number | null;
    hostname: string | null;
  };
  updater: {
    success: boolean | null;
    message: string | null;
    updatedAt: string | null;
    appliedByRestart: boolean;
    pendingVersion: string | null;
  };
  presenceCount: number;
  crashes: CrashFileInfo[];
  remoteControl: {
    transport: RemoteControlTransport;
    activeMeshSessions: number;
    activeLogFile: string | null;
    lastEventAt: string | null;
    recentEvents: RemoteControlLogEvent[];
    quotaErrors: RemoteControlLogEvent[];
    streamTimeouts: RemoteControlLogEvent[];
    environmentWarnings: EnvironmentWarning[];
    rawTail: string[];
  };
  projects: ProjectInfo[];
  settings: {
    agentMode: string | null;
    toolPermission: string | null;
    allowNonWorkspaceAccess: boolean | null;
    queuedMessages: string | null;
    trustedWorkspaces: string[];
    enabledPlugins: string[];
    configPaths: string[];
  };
  mcpServers: McpServerInfo[];
  mcpMeta: {
    unmountedWorkspaces: string[];
  };
  collector: {
    geminiDirReadable: boolean;
    conversationsIndexed: number;
    swarmsIndexed: number;
    sqliteMode: 'wal-snapshot' | 'fallback';
    lastPollAt: string;
    memoryRssMb: number;
    uptimeSec: number;
    softCompactionLimit: number;
  };
}

export interface PulseAlert {
  id: string;
  kind: 'quota' | 'crash' | 'stuck' | 'stalled' | 'loop' | 'update' | 'webchannel' | 'error';
  severity: 'high' | 'med' | 'low';
  title: string;
  detail: string;
  href: string;
}

export interface PulseResponse {
  generatedAt: string;
  range: PulseRange;
  daemon: SystemHealthResponse['daemon'];
  transport: RemoteControlTransport;
  activeMeshSessions: number;
  counts: {
    totalConversations: number;
    mainConversations: number;
    runningConversations: number;
    subagents: number;
    swarms: number;
    activeSwarms: number;
  };
  window5h: UsageAnalyticsKpis;
  velocity5h: RollOffEstimate;
  window24h: UsageAnalyticsKpis;
  windowRange: UsageAnalyticsKpis;
  alerts: PulseAlert[];
  activeSessions: ConversationSummary[];
  hotSessions: ConversationSummary[];
  recentSwarms: SwarmSummary[];
}

export interface HealthzResponse {
  ok: boolean;
  uptimeSec: number;
  geminiReadable: boolean;
  conversationsIndexed: number;
  swarmsIndexed: number;
  version: string | null;
}

export interface SSEEvent {
  type: 'connected' | 'pulse_update' | 'heartbeat';
  stateVersion: number;
  timestamp: string;
}

export type ContextCompositionCategoryKey =
  | 'tool_outputs'
  | 'system_overhead'
  | 'system_messages'
  | 'tool_calls'
  | 'assistant_text'
  | 'thinking'
  | 'checkpoint_summary'
  | 'skills'
  | 'user_input';

export interface ContextCompositionCategory {
  key: ContextCompositionCategoryKey;
  label: string;
  color: string;
  estimatedTokens: number;
  pct: number;
  itemCount?: number;
}

export interface ContextBrowserItem {
  id: string;
  seq: number;
  stepIndex: number;
  category: Exclude<ContextCompositionCategoryKey, 'system_overhead'>;
  title: string;
  subtitle?: string;
  preview: string;
  estimatedTokens: number;
  chars: number;
  timestamp: string | null;
  mediaCount?: number;
}

export interface ContextRuleInfo {
  name: string;
  scope: 'global' | 'workspace';
  relPath: string;
  chars: number;
  estimatedTokens: number;
  preview: string;
  content: string;
}

export interface ContextMcpOverheadInfo {
  name: string;
  scope: string;
  toolCount: number;
  tools: string[];
}

export interface ContextCompositionResponse {
  conversationId: string;
  actualContextTokens: number;
  estimatedTranscriptTokens: number;
  sinceCheckpointStep: number | null;
  sourceFile: 'transcript_full' | 'transcript';
  mediaCount: number;
  categories: ContextCompositionCategory[];
  items?: ContextBrowserItem[];
  rules?: ContextRuleInfo[];
  activeMcpServers?: ContextMcpOverheadInfo[];
}

export interface ResolveMessageStepResponse {
  conversationId: string;
  matched: boolean;
  stepIndex: number | null;
  seq: number | null;
}
