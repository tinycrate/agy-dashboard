declare global {
  interface Window {
    __AGY_BASE_PATH__?: string;
  }
}

export function getBasePath(): string {
  const raw = typeof window !== 'undefined' ? window.__AGY_BASE_PATH__ ?? '' : '';
  return raw.replace(/\/+$/, '');
}

export function apiUrl(path: string): string {
  const bp = getBasePath();
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${bp}${normalized}`;
}

interface CacheEntry {
  data: unknown;
  version: number;
  fetchedAt: number;
}

const cacheMap = new Map<string, CacheEntry>();
const inflightMap = new Map<string, Promise<unknown>>();
const MAX_CACHE_ENTRIES = 64;

export function getCached<T>(path: string): T | null {
  const entry = cacheMap.get(path);
  return entry ? (entry.data as T) : null;
}

export function invalidateCachePrefix(prefix?: string): void {
  if (!prefix) {
    cacheMap.clear();
    return;
  }
  for (const key of cacheMap.keys()) {
    if (key.startsWith(prefix)) cacheMap.delete(key);
  }
}

function storeCache(path: string, data: unknown, version: number): void {
  cacheMap.delete(path);
  cacheMap.set(path, { data, version, fetchedAt: Date.now() });
  while (cacheMap.size > MAX_CACHE_ENTRIES) {
    const oldest = cacheMap.keys().next().value;
    if (oldest !== undefined) cacheMap.delete(oldest);
    else break;
  }
}

export async function apiFetch<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(apiUrl(path), {
    signal,
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${path}`);
  }
  return (await res.json()) as T;
}

/**
 * In-memory SWR fetch with in-flight promise deduplication.
 * Safe to invoke without aborting shared prefetch promises.
 */
export async function apiFetchSWR<T>(path: string, streamVersion = 0): Promise<T> {
  const existingInflight = inflightMap.get(path);
  if (existingInflight) return existingInflight as Promise<T>;

  const p = apiFetch<T>(path)
    .then((data) => {
      storeCache(path, data, streamVersion);
      return data;
    })
    .finally(() => {
      inflightMap.delete(path);
    });
  inflightMap.set(path, p);
  return p;
}

/**
 * Guarded hover/focus prefetch (strictly for the 5 top-level nav links).
 * Skips if cache is already fresh for this streamVersion or request is in flight.
 */
export function prefetch(path: string, streamVersion: number): void {
  const entry = cacheMap.get(path);
  if (entry && entry.version === streamVersion && Date.now() - entry.fetchedAt < 30_000) {
    return;
  }
  if (inflightMap.has(path)) return;
  void apiFetchSWR(path, streamVersion).catch(() => {});
}

export async function apiMutate<T>(
  path: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body?: unknown,
): Promise<T> {
  const res = await fetch(apiUrl(path), {
    method,
    headers: {
      Accept: 'application/json',
      'X-Agy-Action': '1',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status} on ${path}`;
    try {
      const errJson = (await res.json()) as { error?: string };
      if (errJson?.error) msg = errJson.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}
