export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand for plain HTTP origins (e.g. tailcat)
    }
  }
  if (typeof document === 'undefined') return false;
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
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

export function prepareMarkdownContent(raw: string, stepOrCategory?: string): string {
  if (!raw) return raw;
  const kind = stepOrCategory?.toLowerCase();
  if (kind !== 'user_input') return raw;
  let out = raw;
  out = out.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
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
  return Math.max(1, Math.round(text.length / 4));
}
