/**
 * Copy text to clipboard using navigator.clipboard with an execCommand fallback
 * so HTTP / tailcat non-secure origins still support 1-click copy.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea fallback
    }
  }
  if (typeof document === 'undefined') return false;
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.style.width = '1px';
    ta.style.height = '1px';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
  }
}

const STANDARD_HTML_TAGS = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'cite', 'code', 'col', 'colgroup',
  'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark',
  'ol', 'p', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'small', 'span', 'strong',
  'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time',
  'tr', 'u', 'ul', 'var', 'wbr',
]);

const CODE_SEGMENT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g;
const ANGLE_TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9_-]*)(\s[^<>]*)?(\/?)>/g;

/**
 * Escapes unknown XML / pseudo-HTML tags (e.g. `<ADDITIONAL_METADATA>`, `<USER_REQUEST>`)
 * outside fenced code blocks and inline code spans so Markdown + DOMPurify render them
 * visibly as literal text instead of silently stripping them.
 */
export function escapeUnknownXmlTags(text: string): string {
  if (!text || !text.includes('<')) return text;
  const parts = text.split(CODE_SEGMENT_RE);
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i];
    if (!seg || !seg.includes('<')) continue;
    parts[i] = seg.replace(ANGLE_TAG_RE, (full, slash: string, tagName: string) => {
      if (STANDARD_HTML_TAGS.has(tagName.toLowerCase())) return full;
      // Preserve autolinks like <https://...> (tagName would be 'https', followed by ':')
      if (!slash && full.includes('://')) return full;
      return `&lt;${full.slice(1, -1)}&gt;`;
    });
  }
  return parts.join('');
}

export interface UserInputMentionItem {
  token: string;
  typeLabel: string;
  isQuote: boolean;
  body: string;
}

export interface UserInputExtraBlock {
  tag: string;
  content: string;
}

export interface ParsedUserInputEnvelope {
  body: string;
  mentions: UserInputMentionItem[];
  imagePaths: string[];
  extraBlocks: UserInputExtraBlock[];
}

function parseAdditionalMetadataBlock(
  inner: string,
  mentions: UserInputMentionItem[],
  imagePaths: string[],
  extraBlocks: UserInputExtraBlock[],
): void {
  let rem = inner.replace(/\r\n/g, '\n');

  // 1. Strip pure local-time boilerplate (already shown in card timestamp)
  rem = rem.replace(/^The current local time is:[^\n]*\n?/gim, '');

  // 2. Extract uploaded image paths
  rem = rem.replace(
    /The user has uploaded \d+ image\(s\):\s*\n((?:[ \t]*-\s+\S[^\n]*(?:\n|$))+)(?:You can embed (?:this|these) images? in an artifact[^\n]*\n?)?/gi,
    (_full, listBlock: string) => {
      for (const line of listBlock.split('\n')) {
        const m = /^[ \t]*-\s+(\S[^\n]*)$/.exec(line.trim());
        if (m?.[1]) {
          const p = m[1].trim();
          if (p && !imagePaths.includes(p)) imagePaths.push(p);
        }
      }
      return '';
    },
  );

  // 3. Extract @[ITEM] / /slash mention definitions
  const mentionIntroRe =
    /The user has mentioned some items in the form @\[ITEM\]\.[^\n]*\n?/i;
  const introMatch = mentionIntroRe.exec(rem);
  const mentionHeaderRe = /^(?:(@\[[^\]]+\]|\/[A-Za-z0-9_.-]+))\s+is a \[([^\]]+)\]:[ \t]*$/gm;
  if (introMatch) {
    const beforeIntro = rem.slice(0, introMatch.index).trim();
    const afterIntro = rem.slice(introMatch.index + introMatch[0].length);
    const matches = [...afterIntro.matchAll(mentionHeaderRe)];
    if (matches.length > 0) {
      const preamble = afterIntro.slice(0, matches[0]!.index ?? 0).trim();
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i]!;
        const token = m[1]!.trim();
        let typeLabel = m[2]!.trim();
        const bodyStart = (m.index ?? 0) + m[0].length;
        const bodyEnd = i + 1 < matches.length ? (matches[i + 1]!.index ?? afterIntro.length) : afterIntro.length;
        let body = afterIntro.slice(bodyStart, bodyEnd).trim();
        const skillMatch = /^<SKILL>([\s\S]*?)<\/SKILL>$/i.exec(body);
        if (skillMatch?.[1]) {
          body = skillMatch[1].trim();
          if (typeLabel.toLowerCase() === 'slash command') typeLabel = 'Skill';
        }
        mentions.push({
          token,
          typeLabel,
          isQuote: token.toLowerCase() === '@[quote]',
          body,
        });
      }
      rem = [beforeIntro, preamble].filter(Boolean).join('\n\n');
    } else {
      rem = rem.trim();
    }
  }

  const leftover = rem.trim();
  if (leftover) {
    extraBlocks.push({ tag: 'ADDITIONAL_METADATA', content: leftover });
  }
}

/**
 * Splits a raw USER_INPUT payload into the untouched `<USER_REQUEST>` body plus structured
 * mentions/quotes, uploaded image paths, and any remaining non-boilerplate metadata blocks.
 */
