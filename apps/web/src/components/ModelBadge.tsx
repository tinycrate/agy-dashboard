import { getModelInfo, getShortModelLabel } from '@agy-dashboard/shared';

interface ModelBadgeProps {
  model: string | null | undefined;
  short?: boolean;
}

export function ModelBadge({ model, short = true }: ModelBadgeProps) {
  if (!model) {
    return (
      <span
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium"
        style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-faint)' }}
      >
        —
      </span>
    );
  }
  const info = getModelInfo(model);
  const label = short ? getShortModelLabel(model) : info.displayName;
  return (
    <span
      className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded text-[11px] font-medium whitespace-nowrap border"
      style={{
        background: `color-mix(in srgb, ${info.color} 11%, transparent)`,
        borderColor: `color-mix(in srgb, ${info.color} 26%, transparent)`,
        color: 'var(--agy-fg-2)',
      }}
      title={`${model} (${info.contextLimit.toLocaleString()} ctx)`}
    >
      <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: info.color }} />
      <span>{label}</span>
    </span>
  );
}
