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
  compactionCount: number;
}

export interface TokenTotals {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  nonCachedAndOutput: number;
  turns: number;
}

export interface ContextPoint {
  stepIndex: number;
  timestamp: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  contextTokens: number;
  isCheckpoint: boolean;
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
  lastModifiedTime: string;
  lastUserInputTime: string | null;
  markedAsUnread: boolean;
  planExecute: boolean;
  latestModel: string | null;
  modelsUsed: string[];
  latestActivity: string | null;
  activeBackgroundTask: string | null;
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

export interface ConversationDetail extends ConversationSummary {
  contextCurve: ContextPoint[];
  touchedFiles: string[];
  quotaHits: QuotaHitEvent[];
  children: ConversationSummary[];
  sideQuestions: ConversationSummary[];
}

export interface ToolCallItem {
  name: string;
  args: Record<string, unknown>;
}

export interface StepItem {
  stepIndex: number;
  source: string;
  type: string;
  status: string;
  createdAt: string | null;
  model: string | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  content: string;
  thinking: string | null;
  toolCalls: ToolCallItem[];
  error: string | null;
  exitCode: number | null;
  mediaCount: number;
  mediaPaths: string[];
  truncatedFields: string[];
}

export interface StepsResponse {
  conversationId: string;
  totalSteps: number;
  offset: number;
  limit: number;
  steps: StepItem[];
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

export type AnalyticsWindow = '5h' | '24h' | '7d' | 'all';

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
}

export interface UsageTimelineBucket {
  bucketKey: string;
  label: string;
  tsMs: number;
  totalNonCachedAndOutput: number;
  totalOutput: number;
  totalTokens: number;
  turns: number;
  byFamily: Record<string, number>;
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
  compactions: number;
  quotaHits: number;
}

export interface UsageAnalyticsResponse {
  window: AnalyticsWindow;
  generatedAt: string;
  cutoffAt: string | null;
  kpis: {
    turns: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    nonCachedAndOutput: number;
    totalTokens: number;
    cacheHitPct: number;
    compactions: number;
    quotaHits: number;
  };
  byModel: UsageBreakdownItem[];
  byProject: UsageBreakdownItem[];
  byOrigin: UsageBreakdownItem[];
  families: Array<{ key: string; label: string; color: string }>;
  timelineBuckets: UsageTimelineBucket[];
  quotaHitEvents: QuotaHitEvent[];
  topSessions: TopSessionUsage[];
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

export interface RemoteControlLogEvent {
  timestamp: string;
  level: string;
  kind: 'webrtc' | 'webchannel' | 'mesh' | 'quota' | 'error' | 'info';
  message: string;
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
}

export interface CrashFileInfo {
  name: string;
  sizeBytes: number;
  mtime: string;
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
  };
  presenceCount: number;
  crashes: CrashFileInfo[];
  remoteControl: {
    transport: 'webrtc' | 'webchannel' | 'unknown';
    activeMeshSessions: number;
    lastEventAt: string | null;
    recentEvents: RemoteControlLogEvent[];
    quotaErrors: RemoteControlLogEvent[];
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
  };
  mcpServers: McpServerInfo[];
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
  kind: 'quota' | 'crash' | 'stuck' | 'update' | 'webchannel' | 'error';
  severity: 'high' | 'med' | 'low';
  title: string;
  detail: string;
  href: string;
}

export interface PulseResponse {
  generatedAt: string;
  daemon: SystemHealthResponse['daemon'];
  transport: SystemHealthResponse['remoteControl']['transport'];
  activeMeshSessions: number;
  counts: {
    totalConversations: number;
    mainConversations: number;
    runningConversations: number;
    subagents: number;
    swarms: number;
    activeSwarms: number;
  };
  window5h: UsageAnalyticsResponse['kpis'];
  window24h: UsageAnalyticsResponse['kpis'];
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