export function parseUserInputEnvelope(raw: string): ParsedUserInputEnvelope {
  if (!raw) return { body: '', mentions: [], imagePaths: [], extraBlocks: [] };

  const mentions: UserInputMentionItem[] = [];
  const imagePaths: string[] = [];
  const extraBlocks: UserInputExtraBlock[] = [];

  let body = '';
  let remainder = '';

  const reqRe = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
  const reqMatch = reqRe.exec(raw);
  if (reqMatch) {
    body = reqMatch[1]!.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
    const before = raw.slice(0, reqMatch.index);
    const after = raw.slice(reqMatch.index + reqMatch[0].length);
    remainder = `${before}\n${after}`;
  } else {
    // Handle truncated or unwrapped USER_INPUT gracefully
    const openIdx = raw.search(/<USER_REQUEST>/i);
    if (openIdx >= 0) {
      remainder = raw.slice(0, openIdx);
      body = raw
        .slice(openIdx)
        .replace(/^<USER_REQUEST>/i, '')
        .replace(/^(?:[ \t]*\r?\n)+/, '')
        .replace(/(?:\r?\n[ \t]*)+$/, '');
    } else {
      // No <USER_REQUEST> wrapper: strip known outer metadata blocks into remainder
      let stripped = raw;
      const metaBlocks: string[] = [];
      stripped = stripped.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, (m) => {
        metaBlocks.push(m);
        return '';
      });
      stripped = stripped.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, (m) => {
        metaBlocks.push(m);
        return '';
      });
      body = stripped
        .replace(/<\/?CONTEXT_SUMMARY>/gi, '')
        .replace(/^(?:[ \t]*\r?\n)+/, '')
        .replace(/(?:\r?\n[ \t]*)+$/, '');
      remainder = metaBlocks.join('\n');
    }
  }

  // Parse all <ADDITIONAL_METADATA> blocks from remainder (including unclosed truncated tail)
  let rest = remainder.replace(/<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/gi, (_full, inner: string) => {
    parseAdditionalMetadataBlock(inner, mentions, imagePaths, extraBlocks);
    return '';
  });
  rest = rest.replace(/<ADDITIONAL_METADATA>([\s\S]*)$/i, (_full, inner: string) => {
    parseAdditionalMetadataBlock(inner, mentions, imagePaths, extraBlocks);
    return '';
  });

  // Extract any other top-level <TAG_NAME>...</TAG_NAME> blocks (e.g. USER_SETTINGS_CHANGE, CONTEXT_SUMMARY, SKILL)
  rest = rest.replace(/<([A-Z][A-Z0-9_]{1,40})>([\s\S]*?)<\/\1>/g, (_full, tag: string, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) {
      extraBlocks.push({ tag, content: trimmed });
    }
    return '';
  });

  const stray = rest.trim();
  if (stray) {
    extraBlocks.push({ tag: 'METADATA', content: stray });
  }

  return { body, mentions, imagePaths, extraBlocks };
}

export function prepareMarkdownContent(raw: string, stepOrCategory?: string): string {
  if (!raw) return raw;
  const kind = stepOrCategory?.toLowerCase();
  if (kind !== 'user_input') return raw;
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  if (reqMatch?.[1] !== undefined) {
    return reqMatch[1].replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
  }
  let out = raw;
  out = out.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  out = out.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  out = out.replace(/<\/?USER_REQUEST>/gi, '');
  out = out.replace(/<\/?CONTEXT_SUMMARY>/gi, '');
  return out.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
}

const DEFAULT_MD_STEPS = new Set(['PLANNER_RESPONSE', 'CHECKPOINT', 'USER_INPUT']);
const DEFAULT_MD_CATEGORIES = new Set([
  'skills',
  'checkpoint_summary',
  'rules',
  'assistant_text',
  'user_input',
  'thinking',
]);

export function isDefaultMarkdownStep(stepType: string): boolean {
  return DEFAULT_MD_STEPS.has(stepType);
}

export function isDefaultMarkdownContextCategory(category: string): boolean {
  return DEFAULT_MD_CATEGORIES.has(category);
}

export function estimateContentTokens(text: string): number {
  if (!text) return 1;
  return Math.max(1, Math.round(text.length / 4));
}

const MD_BRAIN_APP_DATA_RE = /(?:^|[/\\])antigravity(?:-cli)?[/\\]brain[/\\](.+)$/i;
const MD_BRAIN_UUID_RE = /(?:^|[/\\])brain[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[/\\].+)$/i;
const MD_BRAIN_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

/**
 * Rewrites embedded local/file:// brain image paths inside rendered Markdown
 * into safe `/api/media?path=<brain-relative>` URLs without mutating raw text.
 */
export function rewriteBrainImageSrc(rawSrc: string, basePath: string): string | null {
  if (!rawSrc || typeof rawSrc !== 'string') return null;
  const trimmed = rawSrc.trim();
  if (!trimmed || trimmed.includes('\0')) return null;

  if (/^(?:https?:|data:|blob:)/i.test(trimmed)) return null;

  const cleanBase = basePath.replace(/\/+$/, '');
  if (
    trimmed.startsWith('/api/media') ||
    (cleanBase && trimmed.startsWith(`${cleanBase}/api/media`))
  ) {
    return null;
  }

  let candidate = trimmed;
  if (/^file:\/\/\/[A-Za-z]:/i.test(candidate)) {
    candidate = candidate.slice(8);
  } else if (/^file:\/\//i.test(candidate)) {
    candidate = candidate.slice(7);
  }

  const m = MD_BRAIN_APP_DATA_RE.exec(candidate) ?? MD_BRAIN_UUID_RE.exec(candidate);
  if (!m?.[1]) return null;

  const relPath = m[1].replace(/\\/g, '/');
  if (!relPath || relPath.startsWith('/') || relPath.includes('\0')) return null;
  if (relPath.split('/').some((seg) => seg === '..')) return null;
  if (!MD_BRAIN_IMAGE_EXT_RE.test(relPath)) return null;

  return `${cleanBase}/api/media?path=${encodeURIComponent(relPath)}`;
}
