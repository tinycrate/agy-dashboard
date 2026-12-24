import { useEffect, useState } from 'react';
import { apiUrl } from './api';

export type StreamStatus = 'live' | 'reconnecting' | 'paused';

/**
 * Connects to /api/stream SSE and automatically disconnects when the mobile
 * or desktop tab is hidden, saving battery & server polling overhead 24/7.
 */
export function useLiveStream(): { status: StreamStatus; version: number } {
  const [status, setStatus] = useState<StreamStatus>('reconnecting');
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let es: EventSource | null = null;
    let retryTimer: number | null = null;
    let backoffMs = 1500;
    let disposed = false;

    const cleanup = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (es) {
        es.close();
        es = null;
      }
    };

    const connect = () => {
      if (disposed || document.visibilityState === 'hidden') return;
      cleanup();
      setStatus('reconnecting');

      es = new EventSource(apiUrl('/api/stream'));
      es.addEventListener('connected', (ev) => {
        backoffMs = 1500;
        setStatus('live');
        try {
          const data = JSON.parse((ev as MessageEvent).data) as { stateVersion?: number };
          if (typeof data.stateVersion === 'number') setVersion(data.stateVersion);
        } catch {
          // ignore
        }
      });

      es.addEventListener('pulse_update', (ev) => {
        backoffMs = 1500;
        setStatus('live');
        try {
          const data = JSON.parse((ev as MessageEvent).data) as { stateVersion?: number };
          if (typeof data.stateVersion === 'number') setVersion(data.stateVersion);
        } catch {
          setVersion((v) => v + 1);
        }
      });

      es.onerror = () => {
        cleanup();
        if (disposed || document.visibilityState === 'hidden') return;
        setStatus('reconnecting');
        retryTimer = window.setTimeout(connect, backoffMs);
        backoffMs = Math.min(15_000, backoffMs * 1.6);
      };
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        cleanup();
        setStatus('paused');
      } else {
        connect();
      }
    };

    connect();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      cleanup();
    };
  }, []);

  return { status, version };
}
