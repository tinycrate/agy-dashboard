import { X } from 'lucide-react';
import { useEffect, useRef } from 'react';

interface LightboxDialogProps {
  open: boolean;
  src: string;
  caption?: string;
  onClose: () => void;
}

export function LightboxDialog({ open, src, caption, onClose }: LightboxDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback light-dismiss for browsers without closedBy (e.g. Safari)
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    const onClick = (ev: MouseEvent) => {
      if (ev.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      const inside = r.top <= ev.clientY && ev.clientY <= r.bottom && r.left <= ev.clientX && ev.clientX <= r.right;
      if (!inside) dialog.close();
    };
    dialog.addEventListener('click', onClick);
    return () => dialog.removeEventListener('click', onClick);
  }, []);

  return (
    <dialog
      ref={ref}
      className="lightbox-dialog w-fit m-auto"
      aria-label={caption || 'Image preview'}
      onClose={onClose}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="flex flex-col max-h-[90dvh]">
        <div
          className="flex items-center justify-between gap-4 px-4 py-2.5 border-b"
          style={{ borderColor: 'var(--agy-border)' }}
        >
          <span className="text-[13px] truncate" style={{ color: 'var(--agy-fg-2)' }}>
            {caption || 'Preview'}
          </span>
          <form method="dialog">
            <button
              type="submit"
              className="p-1.5 rounded-md transition-colors hover:opacity-80"
              style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg)' }}
              aria-label="Close preview"
              autoFocus
            >
              <X className="w-4 h-4" />
            </button>
          </form>
        </div>
        <div className="p-3 overflow-auto flex items-center justify-center" style={{ background: 'var(--agy-bg)' }}>
          {src && (
            <img
              src={src}
              alt={caption || 'Preview image'}
              className="max-w-full max-h-[78dvh] object-contain rounded"
            />
          )}
        </div>
      </div>
    </dialog>
  );
}
