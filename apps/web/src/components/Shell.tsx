import {
  Activity,
  BarChart3,
  MessageSquare,
  Moon,
  Network,
  Search,
  Server,
  Sun,
} from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { prefetch } from '../lib/api';
import type { StreamStatus } from '../lib/sse';
import { useColorScheme } from '../lib/theme';
import { CommandSearchDialog } from './CommandSearchDialog';
import { StatusDot } from './StatusDot';

interface ShellProps {
  streamStatus: StreamStatus;
  streamVersion: number;
  children: ReactNode;
}

function getPrefetchPath(to: string): string {
  if (to === '/') {
    const saved = (() => {
      try { return localStorage.getItem('agy-pulse-range') || '7d'; } catch { return '7d'; }
    })();
    return `/api/pulse?range=${encodeURIComponent(saved)}`;
  }
  if (to === '/sessions') return '/api/conversations?includeSubagents=true';
  if (to === '/swarms') return '/api/swarms';
  if (to === '/analytics') {
    const saved = (() => {
      try { return localStorage.getItem('agy-analytics-window') || '24h'; } catch { return '24h'; }
    })();
    return `/api/analytics?window=${encodeURIComponent(saved)}&tzOffsetMin=${new Date().getTimezoneOffset()}`;
  }
  return '/api/health';
}

function preloadRouteChunk(to: string): void {
  if (to === '/swarms') void import('../pages/SwarmsPage');
  else if (to === '/analytics') void import('../pages/AnalyticsPage');
  else if (to === '/system') void import('../pages/SystemPage');
}

const NAV_ITEMS = [
  { to: '/', label: 'Pulse', icon: Activity, end: true },
  { to: '/sessions', label: 'Sessions', icon: MessageSquare, end: false },
  { to: '/swarms', label: 'Swarms', icon: Network, end: false },
  { to: '/analytics', label: 'Analytics', icon: BarChart3, end: false },
  { to: '/system', label: 'System', icon: Server, end: false },
];

