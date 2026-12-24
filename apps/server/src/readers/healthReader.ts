import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import type {
  CrashFileInfo,
  McpServerInfo,
  RemoteControlLogEvent,
  SystemHealthResponse,
} from '@agy-dashboard/shared';
import { IncrementalFileTailer } from './tailer.js';
import { QUOTA_RE } from './transcriptIndex.js';

const GLOG_RE = /^([IWEF])(\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+)\s+\d+\s+([^\s]+)\]\s*(.*)$/;
const MAX_EVENTS = 80;
const MAX_RAW_TAIL = 60;
const CLI_LOG_COLD_BYTES = 256 * 1024;
const CRASH_NAME_RE = /^[A-Za-z0-9_.-]+\.log$/;

function parseGlogTimestamp(mmddTime: string): string {
  // e.g. "1224 09:55:41.524495"
  const m = /^(\d{2})(\d{2})\s+(\d{2}:\d{2}:\d{2}\.\d+)/.exec(mmddTime);
  if (!m) return new Date().toISOString();
  const year = new Date().getUTCFullYear();
  return `${year}-${m[1]}-${m[2]}T${m[3]!.slice(0, 12)}Z`;
}

export class HealthReader {
  private appDataDir: string;
  private configDir: string;
  private logTailer = new IncrementalFileTailer(8);
  private lastLogRealPath = '';
  private transport: 'webrtc' | 'webchannel' | 'unknown' = 'unknown';
  private meshSessions = new Set<string>();
  private recentEvents: RemoteControlLogEvent[] = [];
  private quotaErrors: RemoteControlLogEvent[] = [];
  private rawTail: string[] = [];
  private lastEventAt: string | null = null;

  constructor(appDataDir: string, configDir: string) {
    this.appDataDir = appDataDir;
    this.configDir = configDir;
  }

  private refreshCliLog(): void {
    const symlinkPath = join(this.appDataDir, 'cli.log');
    if (!existsSync(symlinkPath)) return;

    let realPath = symlinkPath;
    try {
      realPath = realpathSync(symlinkPath);
    } catch {
      return;
    }

    if (realPath !== this.lastLogRealPath) {
      this.logTailer.delete(this.lastLogRealPath);
      this.lastLogRealPath = realPath;
      this.transport = 'unknown';
      this.meshSessions.clear();
      this.recentEvents = [];
      this.quotaErrors = [];
      this.rawTail = [];
    }

    const delta = this.logTailer.readDelta(realPath, {
      coldStartMaxBytes: CLI_LOG_COLD_BYTES,
      includeTrailing: false,
    });
    if (delta.mode === 'unchanged' || delta.mode === 'missing') return;
    if (delta.mode === 'reset') {
      this.transport = 'unknown';
      this.meshSessions.clear();
      this.recentEvents = [];
      this.quotaErrors = [];
      this.rawTail = [];
    }

    for (const line of delta.lines) {
      this.rawTail.push(line.slice(0, 320));
      if (this.rawTail.length > MAX_RAW_TAIL) this.rawTail.shift();

      const gm = GLOG_RE.exec(line);
      const level = gm?.[1] ?? 'I';
      const ts = gm?.[2] ? parseGlogTimestamp(gm[2]) : new Date().toISOString();
      const msg = gm?.[4] ?? line;

      let kind: RemoteControlLogEvent['kind'] | null = null;
      if (/upgraded to authenticated WebRTC DataChannel/i.test(msg)) {
        this.transport = 'webrtc';
        kind = 'webrtc';
      } else if (/back on the Boq WebChannel/i.test(msg)) {
        this.transport = 'webchannel';
        kind = 'webchannel';
      } else if (/DataChannel closed for session\s+([0-9a-f-]+)/i.test(msg)) {
        const sm = /session\s+([0-9a-f-]+)/i.exec(msg);
        if (sm?.[1]) this.meshSessions.delete(sm[1]);
        kind = 'mesh';
      } else if (/Pinned server-vouched WebCrypto public key for session\s+([0-9a-f-]+)/i.test(msg)) {
        const sm = /session\s+([0-9a-f-]+)/i.exec(msg);
        if (sm?.[1]) this.meshSessions.add(sm[1]);
        kind = 'mesh';
      } else if (/Signaling wake received/i.test(msg)) {
        kind = 'mesh';
      }

      if (QUOTA_RE.test(msg)) {
        const ev: RemoteControlLogEvent = { timestamp: ts, level, kind: 'quota', message: msg.slice(0, 260) };
        this.quotaErrors.push(ev);
        if (this.quotaErrors.length > 40) this.quotaErrors.shift();
        this.recentEvents.push(ev);
        this.lastEventAt = ts;
      } else if (level === 'E' || level === 'F') {
        const ev: RemoteControlLogEvent = { timestamp: ts, level, kind: 'error', message: msg.slice(0, 260) };
        this.recentEvents.push(ev);
        this.lastEventAt = ts;
      } else if (kind) {
        this.recentEvents.push({ timestamp: ts, level, kind, message: msg.slice(0, 260) });
        this.lastEventAt = ts;
      }

      if (this.recentEvents.length > MAX_EVENTS) {
        this.recentEvents.splice(0, this.recentEvents.length - MAX_EVENTS);
      }
    }
  }

