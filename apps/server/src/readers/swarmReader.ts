import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  SwarmAttentionItem,
  SwarmBoardMessage,
  SwarmDetail,
  SwarmMember,
  SwarmMemberState,
  SwarmMentionEdge,
  SwarmPlan,
  SwarmScreenshot,
  SwarmSummary,
} from '@agy-dashboard/shared';
import { normalizeUtcIso } from '@agy-dashboard/shared';
import { BLOCKED_SENSITIVE_NAMES } from '../config.js';
import { resolveBrainFilePath } from './brainPath.js';
import { IncrementalFileTailer } from './tailer.js';
import type { TranscriptIndexer } from './transcriptIndex.js';
import { QUOTA_RE } from './transcriptIndex.js';
import type { RawConversationRow } from './walSnapshot.js';

const MENTION_RE = /(^|[^A-Za-z0-9_-])@([A-Za-z0-9_-]+)/g;
const CHANNEL_TAG_RE = /^\[#([A-Za-z0-9_-]+)\]\s*/;
const SCREENSHOT_RE = /^Screenshot:\s*(\/[^\s|]+)\s*(?:\|\s*(.*))?$/gm;
const STUCK_MS = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS = 60 * 1000;
const MAX_BOARD_MESSAGES = 5000;

interface RawMemberEntry {
  conversation_id?: string;
  role?: string;
  desired_state?: string;
  desired_model?: string;
  applied_model?: string;
  model?: string;
  workspace_mode?: string;
  phase?: string;
  wake_mode?: string;
  wait_since?: number;
  last_read_seq?: number;
  killed?: boolean;
}

interface RawMembersFile {
  title?: string;
  members?: Record<string, RawMemberEntry>;
}

interface CachedBoard {
  messages: SwarmBoardMessage[];
  channels: Set<string>;
  headSeq: number;
  lastMessageAt: string | null;
  mentionEdges: SwarmMentionEdge[];
  screenshots: SwarmScreenshot[];
  derivedValid: boolean;
  derivedRosterKey: string;
  derivedBasePath: string;
}

function parseBoardLine(raw: string): SwarmBoardMessage | null {
  try {
    const obj = JSON.parse(raw) as {
      seq?: number;
      agent?: string;
      text?: string;
      time?: string;
      timestamp?: string;
      channel?: string;
    };
    if (!obj || typeof obj !== 'object') return null;
    const seq = typeof obj.seq === 'number' ? obj.seq : 0;
    const agent = typeof obj.agent === 'string' ? obj.agent : 'unknown';
    let text = typeof obj.text === 'string' ? obj.text : '';
    let channel = typeof obj.channel === 'string' && obj.channel ? obj.channel : 'main';
    const chanMatch = CHANNEL_TAG_RE.exec(text);
    if (chanMatch?.[1] && channel === 'main') {
      channel = chanMatch[1];
      text = text.slice(chanMatch[0].length);
    }

    const mentions: string[] = [];
    const seen = new Set<string>();
    let m: RegExpExecArray | null;
    MENTION_RE.lastIndex = 0;
    while ((m = MENTION_RE.exec(text)) !== null) {
      const target = m[2]?.toLowerCase();
      if (target && !seen.has(target)) {
        seen.add(target);
        mentions.push(target);
      }
    }

    return {
      seq,
      agent,
      text,
      time: normalizeUtcIso(obj.time || obj.timestamp || '') || '',
      channel,
      mentions,
    };
  } catch {
    return null;
  }
}

export class SwarmReader {
  private appDataDir: string;
  private boardTailer = new IncrementalFileTailer(256);
  private boardCache = new Map<string, CachedBoard>();

  constructor(appDataDir: string) {
    this.appDataDir = appDataDir;
  }

  private resolveSafeBrainImage(absPath: string): { realPath: string; relPath: string } | null {
    const resolved = resolveBrainFilePath(this.appDataDir, absPath, BLOCKED_SENSITIVE_NAMES);
    if (!resolved) return null;
    if (!/\.(png|jpe?g|webp|gif)$/i.test(resolved.realPath)) return null;
    return resolved;
  }

  private hasUndeliveredMessages(convId: string): boolean {
    const dir = join(this.appDataDir, 'brain', convId, '.system_generated', 'messages', 'undelivered');
    if (!existsSync(dir)) return false;
    try {
      return readdirSync(dir).length > 0;
    } catch {
      return false;
    }
  }

  readAll(
    transcriptIndexer: TranscriptIndexer,
    basePathPrefix = '',
    opts?: {
      rowById?: ReadonlyMap<string, Pick<RawConversationRow, 'status' | 'not_fully_idle'>>;
      isAuthoritativeDb?: boolean;
    },
  ): {
    summaries: SwarmSummary[];
    details: Map<string, SwarmDetail>;
    boards: Map<string, SwarmBoardMessage[]>;
    workerToSwarm: Map<string, { swarmId: string; swarmTitle: string; agentName: string }>;
  } {
    const summaries: SwarmSummary[] = [];
    const details = new Map<string, SwarmDetail>();
    const boards = new Map<string, SwarmBoardMessage[]>();
    const workerToSwarm = new Map<string, { swarmId: string; swarmTitle: string; agentName: string }>();

    const brainDir = join(this.appDataDir, 'brain');
    if (!existsSync(brainDir)) {
      this.boardCache.clear();
      this.boardTailer.clear();
      return { summaries, details, boards, workerToSwarm };
    }

    const nowMs = Date.now();
    let entries;
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return { summaries, details, boards, workerToSwarm };
    }

    const seenBoardPaths = new Set<string>();

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const swarmDir = join(brainDir, entry.name, '.system_generated', 'swarm');
      if (!existsSync(swarmDir)) continue;

      const swarmJsonPath = join(swarmDir, 'swarm.json');
      const membersPath = join(swarmDir, 'members.json');
      const planPath = join(swarmDir, 'plan.json');
      const boardPath = join(swarmDir, 'board.jsonl');
      seenBoardPaths.add(boardPath);

      let swarmId = entry.name;
      let createdAt: string | null = null;
      let backend = 'local';
      if (existsSync(swarmJsonPath)) {
        try {
          const sj = JSON.parse(readFileSync(swarmJsonPath, 'utf-8')) as {
            swarm_id?: string;
            created_at?: string;
            backend?: string;
          };
          if (sj.swarm_id) swarmId = sj.swarm_id;
          if (sj.created_at) createdAt = sj.created_at;
          if (sj.backend) backend = sj.backend;
        } catch {
          // ignore
        }
      }

      let rawMembers: RawMembersFile = {};
      if (existsSync(membersPath)) {
        try {
          rawMembers = JSON.parse(readFileSync(membersPath, 'utf-8')) as RawMembersFile;
        } catch {
          // ignore
        }
      }

      let plan: SwarmPlan | null = null;
      if (existsSync(planPath)) {
        try {
          const p = JSON.parse(readFileSync(planPath, 'utf-8')) as SwarmPlan;
          if (p && typeof p === 'object' && p.goal) {
            plan = {
              goal: { title: String(p.goal.title ?? ''), line: String(p.goal.line ?? '') },
              tasks: p.tasks && typeof p.tasks === 'object' ? p.tasks : {},
              threads: Array.isArray(p.threads) ? p.threads : [],
            };
          }
        } catch {
          // ignore
        }
      }

      // Incremental board.jsonl read
      const delta = this.boardTailer.readDelta(boardPath, { includeTrailing: true });
      let cached = this.boardCache.get(boardPath);
      if (!cached || delta.mode === 'reset') {
        cached = {
          messages: [],
          channels: new Set(['main']),
          headSeq: 0,
          lastMessageAt: null,
          mentionEdges: [],
          screenshots: [],
          derivedValid: false,
          derivedRosterKey: '',
          derivedBasePath: '',
        };
        this.boardCache.set(boardPath, cached);
      }
      if (delta.mode === 'append' || delta.mode === 'reset') {
        for (const line of delta.lines) {
          const parsed = parseBoardLine(line);
          if (!parsed) continue;
          if (parsed.seq === 0) parsed.seq = cached.headSeq + 1;
          cached.headSeq = Math.max(cached.headSeq, parsed.seq);
          cached.lastMessageAt = normalizeUtcIso(parsed.time) ?? cached.lastMessageAt;
          cached.messages.push(parsed);
          cached.channels.add(parsed.channel);
        }
        if (cached.messages.length > MAX_BOARD_MESSAGES) {
          cached.messages.splice(0, cached.messages.length - MAX_BOARD_MESSAGES);
        }
        cached.derivedValid = false;
      }

      const headSeq = cached.headSeq;
      const lastMessageAt = cached.lastMessageAt;
      const title = rawMembers.title || plan?.goal.title || `Swarm ${swarmId.slice(0, 8)}`;

      const memberEntries = Object.entries(rawMembers.members ?? {});
      const rosterNames = new Set(memberEntries.map(([name]) => name.toLowerCase()));

      const members: SwarmMember[] = [];
      const attention: SwarmAttentionItem[] = [];
      let activeCount = 0;
      let waitingCount = 0;
      let killedCount = 0;
      let stuckCount = 0;
      let errorCount = 0;
      let totalUnread = 0;

      for (const [name, m] of memberEntries) {
        const convId = m.conversation_id || '';
        if (convId) {
          workerToSwarm.set(convId, { swarmId, swarmTitle: title, agentName: name });
        }
        const tStats = convId ? transcriptIndexer.getStats(convId) : null;
        const killed = Boolean(m.killed || m.desired_state === 'KILLED' || m.phase === 'KILLED');
        const row = opts?.isAuthoritativeDb && convId ? opts.rowById?.get(convId) : undefined;
        const dbConfirmedFullyIdle = Boolean(
          row && row.status === 'CASCADE_RUN_STATUS_IDLE' && !row.not_fully_idle,
        );
        const effectiveBgTask = killed || dbConfirmedFullyIdle ? null : (tStats?.activeBackgroundTask ?? null);
        const unreadCount = Math.max(0, headSeq - (Number(m.last_read_seq ?? 0) || 0));
        totalUnread += killed ? 0 : unreadCount;

        let state: SwarmMemberState = 'waiting';
        let errorSnippet: string | null = null;
        if (killed) {
          state = 'killed';
        } else if (tStats?.hasTranscript) {
          const lastAge = tStats.lastStepMs > 0 ? nowMs - tStats.lastStepMs : Infinity;
          const hasErr =
            tStats.lastStepType === 'ERROR_MESSAGE' ||
            (tStats.lastStepStatus === 'ERROR' && lastAge >= STEP_ERROR_SETTLE_MS);
          if (hasErr && tStats.lastErrorText) {
            errorSnippet = tStats.lastErrorText;
            state = QUOTA_RE.test(tStats.lastErrorText) ? 'quota' : 'error';
          } else if (effectiveBgTask) {
            state = 'working';
          } else if (!tStats.turnEndedCleanly) {
            state = lastAge > STUCK_MS ? 'stuck' : 'working';
          } else if (this.hasUndeliveredMessages(convId)) {
            state = 'working';
          } else {
            state = 'waiting';
          }
        } else {
          state = m.wake_mode === 'working' ? 'working' : 'waiting';
        }

        if (state === 'killed') killedCount += 1;
        else if (state === 'waiting') waitingCount += 1;
        else if (state === 'working') activeCount += 1;
        else if (state === 'stuck') stuckCount += 1;
        else if (state === 'error' || state === 'quota') errorCount += 1;

        if (state === 'error' || state === 'quota' || state === 'stuck') {
          attention.push({
            id: `${swarmId}:${name}:${state}`,
            kind: state,
            severity: state === 'error' || state === 'quota' ? 'high' : 'med',
            member: name,
            conversationId: convId,
            title:
              state === 'stuck'
                ? `@${name} may be stuck`
                : state === 'quota'
                  ? `@${name} hit quota / 429`
                  : `@${name} stopped on an error`,
            detail:
              errorSnippet ||
              (state === 'stuck'
                ? `No transcript movement for >10 min (last step: ${tStats?.lastStepAt ?? 'unknown'}).`
                : 'Last step reported an error.'),
          });
        }

        members.push({
          name,
          conversationId: convId,
          role: m.role || 'worker',
          state,
          desiredState: m.desired_state || '',
          phase: m.phase || '',
          model: m.model || m.applied_model || m.desired_model || tStats?.latestModel || null,
          desiredModel: m.desired_model || null,
          appliedModel: m.applied_model || null,
          workspaceMode: m.workspace_mode || 'inherit',
          wakeMode: m.wake_mode || 'mentions',
          killed,
          lastReadSeq: Number(m.last_read_seq ?? 0) || 0,
          unreadCount,
          currentActivity: killed ? null : (effectiveBgTask || tStats?.latestActivity || null),
          lastStepAt: tStats?.lastStepAt ?? null,
          stepCount: tStats?.stepCount ?? 0,
          contextMetrics: tStats ? { ...tStats.contextMetrics } : null,
          cumulativeTokens: tStats ? { ...tStats.cumulativeTokens } : null,
          errorSnippet,
        });
      }

      // Mention edges + screenshots (cached until board/roster/basePath changes)
      const rosterKey = [...rosterNames].sort().join(',');
      if (!cached.derivedValid || cached.derivedRosterKey !== rosterKey || cached.derivedBasePath !== basePathPrefix) {
        const edgeCounts = new Map<string, number>();
        const screenshots: SwarmScreenshot[] = [];
        for (const msg of cached.messages) {
          const from = msg.agent.toLowerCase();
          for (const to of msg.mentions) {
            if (to === 'all') {
              for (const target of rosterNames) {
                if (target === from) continue;
                const k = `${from}\0${target}`;
                edgeCounts.set(k, (edgeCounts.get(k) ?? 0) + 1);
              }
            } else if (rosterNames.has(to) && to !== from) {
              const k = `${from}\0${to}`;
              edgeCounts.set(k, (edgeCounts.get(k) ?? 0) + 1);
            }
          }

          SCREENSHOT_RE.lastIndex = 0;
          let sm: RegExpExecArray | null;
          while ((sm = SCREENSHOT_RE.exec(msg.text)) !== null) {
            const absPath = sm[1]!;
            const resolved = this.resolveSafeBrainImage(absPath);
            if (resolved) {
              screenshots.push({
                seq: msg.seq,
                agent: msg.agent,
                time: normalizeUtcIso(msg.time) || '',
                path: absPath,
                caption: (sm[2] || '').trim() || `Screenshot #${msg.seq}`,
                url: `${basePathPrefix}/api/media?path=${encodeURIComponent(resolved.relPath)}`,
              });
            }
          }
        }

        cached.mentionEdges = [...edgeCounts.entries()]
          .map(([k, count]) => {
            const [from, to] = k.split('\0');
            return { from: from!, to: to!, count };
          })
          .sort((a, b) => b.count - a.count);
        cached.screenshots = screenshots;
        cached.derivedValid = true;
        cached.derivedRosterKey = rosterKey;
        cached.derivedBasePath = basePathPrefix;
      }

      const mentionEdges = cached.mentionEdges;
      const screenshots = cached.screenshots;

      const summary: SwarmSummary = {
        id: swarmId,
        coordinatorConvId: entry.name,
        title,
        createdAt,
        backend,
        headSeq,
        memberCount: members.length,
        activeCount,
        waitingCount,
        killedCount,
        stuckCount,
        errorCount,
        totalUnread,
        channels: [...cached.channels],
        planGoalTitle: plan?.goal.title ?? null,
        lastMessageAt,
      };

      const detail: SwarmDetail = {
        ...summary,
        plan,
        members,
        mentionEdges,
        screenshots,
        systemAttention: attention,
      };

      summaries.push(summary);
      details.set(swarmId, detail);
      details.set(entry.name, detail);
      boards.set(swarmId, cached.messages);
      boards.set(entry.name, cached.messages);
    }

    for (const bp of this.boardCache.keys()) {
      if (!seenBoardPaths.has(bp)) {
        this.boardCache.delete(bp);
        this.boardTailer.delete(bp);
      }
    }

    summaries.sort((a, b) => (b.lastMessageAt || b.createdAt || '').localeCompare(a.lastMessageAt || a.createdAt || ''));
    return { summaries, details, boards, workerToSwarm };
  }
}
