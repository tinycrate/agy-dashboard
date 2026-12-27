interface StatusDotProps {
  status: 'running' | 'working' | 'idle' | 'waiting' | 'killed' | 'stuck' | 'error' | 'quota' | 'live' | 'reconnecting' | 'paused';
  label?: string;
}

const COLOR_MAP: Record<StatusDotProps['status'], string> = {
  running: 'var(--agy-success)',
  working: 'var(--agy-success)',
  live: 'var(--agy-success)',
  idle: 'var(--agy-fg-faint)',
  waiting: 'var(--agy-warning)',
  reconnecting: 'var(--agy-warning)',
  paused: 'var(--agy-fg-faint)',
  stuck: 'var(--agy-warning)',
  killed: 'var(--agy-fg-faint)',
  error: 'var(--agy-error)',
  quota: 'var(--agy-error)',
};

export function StatusDot({ status, label }: StatusDotProps) {
  const pulse = status === 'running' || status === 'working' || status === 'reconnecting';
  return (
    <span className="inline-flex items-center gap-1.5 shrink-0" title={label || status}>
      {status === 'killed' ? (
        <svg
          width="10"
          height="10"
          viewBox="0 0 10 10"
          aria-hidden="true"
          className="shrink-0"
        >
          <circle
            cx="5"
            cy="5"
            r="3.5"
            fill="none"
            stroke="var(--agy-fg-faint)"
            strokeWidth="1.4"
            strokeDasharray="1.8 1.5"
          />
        </svg>
      ) : (
        <span
          className={`w-2 h-2 rounded-full inline-block ${pulse ? 'agy-pulse-dot' : ''}`}
          style={{ background: COLOR_MAP[status] }}
        />
      )}
      {label && <span className="text-[11.5px] capitalize" style={{ color: 'var(--agy-fg-muted)' }}>{label}</span>}
    </span>
  );
}
