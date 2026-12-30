interface StatusDotProps {
  status: 'running' | 'working' | 'delegating' | 'idle' | 'waiting' | 'killed' | 'stuck' | 'error' | 'quota' | 'live' | 'reconnecting' | 'paused';
  label?: string;
  title?: string;
}

const COLOR_MAP: Record<StatusDotProps['status'], string> = {
  running: 'var(--agy-success)',
  working: 'var(--agy-success)',
  live: 'var(--agy-success)',
  delegating: 'var(--agy-info)',
  idle: 'var(--agy-fg-faint)',
  waiting: 'var(--agy-warning)',
  reconnecting: 'var(--agy-warning)',
  paused: 'var(--agy-fg-faint)',
  stuck: 'var(--agy-warning)',
  killed: 'var(--agy-fg-faint)',
  error: 'var(--agy-error)',
  quota: 'var(--agy-error)',
};

export function StatusDot({ status, label, title }: StatusDotProps) {
  const pulse = status === 'running' || status === 'working' || status === 'delegating' || status === 'reconnecting';
  return (
    <span
      className="inline-flex items-center gap-1.5 shrink-0"
      title={title || label || (status === 'delegating' ? 'Subagent running' : status)}
    >
      <span className="w-2.5 h-2.5 inline-flex items-center justify-center shrink-0">
        {status === 'killed' ? (
          <svg
            width="10"
            height="10"
            viewBox="0 0 10 10"
            aria-hidden="true"
            className="block"
          >
            <circle
              cx="5"
              cy="5"
              r="3.6"
              pathLength={12}
              fill="none"
              stroke="var(--agy-fg-faint)"
              strokeWidth="1.4"
              strokeDasharray="1.1 0.9"
            />
          </svg>
        ) : (
          <span
            className={`w-2 h-2 rounded-full block ${pulse ? 'agy-pulse-dot' : ''}`}
            style={{ background: COLOR_MAP[status] }}
          />
        )}
      </span>
      {label && <span className="text-[11.5px] capitalize" style={{ color: 'var(--agy-fg-muted)' }}>{label}</span>}
    </span>
  );
}
