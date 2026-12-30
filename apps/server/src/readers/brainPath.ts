import { realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

const APP_DATA_BRAIN_RE = /(?:^|[/\\])antigravity(?:-cli)?[/\\]brain[/\\](.+)$/i;
const UUID_BRAIN_RE = /(?:^|[/\\])brain[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[/\\].+)$/i;
const WIN_ABS_RE = /^[A-Za-z]:[/\\]/;

function isAbsoluteAnyPlatform(p: string): boolean {
  return p.startsWith('/') || p.startsWith('\\') || WIN_ABS_RE.test(p);
}

function hasTraversalSegment(p: string): boolean {
  return p.split(/[\\/]/).some((seg) => seg === '..');
}

function extractBrainSuffix(targetPath: string): string | null {
  const m = APP_DATA_BRAIN_RE.exec(targetPath) ?? UUID_BRAIN_RE.exec(targetPath);
  if (!m?.[1]) return null;
  const suffix = m[1].replace(/\\/g, '/');
  if (!suffix || hasTraversalSegment(suffix) || suffix.startsWith('/')) {
    return null;
  }
  return suffix;
}

function isBlockedName(name: string, blockedNames: ReadonlySet<string>): boolean {
  const lower = name.toLowerCase();
  if (blockedNames.has(name) || blockedNames.has(lower)) return true;
  for (const blocked of blockedNames) {
    if (blocked.toLowerCase() === lower) return true;
  }
  return false;
}

export function resolveBrainFilePath(
  appDataDir: string,
  targetPath: string,
  blockedNames: ReadonlySet<string>,
  opts?: { scopeConvId?: string },
): { realPath: string; relPath: string } | null {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) return null;
  if (hasTraversalSegment(targetPath)) return null;

  const baseName = targetPath.split(/[\\/]/).pop() ?? '';
  if (!baseName || isBlockedName(baseName, blockedNames)) return null;

  const scopePrefix = opts?.scopeConvId ? `${opts.scopeConvId}/` : null;

  let brainRootReal: string;
  try {
    const real = realpathSync(join(appDataDir, 'brain'));
    brainRootReal = real.endsWith(sep) ? real : real + sep;
  } catch {
    return null;
  }

  const candidates: string[] = [];
  if (!isAbsoluteAnyPlatform(targetPath)) {
    candidates.push(join(brainRootReal, targetPath.replace(/\\/g, '/')));
  } else {
    candidates.push(resolve(targetPath));
    const suffix = extractBrainSuffix(targetPath);
    if (suffix) {
      candidates.push(join(brainRootReal, suffix));
    }
  }

  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate);
      if (!real.startsWith(brainRootReal)) continue;
      const realBase = real.split(/[\\/]/).pop() ?? '';
      if (!realBase || isBlockedName(realBase, blockedNames)) continue;
      const st = statSync(real);
      if (!st.isFile()) continue;
      const relPath = real.slice(brainRootReal.length).replace(/\\/g, '/');
      if (scopePrefix && !relPath.startsWith(scopePrefix)) continue;
      return { realPath: real, relPath };
    } catch {
      // try next candidate
    }
  }

  return null;
}
