import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CrashFileInfo,
  EnvironmentWarning,
  McpServerInfo,
  ProjectInfo,
  RemoteControlLogEvent,
  RemoteControlTransport,
  SystemHealthResponse,
} from '@agy-dashboard/shared';
import { IncrementalFileTailer } from './tailer.js';
import { QUOTA_RE } from './transcriptIndex.js';

const GLOG_RE = /^([IWEF])(\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+)\s+\d+\s+([^\s]+)\]\s*(.*)$/;
const MAX_EVENTS = 80;
const MAX_RAW_TAIL = 60;
const CLI_LOG_COLD_BYTES = 256 * 1024;
const CRASH_NAME_RE = /^[A-Za-z0-9_.-]+\.log$/;
const STREAM_TIMEOUT_RE = /stream idle timeout|context deadline exceeded|unexpected EOF|streamGenerateContent[^\n]*EOF/i;
const MCP_CACHE_TTL_MS = 5_000;
const MAX_MCP_CACHE_ENTRIES = 16;

function parseGlogTimestamp(mmddTime: string): string {
  // e.g. "1224 09:55:41.524495"
  const m = /^(\d{2})(\d{2})\s+(\d{2}:\d{2}:\d{2}\.\d+)/.exec(mmddTime);
  if (!m) return new Date().toISOString();
  const nowMs = Date.now();
  const year = new Date(nowMs).getUTCFullYear();
  let iso = `${year}-${m[1]}-${m[2]}T${m[3]!.slice(0, 12)}Z`;
  const parsedMs = Date.parse(iso);
  if (Number.isFinite(parsedMs) && parsedMs > nowMs + 24 * 60 * 60 * 1000) {
    iso = `${year - 1}-${m[1]}-${m[2]}T${m[3]!.slice(0, 12)}Z`;
  }
  return iso;
}

