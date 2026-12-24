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
