import {
  type ModelOverridePatch,
  type ModelsCatalogResponse,
  setActiveModelCatalog,
  setModelOverrides,
} from '@agy-dashboard/shared';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetchSWR, apiMutate, getCached, invalidateCachePrefix } from './api';

const LOCAL_OVERRIDES_KEY = 'agy-model-overrides-v1';

function readLocalOverrides(): Record<string, ModelOverridePatch> {
  try {
    const raw = localStorage.getItem(LOCAL_OVERRIDES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, ModelOverridePatch>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalOverrides(overrides: Record<string, ModelOverridePatch>): void {
  try {
    localStorage.setItem(LOCAL_OVERRIDES_KEY, JSON.stringify(overrides));
  } catch {
    // ignore quota errors
  }
}

function syncCatalogState(catalog: ModelsCatalogResponse): void {
  const localOv = readLocalOverrides();
  const mergedOv = { ...catalog.overrides, ...localOv };
  setActiveModelCatalog(catalog.entries);
  setModelOverrides(mergedOv);
}

export interface ModelCatalogContextValue {
  catalog: ModelsCatalogResponse | null;
  version: number;
  refreshing: boolean;
  refreshFromRemote: () => Promise<{ updatedCount: number; error: string | null }>;
  saveOverride: (key: string, patch: ModelOverridePatch) => Promise<void>;
  deleteOverride: (key: string) => Promise<void>;
}

export const ModelCatalogContext = createContext<ModelCatalogContextValue>({
  catalog: null,
  version: 0,
  refreshing: false,
  refreshFromRemote: async () => ({ updatedCount: 0, error: null }),
  saveOverride: async () => {},
  deleteOverride: async () => {},
});

export function useModelCatalogProvider(streamVersion: number): ModelCatalogContextValue {
  const [catalog, setCatalog] = useState<ModelsCatalogResponse | null>(() => {
    const cached = getCached<ModelsCatalogResponse>('/api/models');
    if (cached) syncCatalogState(cached);
    return cached;
  });
  const [version, setVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const hasLoadedRef = useRef(Boolean(catalog));
  const streamVersionRef = useRef(streamVersion);
  streamVersionRef.current = streamVersion;

  useEffect(() => {
    if (hasLoadedRef.current) return;
    let active = true;
    apiFetchSWR<ModelsCatalogResponse>('/api/models', streamVersionRef.current)
      .then((res) => {
        if (!active) return;
        hasLoadedRef.current = true;
        syncCatalogState(res);
        setCatalog({ ...res, overrides: { ...res.overrides, ...readLocalOverrides() } });
        setVersion((v) => v + 1);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const refreshFromRemote = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await apiMutate<{
        updatedCount: number;
        error: string | null;
        catalog: ModelsCatalogResponse;
      }>('/api/models/refresh', 'POST');
      syncCatalogState(res.catalog);
      setCatalog({ ...res.catalog, overrides: { ...res.catalog.overrides, ...readLocalOverrides() } });
      invalidateCachePrefix('/api/models');
      invalidateCachePrefix('/api/analytics');
      invalidateCachePrefix('/api/pulse');
      setVersion((v) => v + 1);
      return { updatedCount: res.updatedCount, error: res.error };
    } finally {
      setRefreshing(false);
    }
  }, []);

  const saveOverride = useCallback(async (key: string, patch: ModelOverridePatch) => {
    const norm = key.trim().toLowerCase();
    const withTs: ModelOverridePatch = { ...patch, updatedAt: new Date().toISOString().slice(0, 10) };
    // Always store locally for strict :ro sidecar mode
    const localOv = readLocalOverrides();
    localOv[norm] = withTs;
    writeLocalOverrides(localOv);

    try {
      const res = await apiMutate<{ persisted: 'file' | 'memory'; catalog: ModelsCatalogResponse }>(
        '/api/models/overrides',
        'PUT',
        { key: norm, patch: withTs },
      );
      syncCatalogState(res.catalog);
      setCatalog({ ...res.catalog, overrides: { ...res.catalog.overrides, ...localOv } });
    } catch {
      if (catalog) {
        const merged = { ...catalog.overrides, ...localOv };
        setModelOverrides(merged);
        setCatalog({ ...catalog, overrides: merged });
      }
    }
    invalidateCachePrefix('/api/models');
    invalidateCachePrefix('/api/analytics');
    invalidateCachePrefix('/api/pulse');
    setVersion((v) => v + 1);
  }, [catalog]);

  const deleteOverride = useCallback(async (key: string) => {
    const norm = key.trim().toLowerCase();
    const localOv = readLocalOverrides();
    delete localOv[norm];
    writeLocalOverrides(localOv);

    try {
      const res = await apiMutate<{ catalog: ModelsCatalogResponse }>(
        `/api/models/overrides/${encodeURIComponent(norm)}`,
        'DELETE',
      );
      syncCatalogState(res.catalog);
      setCatalog({ ...res.catalog, overrides: { ...res.catalog.overrides, ...localOv } });
    } catch {
      if (catalog) {
        const nextOv = { ...catalog.overrides };
        delete nextOv[norm];
        setModelOverrides({ ...nextOv, ...localOv });
        setCatalog({ ...catalog, overrides: { ...nextOv, ...localOv } });
      }
    }
    invalidateCachePrefix('/api/models');
    invalidateCachePrefix('/api/analytics');
    invalidateCachePrefix('/api/pulse');
    setVersion((v) => v + 1);
  }, [catalog]);

  return useMemo(
    () => ({ catalog, version, refreshing, refreshFromRemote, saveOverride, deleteOverride }),
    [catalog, version, refreshing, refreshFromRemote, saveOverride, deleteOverride],
  );
}

export function useModelCatalog(): ModelCatalogContextValue {
  return useContext(ModelCatalogContext);
}
