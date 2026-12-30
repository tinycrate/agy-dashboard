import { realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

const APP_DATA_BRAIN_RE = /(?:^|[/\\])antigravity(?:-cli)?[/\\]brain[/\\](.+)$/i;
const UUID_BRAIN_RE = /(?:^|[/\\])brain[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[/\\].+)$/i;
const WIN_ABS_RE = /^[A-Za-z]:[/\\]/;

function isAbsoluteAnyPlatform(p: string): boolean {
  return p.startsWith('/') || p.startsWith('\\') || WIN_ABS_RE.test(p);
}

function extractBrainSuffix(targetPath: string): string | null {
  const m = APP_DATA_BRAIN_RE.exec(targetPath) ?? UUID_BRAIN_RE.exec(targetPath);
  if (!m?.[1]) return null;
  const suffix = m[1];
  if (!suffix || suffix.includes('..') || suffix.startsWith('/') || suffix.startsWith('\\')) {
    return null;
  }
  return suffix;
}

export function resolveBrainFilePath(
  appDataDir: string,
  targetPath: string,
  blockedNames: ReadonlySet<string>,
): { realPath: string; relPath: string } | null {
  if (!targetPath || targetPath.includes('\0') || targetPath.includes('..')) return null;

  const baseName = targetPath.split(/[\\/]/).pop() ?? '';
  if (!baseName || blockedNames.has(baseName)) return null;

  let brainRootReal: string;
  try {
    const real = realpathSync(join(appDataDir, 'brain'));
    brainRootReal = real.endsWith(sep) ? real : real + sep;
  } catch {
    return null;
  }

  const candidates: string[] = [];
  if (!isAbsoluteAnyPlatform(targetPath)) {
    candidates.push(join(brainRootReal, targetPath));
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
      if (!realBase || blockedNames.has(realBase)) continue;
      const st = statSync(real);
      if (!st.isFile()) continue;
      const relPath = real.slice(brainRootReal.length).replace(/\\/g, '/');
      return { realPath: real, relPath };
    } catch {
      // try next candidate
    }
  }

  return null;
}
