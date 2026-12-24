import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-api-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('Fastify API & BASE_PATH injection', () => {
  it('serves /healthz, all core APIs, and injects BASE_PATH into index.html', async () => {
    const gemini = makeTmp();
    const webDist = makeTmp();
    const snapDir = makeTmp();
    mkdirSync(join(gemini, 'antigravity-cli', 'daemon'), { recursive: true });
    writeFileSync(
      join(gemini, 'antigravity-cli', 'daemon', 'cli-server.json'),
      JSON.stringify({ pid: 7, version: '1.6.3', csrfToken: 'secret-value', startedAt: 1798000000, mode: 'remote-control' }),
    );
    writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><head></head><body><div id="root"></div></body></html>');

    const cfg = loadConfig({
      GEMINI_DIR: gemini,
      BASE_PATH: '/agy-dash/',
      SNAP_TMP_DIR: snapDir,
      WEB_DIST_DIR: webDist,
    });
    const { app } = await buildApp(cfg, { startPoller: false });

    const hz = await app.inject({ method: 'GET', url: '/healthz' });
    expect(hz.statusCode).toBe(200);
    expect(hz.json().ok).toBe(true);

    const hzSub = await app.inject({ method: 'GET', url: '/agy-dash/healthz' });
    expect(hzSub.statusCode).toBe(200);

    const html = await app.inject({ method: 'GET', url: '/agy-dash/' });
    expect(html.statusCode).toBe(200);
    expect(html.body).toContain('<base href="/agy-dash/">');
    expect(html.body).toContain('window.__AGY_BASE_PATH__="/agy-dash"');

    const health = await app.inject({ method: 'GET', url: '/agy-dash/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.body).not.toContain('secret-value');

    for (const url of [
      '/agy-dash/api/pulse',
      '/agy-dash/api/conversations',
      '/agy-dash/api/swarms',
      '/agy-dash/api/analytics?window=5h',
      '/agy-dash/api/search?q=test',
    ]) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(200);
    }

    await app.close();
  });
});
