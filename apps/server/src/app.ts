import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { AnalyticsWindow, SSEEvent } from '@agy-dashboard/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config.js';
import { DashboardState } from './poller.js';

function injectBasePathIntoHtml(html: string, basePath: string): string {
  const baseHref = basePath ? `${basePath}/` : '/';
  const script = `<script>window.__AGY_BASE_PATH__=${JSON.stringify(basePath)};</script>`;
  const baseTag = `<base href="${baseHref}">`;
  if (html.includes('</head>')) {
    return html.replace('</head>', `${baseTag}${script}</head>`);
  }
  return `${baseTag}${script}${html}`;
}

export interface BuiltServer {
  app: FastifyInstance;
  state: DashboardState;
}

export async function buildApp(config: AppConfig, opts?: { startPoller?: boolean }): Promise<BuiltServer> {
  const app = Fastify({ logger: false });
  const state = new DashboardState(config);
  const bp = config.basePath;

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

  // SSE Live Stream
  app.get(p('/api/stream'), async (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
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

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });

    return reply;
  });

  // Pulse
  app.get(p('/api/pulse'), async () => state.getPulse());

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

  // On-demand Inspector endpoints
  app.get<{
    Params: { id: string };
    Querystring: { offset?: string; limit?: string; type?: string; search?: string; stepIndex?: string; full?: string };
  }>(p('/api/conversations/:id/steps'), async (req, reply) => {
    const q = req.query;
    const res = state.inspector.getSteps(req.params.id, {
      offset: q.offset !== undefined ? Number.parseInt(q.offset, 10) : undefined,
      limit: q.limit !== undefined ? Number.parseInt(q.limit, 10) : undefined,
      type: q.type,
      search: q.search,
      stepIndex: q.stepIndex !== undefined ? Number.parseInt(q.stepIndex, 10) : undefined,
      full: q.full === 'true',
    });
    if (!res) return reply.code(400).send({ error: 'Invalid conversation ID' });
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
    const tailBytes = req.query.tailBytes ? Number.parseInt(req.query.tailBytes, 10) : 65_536;
    const res = state.inspector.readTaskLog(req.params.id, req.params.name, tailBytes);
    if (!res) return reply.code(404).send({ error: 'Task log not found' });
    return res;
  });

  app.get<{ Params: { id: string } }>(p('/api/conversations/:id/messages'), async (req, reply) => {
    const messages = state.inspector.listMessages(req.params.id);
    if (!messages) return reply.code(400).send({ error: 'Invalid conversation ID' });
    return { conversationId: req.params.id, messages };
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
    const rel = req.query.path ?? '';
    const res = state.inspector.readArtifactContent(req.params.id, rel);
    if (!res) return reply.code(404).send({ error: 'Artifact not found or forbidden' });
    return { conversationId: req.params.id, path: rel, content: res.content };
  });

  // Safe Brain Media endpoint
  app.get<{ Querystring: { path?: string } }>(p('/api/media'), async (req, reply) => {
    const target = req.query.path ?? '';
    const safe = state.inspector.resolveSafeBrainFile(target);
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
      limit: q.limit ? Number.parseInt(q.limit, 10) : undefined,
      beforeSeq: q.beforeSeq ? Number.parseInt(q.beforeSeq, 10) : undefined,
    });
    if (!res) return reply.code(404).send({ error: 'Swarm not found' });
    return res;
  });

  // Subscription Usage Analytics
  app.get<{ Querystring: { window?: string } }>(p('/api/analytics'), async (req) => {
    const raw = req.query.window ?? '24h';
    const window: AnalyticsWindow =
      raw === '5h' || raw === '24h' || raw === '7d' || raw === 'all' ? raw : '24h';
    return state.getAnalytics(window);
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

  // Static SPA Serving with runtime BASE_PATH injection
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
    });

    app.get(bp || '/', async (_req, reply) => {
      return reply.type('text/html; charset=utf-8').send(injectedHtml);
    });
    if (bp) {
      app.get(`${bp}/`, async (_req, reply) => {
        return reply.type('text/html; charset=utf-8').send(injectedHtml);
      });
    }

    app.setNotFoundHandler(async (req, reply) => {
      const urlPath = req.url.split('?')[0] ?? '';
      if (urlPath.startsWith(p('/api/'))) {
        return reply.code(404).send({ error: 'API route not found' });
      }
      return reply.type('text/html; charset=utf-8').send(injectedHtml);
    });
  } else {
    app.get(bp || '/', async () => ({
      name: 'agy-dashboard',
      status: 'running',
      note: 'Web UI build not found. Run pnpm build.',
    }));
  }

  app.addHook('onClose', async () => {
    state.stop();
  });

  return { app, state };
}
