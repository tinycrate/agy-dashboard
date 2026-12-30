import { execFile } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { constants as zlibConstants } from 'node:zlib';
import fastifyCompress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import {
  type AnalyticsWindow,
  type ModelOverridePatch,
  parseTimeRange,
  type QuotaPool,
  type SSEEvent,
  type UsageSnapshotResponse,
} from '@agy-dashboard/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config.js';
import { CONV_UUID_RE } from './config.js';
import { DashboardState } from './poller.js';

const execFileAsync = promisify(execFile);
const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|map|png|jpe?g|webp|gif|svg|ico|woff2?|json)$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseOptionalInt(raw?: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

function hasValidActionHeader(headers: Record<string, string | string[] | undefined>): boolean {
  return headers['x-agy-action'] === '1';
}

/**
 * Bug #18 fix: Do NOT emit <base href="..."> (which breaks nested SVG fragment url(#...)
 * and resolves relative ./assets/ tags emitted before </head> against /sessions/!).
 * Rewrite ./assets/ references directly to ${basePath}/assets/ and inject __AGY_BASE_PATH__
 * right at the top of <head>.
 */
export function injectBasePathIntoHtml(html: string, basePath: string): string {
  const prefix = basePath || '';
  const assetPrefix = prefix ? `${prefix}/assets/` : '/assets/';
  let out = html
    .replace(/(src|href)=(["'])\.\/assets\//gi, `$1=$2${assetPrefix}`)
    .replace(/(src|href)=(["'])\/assets\//gi, `$1=$2${assetPrefix}`);
  const safeBasePathJson = JSON.stringify(basePath).replace(/</g, '\\u003c');
  const script = `<script>window.__AGY_BASE_PATH__=${safeBasePathJson};</script>`;
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head[^>]*>/i, (m) => `${m}${script}`);
  } else if (out.includes('</head>')) {
    out = out.replace('</head>', `${script}</head>`);
  } else {
    out = `${script}${out}`;
  }
  return out;
}

export interface BuiltServer {
  app: FastifyInstance;
  state: DashboardState;
}

export async function buildApp(config: AppConfig, opts?: { startPoller?: boolean }): Promise<BuiltServer> {
  const app = Fastify({ logger: false });
  const state = new DashboardState(config);
  const bp = config.basePath;
  const sseTeardowns = new Set<() => void>();

  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
  });

  await app.register(fastifyCompress, {
    threshold: 1024,
    brotliOptions: {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
      },
    },
  });

  // Initial synchronous scan so first HTTP request has live data
  state.refresh();
  if (opts?.startPoller) {
    state.startPolling();
  }

  // Always expose root /healthz for Docker HEALTHCHECK
  const healthzHandler = async (_req: unknown, reply: { code: (n: number) => { send: (v: unknown) => unknown } }) => {
    const h = state.getHealthz();
    return reply.code(h.ok ? 200 : 503).send(h);
  };
  app.get('/healthz', healthzHandler);
  if (bp) {
    app.get(`${bp}/healthz`, healthzHandler);
  }

  const p = (sub: string) => `${bp}${sub}`;

  // SSE Live Stream (never compressed or buffered)
  app.get(p('/api/stream'), { config: { compress: false } }, async (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });

    const sendEvent = (ev: SSEEvent) => {
      if (reply.raw.writableEnded) return;
      reply.raw.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    };

    sendEvent({ type: 'connected', stateVersion: state.stateVersion, timestamp: new Date().toISOString() });

    const unsubscribe = state.subscribe((ver) => {
      sendEvent({ type: 'pulse_update', stateVersion: ver, timestamp: new Date().toISOString() });
    });

    const heartbeat = setInterval(() => {
      if (reply.raw.writableEnded) return;
      reply.raw.write(`: keepalive ${Date.now()}\n\n`);
    }, 20_000);
    heartbeat.unref?.();

    let tornDown = false;
    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      sseTeardowns.delete(teardown);
      clearInterval(heartbeat);
      unsubscribe();
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    };
    sseTeardowns.add(teardown);

    req.raw.on('close', teardown);
  });

  // Pulse (FR #1: page-wide flexible range filter)
  app.get<{ Querystring: { range?: string } }>(p('/api/pulse'), async (req) => {
    const parsed = parseTimeRange(req.query.range);
    return state.getPulse(parsed ? parsed.range : '7d');
  });

  // Conversations
  app.get<{
    Querystring: { project?: string; status?: string; hasSwarm?: string; includeSubagents?: string };
  }>(p('/api/conversations'), async (req) => {
    const q = req.query;
    const conversations = state.getConversations({
      project: q.project,
      status: q.status,
      hasSwarm: q.hasSwarm === 'true',
      includeSubagents: q.includeSubagents !== 'false',
    });
    return { conversations, total: conversations.length };
  });

  app.get<{ Params: { id: string } }>(p('/api/conversations/:id'), async (req, reply) => {
    const detail = state.getConversationDetail(req.params.id);
    if (!detail) return reply.code(404).send({ error: 'Conversation not found' });
    return detail;
  });

  // On-demand Inspector endpoints (Bug #13 & FR #10)
  app.get<{
    Params: { id: string };
    Querystring: {
      offset?: string;
      limit?: string;
      type?: string;
      search?: string;
      errorsOnly?: string;
      includeNonZeroExits?: string;
      order?: string;
      includeMinimap?: string;
      includeUndone?: string;
      undoneOnly?: string;
      stepIndex?: string;
      seq?: string;
      full?: string;
    };
  }>(p('/api/conversations/:id/steps'), async (req, reply) => {
    const q = req.query;
    const stepIndex = parseOptionalInt(q.stepIndex);
    const seq = parseOptionalInt(q.seq);
    const includeUndone = q.includeUndone === 'true' || q.includeUndone === '1';
    const undoneOnly = q.undoneOnly === 'true' || q.undoneOnly === '1';
    const includeNonZeroExits =
      q.includeNonZeroExits === undefined
        ? true
        : q.includeNonZeroExits === 'true' || q.includeNonZeroExits === '1';
    if (q.full === 'true' && (stepIndex !== undefined || seq !== undefined)) {
      const fullRes = await state.inspector.getFullStep(req.params.id, stepIndex ?? -1, seq);
      if (!fullRes) return reply.code(400).send({ error: 'Invalid conversation ID' });
      return fullRes;
    }
    const res = state.inspector.getSteps(req.params.id, {
      offset: parseOptionalInt(q.offset),
      limit: parseOptionalInt(q.limit),
      type: q.type,
      search: q.search,
      errorsOnly: q.errorsOnly === 'true' || q.errorsOnly === '1',
      includeNonZeroExits,
      order: q.order === 'desc' ? 'desc' : 'asc',
      includeMinimap: q.includeMinimap === 'true' || q.includeMinimap === '1',
      includeUndone,
      undoneOnly,
      stepIndex,
      seq,
      full: false,
    });
    if (!res) return reply.code(400).send({ error: 'Invalid conversation ID' });
    return res;
  });

  app.get<{
    Params: { id: string };
    Querystring: { includeUndone?: string };
  }>(p('/api/conversations/:id/steps/minimap'), async (req, reply) => {
    const includeUndone = req.query.includeUndone === 'true' || req.query.includeUndone === '1';
    const res = state.inspector.getMinimap(req.params.id, { includeUndone });
    if (!res) return reply.code(400).send({ error: 'Invalid conversation ID' });
    return { conversationId: req.params.id, minimap: res.minimap, undoneCount: res.undoneCount };
  });

  app.get<{
    Params: { id: string };
    Querystring: { includeItems?: string };
  }>(p('/api/conversations/:id/context-composition'), async (req, reply) => {
    const includeItems = req.query.includeItems === 'true' || req.query.includeItems === '1';
    if (!includeItems) {
      const res = await state.inspector.getContextComposition(req.params.id);
      if (!res) return reply.code(400).send({ error: 'Invalid conversation ID' });
      return res;
    }
    const detail = state.getConversationDetail(req.params.id);
    const workspacePaths = detail?.workspaceUris ?? [];
    const mcpRes = state.healthReader.readMcpServers(
      detail
        ? [{ id: detail.projectId, name: detail.projectName, folderUris: detail.workspaceUris, conversationCount: 1 }]
        : [],
    );
    const activeMcpServers = mcpRes.servers
      .filter((s) => s.status === 'active')
      .map((s) => ({ name: s.name, scope: s.scope, toolCount: s.toolCount, tools: s.tools }));
    const res = await state.inspector.getContextComposition(req.params.id, {
      includeItems: true,
      geminiDir: config.geminiDir,
      workspacePaths,
      activeMcpServers,
    });
    if (!res) return reply.code(400).send({ error: 'Invalid conversation ID' });
    return res;
  });

  app.get<{
    Params: { id: string };
    Querystring: { direction?: string; peerId?: string; timestamp?: string; snippet?: string };
  }>(p('/api/conversations/:id/resolve-message-step'), async (req, reply) => {
    const { direction, peerId, timestamp, snippet } = req.query;
    if ((direction !== 'received' && direction !== 'sent') || !peerId) {
      return reply.code(400).send({ error: 'Invalid direction or peerId' });
    }
    const res = state.inspector.resolveMessageStep(req.params.id, {
      direction,
      peerId,
      timestamp,
      snippet,
    });
    if (!res) return reply.code(400).send({ error: 'Invalid conversation or peer ID' });
    return res;
  });

  app.get<{ Params: { id: string } }>(p('/api/conversations/:id/tasks'), async (req, reply) => {
    const tasks = state.inspector.listTasks(req.params.id);
    if (!tasks) return reply.code(400).send({ error: 'Invalid conversation ID' });
    return { conversationId: req.params.id, tasks };
  });

  app.get<{
    Params: { id: string; name: string };
    Querystring: { tailBytes?: string };
  }>(p('/api/conversations/:id/tasks/:name'), async (req, reply) => {
    const tailBytes = parseOptionalInt(req.query.tailBytes) ?? 65_536;
    const res = state.inspector.readTaskLog(req.params.id, req.params.name, tailBytes);
    if (!res) return reply.code(404).send({ error: 'Task log not found' });
    return res;
  });

  app.get<{
    Params: { id: string };
    Querystring: {
      channel?: string;
      direction?: string;
      peerId?: string;
      unreadOnly?: string;
      includeUndone?: string;
      includeWork?: string;
      search?: string;
      order?: string;
      offset?: string;
      limit?: string;
      focusStep?: string;
      focusBoardSeq?: string;
    };
  }>(p('/api/conversations/:id/messages'), async (req, reply) => {
    const q = req.query;
    const swarmCtx = state.getSwarmContextForConversation(req.params.id);
    const direction = q.direction === 'sent' || q.direction === 'received' ? q.direction : 'all';
    const order = q.order === 'asc' ? 'asc' : 'desc';
    const res = state.inspector.listUnifiedMessages(
      req.params.id,
      {
        channel: q.channel,
        direction,
        peerId: q.peerId,
        unreadOnly: q.unreadOnly === 'true' || q.unreadOnly === '1',
        includeUndone: q.includeUndone === 'true' || q.includeUndone === '1',
        includeWork: q.includeWork === 'true' || q.includeWork === '1',
        search: q.search,
        order,
        offset: parseOptionalInt(q.offset),
        limit: parseOptionalInt(q.limit),
        focusStep: parseOptionalInt(q.focusStep),
        focusBoardSeq: parseOptionalInt(q.focusBoardSeq),
      },
      swarmCtx,
    );
    if (!res) return reply.code(400).send({ error: 'Invalid conversation ID' });
    return res;
  });

  app.get<{ Params: { id: string; msgId: string } }>(p('/api/conversations/:id/messages/:msgId'), async (req, reply) => {
    if (!CONV_UUID_RE.test(req.params.id) || req.params.id.includes('..')) {
      return reply.code(400).send({ error: 'Invalid conversation ID' });
    }
    const swarmCtx = state.getSwarmContextForConversation(req.params.id);
    const res = await state.inspector.getFullMessage(req.params.id, req.params.msgId, swarmCtx);
    if (!res) return reply.code(404).send({ error: 'Message not found' });
    return res;
  });

  app.get<{ Params: { id: string } }>(p('/api/conversations/:id/artifacts'), async (req, reply) => {
    const artifacts = state.inspector.listArtifacts(req.params.id, bp);
    if (!artifacts) return reply.code(400).send({ error: 'Invalid conversation ID' });
    return { conversationId: req.params.id, artifacts };
  });

  app.get<{
    Params: { id: string };
    Querystring: { path?: string };
  }>(p('/api/conversations/:id/artifacts/content'), async (req, reply) => {
    const rel = typeof req.query.path === 'string' ? req.query.path : '';
    const res = state.inspector.readArtifactContent(req.params.id, rel);
    if (!res) return reply.code(404).send({ error: 'Artifact not found or forbidden' });
    return { conversationId: req.params.id, path: rel, content: res.content };
  });

  // Safe Brain Media endpoint (images only)
  app.get<{ Querystring: { path?: string } }>(p('/api/media'), async (req, reply) => {
    const target = typeof req.query.path === 'string' ? req.query.path : '';
    const safe = state.inspector.resolveSafeBrainImage(target);
    if (!safe) return reply.code(404).send({ error: 'Media not found or forbidden' });
    reply.header('Content-Type', safe.contentType);
    reply.header('Cache-Control', 'private, max-age=300');
    return reply.send(createReadStream(safe.realPath));
  });

  // Swarms
  app.get(p('/api/swarms'), async () => {
    const swarms = state.getSwarms();
    return { swarms, total: swarms.length };
  });

  app.get<{ Params: { id: string } }>(p('/api/swarms/:id'), async (req, reply) => {
    const detail = state.getSwarmDetail(req.params.id);
    if (!detail) return reply.code(404).send({ error: 'Swarm not found' });
    return detail;
  });

  app.get<{
    Params: { id: string };
    Querystring: { channel?: string; agent?: string; q?: string; limit?: string; beforeSeq?: string };
  }>(p('/api/swarms/:id/board'), async (req, reply) => {
    const q = req.query;
    const res = state.getSwarmBoard(req.params.id, {
      channel: q.channel,
      agent: q.agent,
      q: q.q,
      limit: parseOptionalInt(q.limit),
      beforeSeq: parseOptionalInt(q.beforeSeq),
    });
    if (!res) return reply.code(404).send({ error: 'Swarm not found' });
    return res;
  });

  // Subscription Usage Analytics (Bug #10: local timezone offset)
  app.get<{ Querystring: { window?: string; tzOffsetMin?: string } }>(p('/api/analytics'), async (req) => {
    const parsed = parseTimeRange(req.query.window);
    const window: AnalyticsWindow = parsed ? parsed.range : '7d';
    const tzOffsetMin = req.query.tzOffsetMin !== undefined ? Number.parseInt(req.query.tzOffsetMin, 10) : 0;
    return state.getAnalytics(window, Number.isFinite(tzOffsetMin) ? tzOffsetMin : 0);
  });

  // FR #11: Quota Attribution Calculator
  app.get<{
    Querystring: { pool?: string; windowHours?: string; resetAt?: string; remainingPct?: string };
  }>(p('/api/analytics/attribution'), async (req) => {
    const pool: QuotaPool = req.query.pool === '3p' ? '3p' : 'gemini';
    const windowHours = Number.parseFloat(req.query.windowHours ?? '5');
    const resetParsed = req.query.resetAt ? Date.parse(req.query.resetAt) : NaN;
    const nowMs = Date.now();
    const resetAtMs = Number.isFinite(resetParsed) ? resetParsed : nowMs + Math.max(1, windowHours || 5) * 3600_000;
    const remainingPct = Number.parseFloat(req.query.remainingPct ?? '50');
    return state.getQuotaAttribution({
      pool,
      windowHours: Number.isFinite(windowHours) && windowHours > 0 ? windowHours : 5,
      resetAtMs,
      remainingPct: Number.isFinite(remainingPct) ? remainingPct : 50,
    });
  });

  // FR #11: Unified Models Catalog & Pricing
  app.get(p('/api/models'), async () => state.getModelsCatalog());

  app.post(p('/api/models/refresh'), async (req, reply) => {
    if (!hasValidActionHeader(req.headers)) {
      return reply.code(403).send({ error: 'Missing required X-Agy-Action header' });
    }
    const res = await state.modelCatalog.refreshFromRemote();
    state.notifyStateChange();
    return { ...res, catalog: state.getModelsCatalog() };
  });

  app.put<{ Body: { key?: string; patch?: ModelOverridePatch } }>(p('/api/models/overrides'), async (req, reply) => {
    if (!hasValidActionHeader(req.headers)) {
      return reply.code(403).send({ error: 'Missing required X-Agy-Action header' });
    }
    const body = req.body ?? {};
    if (!body.key || typeof body.key !== 'string' || !body.patch || typeof body.patch !== 'object') {
      return reply.code(400).send({ error: 'key and patch are required' });
    }
    const trimmedKey = body.key.trim();
    if (!trimmedKey || FORBIDDEN_KEYS.has(trimmedKey.toLowerCase())) {
      return reply.code(400).send({ error: 'Invalid model key' });
    }
    const res = state.modelCatalog.saveOverride(trimmedKey, body.patch);
    state.notifyStateChange();
    return { ...res, catalog: state.getModelsCatalog() };
  });

  app.delete<{ Params: { key: string } }>(p('/api/models/overrides/:key'), async (req, reply) => {
    if (!hasValidActionHeader(req.headers)) {
      return reply.code(403).send({ error: 'Missing required X-Agy-Action header' });
    }
    const res = state.modelCatalog.deleteOverride(req.params.key);
    state.notifyStateChange();
    return { ...res, catalog: state.getModelsCatalog() };
  });

  // FR #11: Optional usage snapshot & strictly opt-in agy usage CLI sync
  app.get(p('/api/usage-snapshot'), async (): Promise<UsageSnapshotResponse> => {
    const snapPath = config.usageSnapshotPath;
    if (snapPath && existsSync(snapPath)) {
      try {
        const st = statSync(snapPath);
        const raw = JSON.parse(readFileSync(snapPath, 'utf-8')) as unknown;
        return {
          cliSyncEnabled: config.enableAgyUsageCli,
          snapshotPathConfigured: true,
          raw,
          fetchedAt: st.mtime.toISOString(),
        };
      } catch {
        return {
          cliSyncEnabled: config.enableAgyUsageCli,
          snapshotPathConfigured: true,
          raw: null,
          fetchedAt: null,
        };
      }
    }
    return {
      cliSyncEnabled: config.enableAgyUsageCli,
      snapshotPathConfigured: Boolean(snapPath),
      raw: null,
      fetchedAt: null,
    };
  });

  app.post(p('/api/usage-snapshot/sync'), async (req, reply) => {
    if (!hasValidActionHeader(req.headers)) {
      return reply.code(403).send({ error: 'Missing required X-Agy-Action header' });
    }
    if (!config.enableAgyUsageCli) {
      return reply.code(403).send({
        error: 'Opt-in CLI sync is disabled. Set ENABLE_AGY_USAGE_CLI=true in host mode to enable.',
      });
    }
    try {
      const { stdout } = await execFileAsync('agy', ['usage', '--json'], { timeout: 15_000 });
      return { raw: JSON.parse(stdout) as unknown, fetchedAt: new Date().toISOString() };
    } catch (err) {
      return reply.code(502).send({ error: `Failed to execute agy usage --json: ${(err as Error).message}` });
    }
  });

  // Cross-chat Search
  app.get<{ Querystring: { q?: string } }>(p('/api/search'), async (req) => {
    return state.search(req.query.q ?? '');
  });

  // System Health & Crashes
  app.get(p('/api/health'), async () => state.getSystemHealth());

  app.get<{ Params: { name: string } }>(p('/api/health/crashes/:name'), async (req, reply) => {
    const content = state.healthReader.readCrashLog(req.params.name);
    if (content === null) return reply.code(404).send({ error: 'Crash log not found' });
    return { name: req.params.name, content };
  });

  // Static SPA Serving with runtime BASE_PATH asset rewriting (Bug #18 fix)
  const webDist = config.webDistDir;
  const indexHtmlPath = join(webDist, 'index.html');
  if (existsSync(indexHtmlPath)) {
    const rawHtml = readFileSync(indexHtmlPath, 'utf-8');
    const injectedHtml = injectBasePathIntoHtml(rawHtml, bp);

    await app.register(fastifyStatic, {
      root: webDist,
      prefix: bp ? `${bp}/` : '/',
      index: false,
      wildcard: false,
      cacheControl: false,
      globIgnore: ['index.html'],
      setHeaders: (res, filePath) => {
        if (filePath.includes('/assets/') || filePath.includes('\\assets\\')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    });

    const sendIndex = (_req: unknown, reply: { header: (k: string, v: string) => unknown; type: (t: string) => { send: (v: string) => unknown } }) => {
      reply.header('Cache-Control', 'no-cache');
      return reply.type('text/html; charset=utf-8').send(injectedHtml);
    };

    app.get(bp || '/', sendIndex);
    if (bp) {
      app.get(`${bp}/`, sendIndex);
    }
    app.get(`${bp}/index.html`, sendIndex);

    app.setNotFoundHandler(async (req, reply) => {
      const urlPath = req.url.split('?')[0] ?? '';
      if (urlPath.startsWith(p('/api/'))) {
        return reply.code(404).send({ error: 'API route not found' });
      }
      // Bug #18: Never serve index.html for unmatched static asset requests!
      if (urlPath.includes('/assets/') || STATIC_ASSET_EXT_RE.test(urlPath)) {
        return reply.code(404).send({ error: 'Static asset not found' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return reply.code(404).send({ error: 'Not found' });
      }
      if (bp && urlPath !== bp && !urlPath.startsWith(`${bp}/`)) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return sendIndex(req, reply);
    });
  } else {
    app.get(bp || '/', async () => ({
      name: 'agy-dashboard',
      status: 'running',
      note: 'Web UI build not found. Run pnpm build.',
    }));
  }

  app.addHook('onClose', async () => {
    for (const teardown of [...sseTeardowns]) {
      teardown();
    }
    state.stop();
  });

  return { app, state };
}