function readHeadBytes(filePath: string, maxBytes = 1024): string {
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf-8');
  } catch {
    return '';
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

function readTailBytes(filePath: string, maxBytes = 1024): string {
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    const start = Math.max(0, st.size - maxBytes);
    const buf = Buffer.allocUnsafe(st.size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, n).toString('utf-8');
  } catch {
    return '';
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

function parseCliLogStartTimeMs(fileName: string): number | null {
  // e.g. cli-20261223_051744.log
  const m = /^cli-(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.log$/.exec(fileName);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function sanitizeTransportSummary(spec: Record<string, unknown>): string | null {
  if (typeof spec.command === 'string' && spec.command.trim()) {
    return `stdio: ${basename(spec.command.trim())}`;
  }
  const urlRaw =
    (typeof spec.serverUrl === 'string' && spec.serverUrl) ||
    (typeof spec.url === 'string' && spec.url) ||
    '';
  if (urlRaw.trim()) {
    try {
      const parsed = new URL(urlRaw.trim());
      return `remote: ${parsed.protocol}//${parsed.host}`;
    } catch {
      return 'remote: (configured)';
    }
  }
  return null;
}

function extractMcpConfigsFromFile(
  filePath: string,
  scope: McpServerInfo['scope'],
  target: Map<string, { scope: McpServerInfo['scope']; sourcePath: string; transportSummary: string | null }>,
): void {
  try {
    if (!existsSync(filePath)) return;
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as { mcpServers?: Record<string, unknown> };
    const servers = raw?.mcpServers;
    if (!servers || typeof servers !== 'object') return;
    for (const [name, cfg] of Object.entries(servers)) {
      if (!name || !cfg || typeof cfg !== 'object') continue;
      // NEVER read or emit env, headers, authorization, tokens, or secrets!
      const summary = sanitizeTransportSummary(cfg as Record<string, unknown>);
      target.set(name, { scope, sourcePath: filePath, transportSummary: summary });
    }
  } catch {
    // ignore malformed or unreadable mcp config
  }
}

function uriToPath(uri: string): string | null {
  if (!uri) return null;
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      return null;
    }
  }
  if (uri.startsWith('/')) return uri;
  return null;
}

export class HealthReader {
  private appDataDir: string;
  private configDir: string;
  private logTailer = new IncrementalFileTailer(8);
  private lastLogRealPath = '';
  private cachedDaemonKey = '';
  private cachedDaemonLogPath: string | null = null;
  private meshSessionStates = new Map<string, 'pending' | 'webrtc' | 'webchannel'>();
  private lastPinnedSessionId: string | null = null;
  private hadMeshHistory = false;
  private recentEvents: RemoteControlLogEvent[] = [];
  private quotaErrors: RemoteControlLogEvent[] = [];
  private streamTimeouts: RemoteControlLogEvent[] = [];
  private envWarnings = new Map<string, EnvironmentWarning>();
  private rawTail: string[] = [];
  private lastEventAt: string | null = null;
  private cachedPendingVersionKey = '';
  private cachedPendingVersion: string | null = null;
  private mcpCache = new Map<
    string,
    { cachedAtMs: number; value: { servers: McpServerInfo[]; unmountedWorkspaces: string[] } }
  >();

  constructor(appDataDir: string, configDir: string) {
    this.appDataDir = appDataDir;
    this.configDir = configDir;
  }

  private resetLogState(): void {
    this.meshSessionStates.clear();
    this.lastPinnedSessionId = null;
    this.hadMeshHistory = false;
    this.recentEvents = [];
    this.quotaErrors = [];
    this.streamTimeouts = [];
    this.envWarnings.clear();
    this.rawTail = [];
    this.lastEventAt = null;
  }

  private resolveActiveCliLog(daemon?: SystemHealthResponse['daemon']): string | null {
    const daemonKey = daemon?.online ? `${daemon.pid ?? ''}:${daemon.startedAt ?? ''}` : 'offline';
    if (daemon?.online && this.cachedDaemonKey === daemonKey && this.cachedDaemonLogPath && existsSync(this.cachedDaemonLogPath)) {
      return this.cachedDaemonLogPath;
    }

    const logDir = join(this.appDataDir, 'log');
    // Primary source: logFile from daemon/cli-server.json (validated strictly inside logDir; never exposes secrets)
    if (daemon?.online && existsSync(logDir)) {
      const daemonPath = join(this.appDataDir, 'daemon', 'cli-server.json');
      if (existsSync(daemonPath)) {
        try {
          const raw = JSON.parse(readFileSync(daemonPath, 'utf-8')) as { logFile?: unknown };
          if (typeof raw.logFile === 'string' && raw.logFile.trim()) {
            const logRootReal = realpathSync(logDir);
            const prefix = logRootReal.endsWith(sep) ? logRootReal : logRootReal + sep;
            const targetReal = realpathSync(raw.logFile.trim());
            if (targetReal.startsWith(prefix)) {
              this.cachedDaemonKey = daemonKey;
              this.cachedDaemonLogPath = targetReal;
              return targetReal;
            }
          }
        } catch {
          // fall through to PID scan
        }
      }
    }

    if (existsSync(logDir)) {
      try {
        const candidates = readdirSync(logDir)
          .filter((f) => /^cli-.*\.log$/.test(f))
          .map((f) => {
            const abs = join(logDir, f);
            let mtimeMs = 0;
            try {
              mtimeMs = statSync(abs).mtimeMs;
            } catch {
              return null;
            }
            return { name: f, abs, mtimeMs, startMs: parseCliLogStartTimeMs(f) };
          })
          .filter((x): x is NonNullable<typeof x> => Boolean(x))
          .sort((a, b) => b.mtimeMs - a.mtimeMs);

        if (daemon?.online && daemon.pid !== null) {
          const daemonStartMs = daemon.startedAt ? Date.parse(daemon.startedAt) : null;
          // Prioritize logs whose filename timestamp is near daemon.startedAt
          const ordered = [...candidates].sort((a, b) => {
            if (daemonStartMs && a.startMs !== null && b.startMs !== null) {
              const aNear = Math.abs(a.startMs - daemonStartMs) <= 120_000 ? 0 : 1;
              const bNear = Math.abs(b.startMs - daemonStartMs) <= 120_000 ? 0 : 1;
              if (aNear !== bNear) return aNear - bNear;
              if (aNear === 0) return Math.abs(a.startMs - daemonStartMs) - Math.abs(b.startMs - daemonStartMs);
            }
            return b.mtimeMs - a.mtimeMs;
          });

          const pidRe = new RegExp(`Starting language server process with pid\\s+${daemon.pid}(?:\\D|$)`);
          for (const c of ordered.slice(0, 12)) {
            const head = readHeadBytes(c.abs, 1024);
            if (pidRe.test(head)) {
              this.cachedDaemonKey = daemonKey;
              this.cachedDaemonLogPath = c.abs;
              return c.abs;
            }
          }
        }

        // Fallback: most recently modified log that did not cleanly shut down
        for (const c of candidates.slice(0, 10)) {
          const tail = readTailBytes(c.abs, 1024);
          if (!/Language server shutting down/i.test(tail)) {
            this.cachedDaemonKey = daemonKey;
            this.cachedDaemonLogPath = c.abs;
            return c.abs;
          }
        }

        if (candidates[0]) {
          this.cachedDaemonKey = daemonKey;
          this.cachedDaemonLogPath = candidates[0].abs;
          return candidates[0].abs;
        }
      } catch {
        // fall through to symlink
      }
    }

    const symlinkPath = join(this.appDataDir, 'cli.log');
    if (!existsSync(symlinkPath)) return null;
    try {
      return realpathSync(symlinkPath);
    } catch {
      return null;
    }
  }

  private refreshCliLog(daemon?: SystemHealthResponse['daemon']): void {
    const resolved = this.resolveActiveCliLog(daemon);
    if (!resolved) return;

    let realPath = resolved;
    try {
      realPath = realpathSync(resolved);
    } catch {
      return;
    }

    if (realPath !== this.lastLogRealPath) {
      this.logTailer.delete(this.lastLogRealPath);
      this.lastLogRealPath = realPath;
      this.resetLogState();
    }

    const delta = this.logTailer.readDelta(realPath, {
      coldStartMaxBytes: CLI_LOG_COLD_BYTES,
      includeTrailing: false,
    });
    if (delta.mode === 'unchanged' || delta.mode === 'missing') return;
    if (delta.mode === 'reset') {
      this.resetLogState();
    }

    for (const line of delta.lines) {
      this.rawTail.push(line.slice(0, 320));
      if (this.rawTail.length > MAX_RAW_TAIL) this.rawTail.shift();

      const gm = GLOG_RE.exec(line);
      const level = gm?.[1] ?? 'I';
      const ts = gm?.[2] ? parseGlogTimestamp(gm[2]) : new Date().toISOString();
      const msg = gm?.[4] ?? line;

      let kind: RemoteControlLogEvent['kind'] | null = null;
      const pinMatch = /Pinned server-vouched WebCrypto public key for session\s+([0-9a-f-]+)/i.exec(msg);
      const dropPinMatch = /Dropping the pending pin for session\s+([0-9a-f-]+)/i.exec(msg);
      const closedMatch = /DataChannel closed for session\s+([0-9a-f-]+)/i.exec(msg);
      const detachedMatch = /detached the WebRTC DataChannel of mesh session\s+"?([0-9a-f-]+)"?/i.exec(msg);

      if (pinMatch?.[1]) {
        this.hadMeshHistory = true;
        this.meshSessionStates.set(pinMatch[1], 'pending');
        this.lastPinnedSessionId = pinMatch[1];
        kind = 'mesh';
      } else if (/upgraded to authenticated WebRTC DataChannel/i.test(msg)) {
        this.hadMeshHistory = true;
        if (this.lastPinnedSessionId && this.meshSessionStates.has(this.lastPinnedSessionId)) {
          this.meshSessionStates.set(this.lastPinnedSessionId, 'webrtc');
        } else {
          for (const [sid, st] of this.meshSessionStates.entries()) {
            if (st === 'pending') this.meshSessionStates.set(sid, 'webrtc');
          }
        }
        kind = 'webrtc';
      } else if (dropPinMatch?.[1]) {
        this.hadMeshHistory = true;
        this.meshSessionStates.delete(dropPinMatch[1]);
        if (this.lastPinnedSessionId === dropPinMatch[1]) this.lastPinnedSessionId = null;
        kind = 'mesh';
      } else if (closedMatch?.[1]) {
        this.hadMeshHistory = true;
        this.meshSessionStates.delete(closedMatch[1]);
        if (this.lastPinnedSessionId === closedMatch[1]) this.lastPinnedSessionId = null;
        kind = 'mesh';
      } else if (detachedMatch?.[1]) {
        // Only mark degraded webchannel if session is still open (closed fires before detached on normal tab close)
        if (this.meshSessionStates.has(detachedMatch[1])) {
          this.meshSessionStates.set(detachedMatch[1], 'webchannel');
          kind = 'webchannel';
        }
      } else if (/back on the Boq WebChannel/i.test(msg)) {
        // Only flag webchannel if we actually have an active session that isn't already closed
        if (this.meshSessionStates.size > 0 && !/detached the WebRTC DataChannel/i.test(msg)) {
          kind = 'webchannel';
        }
      } else if (/Signaling wake received/i.test(msg)) {
        this.hadMeshHistory = true;
        kind = 'mesh';
      }

      // Environment fallback warnings (FR #9)
      if (/Terminal sandbox unavailable.*EPERM/i.test(msg)) {
        this.envWarnings.set('sandbox', {
          kind: 'sandbox',
          label: 'Terminal sandbox unavailable (EPERM)',
          detail: msg.slice(0, 220),
          timestamp: ts,
        });
      } else if (/ripgrep.*failed to start.*falling back to in-process walk|could not be executed.*falling back to in-process walk/i.test(msg)) {
        this.envWarnings.set('ripgrep', {
          kind: 'ripgrep',
          label: 'Ripgrep fallback to in-process walk',
          detail: msg.slice(0, 220),
          timestamp: ts,
        });
      }

      if (QUOTA_RE.test(msg)) {
        const ev: RemoteControlLogEvent = { timestamp: ts, level, kind: 'quota', message: msg.slice(0, 260) };
        this.quotaErrors.push(ev);
        if (this.quotaErrors.length > 40) this.quotaErrors.shift();
        this.recentEvents.push(ev);
        this.lastEventAt = ts;
      } else if (STREAM_TIMEOUT_RE.test(msg)) {
        const ev: RemoteControlLogEvent = { timestamp: ts, level, kind: 'timeout', message: msg.slice(0, 260) };
        this.streamTimeouts.push(ev);
        if (this.streamTimeouts.length > 40) this.streamTimeouts.shift();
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

  private deriveTransport(daemonOnline: boolean): RemoteControlTransport {
    let hasWebrtc = false;
    let hasWebchannel = false;
    for (const st of this.meshSessionStates.values()) {
      if (st === 'webrtc') hasWebrtc = true;
      else if (st === 'webchannel') hasWebchannel = true;
    }
    if (hasWebrtc) return 'webrtc';
    if (hasWebchannel) return 'webchannel';
    if (this.hadMeshHistory || daemonOnline) return 'idle';
    return 'unknown';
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

  private detectPendingVersion(updateMtimeMs: number, daemonVersion: string | null): string | null {
    const logDir = join(this.appDataDir, 'log');
    if (!existsSync(logDir)) return null;
    try {
      const candidates = readdirSync(logDir)
        .filter((f) => /^cli-.*\.log$/.test(f))
        .map((f) => {
          const abs = join(logDir, f);
          try {
            const st = statSync(abs);
            return { name: f, abs, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x) && x!.mtimeMs >= updateMtimeMs - 5000)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 8);

      const sig = `${updateMtimeMs}|${daemonVersion ?? ''}|${candidates[0]?.name ?? ''}:${candidates[0]?.mtimeMs ?? 0}`;
      if (sig === this.cachedPendingVersionKey) {
        return this.cachedPendingVersion;
      }

      let found: string | null = null;
      for (const c of candidates) {
        const head = readHeadBytes(c.abs, 1024);
        const vm = /Language server version:\s*([0-9][^\s]*)/i.exec(head);
        const ver = vm?.[1]?.trim();
        if (ver && (!daemonVersion || ver !== daemonVersion)) {
          found = ver;
          break;
        }
      }
      this.cachedPendingVersionKey = sig;
      this.cachedPendingVersion = found;
      return found;
    } catch {
      return null;
    }
  }

  readUpdater(
    daemonStartedAt?: string | null,
    daemonVersion?: string | null,
  ): SystemHealthResponse['updater'] {
    const p = join(this.appDataDir, 'updater', 'update_status.json');
    if (!existsSync(p)) {
      return { success: null, message: null, updatedAt: null, appliedByRestart: false, pendingVersion: null };
    }
    try {
      const st = statSync(p);
      const updatedAt = st.mtime.toISOString();
      const raw = JSON.parse(readFileSync(p, 'utf-8')) as { success?: boolean; message?: string };
      const success = typeof raw.success === 'boolean' ? raw.success : null;
      const message = typeof raw.message === 'string' ? raw.message : null;
      const daemonMs = daemonStartedAt ? Date.parse(daemonStartedAt) : NaN;
      const appliedByRestart = Number.isFinite(daemonMs) && daemonMs >= st.mtimeMs;
      const pendingVersion =
        success === true && !appliedByRestart
          ? this.detectPendingVersion(st.mtimeMs, daemonVersion ?? null)
          : null;
      return {
        success,
        message,
        updatedAt,
        appliedByRestart,
        pendingVersion,
      };
    } catch {
      return { success: null, message: null, updatedAt: null, appliedByRestart: false, pendingVersion: null };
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

  readCrashes(daemonPid?: number | null): CrashFileInfo[] {
    const dir = join(this.appDataDir, 'crashes');
    if (!existsSync(dir)) return [];
    const out: CrashFileInfo[] = [];
    const activePrefix = daemonPid !== null && daemonPid !== undefined ? `crash_${daemonPid}_` : null;
    try {
      for (const f of readdirSync(dir)) {
        if (!CRASH_NAME_RE.test(f)) continue;
        try {
          const st = statSync(join(dir, f));
          if (!st.isFile()) continue;
          out.push({
            name: f,
            sizeBytes: st.size,
            mtime: st.mtime.toISOString(),
            isEmptySink: st.size === 0 || Boolean(activePrefix && f.startsWith(activePrefix) && st.size === 0),
          });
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
        const length = st.size - start;
        const buf = Buffer.allocUnsafe(length);
        let readTotal = 0;
        while (readTotal < length) {
          const n = readSync(fd, buf, readTotal, length - readTotal, start + readTotal);
          if (n <= 0) break;
          readTotal += n;
        }
        return buf.subarray(0, readTotal).toString('utf-8');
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
    const configPaths: string[] = [];

    const sp = join(this.appDataDir, 'settings.json');
    if (existsSync(sp)) {
      configPaths.push(sp);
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
      configPaths.push(cp);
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

    const mp = join(this.configDir, 'mcp_config.json');
    if (existsSync(mp)) configPaths.push(mp);

    return {
      agentMode,
      toolPermission,
      allowNonWorkspaceAccess,
      queuedMessages,
      trustedWorkspaces,
      enabledPlugins,
      configPaths,
    };
  }

  readMcpServers(projects: ProjectInfo[] = []): {
    servers: McpServerInfo[];
    unmountedWorkspaces: string[];
  } {
    const uriKey = [...new Set(projects.flatMap((p) => p.folderUris))].sort().join('\0');
    const nowMs = Date.now();
    const cachedMcp = this.mcpCache.get(uriKey);
    if (cachedMcp && nowMs - cachedMcp.cachedAtMs < MCP_CACHE_TTL_MS) {
      this.mcpCache.delete(uriKey);
      this.mcpCache.set(uriKey, cachedMcp);
      return cachedMcp.value;
    }

    const configured = new Map<
      string,
      { scope: McpServerInfo['scope']; sourcePath: string; transportSummary: string | null }
    >();
    const unmountedWorkspaces: string[] = [];

    // 1. Global config
    extractMcpConfigsFromFile(join(this.configDir, 'mcp_config.json'), 'global', configured);

    // 2. Global plugins
    const globalPluginsDir = join(this.configDir, 'plugins');
    if (existsSync(globalPluginsDir)) {
      try {
        for (const e of readdirSync(globalPluginsDir, { withFileTypes: true })) {
          if (!e.isDirectory()) continue;
          extractMcpConfigsFromFile(join(globalPluginsDir, e.name, '.mcp.json'), 'plugin', configured);
          extractMcpConfigsFromFile(join(globalPluginsDir, e.name, 'mcp.json'), 'plugin', configured);
        }
      } catch {
        // ignore
      }
    }

    // 3. Project workspaces (gracefully skipped when unmounted in :ro Docker sidecars)
    const seenWs = new Set<string>();
    for (const proj of projects) {
      for (const uri of proj.folderUris) {
        const wsPath = uriToPath(uri);
        if (!wsPath || seenWs.has(wsPath)) continue;
        seenWs.add(wsPath);
        try {
          if (!existsSync(wsPath)) {
            unmountedWorkspaces.push(wsPath);
            continue;
          }
          extractMcpConfigsFromFile(join(wsPath, '.mcp.json'), 'workspace', configured);
          const wsPluginsDir = join(wsPath, '.agents', 'plugins');
          if (existsSync(wsPluginsDir)) {
            for (const e of readdirSync(wsPluginsDir, { withFileTypes: true })) {
              if (!e.isDirectory()) continue;
              extractMcpConfigsFromFile(join(wsPluginsDir, e.name, '.mcp.json'), 'plugin', configured);
            }
          }
        } catch {
          unmountedWorkspaces.push(wsPath);
        }
      }
    }

    // 4. Schema cache cross-reference
    const cacheDir = join(this.appDataDir, 'mcp');
    const cachedMap = new Map<string, { tools: string[]; mtime: string | null }>();
    if (existsSync(cacheDir)) {
      try {
        for (const e of readdirSync(cacheDir, { withFileTypes: true })) {
          if (!e.isDirectory()) continue;
          const tools: string[] = [];
          let latestMtimeMs = 0;
          try {
            const subDir = join(cacheDir, e.name);
            try {
              latestMtimeMs = Math.max(latestMtimeMs, statSync(subDir).mtimeMs);
            } catch {
              // ignore
            }
            for (const f of readdirSync(subDir)) {
              if (!f.endsWith('.json')) continue;
              tools.push(f.slice(0, -5));
              try {
                latestMtimeMs = Math.max(latestMtimeMs, statSync(join(subDir, f)).mtimeMs);
              } catch {
                // ignore
              }
            }
          } catch {
            // ignore
          }
          cachedMap.set(e.name, {
            tools: tools.sort(),
            mtime: latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : null,
          });
        }
      } catch {
        // ignore
      }
    }

    const allNames = new Set<string>([...configured.keys(), ...cachedMap.keys()]);
    const servers: McpServerInfo[] = [];
    for (const name of allNames) {
      const cfg = configured.get(name);
      const cached = cachedMap.get(name);
      servers.push({
        name,
        toolCount: cached?.tools.length ?? 0,
        tools: cached?.tools ?? [],
        status: cfg ? 'active' : 'cached_only',
        scope: cfg ? cfg.scope : 'cache_only',
        sourcePath: cfg?.sourcePath ?? null,
        transportSummary: cfg?.transportSummary ?? null,
        cacheMtime: cached?.mtime ?? null,
      });
    }

    servers.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const result = { servers, unmountedWorkspaces };
    this.mcpCache.delete(uriKey);
    this.mcpCache.set(uriKey, { cachedAtMs: nowMs, value: result });
    while (this.mcpCache.size > MAX_MCP_CACHE_ENTRIES) {
      const oldest = this.mcpCache.keys().next().value;
      if (oldest !== undefined) this.mcpCache.delete(oldest);
      else break;
    }
    return result;
  }

  getRemoteControlSnapshot(daemon?: SystemHealthResponse['daemon']): SystemHealthResponse['remoteControl'] {
    const d = daemon ?? this.readDaemon();
    this.refreshCliLog(d);
    return {
      transport: this.deriveTransport(d.online),
      activeMeshSessions: this.meshSessionStates.size,
      activeLogFile: this.lastLogRealPath ? basename(this.lastLogRealPath) : null,
      lastEventAt: this.lastEventAt,
      recentEvents: [...this.recentEvents].reverse(),
      quotaErrors: [...this.quotaErrors].reverse(),
      streamTimeouts: [...this.streamTimeouts].reverse(),
      environmentWarnings: [...this.envWarnings.values()],
      rawTail: [...this.rawTail],
    };
  }
}