export function Shell({ streamStatus, streamVersion, children }: ShellProps) {
  const { scheme, toggle } = useColorScheme();
  const [searchOpen, setSearchOpen] = useState(false);
  const hoverTimerRef = useRef<number | null>(null);

  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKey);

    // Preload small lazy route chunks during idle time so first click never flashes Suspense fallback
    const preloadAllLazyRoutes = () => {
      void import('../pages/SwarmsPage');
      void import('../pages/AnalyticsPage');
      void import('../pages/SystemPage');
    };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let idleId: number | null = null;
    let timeoutId: number | null = null;
    if (typeof w.requestIdleCallback === 'function') {
      idleId = w.requestIdleCallback(preloadAllLazyRoutes);
    } else {
      timeoutId = window.setTimeout(preloadAllLazyRoutes, 600);
    }

    return () => {
      window.removeEventListener('keydown', onKey);
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
      if (idleId !== null && typeof w.cancelIdleCallback === 'function') w.cancelIdleCallback(idleId);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, []);

  // FR #4: Preload lazy route chunk immediately (0ms); keep 70ms intent delay for API data prefetch
  const schedulePrefetch = (to: string) => {
    preloadRouteChunk(to);
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => {
      prefetch(getPrefetchPath(to), streamVersion);
    }, 70);
  };

  const cancelPrefetch = () => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  return (
    <div className="min-h-dvh flex flex-col md:flex-row" style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg)' }}>
      {/* Desktop Sidebar */}
      <aside
        className="hidden md:flex md:flex-col md:w-56 md:shrink-0 md:sticky md:top-0 md:h-dvh border-r"
        style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
      >
        <div className="flex items-center justify-between gap-2 px-4 py-3.5 border-b" style={{ borderColor: 'var(--agy-border)' }}>
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="w-6 h-6 rounded-md flex items-center justify-center shrink-0 text-[12px] font-bold"
              style={{ background: 'var(--agy-primary-soft)', color: 'var(--agy-primary)' }}
            >
              A
            </span>
            <span className="font-semibold text-[14px] tracking-tight truncate">agy-dashboard</span>
          </div>
          <StatusDot status={streamStatus} />
        </div>

        <div className="p-2.5">
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[12.5px] border transition-colors cursor-pointer"
            style={{
              background: 'var(--agy-bg)',
              borderColor: 'var(--agy-border)',
              color: 'var(--agy-fg-muted)',
            }}
          >
            <span className="flex items-center gap-2">
              <Search className="w-3.5 h-3.5" />
              Search…
            </span>
            <kbd className="text-[10.5px] px-1 py-0.5 rounded font-mono" style={{ background: 'var(--agy-elevated)' }}>
              {isMac ? '⌘K' : 'Ctrl K'}
            </kbd>
          </button>
        </div>

        <nav className="flex-1 px-2 py-1 space-y-0.5" aria-label="Primary navigation">
          {NAV_ITEMS.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              onMouseEnter={() => preloadRouteChunk(to)}
              onPointerDown={() => preloadRouteChunk(to)}
              onPointerEnter={() => schedulePrefetch(to)}
              onPointerLeave={cancelPrefetch}
              onFocus={() => schedulePrefetch(to)}
              onBlur={cancelPrefetch}
              className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-[13px] font-medium transition-colors"
              style={({ isActive }) => ({
                background: isActive ? 'var(--agy-primary-soft)' : 'transparent',
                color: isActive ? 'var(--agy-primary)' : 'var(--agy-fg-2)',
              })}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        <div
          className="px-3 py-3 border-t flex items-center justify-between gap-2"
          style={{ borderColor: 'var(--agy-border)' }}
        >
          <span className="text-[11px] flex items-center gap-1.5" style={{ color: 'var(--agy-fg-muted)' }}>
            <StatusDot status={streamStatus} label={streamStatus} />
          </span>
          <button
            type="button"
            onClick={toggle}
            className="p-1.5 rounded-md transition-colors cursor-pointer"
            style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-2)' }}
            aria-label={`Switch to ${scheme === 'dark' ? 'light' : 'dark'} theme`}
            title={`Switch to ${scheme === 'dark' ? 'light' : 'dark'} theme`}
          >
            {scheme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>
        </div>
      </aside>

      {/* Mobile Top Header */}
      <header
        className="md:hidden sticky top-0 z-20 flex items-center justify-between gap-2 px-3.5 py-2.5 border-b"
        style={{
          background: 'color-mix(in srgb, var(--agy-card) 92%, transparent)',
          backdropFilter: 'blur(8px)',
          borderColor: 'var(--agy-border)',
        }}
      >
        <div className="flex items-center gap-2">
          <span
            className="w-6 h-6 rounded-md flex items-center justify-center text-[12px] font-bold"
            style={{ background: 'var(--agy-primary-soft)', color: 'var(--agy-primary)' }}
          >
            A
          </span>
          <span className="font-semibold text-[14px]">agy-dashboard</span>
          <StatusDot status={streamStatus} />
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            className="p-2 rounded-lg"
            style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-2)' }}
            aria-label="Search"
          >
            <Search className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={toggle}
            className="p-2 rounded-lg"
            style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-2)' }}
            aria-label={`Switch to ${scheme === 'dark' ? 'light' : 'dark'} theme`}
          >
            {scheme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 min-w-0 pb-20 md:pb-6">{children}</main>

      {/* Mobile Bottom Nav */}
      <nav
        className="md:hidden fixed bottom-0 inset-x-0 z-20 border-t grid grid-cols-5 safe-pb"
        style={{
          background: 'color-mix(in srgb, var(--agy-card) 95%, transparent)',
          backdropFilter: 'blur(8px)',
          borderColor: 'var(--agy-border)',
        }}
        aria-label="Mobile navigation"
      >
        {NAV_ITEMS.map(({ to, label, icon: Icon, end }) => (
          <NavLink
            key={to}
            to={to}
            end={end}
            onMouseEnter={() => preloadRouteChunk(to)}
            onPointerDown={() => preloadRouteChunk(to)}
            onPointerEnter={() => schedulePrefetch(to)}
            onPointerLeave={cancelPrefetch}
            onFocus={() => schedulePrefetch(to)}
            onBlur={cancelPrefetch}
            className="flex flex-col items-center justify-center gap-0.5 py-2 text-[10.5px] font-medium"
            style={({ isActive }) => ({
              color: isActive ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
            })}
          >
            <Icon className="w-4.5 h-4.5" />
            <span>{label}</span>
          </NavLink>
        ))}
      </nav>

      <CommandSearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} />
    </div>
  );
}
