import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    const cid = '11111111-2222-3333-4444-555555555555';
    mkdirSync(join(appData, 'brain', cid), { recursive: true });
    writeFileSync(join(appData, 'antigravity-oauth-token'), 'TOP-SECRET-OAUTH');
    writeFileSync(join(appData, 'brain', cid, 'ok.md'), '# hello');

    const insp = new InspectorReader(appData);
    expect(insp.resolveSafeBrainFile(join(appData, 'antigravity-oauth-token'))).toBeNull();
    expect(insp.resolveSafeBrainFile(join(appData, 'brain', cid, '..', '..', 'antigravity-oauth-token'))).toBeNull();
    expect(insp.resolveSafeBrainFile('/home/agy/.gemini/antigravity-cli/antigravity-oauth-token')).toBeNull();
    expect(insp.resolveSafeBrainFile(`/home/agy/.gemini/antigravity-cli/brain/${cid}/../../antigravity-oauth-token`)).toBeNull();
    expect(insp.resolveSafeBrainImage(join(appData, 'brain', cid, 'ok.md'))).toBeNull();
    expect(insp.readArtifactContent(cid, '../../antigravity-oauth-token')).toBeNull();
    expect(insp.readArtifactContent(cid, 'ok.md')?.content).toBe('# hello');

    // Symlink escaping brain/ and symlink pointing at blocked sensitive filename must be rejected
    const outsideSecret = join(appData, 'antigravity-oauth-token');
    const escapedLink = join(appData, 'brain', cid, 'escape.png');
    symlinkSync(outsideSecret, escapedLink);
    expect(insp.resolveSafeBrainImage(escapedLink)).toBeNull();
    expect(insp.resolveSafeBrainImage(`/home/agy/.gemini/antigravity-cli/brain/${cid}/escape.png`)).toBeNull();

    const insideBlocked = join(appData, 'brain', cid, 'antigravity-oauth-token');
    writeFileSync(insideBlocked, 'FAKE-TOKEN');
    const sneakyLink = join(appData, 'brain', cid, 'sneaky.png');
    symlinkSync(insideBlocked, sneakyLink);
    expect(insp.resolveSafeBrainImage(sneakyLink)).toBeNull();

    // Case-insensitive blocked name check
    const mixedCaseBlocked = join(appData, 'brain', cid, 'Plugin-Secrets.json');
    writeFileSync(mixedCaseBlocked, '{}');
    expect(insp.resolveSafeBrainFile(mixedCaseBlocked)).toBeNull();
    expect(insp.resolveSafeBrainFile(`${cid}/Plugin-Secrets.json`)).toBeNull();

    // Traversal with forward and backslashes must still be rejected
    expect(insp.resolveSafeBrainFile(`${cid}/../other.md`)).toBeNull();
    expect(insp.resolveSafeBrainFile(`${cid}\\..\\other.md`)).toBeNull();
    expect(insp.readArtifactContent(cid, '..\\antigravity-oauth-token')).toBeNull();

    // Cross-conversation symlink must be rejected by readArtifactContent
    const otherCid = '99999999-8888-7777-6666-555555555555';
    mkdirSync(join(appData, 'brain', otherCid), { recursive: true });
    const otherMd = join(appData, 'brain', otherCid, 'other.md');
    writeFileSync(otherMd, '# private to other conv');
    const crossLink = join(appData, 'brain', cid, 'leak.md');
    symlinkSync(otherMd, crossLink);
    expect(insp.readArtifactContent(cid, 'leak.md')).toBeNull();
  });
});
