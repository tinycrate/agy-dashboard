import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, injectBasePathIntoHtml } from '../app.js';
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

describe('Fastify API, BASE_PATH asset rewriting & Bug #18 nested routes', () => {
  it('rewrites ./assets/ without <base href>, returns 404 for missing assets, and serves all Iteration 2 APIs', async () => {
    const gemini = makeTmp();
    const webDist = makeTmp();
    const snapDir = makeTmp();
    const convUuid = '11111111-2222-3333-4444-555555555555';
    const childUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    mkdirSync(join(gemini, 'antigravity-cli', 'daemon'), { recursive: true });
    mkdirSync(join(gemini, 'antigravity-cli', 'brain', 'tempmediaStorage'), { recursive: true });
    mkdirSync(join(gemini, 'antigravity-cli', 'brain', convUuid, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(gemini, 'antigravity-cli', 'brain', childUuid, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(gemini, 'antigravity-cli', 'brain', convUuid, '.system_generated', 'subagents'), { recursive: true });
    writeFileSync(
      join(gemini, 'antigravity-cli', 'brain', convUuid, '.system_generated', 'subagents', `${childUuid}.json`),
      JSON.stringify({
        conversationId: childUuid,
        subagentDescriptor: { role: 'Child Helper', typeName: 'researcher' },
        state: 'SUBAGENT_STATE_IDLE',
        spawnStepIndex: 0,
      }),
    );
    writeFileSync(
      join(gemini, 'antigravity-cli', 'brain', childUuid, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T10:01:00Z',
        model: 'gemini-4-hydrogen-low',
        input_tokens: 2000,
        cache_read_tokens: 6000,
        output_tokens: 150,
      }) + '\n',
    );

    writeFileSync(
      join(gemini, 'antigravity-cli', 'daemon', 'cli-server.json'),
      JSON.stringify({ pid: 7, version: '1.6.3', csrfToken: 'secret-value', startedAt: 1798000000, mode: 'remote-control' }),
    );
    writeFileSync(
      join(gemini, 'antigravity-cli', 'brain', convUuid, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-24T10:00:00Z',
          model: 'gemini-pro-orchestrator-neon',
          input_tokens: 10000,
          cache_read_tokens: 0,
          output_tokens: 200,
          tool_calls: [{ name: 'read_file', args: { Path: '/a.ts' } }],
        }),
        JSON.stringify({
          step_index: 1,
          type: 'GENERIC',
          status: 'ERROR',
          created_at: '2026-12-24T10:00:02Z',
          content: 'file not found',
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(webDist, 'index.html'),
      '<!doctype html><html><head><script type="module" crossorigin src="./assets/index-abc.js"></script><link rel="stylesheet" href="./assets/index-abc.css"></head><body><div id="root"></div></body></html>',
    );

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
    expect(hz.headers['x-content-type-options']).toBe('nosniff');

    // Bug #18: No <base href>, rewritten ./assets/ -> /agy-dash/assets/, nested route works, missing asset returns 404
    const html = await app.inject({ method: 'GET', url: `/agy-dash/sessions/${convUuid}` });
    expect(html.statusCode).toBe(200);
    expect(html.headers['cache-control']).toBe('no-cache');
    expect(html.body).not.toContain('<base href');
    expect(html.body).toContain('src="/agy-dash/assets/index-abc.js"');
    expect(html.body).toContain('href="/agy-dash/assets/index-abc.css"');
    expect(html.body).toContain('window.__AGY_BASE_PATH__="/agy-dash"');
    expect(injectBasePathIntoHtml('<head></head>', '/a</script>')).toContain('\\u003c/script>');

    const idxHtml = await app.inject({ method: 'GET', url: '/agy-dash/index.html' });
    expect(idxHtml.statusCode).toBe(200);
    expect(idxHtml.headers['cache-control']).toBe('no-cache');
    expect(idxHtml.body).toContain('window.__AGY_BASE_PATH__="/agy-dash"');

    const badAsset = await app.inject({ method: 'GET', url: '/agy-dash/sessions/assets/nope.js' });
    expect(badAsset.statusCode).toBe(404);

    // Bug #4: tempmediaStorage must NOT be indexed as a conversation
    const convs = (await app.inject({ method: 'GET', url: '/agy-dash/api/conversations' })).json();
    expect(convs.conversations.map((c: { id: string }) => c.id).sort()).toEqual([convUuid, childUuid].sort());

    // A1 & B1: GET /api/conversations/:id returns cacheTtl, treeCacheTtl, and children[].contextCurve
    const detail = (await app.inject({ method: 'GET', url: `/agy-dash/api/conversations/${convUuid}` })).json();
    expect(detail.cacheTtl).toBeDefined();
    expect(detail.cacheTtl.bucketsByProvider.all).toHaveLength(7);
    expect(detail.treeCacheTtl).toBeDefined();
    expect(detail.children).toHaveLength(1);
    expect(detail.children[0].id).toBe(childUuid);
    expect(detail.children[0].contextCurve).toHaveLength(1);
    expect(detail.children[0].contextCurve[0].inputTokens).toBe(2000);

    // Security: no csrfToken leakage
    const health = await app.inject({ method: 'GET', url: '/agy-dash/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.body).not.toContain('secret-value');

    // New endpoints
    const models = (await app.inject({ method: 'GET', url: '/agy-dash/api/models' })).json();
    expect(
      models.observedModels.some((m: { resolved: { displayName: string } }) =>
        m.resolved.displayName.includes('Orchestrator (Neon)'),
      ),
    ).toBe(true);

    const steps = (
      await app.inject({
        method: 'GET',
        url: `/agy-dash/api/conversations/${convUuid}/steps?order=desc&errorsOnly=true&includeMinimap=true`,
      })
    ).json();
    expect(steps.order).toBe('desc');
    expect(steps.steps).toHaveLength(1);
    expect(steps.steps[0].pairedToolCall.name).toBe('read_file');
    expect(steps.minimap).toHaveLength(2);

    const pulse = await app.inject({ method: 'GET', url: '/agy-dash/api/pulse?range=7d' });
    expect(pulse.statusCode).toBe(200);
    expect(pulse.json().range).toBe('7d');

    const pulseCustom = await app.inject({ method: 'GET', url: '/agy-dash/api/pulse?range=15m' });
    expect(pulseCustom.statusCode).toBe(200);
    expect(pulseCustom.json().range).toBe('15m');

    const pulseInvalid = await app.inject({ method: 'GET', url: '/agy-dash/api/pulse?range=2m' });
    expect(pulseInvalid.statusCode).toBe(200);
    expect(pulseInvalid.json().range).toBe('7d');

    const analytics = await app.inject({ method: 'GET', url: '/agy-dash/api/analytics?window=all&tzOffsetMin=-480' });
    expect(analytics.statusCode).toBe(200);
    expect(analytics.json().tzOffsetMin).toBe(-480);
    expect(analytics.json().cacheTtl).toBeDefined();

    const analyticsCustom = await app.inject({ method: 'GET', url: '/agy-dash/api/analytics?window=1h' });
    expect(analyticsCustom.statusCode).toBe(200);
    expect(analyticsCustom.json().window).toBe('1h');

    const analyticsDefault = await app.inject({ method: 'GET', url: '/agy-dash/api/analytics?window=invalid' });
    expect(analyticsDefault.statusCode).toBe(200);
    expect(analyticsDefault.json().window).toBe('7d');

    const attr = await app.inject({
      method: 'GET',
      url: '/agy-dash/api/analytics/attribution?pool=gemini&windowHours=5&remainingPct=60',
    });
    expect(attr.statusCode).toBe(200);

    // Non-image brain file must be rejected by /api/media
    const brainMd = join(gemini, 'antigravity-cli', 'brain', convUuid, 'note.md');
    writeFileSync(brainMd, '# not an image');
    const badMedia = await app.inject({
      method: 'GET',
      url: `/agy-dash/api/media?path=${encodeURIComponent(brainMd)}`,
    });
    expect(badMedia.statusCode).toBe(404);

    // Host-prefixed and brain-relative images must resolve cleanly through /api/media
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mkdirSync(join(gemini, 'antigravity-cli', 'brain', convUuid, '.user_uploaded'), { recursive: true });
    writeFileSync(join(gemini, 'antigravity-cli', 'brain', convUuid, '.user_uploaded', 'pic.png'), pngBytes);
    writeFileSync(join(gemini, 'antigravity-cli', 'brain', convUuid, 'artifact.png'), pngBytes);

    const hostMedia = await app.inject({
      method: 'GET',
      url: `/agy-dash/api/media?path=${encodeURIComponent(`/home/agy/.gemini/antigravity-cli/brain/${convUuid}/.user_uploaded/pic.png`)}`,
    });
    expect(hostMedia.statusCode).toBe(200);
    expect(hostMedia.headers['content-type']).toBe('image/png');
    expect(hostMedia.rawPayload.equals(pngBytes)).toBe(true);

    const relMedia = await app.inject({
      method: 'GET',
      url: `/agy-dash/api/media?path=${encodeURIComponent(`${convUuid}/.user_uploaded/pic.png`)}`,
    });
    expect(relMedia.statusCode).toBe(200);
    expect(relMedia.headers['content-type']).toBe('image/png');

    const traversalMedia = await app.inject({
      method: 'GET',
      url: `/agy-dash/api/media?path=${encodeURIComponent(`/home/agy/.gemini/antigravity-cli/brain/${convUuid}/../../antigravity-oauth-token`)}`,
    });
    expect(traversalMedia.statusCode).toBe(404);

    const artifactsRes = (
      await app.inject({ method: 'GET', url: `/agy-dash/api/conversations/${convUuid}/artifacts` })
    ).json() as { artifacts: Array<{ name: string; url: string }> };
    const artImg = artifactsRes.artifacts.find((a) => a.name === 'artifact.png')!;
    expect(artImg.url).toBe(`/agy-dash/api/media?path=${encodeURIComponent(`${convUuid}/artifact.png`)}`);
    expect(artImg.url).not.toContain(gemini);

    // Duplicate query params (?path=a&path=b) must return 404 (never 500)
    const dupMedia = await app.inject({
      method: 'GET',
      url: '/agy-dash/api/media?path=a.png&path=b.png',
    });
    expect(dupMedia.statusCode).toBe(404);

    const dupArtifact = await app.inject({
      method: 'GET',
      url: `/agy-dash/api/conversations/${convUuid}/artifacts/content?path=a.md&path=b.md`,
    });
    expect(dupArtifact.statusCode).toBe(404);

    // NaN / invalid integer query params must safely fall back
    const nanSteps = await app.inject({
      method: 'GET',
      url: `/agy-dash/api/conversations/${convUuid}/steps?offset=abc&limit=xyz&stepIndex=nope`,
    });
    expect(nanSteps.statusCode).toBe(200);
    expect(nanSteps.json().steps).toHaveLength(2);

    // Streaming full step endpoint
    writeFileSync(
      join(gemini, 'antigravity-cli', 'brain', convUuid, '.system_generated', 'logs', 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'streamed-full' }) + '\n',
    );
    const fullRes = await app.inject({
      method: 'GET',
      url: `/agy-dash/api/conversations/${convUuid}/steps?stepIndex=0&full=true`,
    });
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.json().isFull).toBe(true);
    expect(fullRes.json().steps[0].content).toBe('streamed-full');

    // CSRF protection: mutating routes require X-Agy-Action: 1
    expect((await app.inject({ method: 'POST', url: '/agy-dash/api/models/refresh' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/agy-dash/api/models/overrides', payload: { key: 'x', patch: {} } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/agy-dash/api/models/overrides/x' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/agy-dash/api/usage-snapshot/sync' })).statusCode).toBe(403);

    // Forbidden prototype-pollution keys return 400
    const badKey = await app.inject({
      method: 'PUT',
      url: '/agy-dash/api/models/overrides',
      headers: { 'x-agy-action': '1' },
      payload: { key: '__proto__', patch: { inputPer1M: 1 } },
    });
    expect(badKey.statusCode).toBe(400);

    // Opt-in agy usage CLI sync is strictly disabled by default even with X-Agy-Action header
    const syncRes = await app.inject({
      method: 'POST',
      url: '/agy-dash/api/usage-snapshot/sync',
      headers: { 'x-agy-action': '1' },
    });
    expect(syncRes.statusCode).toBe(403);

    await app.close();
  });

  it('compresses JSON >= 1KB, leaves /api/stream uncompressed, sets immutable Cache-Control on /assets/*, and caches analytics/pulse', async () => {
    const gemini = makeTmp();
    const webDist = makeTmp();
    const snapDir = makeTmp();
    const convUuid = '33333333-4444-5555-6666-777777777777';

    mkdirSync(join(gemini, 'antigravity-cli', 'brain', convUuid, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      join(gemini, 'antigravity-cli', 'brain', convUuid, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date().toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 1500,
        cache_read_tokens: 500,
        output_tokens: 100,
        content: 'hello world',
      }) + '\n',
    );

    mkdirSync(join(webDist, 'assets'), { recursive: true });
    writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>');
    writeFileSync(join(webDist, 'assets', 'index-hash123.js'), 'console.log("hi");'.repeat(120));
    writeFileSync(join(webDist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    const cfg = loadConfig({
      GEMINI_DIR: gemini,
      BASE_PATH: '',
      SNAP_TMP_DIR: snapDir,
      WEB_DIST_DIR: webDist,
    });
    const { app, state } = await buildApp(cfg, { startPoller: false });

    // Hashed asset gets immutable 1y Cache-Control and compression
    const assetRes = await app.inject({
      method: 'GET',
      url: '/assets/index-hash123.js',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(assetRes.headers['content-encoding']).toBe('gzip');

    // Non-hashed static file gets no-cache
    const favRes = await app.inject({
      method: 'GET',
      url: '/favicon.svg',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(favRes.statusCode).toBe(200);
    expect(favRes.headers['cache-control']).toBe('no-cache');

    // Large JSON endpoint gets gzip compressed
    const jsonRes = await app.inject({
      method: 'GET',
      url: '/api/analytics?window=7d&tzOffsetMin=0',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(jsonRes.statusCode).toBe(200);
    expect(jsonRes.headers['content-encoding']).toBe('gzip');

    // SSE /api/stream MUST NOT be compressed (test via real HTTP socket since reply.hijack streams forever)
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const ctrl = new AbortController();
      const sseRes = await fetch(`${address}/api/stream`, {
        headers: { 'accept-encoding': 'gzip, br' },
        signal: ctrl.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      expect(sseRes.headers.get('content-encoding')).toBeNull();
      ctrl.abort();
      await sseRes.body?.cancel().catch(() => {});
    } finally {
      await app.close();
    }

    // State caching behavior: repeated getAnalytics/getPulse return cached reference; notifyStateChange invalidates
    const a1 = state.getAnalytics('7d', 0);
    const a2 = state.getAnalytics('7d', 0);
    expect(a2).toBe(a1);

    const p1 = state.getPulse('24h');
    const p2 = state.getPulse('24h');
    expect(p2).toBe(p1);
    const p7 = state.getPulse('7d');
    expect(p7).not.toBe(p1);

    state.notifyStateChange();
    const a3 = state.getAnalytics('7d', 0);
    const p3 = state.getPulse('24h');
    expect(a3).not.toBe(a1);
    expect(p3).not.toBe(p1);
  });

  it('serves unified messages with filters, swarm enrichment, and lazy full-message expand', async () => {
    const gemini = makeTmp();
    const webDist = makeTmp();
    const snapDir = makeTmp();
    const coordId = '11111111-1111-4111-8111-111111111111';
    const workerId = '22222222-2222-4222-8222-222222222222';
    const swarmDir = join(gemini, 'antigravity-cli', 'brain', coordId, '.system_generated', 'swarm');
    const logsDir = join(gemini, 'antigravity-cli', 'brain', coordId, '.system_generated', 'logs');
    const msgDir = join(gemini, 'antigravity-cli', 'brain', coordId, '.system_generated', 'messages');
    const workerLogsDir = join(gemini, 'antigravity-cli', 'brain', workerId, '.system_generated', 'logs');
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(msgDir, { recursive: true });
    mkdirSync(workerLogsDir, { recursive: true });
    writeFileSync(join(webDist, 'index.html'), '<html><head></head><body>ok</body></html>');

    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Revamp Swarm',
        members: {
          coder: { conversation_id: workerId, role: 'Coder' },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      JSON.stringify({
        seq: 5,
        agent: 'coder',
        text: 'API routes are ready for review',
        time: '2026-12-27T08:10:00Z',
        channel: 'main',
      }) + '\n',
    );
    writeFileSync(
      join(msgDir, 'swarm-msg-5.json'),
      JSON.stringify({
        id: 'swarm-msg-5',
        sender: 'system',
        recipient: coordId,
        timestamp: '2026-12-27T08:10:00.555Z',
        content: '[swarm] new board message #5',
      }),
    );

    const fullReply = `Complete answer: ${'X'.repeat(2400)}`;
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-27T08:09:00Z',
          content: '<USER_REQUEST>Ship messages API</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-27T08:11:00Z',
          content: fullReply.slice(0, 500),
          truncated_fields: ['content'],
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-27T08:09:00Z',
          content: '<USER_REQUEST>Ship messages API</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-27T08:11:00Z',
          content: fullReply,
        }),
      ].join('\n') + '\n',
    );

    const config = loadConfig({
      GEMINI_DIR: gemini,
      WEB_DIST_DIR: webDist,
      SNAP_TMP_DIR: snapDir,
      POLL_INTERVAL_MS: '60000',
    });
    const { app } = await buildApp(config, { startPoller: false });
    try {
      // Coordinator sees enriched swarm board message #5 and truncated reply
      const allRes = await app.inject({ method: 'GET', url: `/api/conversations/${coordId}/messages?order=asc` });
      expect(allRes.statusCode).toBe(200);
      const body = allRes.json() as {
        total: number;
        counts: { all: number; conversations: number; peer: number; user_agent: number };
        peers: Array<{ peerId: string; label?: string | null }>;
        messages: Array<{ id: string; kind: string; content: string; peerId: string | null; peerName?: string | null; truncated: boolean }>;
      };
      expect(body.counts.all).toBe(3);
      expect(body.counts.conversations).toBe(3);
      expect(body.counts.user_agent).toBe(2);
      expect(body.counts.peer).toBe(1);
      const boardMsg = body.messages.find((m) => m.id === 'swarm-msg-5')!;
      expect(boardMsg.kind).toBe('swarm_board_message');
      expect(boardMsg.peerId).toBe(workerId);
      expect(boardMsg.peerName).toBe('coder');
      expect(boardMsg.content).toBe('API routes are ready for review');

      // Filter by direction=sent
      const sentRes = await app.inject({ method: 'GET', url: `/api/conversations/${coordId}/messages?direction=sent` });
      expect(sentRes.statusCode).toBe(200);
      expect((sentRes.json() as { total: number }).total).toBe(1);

      // Lazy full-message expand from transcript_full.jsonl (URL-encoded colons)
      const fullRes = await app.inject({ method: 'GET', url: `/api/conversations/${coordId}/messages/step%3A1` });
      expect(fullRes.statusCode).toBe(200);
      expect(fullRes.json()).toEqual({
        conversationId: coordId,
        id: 'step:1',
        content: fullReply,
        truncated: false,
      });

      // Unknown msgId -> 404, invalid convId -> 400
      const missingRes = await app.inject({ method: 'GET', url: `/api/conversations/${coordId}/messages/does-not-exist` });
      expect(missingRes.statusCode).toBe(404);
      const badConvRes = await app.inject({ method: 'GET', url: '/api/conversations/not-a-uuid/messages/step:1' });
      expect(badConvRes.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
