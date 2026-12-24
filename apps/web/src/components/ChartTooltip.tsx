import type { CSSProperties } from 'react';

export const CHART_TOOLTIP_CONTENT_STYLE: CSSProperties = {
  background: 'var(--agy-elevated)',
  border: '1px solid var(--agy-border-strong)',
  borderRadius: 8,
  fontSize: 12,
  color: 'var(--agy-fg)',
  boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
};

export const CHART_TOOLTIP_ITEM_STYLE: CSSProperties = {
  color: 'var(--agy-fg)',
  padding: '1px 0',
};

export const CHART_TOOLTIP_LABEL_STYLE: CSSProperties = {
  color: 'var(--agy-fg-2)',
  fontWeight: 600,
  marginBottom: 4,
};

export const BAR_CHART_CURSOR = {
  fill: 'var(--agy-hover)',
};
