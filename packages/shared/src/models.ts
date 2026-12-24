export interface ModelInfo {
  id: string;
  displayName: string;
  family: string;
  familyKey: string;
  effort: string | null;
  contextLimit: number;
  softCompactionLimit: number;
  color: string;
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

const FAMILY_DEFS: Array<{
  match: RegExp;
  family: string;
  familyKey: string;
  contextLimit: number;
  color: string;
}> = [
  {
    match: /^gemini-4-neon/i,
    family: 'Gemini 4 Neon',
    familyKey: 'neon',
    contextLimit: 1_000_000,
    color: '#60a5fa',
  },
  {
    match: /^gemini-4-carbon/i,
    family: 'Gemini 4 Carbon',
    familyKey: 'carbon',
    contextLimit: 1_000_000,
    color: '#818cf8',
  },
  {
    match: /^gemini-4-hydrogen/i,
    family: 'Gemini 4 Hydrogen',
    familyKey: 'hydrogen',
    contextLimit: 1_000_000,
    color: '#38bdf8',
  },
  {
    match: /^claude-opus-5-5/i,
    family: 'Claude Opus 5.5',
    familyKey: 'claude-opus',
    contextLimit: 512_000,
    color: '#c084fc',
  },
  {
    match: /^claude-sonnet-5-5/i,
    family: 'Claude Sonnet 5.5',
    familyKey: 'claude-sonnet',
    contextLimit: 512_000,
    color: '#a78bfa',
  },
  {
    match: /^claude-/i,
    family: 'Claude',
    familyKey: 'claude',
    contextLimit: 512_000,
    color: '#a78bfa',
  },
  {
    match: /^gemini-/i,
    family: 'Gemini',
    familyKey: 'gemini',
    contextLimit: 1_000_000,
    color: '#60a5fa',
  },
];

function titleCaseSlug(raw: string): string {
  return raw
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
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
      contextLimit: 1_000_000,
      softCompactionLimit: softCompactionLimitOverride ?? 500_000,
      color: '#9aa0a6',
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

  const def = FAMILY_DEFS.find((d) => d.match.test(clean));
  if (def) {
    const soft =
      softCompactionLimitOverride !== undefined
        ? Math.min(softCompactionLimitOverride, def.contextLimit)
        : Math.min(500_000, def.contextLimit);
    return {
      id: clean,
      displayName: effort ? `${def.family} · ${effort}` : def.family,
      family: def.family,
      familyKey: def.familyKey,
      effort,
      contextLimit: def.contextLimit,
      softCompactionLimit: soft,
      color: def.color,
    };
  }

  const family = titleCaseSlug(baseId);
  return {
    id: clean,
    displayName: effort ? `${family} · ${effort}` : family,
    family,
    familyKey: baseId.toLowerCase(),
    effort,
    contextLimit: 1_000_000,
    softCompactionLimit: Math.min(softCompactionLimitOverride ?? 500_000, 1_000_000),
    color: '#94a3b8',
  };
}

export function getShortModelLabel(modelId: string | null | undefined): string {
  const info = getModelInfo(modelId);
  const shortFamily = info.family
    .replace(/^Gemini 4 /, '')
    .replace(/^Claude /, '');
  return info.effort ? `${shortFamily} · ${info.effort}` : shortFamily;
}
