interface ErrorBannerProps {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}

export function ErrorBanner({ message, onRetry, retryLabel = 'Retry' }: ErrorBannerProps) {
  return (
    <div
      role="alert"
      className="p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3 text-[13px]"
      style={{
        background: 'var(--agy-error-soft)',
        borderColor: 'var(--agy-error)',
        color: 'var(--agy-error)',
      }}
    >
      <span className="min-w-0 break-words">{message}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="px-3 py-1 rounded-lg border text-[12px] font-medium shrink-0"
          style={{
            background: 'var(--agy-card)',
            borderColor: 'var(--agy-border)',
            color: 'var(--agy-fg)',
          }}
        >
          {retryLabel}
        </button>
      )}
    </div>
  );
}
