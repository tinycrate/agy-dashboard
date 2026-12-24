import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HealthReader } from '../readers/healthReader.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-health-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('HealthReader Iteration 2 fixes', () => {
  it('suppresses stale updater alert after restart and marks 0-byte crash sink cleanly (Bugs #1 & #3)', () => {
    const gemini = makeTmp();
    const appData = join(gemini, 'antigravity-cli');
    mkdirSync(join(appData, 'updater'), { recursive: true });
    mkdirSync(join(appData, 'crashes'), { recursive: true });

    const statusPath = join(appData, 'updater', 'update_status.json');
    writeFileSync(statusPath, JSON.stringify({ success: true, message: 'Update successful, restart CLI to use' }));
    const oldTime = new Date('2026-12-23T05:17:44Z');
    utimesSync(statusPath, oldTime, oldTime);

    const crashSink = join(appData, 'crashes', 'crash_7_abc.log');
    writeFileSync(crashSink, '');

    const hr = new HealthReader(appData, join(gemini, 'config'));
    const updater = hr.readUpdater('2026-12-23T05:17:45.000Z', '1.6.3');
    expect(updater.appliedByRestart).toBe(true);
    expect(updater.updatedAt).toBe('2026-12-23T05:17:44.000Z');
    expect(updater.pendingVersion).toBeNull();

    // When daemon started BEFORE update_status.json and a newer cli-*.log exists, extract pendingVersion
    mkdirSync(join(appData, 'log'), { recursive: true });
    const postUpdateLog = join(appData, 'log', 'cli-20261224_160540.log');
    writeFileSync(
      postUpdateLog,
      'I1224 16:05:40.193715 35 server.go:4195] Language server version: 1.6.4\n',
    );
    const newerTime = new Date('2026-12-24T16:05:42Z');
    utimesSync(postUpdateLog, newerTime, newerTime);
    const pendingUpd = hr.readUpdater('2026-12-22T00:00:00.000Z', '1.6.3');
    expect(pendingUpd.appliedByRestart).toBe(false);
    expect(pendingUpd.pendingVersion).toBe('1.6.4');

    const crashes = hr.readCrashes(7);
    expect(crashes).toHaveLength(1);
    expect(crashes[0]!.isEmptySink).toBe(true);
  });

  it('follows PID-matched log/cli-*.log instead of hijacked cli.log symlink, tracks mesh drops, and detects env fallbacks (Bugs #2, #16, FR #9)', () => {
    const gemini = makeTmp();
    const appData = join(gemini, 'antigravity-cli');
    mkdirSync(join(appData, 'log'), { recursive: true });

    const daemonLog = join(appData, 'log', 'cli-20261223_051744.log');
    writeFileSync(
      daemonLog,
      [
        'I1223 05:17:44.814735 11 server.go:4028] Starting language server process with pid 7',
        'W1223 05:17:45.100000 11 store.go:34] Terminal sandbox unavailable: fork/exec: operation not permitted (EPERM)',
        'I1224 09:51:42.000000 11 mesh_routing.go:2158] Pinned server-vouched WebCrypto public key for session aaa-111',
        'I1224 09:52:07.000000 11 mesh_daemon.go:589] Dropping the pending pin for session aaa-111: no handshake arrived within 25s',
        'I1224 10:00:00.000000 11 mesh_routing.go:2158] Pinned server-vouched WebCrypto public key for session bbb-222',
        'I1224 10:00:02.000000 11 remote_control_v2.go:2267] TransportMultiplexer upgraded to authenticated WebRTC DataChannel',
        'I1224 10:05:00.000000 11 mesh_daemon.go:1737] DataChannel closed for session bbb-222',
        'I1224 10:05:00.001000 11 transport_multiplexer.go:540] TransportMultiplexer detached the WebRTC DataChannel of mesh session "bbb-222"; that session\'s outbound traffic is back on the Boq WebChannel',
      ].join('\n') + '\n',
    );

    // Hijack cli.log symlink with a short exited one-shot command log
    const shortLog = join(appData, 'log', 'cli-20261224_160540.log');
    writeFileSync(
      shortLog,
      [
        'I1224 16:05:40.000000 35 server.go:4119] Starting language server process with pid 999',
        'I1224 16:05:41.000000 35 server.go:6850] Language server shutting down',
      ].join('\n') + '\n',
    );
    symlinkSync(shortLog, join(appData, 'cli.log'));

    const hr = new HealthReader(appData, join(gemini, 'config'));
    const snap = hr.getRemoteControlSnapshot({
      online: true,
      version: '1.6.3',
      pid: 7,
      startedAt: '2026-12-23T05:17:45.000Z',
      uptimeSec: 1000,
      mode: 'remote-control',
      protocolVersion: 1,
      hostname: 'box',
    });

    expect(snap.activeLogFile).toBe('cli-20261223_051744.log');
    expect(snap.activeMeshSessions).toBe(0);
    expect(snap.transport).toBe('idle');
    expect(snap.environmentWarnings.some((w) => w.kind === 'sandbox')).toBe(true);
  });

  it('distinguishes active vs cached_only MCP servers and strictly redacts env/headers secrets (Bug #14)', () => {
    const gemini = makeTmp();
    const appData = join(gemini, 'antigravity-cli');
    const configDir = join(gemini, 'config');
    mkdirSync(join(appData, 'mcp', 'stale-server'), { recursive: true });
    mkdirSync(join(appData, 'mcp', 'active-srv'), { recursive: true });
    mkdirSync(configDir, { recursive: true });

    writeFileSync(join(appData, 'mcp', 'stale-server', 'old_tool.json'), '{}');
    writeFileSync(join(appData, 'mcp', 'active-srv', 'run_tool.json'), '{}');
    writeFileSync(
      join(configDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'active-srv': {
            command: '/usr/bin/my-mcp',
            env: { API_KEY: 'ULTRA-SECRET-KEY' },
            headers: { Authorization: 'Bearer SECRET-BEARER' },
          },
        },
      }),
    );

    const hr = new HealthReader(appData, configDir);
    const { servers, unmountedWorkspaces } = hr.readMcpServers([
      { id: 'p1', name: 'Missing', folderUris: ['file:///does/not/exist/ws'], conversationCount: 0 },
    ]);
    const serialized = JSON.stringify(servers);
    expect(serialized).not.toContain('ULTRA-SECRET-KEY');
    expect(serialized).not.toContain('SECRET-BEARER');
    expect(unmountedWorkspaces).toEqual(['/does/not/exist/ws']);

    const active = servers.find((s) => s.name === 'active-srv')!;
    const stale = servers.find((s) => s.name === 'stale-server')!;
    expect(active.status).toBe('active');
    expect(active.scope).toBe('global');
    expect(active.transportSummary).toBe('stdio: my-mcp');
    expect(stale.status).toBe('cached_only');
    expect(stale.scope).toBe('cache_only');
  });
});
