import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { useMemo } from 'react';

interface MarkdownViewProps {
  content: string;
}

export function MarkdownView({ content }: MarkdownViewProps) {
  const html = useMemo(() => {
    const raw = marked.parse(content, { async: false, gfm: true, breaks: false }) as string;
    return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } });
  }, [content]);

  return (
    <div
      className="agy-prose text-[13.5px] leading-relaxed break-words"
      // Sanitized strictly through DOMPurify above
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
