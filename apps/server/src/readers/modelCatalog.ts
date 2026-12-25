import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  ModelCatalogEntry,
  ModelOverridePatch,
  ModelsCatalogResponse,
} from '@agy-dashboard/shared';
import {
  getActiveModelCatalog,
  getModelInfo,
  getModelOverrides,
  getSeedModelCatalog,
  setActiveModelCatalog,
  setModelOverrides,
} from '@agy-dashboard/shared';

interface PersistedCatalogState {
  overrides?: Record<string, ModelOverridePatch>;
  syncedEntries?: ModelCatalogEntry[];
  lastSyncedAt?: string | null;
}

const REMOTE_PRICE_MAP: Array<{ pattern: RegExp; keys: RegExp[] }> = [
  { pattern: /^gemini-4-neon/i, keys: [/gemini[-_.]?4[-_.]?neon/i] },
  { pattern: /^gemini-helium/i, keys: [/gemini[-_.]?helium/i] },
  { pattern: /^gemini-4-carbon/i, keys: [/gemini[-_.]?4[-_.]?carbon/i] },
  { pattern: /^gemini-4-hydrogen/i, keys: [/gemini[-_.]?4[-_.]?hydrogen/i] },
  { pattern: /^claude-opus-5-5/i, keys: [/claude[-_.]?opus[-_.]?5[._-]?5/i] },
  { pattern: /^claude-sonnet-5-5/i, keys: [/claude[-_.]?sonnet[-_.]?5[._-]?5/i] },
];

export class ModelCatalogManager {
  private readonly overridePath: string | null;
  private lastSyncedAt: string | null = null;
  private syncError: string | null = null;
  private overrides: Record<string, ModelOverridePatch> = {};
  private entries: ModelCatalogEntry[] = getSeedModelCatalog();

  constructor(overridePath: string | null) {
    this.overridePath = overridePath;
    this.loadFromDisk();
    setActiveModelCatalog(this.entries);
    setModelOverrides(this.overrides);
  }

