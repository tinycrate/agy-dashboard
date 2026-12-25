import seedCatalog from './model-catalog.json' with { type: 'json' };

export type QuotaPool = 'gemini' | '3p';
export type ModelPricingSource = 'published' | 'synced' | 'heuristic' | 'override';

export interface ModelCatalogEntry {
  idPattern: string;
  displayName: string;
  family: string;
  familyKey: string;
  color: string;
  quotaPool: QuotaPool;
  contextLimit: number;
  inputPer1M: number;
  cacheReadPer1M: number;
  outputPer1M: number;
  source: ModelPricingSource;
  updatedAt: string;
}

export interface ModelOverridePatch {
  displayName?: string;
  color?: string;
  quotaPool?: QuotaPool;
  contextLimit?: number;
  inputPer1M?: number;
  cacheReadPer1M?: number;
  outputPer1M?: number;
  updatedAt?: string;
}

export interface ModelInfo {
  id: string;
  displayName: string;
  family: string;
  familyKey: string;
  effort: string | null;
  contextLimit: number;
  softCompactionLimit: number;
  color: string;
  quotaPool: QuotaPool;
  inputPer1M: number;
  cacheReadPer1M: number;
  outputPer1M: number;
  source: ModelPricingSource;
  updatedAt: string;
}

const EFFORT_PATTERNS: Array<[RegExp, string]> = [
  [/-tiered-high$/, 'Tiered High'],
  [/-xhigh$/, 'XHigh'],
  [/-extra$/, 'Extra'],
  [/-high$/, 'High'],
  [/-medium$/, 'Medium'],
  [/-low$/, 'Low'],
  [/-lite$/, 'Lite'],
];

const FALLBACK_COLORS = [
  '#38bdf8',
  '#34d399',
  '#f59e0b',
  '#c084fc',
  '#f472b6',
  '#22d3ee',
  '#fb923c',
  '#a3e635',
];

const SEED_ENTRIES: ModelCatalogEntry[] = (seedCatalog as { entries: ModelCatalogEntry[] }).entries.map((e) => ({
  ...e,
}));

interface CompiledCatalogEntry {
  entry: ModelCatalogEntry;
  regex: RegExp;
}

function compileEntries(entries: ModelCatalogEntry[]): CompiledCatalogEntry[] {
  const out: CompiledCatalogEntry[] = [];
  for (const entry of entries) {
    try {
      out.push({ entry, regex: new RegExp(entry.idPattern, 'i') });
    } catch {
      // Skip invalid pattern
    }
  }
  return out;
}

let activeEntries: ModelCatalogEntry[] = [...SEED_ENTRIES];
let compiledActive: CompiledCatalogEntry[] = compileEntries(activeEntries);
let activeOverrides: Record<string, ModelOverridePatch> = {};
let catalogVersion = 1;

export function getSeedModelCatalog(): ModelCatalogEntry[] {
  return SEED_ENTRIES.map((e) => ({ ...e }));
}

export function getActiveModelCatalog(): ModelCatalogEntry[] {
  return activeEntries.map((e) => ({ ...e }));
}

export function getModelOverrides(): Record<string, ModelOverridePatch> {
  const out: Record<string, ModelOverridePatch> = {};
  for (const [k, v] of Object.entries(activeOverrides)) {
    out[k] = { ...v };
  }
  return out;
}

export function getModelCatalogVersion(): number {
  return catalogVersion;
}

export function setActiveModelCatalog(entries: ModelCatalogEntry[]): void {
  activeEntries = entries.map((e) => ({ ...e }));
  compiledActive = compileEntries(activeEntries);
  catalogVersion += 1;
}

const FORBIDDEN_OVERRIDE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function setModelOverrides(overrides: Record<string, ModelOverridePatch>): void {
  activeOverrides = {};
  for (const [k, v] of Object.entries(overrides)) {
    const norm = k.trim().toLowerCase();
    if (!norm || FORBIDDEN_OVERRIDE_KEYS.has(norm)) continue;
    if (v && typeof v === 'object') {
      activeOverrides[norm] = { ...v };
    }
  }
  catalogVersion += 1;
}

function titleCaseSlug(raw: string): string {
  return raw
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function hashColor(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) {
    h = (h * 31 + key.charCodeAt(i)) | 0;
  }
  return FALLBACK_COLORS[Math.abs(h) % FALLBACK_COLORS.length]!;
}

