import { useEffect, useState } from 'react';

/**
 * Returns `false` immediately when `active` is `false`, and flips to `true`
 * only if `active` remains `true` for at least `delayMs`.
 * Prevents brief 1–2 frame flashes of skeletons, hairlines, or dimming on fast loads.
 */
export function useDelayedFlag(active: boolean, delayMs = 120): boolean {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    const id = window.setTimeout(() => setVisible(true), delayMs);
    return () => window.clearTimeout(id);
  }, [active, delayMs]);

  return active && visible;
}