  readDaemon(): SystemHealthResponse['daemon'] {
    // Explicitly pick ONLY non-sensitive fields; NEVER expose csrfToken, port, or secrets!
    const daemonPath = join(this.appDataDir, 'daemon', 'cli-server.json');
    let hostname: string | null = null;
    const cfgPath = join(this.configDir, 'config.json');
    if (existsSync(cfgPath)) {
      try {
        const cfg = JSON.parse(readFileSync(cfgPath, 'utf-8')) as {
          userSettings?: { cliRemoteControlHostname?: string };
        };
        hostname = cfg.userSettings?.cliRemoteControlHostname ?? null;
      } catch {
        // ignore
      }
    }

    if (!existsSync(daemonPath)) {
      return {
        online: false,
        version: null,
        pid: null,
        startedAt: null,
        uptimeSec: null,
        mode: null,
        protocolVersion: null,
        hostname,
      };
    }

    try {
      const raw = JSON.parse(readFileSync(daemonPath, 'utf-8')) as {
        version?: string;
        pid?: number;
        startedAt?: number;
        mode?: string;
        protocolVersion?: number;
      };
      const startedMs = typeof raw.startedAt === 'number' ? raw.startedAt * 1000 : null;
      return {
        online: true,
        version: typeof raw.version === 'string' ? raw.version : null,
        pid: typeof raw.pid === 'number' ? raw.pid : null,
        startedAt: startedMs ? new Date(startedMs).toISOString() : null,
        uptimeSec: startedMs ? Math.max(0, Math.floor((Date.now() - startedMs) / 1000)) : null,
        mode: typeof raw.mode === 'string' ? raw.mode : null,
        protocolVersion: typeof raw.protocolVersion === 'number' ? raw.protocolVersion : null,
        hostname,
      };
    } catch {
      return {
        online: false,
        version: null,
        pid: null,
        startedAt: null,
        uptimeSec: null,
        mode: null,
        protocolVersion: null,
        hostname,
      };
    }
  }

  readUpdater(): SystemHealthResponse['updater'] {
    const p = join(this.appDataDir, 'updater', 'update_status.json');
    if (!existsSync(p)) return { success: null, message: null };
    try {
      const raw = JSON.parse(readFileSync(p, 'utf-8')) as { success?: boolean; message?: string };
      return {
        success: typeof raw.success === 'boolean' ? raw.success : null,
        message: typeof raw.message === 'string' ? raw.message : null,
      };
    } catch {
      return { success: null, message: null };
    }
  }

  readPresenceCount(): number {
    const dir = join(this.appDataDir, 'presence');
    if (!existsSync(dir)) return 0;
    try {
      return readdirSync(dir).filter((f) => f.endsWith('.lock')).length;
    } catch {
      return 0;
    }
  }

