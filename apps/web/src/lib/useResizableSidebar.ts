import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from 'react';

interface UseResizableSidebarOptions {
  storageKey: string;
  minPx?: number;
  maxPx?: number;
  maxViewportRatio?: number;
}

function readSavedWidth(storageKey: string, minPx: number, maxPx: number): number | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n)) return null;
    return Math.max(minPx, Math.min(maxPx, n));
  } catch {
    return null;
  }
}

export function useResizableSidebar<T extends HTMLElement = HTMLDivElement>({
  storageKey,
  minPx = 280,
  maxPx = 600,
  maxViewportRatio = 0.55,
}: UseResizableSidebarOptions) {
  const paneRef = useRef<T>(null);
  const [width, setWidth] = useState<number | null>(() => readSavedWidth(storageKey, minPx, maxPx));
  const [isDragging, setIsDragging] = useState(false);
  const [isDesktop, setIsDesktop] = useState(
    () => (typeof window !== 'undefined' ? window.innerWidth >= 768 : true),
  );
  const dragStateRef = useRef<{ startX: number; startWidth: number; pointerId: number } | null>(null);
  const latestWidthRef = useRef<number | null>(width);
  latestWidthRef.current = width;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 768px)');
    const onChange = () => setIsDesktop(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const clampWidth = useCallback(
    (px: number) => {
      const vpCap = typeof window !== 'undefined' ? Math.floor(window.innerWidth * maxViewportRatio) : maxPx;
      const hi = Math.max(minPx, Math.min(maxPx, vpCap));
      return Math.round(Math.max(minPx, Math.min(hi, px)));
    },
    [minPx, maxPx, maxViewportRatio],
  );

  const persistWidth = useCallback(
    (next: number | null) => {
      try {
        if (next === null) localStorage.removeItem(storageKey);
        else localStorage.setItem(storageKey, String(next));
      } catch {
        // ignore storage errors
      }
    },
    [storageKey],
  );

  useEffect(() => {
    return () => {
      if (dragStateRef.current) {
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
      }
    };
  }, []);

  const onPointerDown = useCallback((e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const pane = paneRef.current;
    if (!pane) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const startWidth = pane.getBoundingClientRect().width;
    dragStateRef.current = { startX: e.clientX, startWidth, pointerId: e.pointerId };
    setIsDragging(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  }, []);

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const next = clampWidth(drag.startWidth + (e.clientX - drag.startX));
      setWidth(next);
    },
    [clampWidth],
  );

  const finishDrag = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      dragStateRef.current = null;
      setIsDragging(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      persistWidth(latestWidthRef.current);
    },
    [persistWidth],
  );

  const onDoubleClick = useCallback(() => {
    setWidth(null);
    persistWidth(null);
  }, [persistWidth]);

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const cur = latestWidthRef.current ?? paneRef.current?.getBoundingClientRect().width ?? 360;
        const next = clampWidth(cur + (e.key === 'ArrowRight' ? 24 : -24));
        setWidth(next);
        persistWidth(next);
      } else if (e.key === 'Home') {
        e.preventDefault();
        setWidth(null);
        persistWidth(null);
      }
    },
    [clampWidth, persistWidth],
  );

  return {
    paneRef,
    width,
    isDesktop,
    isDragging,
    handleProps: {
      role: 'separator' as const,
      'aria-orientation': 'vertical' as const,
      'aria-label': 'Resize sidebar',
      tabIndex: 0,
      title: 'Drag to resize · Double-click to reset',
      onPointerDown,
      onPointerMove,
      onPointerUp: finishDrag,
      onPointerCancel: finishDrag,
      onDoubleClick,
      onKeyDown,
    },
  };
}