  isServerWritable(): boolean {
    if (!this.overridePath) return false;
    try {
      if (existsSync(this.overridePath)) {
        accessSync(this.overridePath, constants.W_OK);
        return true;
      }
      const parent = dirname(this.overridePath);
      if (existsSync(parent)) {
        accessSync(parent, constants.W_OK);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private loadFromDisk(): void {
    if (!this.overridePath || !existsSync(this.overridePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.overridePath, 'utf-8')) as PersistedCatalogState;
      if (raw.overrides && typeof raw.overrides === 'object') {
        this.overrides = raw.overrides;
      }
      if (Array.isArray(raw.syncedEntries) && raw.syncedEntries.length > 0) {
        this.entries = this.mergeEntries(getSeedModelCatalog(), raw.syncedEntries);
      }
      if (typeof raw.lastSyncedAt === 'string') {
        this.lastSyncedAt = raw.lastSyncedAt;
      }
    } catch {
      // Fall back cleanly to seed catalog
    }
  }

  private mergeEntries(base: ModelCatalogEntry[], updates: ModelCatalogEntry[]): ModelCatalogEntry[] {
    const byPat = new Map<string, ModelCatalogEntry>();
    for (const e of base) byPat.set(e.idPattern, { ...e });
    for (const u of updates) {
      if (byPat.has(u.idPattern)) {
        byPat.set(u.idPattern, { ...byPat.get(u.idPattern)!, ...u });
      }
    }
    return [...byPat.values()];
  }

  private persist(): boolean {
    if (!this.overridePath || !this.isServerWritable()) return false;
    try {
      const parent = dirname(this.overridePath);
      mkdirSync(parent, { recursive: true });
      const tmp = `${this.overridePath}.tmp`;
      const payload: PersistedCatalogState = {
        overrides: this.overrides,
        syncedEntries: this.entries.filter((e) => e.source === 'synced'),
        lastSyncedAt: this.lastSyncedAt,
      };
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      renameSync(tmp, this.overridePath);
      return true;
    } catch {
      return false;
    }
  }

  saveOverride(key: string, patch: ModelOverridePatch): { persisted: 'file' | 'memory' } {
    const norm = key.trim().toLowerCase();
    if (!norm || norm === '__proto__' || norm === 'constructor' || norm === 'prototype') {
      throw new Error('Invalid model key');
    }
    const clean: ModelOverridePatch = {
      updatedAt: new Date().toISOString().slice(0, 10),
    };
    if (typeof patch.displayName === 'string' && patch.displayName.trim()) clean.displayName = patch.displayName.trim();
    if (typeof patch.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(patch.color.trim())) clean.color = patch.color.trim();
    if (patch.quotaPool === 'gemini' || patch.quotaPool === '3p') clean.quotaPool = patch.quotaPool;
    if (typeof patch.contextLimit === 'number' && Number.isFinite(patch.contextLimit) && patch.contextLimit > 0) {
      clean.contextLimit = Math.round(patch.contextLimit);
    }
    if (typeof patch.inputPer1M === 'number' && Number.isFinite(patch.inputPer1M) && patch.inputPer1M >= 0) {
      clean.inputPer1M = Math.round(patch.inputPer1M * 10_000) / 10_000;
    }
    if (typeof patch.cacheReadPer1M === 'number' && Number.isFinite(patch.cacheReadPer1M) && patch.cacheReadPer1M >= 0) {
      clean.cacheReadPer1M = Math.round(patch.cacheReadPer1M * 10_000) / 10_000;
    }
    if (typeof patch.outputPer1M === 'number' && Number.isFinite(patch.outputPer1M) && patch.outputPer1M >= 0) {
      clean.outputPer1M = Math.round(patch.outputPer1M * 10_000) / 10_000;
    }
    this.overrides[norm] = clean;
    setModelOverrides(this.overrides);
    return { persisted: this.persist() ? 'file' : 'memory' };
  }

  deleteOverride(key: string): { persisted: 'file' | 'memory' } {
    const norm = key.trim().toLowerCase();
    delete this.overrides[norm];
    setModelOverrides(this.overrides);
    return { persisted: this.persist() ? 'file' : 'memory' };
  }

  async refreshFromRemote(): Promise<{ updatedCount: number; lastSyncedAt: string | null; error: string | null }> {
    const today = new Date().toISOString().slice(0, 10);
    const updated = this.entries.map((e) => ({ ...e }));
    let updatedCount = 0;
    const errors: string[] = [];

    // 1. Check Antigravity docs for context windows
    try {
      const res = await fetch('https://antigravity.google/docs/models.md', {
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const md = await res.text();
        const checkSection = (heading: RegExp, entryPat: RegExp) => {
          const idx = md.search(heading);
          if (idx < 0) return;
          const slice = md.slice(idx, idx + 800);
          const ctxMatch = /Context window\*?\*?:\s*Up to\s+(\d+(?:\.\d+)?)\s*([KM])/i.exec(slice);
          if (!ctxMatch?.[1] || !ctxMatch[2]) return;
          const num = Number.parseFloat(ctxMatch[1]);
          const limit = ctxMatch[2].toUpperCase() === 'M' ? Math.round(num * 1_000_000) : Math.round(num * 1_000);
          const entry = updated.find((e) => entryPat.test(e.idPattern.replace(/^\^/, '')));
          if (entry && Number.isFinite(limit) && limit >= 32_000) {
            entry.contextLimit = limit;
            entry.updatedAt = today;
            updatedCount += 1;
          }
        };
        checkSection(/##\s*Gemini Neon|\*\*Gemini Neon\*\*/i, /^gemini-4-neon/i);
        checkSection(/##\s*Gemini Helium|\*\*Gemini Helium\*\*/i, /^gemini-helium/i);
        checkSection(/##\s*Gemini Carbon|\*\*Gemini Carbon\*\*/i, /^gemini-4-carbon/i);
        checkSection(/##\s*Gemini Hydrogen|\*\*Gemini Hydrogen\*\*/i, /^gemini-4-hydrogen/i);
      } else {
        errors.push(`models.md HTTP ${res.status}`);
      }
    } catch (err) {
      errors.push(`models.md: ${(err as Error).message}`);
    }

    // 2. Fetch OpenRouter public pricing catalog
    const priceUpdates = new Map<RegExp, { inputPer1M: number; cacheReadPer1M: number; outputPer1M: number }>();
    try {
      const res = await fetch('https://openrouter.ai/api/v1/models', {
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          data?: Array<{
            id?: string;
            pricing?: { prompt?: string; completion?: string; input_cache_read?: string };
          }>;
        };
        for (const item of json.data ?? []) {
          const id = item.id ?? '';
          const pIn = Number.parseFloat(item.pricing?.prompt ?? '');
          const pOut = Number.parseFloat(item.pricing?.completion ?? '');
          if (!Number.isFinite(pIn) || !Number.isFinite(pOut) || pIn <= 0 || pOut <= 0) continue;
          const pCache = Number.parseFloat(item.pricing?.input_cache_read ?? '');
          const inPer1M = Math.round(pIn * 1_000_000 * 1000) / 1000;
          const outPer1M = Math.round(pOut * 1_000_000 * 1000) / 1000;
          const crPer1M = Number.isFinite(pCache) && pCache >= 0
            ? Math.round(pCache * 1_000_000 * 1000) / 1000
            : Math.round(inPer1M * 0.05 * 1000) / 1000;
          for (const mapping of REMOTE_PRICE_MAP) {
            if (!priceUpdates.has(mapping.pattern) && mapping.keys.some((k) => k.test(id))) {
              priceUpdates.set(mapping.pattern, { inputPer1M: inPer1M, cacheReadPer1M: crPer1M, outputPer1M: outPer1M });
            }
          }
        }
      } else {
        errors.push(`OpenRouter HTTP ${res.status}`);
      }
    } catch (err) {
      errors.push(`OpenRouter: ${(err as Error).message}`);
    }

    // 3. Fallback to LiteLLM pricing JSON for any model not matched on OpenRouter
    if (priceUpdates.size < REMOTE_PRICE_MAP.length) {
      try {
        const res = await fetch(
          'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
          { signal: AbortSignal.timeout(8000) },
        );
        if (res.ok) {
          const json = (await res.json()) as Record<
            string,
            {
              input_cost_per_token?: number;
              output_cost_per_token?: number;
              cache_read_input_token_cost?: number;
            }
          >;
          for (const [id, spec] of Object.entries(json)) {
            const pIn = spec?.input_cost_per_token;
            const pOut = spec?.output_cost_per_token;
            if (typeof pIn !== 'number' || typeof pOut !== 'number' || pIn <= 0 || pOut <= 0) continue;
            const inPer1M = Math.round(pIn * 1_000_000 * 1000) / 1000;
            const outPer1M = Math.round(pOut * 1_000_000 * 1000) / 1000;
            const crPer1M =
              typeof spec.cache_read_input_token_cost === 'number' && spec.cache_read_input_token_cost >= 0
                ? Math.round(spec.cache_read_input_token_cost * 1_000_000 * 1000) / 1000
                : Math.round(inPer1M * 0.05 * 1000) / 1000;
            for (const mapping of REMOTE_PRICE_MAP) {
              if (!priceUpdates.has(mapping.pattern) && mapping.keys.some((k) => k.test(id))) {
                priceUpdates.set(mapping.pattern, { inputPer1M: inPer1M, cacheReadPer1M: crPer1M, outputPer1M: outPer1M });
              }
            }
          }
        } else {
          errors.push(`LiteLLM HTTP ${res.status}`);
        }
      } catch (err) {
        errors.push(`LiteLLM: ${(err as Error).message}`);
      }
    }

    for (const [pat, prices] of priceUpdates.entries()) {
      const entry = updated.find((e) => pat.test(e.idPattern.replace(/^\^/, '')));
      if (entry) {
        entry.inputPer1M = prices.inputPer1M;
        entry.cacheReadPer1M = prices.cacheReadPer1M;
        entry.outputPer1M = prices.outputPer1M;
        entry.source = 'synced';
        entry.updatedAt = today;
        updatedCount += 1;
      }
    }

    if (updatedCount > 0) {
      this.entries = updated;
      this.lastSyncedAt = new Date().toISOString();
      setActiveModelCatalog(this.entries);
      this.persist();
    }
    this.syncError = errors.length > 0 && updatedCount === 0 ? errors.join('; ') : null;
    return {
      updatedCount,
      lastSyncedAt: this.lastSyncedAt,
      error: this.syncError,
    };
  }

  getResponse(observedTurnCounts: Map<string, number>): ModelsCatalogResponse {
    const observedModels = [...observedTurnCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([id, turns]) => ({
        id,
        turns,
        resolved: getModelInfo(id),
      }));
    return {
      entries: getActiveModelCatalog(),
      observedModels,
      overrides: getModelOverrides(),
      lastSyncedAt: this.lastSyncedAt,
      serverWritable: this.isServerWritable(),
      syncError: this.syncError,
    };
  }
}