function inferHeuristicSpec(cleanId: string): {
  quotaPool: QuotaPool;
  contextLimit: number;
  inputPer1M: number;
  cacheReadPer1M: number;
  outputPer1M: number;
} {
  const lower = cleanId.toLowerCase();
  if (/carbon/.test(lower)) {
    return { quotaPool: 'gemini', contextLimit: 1_000_000, inputPer1M: 4.0, cacheReadPer1M: 0.2, outputPer1M: 20.0 };
  }
  if (/neon/.test(lower)) {
    return { quotaPool: 'gemini', contextLimit: 512_000, inputPer1M: 3.0, cacheReadPer1M: 0.15, outputPer1M: 15.0 };
  }
  if (/flash|worker|helium|hydrogen|lite/.test(lower)) {
    return { quotaPool: 'gemini', contextLimit: 512_000, inputPer1M: 1.5, cacheReadPer1M: 0.075, outputPer1M: 7.5 };
  }
  if (/opus/.test(lower)) {
    return { quotaPool: '3p', contextLimit: 512_000, inputPer1M: 4.0, cacheReadPer1M: 0.2, outputPer1M: 20.0 };
  }
  if (/sonnet/.test(lower)) {
    return { quotaPool: '3p', contextLimit: 512_000, inputPer1M: 2.0, cacheReadPer1M: 0.1, outputPer1M: 10.0 };
  }
  if (/haiku/.test(lower)) {
    return { quotaPool: '3p', contextLimit: 512_000, inputPer1M: 0.8, cacheReadPer1M: 0.04, outputPer1M: 4.0 };
  }
  if (/\b(gpt|o1|o3|o4)\b|^gpt|^o[134]-/.test(lower)) {
    return { quotaPool: '3p', contextLimit: 256_000, inputPer1M: 2.5, cacheReadPer1M: 0.125, outputPer1M: 10.0 };
  }
  const quotaPool: QuotaPool = lower.startsWith('gemini') ? 'gemini' : '3p';
  return { quotaPool, contextLimit: 512_000, inputPer1M: 2.0, cacheReadPer1M: 0.1, outputPer1M: 10.0 };
}

function applyOverride(info: ModelInfo, patch: ModelOverridePatch | undefined, softOverride?: number): ModelInfo {
  if (!patch) return info;
  const contextLimit =
    typeof patch.contextLimit === 'number' && Number.isFinite(patch.contextLimit) && patch.contextLimit > 0
      ? Math.round(patch.contextLimit)
      : info.contextLimit;
  const softCompactionLimit =
    softOverride !== undefined ? Math.min(softOverride, contextLimit) : Math.min(500_000, contextLimit);
  return {
    ...info,
    displayName: typeof patch.displayName === 'string' && patch.displayName.trim() ? patch.displayName.trim() : info.displayName,
    color: typeof patch.color === 'string' && patch.color.trim() ? patch.color.trim() : info.color,
    quotaPool: patch.quotaPool === 'gemini' || patch.quotaPool === '3p' ? patch.quotaPool : info.quotaPool,
    contextLimit,
    softCompactionLimit,
    inputPer1M: typeof patch.inputPer1M === 'number' && Number.isFinite(patch.inputPer1M) && patch.inputPer1M >= 0 ? patch.inputPer1M : info.inputPer1M,
    cacheReadPer1M:
      typeof patch.cacheReadPer1M === 'number' && Number.isFinite(patch.cacheReadPer1M) && patch.cacheReadPer1M >= 0
        ? patch.cacheReadPer1M
        : info.cacheReadPer1M,
    outputPer1M:
      typeof patch.outputPer1M === 'number' && Number.isFinite(patch.outputPer1M) && patch.outputPer1M >= 0
        ? patch.outputPer1M
        : info.outputPer1M,
    source: 'override',
    updatedAt: typeof patch.updatedAt === 'string' && patch.updatedAt ? patch.updatedAt : info.updatedAt,
  };
}

