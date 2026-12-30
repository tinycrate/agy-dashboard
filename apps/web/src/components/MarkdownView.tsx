import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { memo, useMemo } from 'react';
import { getBasePath } from '../lib/api';
import { escapeUnknownXmlTags, rewriteBrainImageSrc } from '../lib/markdownHelpers';

interface MarkdownViewProps {
  content: string;
  compact?: boolean;
}

const HOOK_REGISTERED_KEY = '__agyDomPurifyExternalLinkHookRegistered';

function ensureExternalLinkHook(): void {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_REGISTERED_KEY]) return;
  g[HOOK_REGISTERED_KEY] = true;
  DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    if (node.tagName === 'IMG' && data.attrName === 'src' && data.attrValue) {
      const rewritten = rewriteBrainImageSrc(data.attrValue, getBasePath());
      if (rewritten) {
        data.attrValue = rewritten;
      }
    }
  });
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.hasAttribute('href')) {
      const href = node.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    }
    if (node.tagName === 'IMG' && node.hasAttribute('src')) {
      const src = node.getAttribute('src') || '';
      if (src.includes('/api/media?path=') && !node.hasAttribute('loading')) {
        node.setAttribute('loading', 'lazy');
      }
    }
  });
}

ensureExternalLinkHook();

export const MarkdownView = memo(function MarkdownView({
  content,
  compact = false,
}: MarkdownViewProps) {
  const html = useMemo(() => {
    const safeInput = escapeUnknownXmlTags(content);
    const raw = marked.parse(safeInput, { async: false, gfm: true, breaks: false }) as string;
    return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } });
  }, [content]);

  return (
    <div
      className={`agy-prose ${compact ? 'agy-prose-compact text-[12px] leading-[1.64]' : 'text-[13px] leading-relaxed'} break-words`}
      // Sanitized strictly through DOMPurify with afterSanitizeAttributes hook above
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});