  readCrashes(): CrashFileInfo[] {
    const dir = join(this.appDataDir, 'crashes');
    if (!existsSync(dir)) return [];
    const out: CrashFileInfo[] = [];
    try {
      for (const f of readdirSync(dir)) {
        if (!CRASH_NAME_RE.test(f)) continue;
        try {
          const st = statSync(join(dir, f));
          if (!st.isFile()) continue;
          out.push({ name: f, sizeBytes: st.size, mtime: st.mtime.toISOString() });
        } catch {
          // ignore
        }
      }
    } catch {
      return [];
    }
    return out.sort((a, b) => b.mtime.localeCompare(a.mtime));
  }

  readCrashLog(name: string, tailBytes = 65_536): string | null {
    if (!CRASH_NAME_RE.test(name) || name.includes('..')) return null;
    const crashesDir = join(this.appDataDir, 'crashes');
    try {
      const root = realpathSync(crashesDir);
      const prefix = root.endsWith(sep) ? root : root + sep;
      const real = realpathSync(join(crashesDir, name));
      if (!real.startsWith(prefix)) return null;
      const fd = openSync(real, 'r');
      try {
        const st = fstatSync(fd);
        const start = Math.max(0, st.size - tailBytes);
        const buf = Buffer.allocUnsafe(st.size - start);
        const n = readSync(fd, buf, 0, buf.length, start);
        return buf.subarray(0, n).toString('utf-8');
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  readSettings(): SystemHealthResponse['settings'] {
    let agentMode: string | null = null;
    let toolPermission: string | null = null;
    let allowNonWorkspaceAccess: boolean | null = null;
    let queuedMessages: string | null = null;
    let trustedWorkspaces: string[] = [];
    const enabledPlugins: string[] = [];

    const sp = join(this.appDataDir, 'settings.json');
    if (existsSync(sp)) {
      try {
        const s = JSON.parse(readFileSync(sp, 'utf-8')) as Record<string, unknown>;
        agentMode = typeof s.agentMode === 'string' && s.agentMode ? s.agentMode : null;
        toolPermission = typeof s.toolPermission === 'string' ? s.toolPermission : null;
        allowNonWorkspaceAccess = typeof s.allowNonWorkspaceAccess === 'boolean' ? s.allowNonWorkspaceAccess : null;
        queuedMessages = typeof s.queuedMessages === 'string' ? s.queuedMessages : null;
        trustedWorkspaces = Array.isArray(s.trustedWorkspaces)
          ? s.trustedWorkspaces.filter((x): x is string => typeof x === 'string')
          : [];
      } catch {
        // ignore
      }
    }

    const cp = join(this.configDir, 'config.json');
    if (existsSync(cp)) {
      try {
        const c = JSON.parse(readFileSync(cp, 'utf-8')) as {
          plugins?: Record<string, { enabled?: boolean }>;
        };
        for (const [k, v] of Object.entries(c.plugins ?? {})) {
          if (v?.enabled) enabledPlugins.push(k);
        }
      } catch {
        // ignore
      }
    }

    return {
      agentMode,
      toolPermission,
      allowNonWorkspaceAccess,
      queuedMessages,
      trustedWorkspaces,
      enabledPlugins,
    };
  }

  readMcpServers(): McpServerInfo[] {
    const dir = join(this.appDataDir, 'mcp');
    if (!existsSync(dir)) return [];
    const out: McpServerInfo[] = [];
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const tools: string[] = [];
        try {
          for (const f of readdirSync(join(dir, e.name))) {
            if (f.endsWith('.json')) tools.push(f.slice(0, -5));
          }
        } catch {
          // ignore
        }
        out.push({ name: e.name, toolCount: tools.length, tools: tools.sort() });
      }
    } catch {
      return [];
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  getRemoteControlSnapshot(): SystemHealthResponse['remoteControl'] {
    this.refreshCliLog();
    return {
      transport: this.transport,
      activeMeshSessions: this.meshSessions.size,
      lastEventAt: this.lastEventAt,
      recentEvents: [...this.recentEvents].reverse(),
      quotaErrors: [...this.quotaErrors].reverse(),
      rawTail: [...this.rawTail],
    };
  }
}