export function getModelInfo(
  modelId: string | null | undefined,
  softCompactionLimitOverride?: number,
): ModelInfo {
  const clean = (modelId ?? '').trim();
  if (!clean) {
    return {
      id: 'unknown',
      displayName: 'Unknown',
      family: 'Unknown',
      familyKey: 'unknown',
      effort: null,
      contextLimit: 512_000,
      softCompactionLimit: Math.min(softCompactionLimitOverride ?? 500_000, 512_000),
      color: '#9aa0a6',
      quotaPool: 'gemini',
      inputPer1M: 0,
      cacheReadPer1M: 0,
      outputPer1M: 0,
      source: 'heuristic',
      updatedAt: (seedCatalog as { updatedAt: string }).updatedAt,
    };
  }

  let effort: string | null = null;
  let baseId = clean;
  for (const [re, label] of EFFORT_PATTERNS) {
    if (re.test(baseId)) {
      effort = label;
      baseId = baseId.replace(re, '');
      break;
    }
  }

  const lower = clean.toLowerCase();
  const baseLower = baseId.toLowerCase();
  const compiledMatch = compiledActive.find((c) => c.regex.test(clean));

  let info: ModelInfo;
  if (compiledMatch) {
    const def = compiledMatch.entry;
    const soft =
      softCompactionLimitOverride !== undefined
        ? Math.min(softCompactionLimitOverride, def.contextLimit)
        : Math.min(500_000, def.contextLimit);
    info = {
      id: clean,
      displayName: effort ? `${def.family} · ${effort}` : def.displayName || def.family,
      family: def.family,
      familyKey: def.familyKey,
      effort,
      contextLimit: def.contextLimit,
      softCompactionLimit: soft,
      color: def.color,
      quotaPool: def.quotaPool,
      inputPer1M: def.inputPer1M,
      cacheReadPer1M: def.cacheReadPer1M,
      outputPer1M: def.outputPer1M,
      source: def.source,
      updatedAt: def.updatedAt,
    };
  } else {
    const family = titleCaseSlug(baseId);
    const inferred = inferHeuristicSpec(clean);
    const soft =
      softCompactionLimitOverride !== undefined
        ? Math.min(softCompactionLimitOverride, inferred.contextLimit)
        : Math.min(500_000, inferred.contextLimit);
    info = {
      id: clean,
      displayName: effort ? `${family} · ${effort}` : family,
      family,
      familyKey: baseLower,
      effort,
      contextLimit: inferred.contextLimit,
      softCompactionLimit: soft,
      color: hashColor(baseLower),
      quotaPool: inferred.quotaPool,
      inputPer1M: inferred.inputPer1M,
      cacheReadPer1M: inferred.cacheReadPer1M,
      outputPer1M: inferred.outputPer1M,
      source: 'heuristic',
      updatedAt: (seedCatalog as { updatedAt: string }).updatedAt,
    };
  }

  // Exact-ID override wins over pattern/base override
  const exactOverride = activeOverrides[lower];
  const baseOverride = activeOverrides[baseLower];
  const patternOverride = compiledMatch ? activeOverrides[compiledMatch.entry.idPattern.toLowerCase()] : undefined;
  return applyOverride(info, exactOverride ?? baseOverride ?? patternOverride, softCompactionLimitOverride);
}

export function estimateTokenCostUsd(
  modelId: string | null | undefined,
  inputTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
): number {
  const info = getModelInfo(modelId);
  const cost =
    (Math.max(0, inputTokens) / 1_000_000) * info.inputPer1M +
    (Math.max(0, cacheReadTokens) / 1_000_000) * info.cacheReadPer1M +
    (Math.max(0, outputTokens) / 1_000_000) * info.outputPer1M;
  return cost;
}

export function getShortModelLabel(modelId: string | null | undefined): string {
  const info = getModelInfo(modelId);
  const shortFamily = info.family
    .replace(/^Orchestrator Worker$/, 'Worker')
    .replace(/^Orchestrator \((.+)\)$/, 'Orch ($1)')
    .replace(/^Gemini 4 /, '')
    .replace(/^Gemini /, '')
    .replace(/^Claude /, '');
  return info.effort ? `${shortFamily} · ${info.effort}` : shortFamily;
}

/**
 * Normalizes space-separated UTC timestamps like "2026-12-16 10:49:00" to
 * valid UTC ISO 8601 ("2026-12-16T10:49:00.000Z") so JS Date.parse() never
 * misinterprets them as browser/server local time.
 */
export function normalizeUtcIso(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  // "YYYY-MM-DD HH:MM(:SS(.frac))" without timezone designator -> UTC
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(s)) {
    s = `${s.replace(' ', 'T')}Z`;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(s)) {
    s = `${s}Z`;
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    s = s.replace(' ', 'T');
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
