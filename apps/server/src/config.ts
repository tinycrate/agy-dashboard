import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BLOCKED_SENSITIVE_NAMES = new Set([
  'antigravity-oauth-token',
  'plugin-secrets.json',
  'cli-server.json',
  'cli-server.lock',
]);

export const CONV_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AppConfig {
  geminiDir: string;
  appDataDir: string;
  configDir: string;
  port: number;
  host: string;
  basePath: string;
  compactionSoftLimit: number;
  pollActiveMs: number;
  pollIdleMs: number;
  snapTmpDir: string;
  webDistDir: string;
  modelCatalogOverridePath: string | null;
  usageSnapshotPath: string | null;
  enableAgyUsageCli: boolean;
}

export function normalizeBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '/') return '';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
}

function parseIntEnv(raw: string | undefined, fallback: number, min = 1): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function resolveDefaultWebDist(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../web/dist'),
    resolve(here, '../../../apps/web/dist'),
    resolve(process.cwd(), 'apps/web/dist'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const geminiDir = resolve(env.GEMINI_DIR || join(homedir(), '.gemini'));
  const overrideRaw = (env.MODEL_CATALOG_OVERRIDE_PATH ?? '').trim();
  const usageSnapRaw = (env.USAGE_SNAPSHOT_PATH ?? '').trim();
  return {
    geminiDir,
    appDataDir: join(geminiDir, 'antigravity-cli'),
    configDir: join(geminiDir, 'config'),
    port: parseIntEnv(env.PORT, 3080, 1),
    host: env.HOST || '0.0.0.0',
    basePath: normalizeBasePath(env.BASE_PATH),
    compactionSoftLimit: parseIntEnv(env.COMPACTION_SOFT_LIMIT, 500_000, 10_000),
    pollActiveMs: parseIntEnv(env.POLL_ACTIVE_MS, 1500, 250),
    pollIdleMs: parseIntEnv(env.POLL_IDLE_MS, 15_000, 1000),
    snapTmpDir: resolve(env.SNAP_TMP_DIR || '/tmp/agy-dash-wal'),
    webDistDir: env.WEB_DIST_DIR ? resolve(env.WEB_DIST_DIR) : resolveDefaultWebDist(),
    modelCatalogOverridePath: overrideRaw ? resolve(overrideRaw) : null,
    usageSnapshotPath: usageSnapRaw ? resolve(usageSnapRaw) : null,
    enableAgyUsageCli: env.ENABLE_AGY_USAGE_CLI === 'true',
  };
}
