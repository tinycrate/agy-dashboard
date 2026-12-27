# agy-dashboard

A lightweight, 24/7-safe, **strictly read-only** monitoring dashboard sidecar for headless `agy-cli` remote-control instances. Built with Node 22 LTS (Fastify + native `node:sqlite`), React 19, Vite, Tailwind CSS v4, and Server-Sent Events (SSE).

## What It Adds Beyond Antigravity Web/Mobile
- **Pulse**: 5-second health check — running chats, daemon uptime, WebRTC vs Boq WebChannel status, active swarms, 5h/24h quota burn, and attention alerts (`429`, crashes, stuck workers).
- **Sessions & Subagents**: Parent → subagent & side-question trees with **exact resolved model & effort tier**, live context window gauges (`Cached` + `Fresh Input` vs `1M`/`512K` cap + soft `~500K` compaction marker), `CHECKPOINT` growth curves, and tree-rolled-up tokens.
- **On-Demand Inspector** *(zero idle RAM overhead)*: Lazy-loaded step timeline (thinking traces, tool args, exit codes, untruncated step fetch), background `task-*.log` tail viewer, inter-agent message bus & `undelivered/` queue, touched files list, and safe Markdown/image brain artifact browser.
- **Native Swarm Board**: Coordinator `plan.json` workstreams & goal, Roster (derived `working`/`waiting`/`killed`/`stuck`/`error`/`quota` state, exact model, unread count, context %), live `@mention` Board Feed & Channels, directed SVG Mention Graph, and worker Screenshot Timeline.
- **Subscription Usage Analytics**: Rolling `5h` / `24h` / `7d` / `All` windows — Model & Effort donut, Project breakdown, Main vs Subagent vs Swarm split, stacked Burn Timeline with `429` vertical markers, and Top 10 Quota-Heavy Session Trees leaderboard.
- **System & Health**: Daemon diagnostics (no secrets exposed), WebRTC/WebChannel log tail, crashes viewer, projects, settings, MCP servers, and `/healthz` for Docker healthchecks.

## Read-Only Safety & 24/7 Guarantees
- Mounts `~/.gemini` strictly **read-only (`:ro`)** with container `read_only: true` and a small `64M` `/tmp` tmpfs.
- Never opens `agy`'s live SQLite DBs in-place — copies `conversation_summaries.db` (+ `-wal`/`-shm`) to `/tmp/agy-dash-wal` on `mtime` change and reads the snapshot via Node 22's built-in `node:sqlite`.
- Uses `O(delta)` inode/anchor-verified incremental file tailing (matching native `swarm_board`).
- Hard-excludes `antigravity-oauth-token`, `plugin-secrets.json`, and `daemon/cli-server.json`'s `csrfToken`.
- Adaptive polling backs off to `15s` when no browser is connected, and SSE pauses automatically when a tab is hidden.

## Quick Start (Docker Compose)

```bash
cp .env.example .env
# Adjust GEMINI_DIR, HOST_PORT, BASE_PATH, PUID/PGID as needed
docker compose up -d --build
```

- Health check: `curl http://127.0.0.1:3080/healthz`
- Existing `agy-cli` compose sidecar: see [`docs/sidecar-snippet.yml`](docs/sidecar-snippet.yml)
- HTTPS nginx + Basic Auth + SSE config (subdomain or `/agy-dash/` subpath): see [`docs/nginx.conf.example`](docs/nginx.conf.example)

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `GEMINI_DIR` | `/home/agy/.gemini` | Path to `.gemini` directory |
| `PORT` | `3080` | Internal HTTP port |
| `HOST` | `0.0.0.0` | Bind interface |
| `BASE_PATH` | `""` | Optional subpath prefix (e.g. `/agy-dash`) injected at runtime |
| `COMPACTION_SOFT_LIMIT` | `500000` | Soft compaction threshold line on gauges & charts |
| `POLL_ACTIVE_MS` | `1500` | Poll interval when ≥1 SSE client is connected |
| `POLL_IDLE_MS` | `15000` | Poll interval when 0 SSE clients are connected |
| `SNAP_TMP_DIR` | `/tmp/agy-dash-wal` | Temp directory for WAL snapshot copies |

## Local Development

Requires Node.js ≥ 22 and `pnpm`:

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
GEMINI_DIR=~/.gemini pnpm start
```

UI styling tokens, layout recipes, and loading/error contracts live in [`docs/DESIGN_SYSTEM.md`](docs/DESIGN_SYSTEM.md).
