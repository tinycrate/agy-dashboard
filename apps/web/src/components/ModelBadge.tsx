import { getModelInfo, getShortModelLabel } from '@agy-dashboard/shared';
import { useModelCatalog } from '../lib/modelCatalog';

interface ModelBadgeProps {
  model: string | null | undefined;
  short?: boolean;
}

export function ModelBadge({ model, short = true }: ModelBadgeProps) {
  useModelCatalog(); // re-render if catalog/overrides update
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
        background: `color-mix(in srgb, ${info.color} 12%, transparent)`,
        borderColor: `color-mix(in srgb, ${info.color} 32%, transparent)`,
        color: 'var(--agy-fg-2)',
      }}
      title={`${model} (${info.contextLimit.toLocaleString()} ctx · ${info.source})`}
    >
      <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: info.color }} />
      <span>{label}</span>
    </span>
  );
}
