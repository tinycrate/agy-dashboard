import { ChevronDown, ChevronRight } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { getBasePath } from '../lib/api';
import type { ParsedUserInputEnvelope } from '../lib/markdownHelpers';

interface UserInputExtrasProps {
  envelope: ParsedUserInputEnvelope;
  mediaPaths?: string[];
  onOpenImage?: (src: string, caption: string) => void;
}

/**
 * Renders structured non-body metadata extracted from a USER_INPUT envelope:
 * - Uploaded image thumbnails (opening in LightboxDialog)
 * - Collapsed `▸ Quoted` / `▸ Context` cards for `@[Quote]`, `@[conversation]`, `/skill`
 * - Collapsed `▸ Metadata` disclosure for `<USER_SETTINGS_CHANGE>`, `<CONTEXT_SUMMARY>`, or unrecognized tags
 */
export const UserInputExtras = memo(function UserInputExtras({
  envelope,
  mediaPaths,
  onOpenImage,
}: UserInputExtrasProps) {
  const [quotesOpen, setQuotesOpen] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);

  const mergedImagePaths = useMemo(() => {
    const out: string[] = [];
    for (const p of mediaPaths ?? []) {
      if (p && !out.includes(p)) out.push(p);
    }
    for (const p of envelope.imagePaths) {
      if (p && !out.includes(p)) out.push(p);
    }
    return out;
  }, [mediaPaths, envelope.imagePaths]);

  const { mentions, extraBlocks } = envelope;
  if (mergedImagePaths.length === 0 && mentions.length === 0 && extraBlocks.length === 0) {
    return null;
  }

  const quoteCount = mentions.filter((m) => m.isQuote).length;
  const mentionLabel =
    quoteCount === mentions.length
      ? mentions.length === 1
        ? 'Quoted'
        : `Quoted (${mentions.length})`
      : quoteCount === 0
        ? mentions.length === 1
          ? 'Context'
          : `Context (${mentions.length})`
        : `Quoted & context (${mentions.length})`;

  const extraLabel =
    extraBlocks.length === 1
      ? `Metadata · ${extraBlocks[0]!.tag}`
      : `Metadata (${extraBlocks.length})`;

  return (
    <div className="space-y-1.5">
      {mergedImagePaths.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {mergedImagePaths.map((imgPath) => {
            const fileName = imgPath.split('/').pop() || 'attachment';
            const src = `${getBasePath()}/api/media?path=${encodeURIComponent(imgPath)}`;
            return (
              <button
                key={imgPath}
                type="button"
                onClick={() => onOpenImage?.(src, fileName)}
                title={fileName}
                className="rounded-md border overflow-hidden hover:opacity-90 transition-opacity"
                style={{ borderColor: 'var(--agy-border)', background: 'var(--agy-bg)' }}
              >
                <img
                  src={src}
                  alt={fileName}
                  loading="lazy"
                  className="h-14 w-auto max-w-[160px] object-cover block"
                />
              </button>
            );
          })}
        </div>
      )}

      {(mentions.length > 0 || extraBlocks.length > 0) && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-3">
            {mentions.length > 0 && (
              <button
                type="button"
                aria-expanded={quotesOpen}
                onClick={() => setQuotesOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] font-medium hover:underline"
                style={{ color: 'var(--agy-fg-muted)' }}
              >
                {quotesOpen ? (
                  <ChevronDown className="w-3 h-3" style={{ color: 'var(--agy-fg-faint)' }} />
                ) : (
                  <ChevronRight className="w-3 h-3" style={{ color: 'var(--agy-fg-faint)' }} />
                )}
                <span>{mentionLabel}</span>
              </button>
            )}
            {extraBlocks.length > 0 && (
              <button
                type="button"
                aria-expanded={metaOpen}
                onClick={() => setMetaOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] font-medium hover:underline"
                style={{ color: 'var(--agy-fg-faint)' }}
              >
                {metaOpen ? (
                  <ChevronDown className="w-3 h-3" style={{ color: 'var(--agy-fg-faint)' }} />
                ) : (
                  <ChevronRight className="w-3 h-3" style={{ color: 'var(--agy-fg-faint)' }} />
                )}
                <span>{extraLabel}</span>
              </button>
            )}
          </div>

          {quotesOpen && mentions.length > 0 && (
            <div className="space-y-1.5">
              {mentions.map((m, idx) => (
                <div
                  key={`${m.token}:${idx}`}
                  className="rounded-md border border-l-2 px-2.5 py-1.5 space-y-1"
                  style={{
                    background: 'var(--agy-bg)',
                    borderColor: 'var(--agy-border)',
                    borderLeftColor: 'var(--agy-border-strong)',
                  }}
                >
                  <div className="text-[10.5px] font-medium" style={{ color: 'var(--agy-fg-faint)' }}>
                    {m.isQuote ? 'Quote' : `${m.token} · ${m.typeLabel}`}
                  </div>
                  <div
                    className="text-[11.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] max-h-48 overflow-y-auto"
                    style={{ color: 'var(--agy-fg-muted)' }}
                  >
                    {m.body}
                  </div>
                </div>
              ))}
            </div>
          )}

          {metaOpen && extraBlocks.length > 0 && (
            <div className="space-y-1.5">
              {extraBlocks.map((b, idx) => (
                <div
                  key={`${b.tag}:${idx}`}
                  className="rounded-md border px-2.5 py-1.5 space-y-1"
                  style={{
                    background: 'var(--agy-bg)',
                    borderColor: 'var(--agy-border)',
                  }}
                >
                  <div className="text-[10px] font-mono uppercase tracking-wide" style={{ color: 'var(--agy-fg-faint)' }}>
                    {b.tag}
                  </div>
                  <pre
                    className="text-[11px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] font-mono m-0 max-h-56 overflow-y-auto"
                    style={{ color: 'var(--agy-fg-muted)' }}
                  >
                    {b.content}
                  </pre>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
