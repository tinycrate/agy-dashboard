import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HealthReader } from '../readers/healthReader.js';
import { InspectorReader } from '../readers/inspectorReader.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-sec-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('Security boundaries', () => {
  it('never exposes csrfToken from daemon/cli-server.json', () => {
    const gemini = makeTmp();
    const appData = join(gemini, 'antigravity-cli');
    mkdirSync(join(appData, 'daemon'), { recursive: true });
    writeFileSync(
      join(appData, 'daemon', 'cli-server.json'),
      JSON.stringify({
        schemaVersion: 1,
        protocolVersion: 1,
        pid: 42,
        port: 9999,
        csrfToken: 'SUPER-SECRET-CSRF-TOKEN',
        startedAt: 1798000000,
        version: '1.6.3',
        mode: 'remote-control',
      }),
    );

    const hr = new HealthReader(appData, join(gemini, 'config'));
    const daemon = hr.readDaemon();
    const serialized = JSON.stringify(daemon);
    expect(daemon.online).toBe(true);
    expect(daemon.version).toBe('1.6.3');
    expect(serialized).not.toContain('SUPER-SECRET-CSRF-TOKEN');
    expect(serialized).not.toContain('csrfToken');
    expect(serialized).not.toContain('9999');
  });

  it('blocks path traversal and sensitive files on media/artifact endpoints', () => {
    const appData = makeTmp();
    mkdirSync(join(appData, 'brain', 'conv-12345678'), { recursive: true });
    writeFileSync(join(appData, 'antigravity-oauth-token'), 'TOP-SECRET-OAUTH');
    writeFileSync(join(appData, 'brain', 'conv-12345678', 'ok.md'), '# hello');

    const insp = new InspectorReader(appData);
    expect(insp.resolveSafeBrainFile(join(appData, 'antigravity-oauth-token'))).toBeNull();
    expect(insp.resolveSafeBrainFile(join(appData, 'brain', 'conv-12345678', '..', '..', 'antigravity-oauth-token'))).toBeNull();
    expect(insp.readArtifactContent('conv-12345678', '../../antigravity-oauth-token')).toBeNull();
    expect(insp.readArtifactContent('conv-12345678', 'ok.md')?.content).toBe('# hello');
  });
});
