import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { memo, useMemo } from 'react';

interface MarkdownViewProps {
  content: string;
  compact?: boolean;
}

export const MarkdownView = memo(function MarkdownView({
  content,
  compact = false,
}: MarkdownViewProps) {
  const html = useMemo(() => {
    const raw = marked.parse(content, { async: false, gfm: true, breaks: false }) as string;
    const clean = DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } });
    if (typeof DOMParser === 'undefined') return clean;
    const doc = new DOMParser().parseFromString(clean, 'text/html');
    for (const a of doc.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
    }
    return doc.body.innerHTML;
  }, [content]);

  return (
    <div
      className={`agy-prose ${compact ? 'agy-prose-compact text-[12.5px] leading-normal' : 'text-[13.5px] leading-relaxed'} break-words`}
      // Sanitized strictly through DOMPurify above
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});
