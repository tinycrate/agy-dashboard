<div align="center">

# agy-dashboard

A local, read-only monitoring dashboard for `agy-cli` sessions, subagents, prompt caches, and multi-agent swarms.

[Screenshots](#feature-tour) · [Quick Start](#quick-start) · [Configuration](#configuration)

<br />

<img src="docs/screenshots/01-session-overview-dark.webp" width="840" alt="agy-dashboard Session Overview showing multi-model Context Window Trajectory with compactions, cache survival bridges, step tooltip, expanded subagents tree, and sparklines">

*Session Overview — multi-model trajectory, compactions, cache survival bridges, and subagent sparklines.*

</div>

---

## What is `agy-dashboard`?

`agy-dashboard` reads your local `~/.gemini` directory (`antigravity-cli` SQLite summaries, transcripts, and swarm boards) and serves a lightweight web UI over Fastify + React + SSE.

- **Context & cache visibility** — Per-turn context growth across models, compaction resets, cache survival bridges, and empirical TTL rug plots.
- **Subagent & swarm inspection** — Parent → child session trees, tree-rolled-up model & cost breakdowns, inter-agent peer messages, live swarm boards, and `@mention` graphs.
- **On-demand step inspection** — Timelines, swimlane minimaps, context composition breakdowns, tool calls, and thinking traces.
- **Read-only & lightweight** — Runs locally with Node 22+ or as a read-only Docker sidecar without touching auth tokens or secrets.

---

## Feature Tour

### Timeline & Step Swimlane
Jump across long runs with the color-coded **Step Swimlane Minimap** (`Input`, `Model`, `Tools`, `Subcalls`, `Issues`, `Undone`) synced with Markdown and raw step cards.

<img src="docs/screenshots/04-timeline-swimlane-dark.webp" width="840" alt="Timeline tab with Step Swimlane Minimap and rendered Markdown step card">

### Messages (User, Agent & Peer)
Unified conversation and inter-agent feed with collapsible thinking/tool-use summaries, direction filters, and cross-agent links.

<img src="docs/screenshots/03-messages-bus-dark.webp" width="840" alt="Unified Messages feed showing User, Agent, Peer communication, and collapsed tool and thinking summaries">

### Context Composition & Browser
Inspect what fills the context window—system overhead, skills, tool outputs, thinking traces, and compaction summaries—by category, size, or sequence.

<img src="docs/screenshots/02-context-browser-dark.webp" width="840" alt="Context Composition stacked bar and Context Browser drill-down by category">

### Prompt Cache TTL & Rug Plot
Empirical cache survival across idle pauses with bucketed retention bars, a Gemini/Claude **Rug Plot**, and an eviction re-prefill log.

<img src="docs/screenshots/05-cache-ttl-rugplot-dark.webp" width="840" alt="Cache TTL tab with survival bar chart, Gemini and Claude Rug Plot, and eviction log">

### Subscription Usage Analytics
Rolling `5h` / `24h` / `7d` / `All` usage across models, effort tiers, projects, and Main vs. Subagent vs. Swarm spend, with hourly burn bars and `429` markers.

<img src="docs/screenshots/08-analytics-dark.webp" width="840" alt="Subscription Usage Analytics showing spend split, model donut, project bars, hourly burn chart with 429 markers, and quota events">

### Multi-Agent Swarms
Live swarm overview, member roster, `@mention` board, and interactive directed **Mention Graph**.

<img src="docs/screenshots/06-swarms-tour.gif" width="840" alt="Swarms tour cycling through Overview, Roster, Board, and interactive Mention Graph">

### Pulse
High-level glance at active sessions, 15m burn pace, cache savings, hot context windows, active swarms, and `429`/swarm alerts.

<img src="docs/screenshots/09-pulse-dark.webp" width="840" alt="Pulse overview showing running sessions, cache savings, 7d burn, active sessions, hot context windows, and swarms">

### System & Remote Control Health
Daemon status, live WebRTC/WebChannel log tail, configured projects, CLI settings & plugins, and active MCP server inventory.

<img src="docs/screenshots/10-system-dark.webp" width="840" alt="System and Remote Control Health showing daemon diagnostics, WebRTC events, projects, CLI settings, and MCP servers">

### More Built-In Tools
- **`⌘K` / `Ctrl K` search** — SQLite FTS5 search across session titles, workspaces, and transcripts.
- **Quota Attribution Calculator & Models/Pricing** — Estimate 5h/weekly quota share per session and customize model pricing via JSON.
- **Task Logs, Files & Artifacts** — Tail background task logs, inspect touched files, and browse Markdown artifacts and images.
- **Flexible UI** — Collapsible icon rail, standard/full-width toggle, resizable sidebars, and dark/light themes.

---

## Quick Start

### Option 1: Run Locally (Fastest)

Requires **Node.js `>=22`** (for built-in `node:sqlite`) and **pnpm**:

```bash
git clone https://github.com/tinycrate/agy-dashboard.git
cd agy-dashboard
pnpm install && pnpm build
HOST=127.0.0.1 pnpm start
```

Open `http://127.0.0.1:3080`. It reads `~/.gemini` automatically in read-only mode—no configuration file needed.

### Option 2: Ask Your Agent

If you already have `agy` running, paste this prompt and let your agent set it up for you:

```text
Clone https://github.com/tinycrate/agy-dashboard, install dependencies with pnpm, build it with Node 22+, and start it locally on 127.0.0.1:3080 pointing at my ~/.gemini directory.
```

### Option 3: Docker Compose (24/7 Sidecar)

For always-on or headless remote-control setups:

```bash
cp .env.example .env
# Set GEMINI_DIR (absolute path or ${HOME}/.gemini), HOST_PORT, PUID/PGID, and optional BASE_PATH
docker compose up -d --build
curl -sf http://127.0.0.1:3080/healthz
```

- **Sidecar in an existing `agy-cli` compose stack:** [`docs/sidecar-snippet.yml`](docs/sidecar-snippet.yml)
- **Reverse proxy with HTTPS, Basic Auth, subpath (`BASE_PATH=/agy`), and SSE:** [`docs/nginx.conf.example`](docs/nginx.conf.example)

---

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `GEMINI_DIR` | `~/.gemini` | Path to `.gemini` directory (mounted `:ro` at `/data/gemini` in Docker) |
| `PORT` | `3080` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP bind address (`127.0.0.1` recommended for direct local runs; Compose publishes to `127.0.0.1`) |
| `BASE_PATH` | `""` | Optional subpath prefix (e.g. `/agy` when behind a reverse proxy) |
| `COMPACTION_SOFT_LIMIT` | `500000` | Visual soft compaction marker on context gauges & trajectory charts |
| `POLL_ACTIVE_MS` | `1500` | Poll interval while a browser SSE client is connected |
| `POLL_IDLE_MS` | `15000` | Poll interval when no browser is connected |
| `SNAP_TMP_DIR` | `/tmp/agy-dash-wal` | Writable temp directory for read-only SQLite WAL snapshots |

<details>
<summary><strong>Advanced environment variables &amp; development commands</strong></summary>

#### Optional Environment Overrides
- `MODEL_CATALOG_OVERRIDE_PATH` — Path to a custom JSON file overriding model limits, labels, or pricing.
- `USAGE_SNAPSHOT_PATH` — Path to a pre-captured quota/usage snapshot JSON file.
- `ENABLE_AGY_USAGE_CLI` (`false`) — Opt-in flag to allow live sync via the `agy usage` CLI (disabled by default).
- `WEB_DIST_DIR` — Override path for built SPA static assets when running outside Docker.

#### Development & Tests
```bash
pnpm typecheck
pnpm test
pnpm dev
```

</details>

---

## License

MIT — see [LICENSE](LICENSE).
