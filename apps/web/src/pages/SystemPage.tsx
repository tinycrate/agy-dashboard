import type { SystemHealthResponse } from '@agy-dashboard/shared';
import {
  AlertTriangle,
  Database,
  FolderOpen,
  Plug,
  Radio,
  Server,
  ShieldCheck,
  Wifi,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { ErrorBanner } from '../components/ErrorBanner';
import { StatusDot } from '../components/StatusDot';
import { apiFetch, apiFetchSWR, getCached } from '../lib/api';
import { formatBytes, formatRelativeTime, formatShortDateTime, formatUptime } from '../lib/format';
import { useDelayedFlag } from '../lib/useDelayedFlag';

interface SystemPageProps {
  streamVersion: number;
}

export function SystemPage({ streamVersion }: SystemPageProps) {
  const endpoint = '/api/health';
  const [data, setData] = useState<SystemHealthResponse | null>(() => getCached<SystemHealthResponse>(endpoint));
  const [loading, setLoading] = useState<boolean>(() => !getCached<SystemHealthResponse>(endpoint));
  const [error, setError] = useState<string | null>(null);
  const [crashError, setCrashError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [crashView, setCrashView] = useState<{ name: string; content: string } | null>(null);
  const [showRawLog, setShowRawLog] = useState(false);
  const showInitialSkeleton = useDelayedFlag(loading && !data, 120);

  useEffect(() => {
    const cached = getCached<SystemHealthResponse>(endpoint);
    if (cached) {
      setData(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    let active = true;
    apiFetchSWR<SystemHealthResponse>(endpoint, streamVersion)
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(String(err));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [streamVersion, retryCount]);

  const openCrash = async (name: string) => {
    setCrashError(null);
    try {
      const res = await apiFetch<{ name: string; content: string }>(`/api/health/crashes/${encodeURIComponent(name)}`);
      setCrashView(res);
    } catch (err) {
      setCrashError(`Failed to load crash log ${name}: ${(err as Error).message}`);
    }
  };

  if (error && !data) {
    return (
      <div className="p-4 md:p-6 2xl:px-8 agy-page-shell">
        <ErrorBanner
          message={`Failed to load system health: ${error}`}
          onRetry={() => {
            setError(null);
            setLoading(true);
            setRetryCount((c) => c + 1);
          }}
        />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="p-4 md:p-6 2xl:px-8 agy-page-shell min-h-[256px]">
        {showInitialSkeleton && (
          <div className="h-64 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
        )}
      </div>
    );
  }

  const realCrashCount = data.crashes.filter((c) => !c.isEmptySink && c.sizeBytes > 0).length;
  const activeMcp = data.mcpServers.filter((m) => m.status === 'active');
  const staleMcp = data.mcpServers.filter((m) => m.status !== 'active');

  return (
    <div className="p-4 md:p-6 2xl:px-8 agy-page-shell space-y-5">
      <div>
        <h1 className="text-[20px] font-semibold tracking-tight">System &amp; Remote Control Health</h1>
        <p className="text-[12.5px]" style={{ color: 'var(--agy-fg-muted)' }}>
          Daemon diagnostics, WebRTC / Boq WebChannel status, read-only collector metrics, projects, and MCP inventory.
        </p>
      </div>

      {/* Top 3 cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="p-4 rounded-xl border space-y-2" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold flex items-center gap-1.5"><Server className="w-4 h-4" /> Daemon</span>
            <StatusDot status={data.daemon.online ? 'live' : 'error'} label={data.daemon.online ? 'online' : 'offline'} />
          </div>
          <dl className="grid grid-cols-2 gap-y-1.5 text-[12.5px]">
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Version</dt><dd className="text-right font-mono">{data.daemon.version ?? '—'}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Hostname</dt><dd className="text-right font-mono">{data.daemon.hostname ?? '—'}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Mode</dt><dd className="text-right">{data.daemon.mode ?? '—'}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>PID</dt><dd className="text-right tabular-nums">{data.daemon.pid ?? '—'}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Uptime</dt><dd className="text-right tabular-nums">{formatUptime(data.daemon.uptimeSec)}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Presence locks</dt><dd className="text-right tabular-nums">{data.presenceCount}</dd>
          </dl>

          {/* Bug #1: Show update_status.json timestamp & applied-since-restart / pendingVersion badge */}
          {data.updater.message && (
            <div className="pt-2 border-t text-[11.5px] space-y-1" style={{ borderColor: 'var(--agy-border)', color: 'var(--agy-fg-muted)' }}>
              <div className="flex flex-wrap items-center gap-1.5">
                <span>Updater: {data.updater.message}</span>
                {data.updater.appliedByRestart ? (
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-medium" style={{ background: 'var(--agy-success-soft)', color: 'var(--agy-success)' }}>
                    applied since restart
                  </span>
                ) : data.updater.pendingVersion ? (
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-medium font-mono" style={{ background: 'var(--agy-warning-soft)', color: 'var(--agy-warning)' }}>
                    v{data.daemon.version ?? '?'} → v{data.updater.pendingVersion} pending restart
                  </span>
                ) : null}
              </div>
              {data.updater.updatedAt && (
                <div className="text-[10.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                  Status file mtime: {formatShortDateTime(data.updater.updatedAt)}
                </div>
              )}
            </div>
          )}

          {/* FR #9: Environment fallback warnings */}
          {data.remoteControl.environmentWarnings.length > 0 && (
            <div className="pt-2 border-t flex flex-wrap gap-1.5" style={{ borderColor: 'var(--agy-border)' }}>
              {data.remoteControl.environmentWarnings.map((w) => (
                <span
                  key={w.kind}
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                  style={{ background: 'var(--agy-warning-soft)', color: 'var(--agy-warning)' }}
                  title={`${w.detail} (${formatShortDateTime(w.timestamp)})`}
                >
                  {w.label}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="p-4 rounded-xl border space-y-2" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold flex items-center gap-1.5">
              {data.remoteControl.transport === 'webrtc' ? <Wifi className="w-4 h-4" /> : <Radio className="w-4 h-4" />}
              Remote Control
            </span>
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-medium"
              style={{
                background:
                  data.remoteControl.transport === 'webrtc'
                    ? 'var(--agy-success-soft)'
                    : data.remoteControl.transport === 'webchannel'
                      ? 'var(--agy-warning-soft)'
                      : 'var(--agy-elevated)',
                color:
                  data.remoteControl.transport === 'webrtc'
                    ? 'var(--agy-success)'
                    : data.remoteControl.transport === 'webchannel'
                      ? 'var(--agy-warning)'
                      : 'var(--agy-fg-muted)',
              }}
            >
              {data.remoteControl.transport}
            </span>
          </div>
          <dl className="grid grid-cols-2 gap-y-1.5 text-[12.5px]">
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Mesh sessions</dt>
            <dd className="text-right tabular-nums">{data.remoteControl.activeMeshSessions}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Quota / 429 lines</dt>
            <dd className="text-right tabular-nums" style={{ color: data.remoteControl.quotaErrors.length > 0 ? 'var(--agy-error)' : 'inherit' }}>
              {data.remoteControl.quotaErrors.length}
            </dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Stream timeouts</dt>
            <dd className="text-right tabular-nums" style={{ color: data.remoteControl.streamTimeouts.length > 0 ? 'var(--agy-warning)' : 'inherit' }}>
              {data.remoteControl.streamTimeouts.length}
            </dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Last log event</dt>
            <dd className="text-right">{formatRelativeTime(data.remoteControl.lastEventAt)}</dd>
          </dl>
        </div>

        <div className="p-4 rounded-xl border space-y-2" style={{ background: 'var(--agy-card)' }}>
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold flex items-center gap-1.5"><Database className="w-4 h-4" /> Dashboard Collector</span>
            <span className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--agy-success)' }}>
              <ShieldCheck className="w-3.5 h-3.5" /> read-only
            </span>
          </div>
          <dl className="grid grid-cols-2 gap-y-1.5 text-[12.5px]">
            <dt style={{ color: 'var(--agy-fg-muted)' }}>SQLite Mode</dt><dd className="text-right font-mono">{data.collector.sqliteMode}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Conversations</dt><dd className="text-right tabular-nums">{data.collector.conversationsIndexed}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Swarms</dt><dd className="text-right tabular-nums">{data.collector.swarmsIndexed}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Sidecar RSS</dt><dd className="text-right tabular-nums">{data.collector.memoryRssMb} MB</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Uptime</dt><dd className="text-right tabular-nums">{formatUptime(data.collector.uptimeSec)}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Soft Compact</dt><dd className="text-right tabular-nums">{(data.collector.softCompactionLimit / 1000).toFixed(0)}K</dd>
          </dl>
        </div>
      </div>

      {/* Recent cli.log Events & Raw Tail (Bug #16: shows resolved activeLogFile) */}
      <section className="p-4 rounded-xl border space-y-3" style={{ background: 'var(--agy-card)' }}>
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <h2 className="text-[14px] font-semibold">Remote Control Events (daemon log tail)</h2>
            {data.remoteControl.activeLogFile && (
              <div className="text-[11px] font-mono" style={{ color: 'var(--agy-fg-faint)' }}>
                Source: log/{data.remoteControl.activeLogFile}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setShowRawLog((v) => !v)}
            className="px-2.5 py-1 rounded-md text-[11.5px] border cursor-pointer"
            style={{ background: 'var(--agy-elevated)', borderColor: 'var(--agy-border)' }}
          >
            {showRawLog ? 'Show parsed events' : 'Show raw tail'}
          </button>
        </div>

        {showRawLog ? (
          <pre className="p-3 rounded-lg text-[11px] max-h-80 overflow-auto whitespace-pre-wrap" style={{ background: 'var(--agy-bg)' }}>
            {data.remoteControl.rawTail.join('\n') || '(no cli.log tail available)'}
          </pre>
        ) : (
          <div className="divide-y max-h-80 overflow-y-auto" style={{ borderColor: 'var(--agy-border)' }}>
            {data.remoteControl.recentEvents.length === 0 && (
              <div className="py-6 text-center text-[13px]" style={{ color: 'var(--agy-fg-faint)' }}>
                No parsed transport or error events in recent log tail.
              </div>
            )}
            {data.remoteControl.recentEvents.map((ev, i) => (
              <div key={i} className="py-2 flex items-start gap-2.5 text-[12px]">
                <span
                  className="px-1.5 py-0.5 rounded text-[10px] uppercase font-medium shrink-0 mt-0.5"
                  style={{
                    background:
                      ev.kind === 'quota' || ev.kind === 'error'
                        ? 'var(--agy-error-soft)'
                        : ev.kind === 'timeout'
                          ? 'var(--agy-warning-soft)'
                          : ev.kind === 'webrtc'
                            ? 'var(--agy-success-soft)'
                            : 'var(--agy-elevated)',
                    color:
                      ev.kind === 'quota' || ev.kind === 'error'
                        ? 'var(--agy-error)'
                        : ev.kind === 'timeout'
                          ? 'var(--agy-warning)'
                          : ev.kind === 'webrtc'
                            ? 'var(--agy-success)'
                            : 'var(--agy-fg-muted)',
                  }}
                >
                  {ev.kind}
                </span>
                <span className="flex-1 min-w-0 break-words font-mono text-[11.5px]" style={{ color: 'var(--agy-fg-2)' }}>
                  {ev.message}
                </span>
                <span className="text-[11px] tabular-nums shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
                  {formatShortDateTime(ev.timestamp)}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Projects, Settings, MCP */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
          <h2 className="text-[14px] font-semibold flex items-center gap-1.5"><FolderOpen className="w-4 h-4" /> Projects ({data.projects.length})</h2>
          <div className="space-y-2 max-h-80 overflow-y-auto overscroll-contain pr-1">
            {data.projects.map((p) => (
              <div key={p.id} className="p-2.5 rounded-lg" style={{ background: 'var(--agy-bg)' }}>
                <div className="flex items-center justify-between text-[12.5px] font-medium">
                  <span>{p.name}</span>
                  <span className="text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>{p.conversationCount} chats</span>
                </div>
                {p.folderUris.map((u) => (
                  <div key={u} className="text-[11px] font-mono truncate" style={{ color: 'var(--agy-fg-muted)' }} title={u}>{u}</div>
                ))}
              </div>
            ))}
          </div>
        </section>

        <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
          <h2 className="text-[14px] font-semibold">CLI Settings &amp; Plugins</h2>
          <dl className="grid grid-cols-2 gap-y-1.5 text-[12.5px]">
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Tool permission</dt><dd className="text-right font-mono">{data.settings.toolPermission ?? '—'}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Non-ws access</dt><dd className="text-right">{data.settings.allowNonWorkspaceAccess === null ? '—' : String(data.settings.allowNonWorkspaceAccess)}</dd>
            <dt style={{ color: 'var(--agy-fg-muted)' }}>Queued msgs</dt><dd className="text-right font-mono">{data.settings.queuedMessages ?? '—'}</dd>
          </dl>
          <div className="pt-2 border-t text-[12px]" style={{ borderColor: 'var(--agy-border)' }}>
            <div className="mb-1" style={{ color: 'var(--agy-fg-muted)' }}>Enabled plugins</div>
            <div className="flex flex-wrap gap-1.5">
              {data.settings.enabledPlugins.length === 0 ? (
                <span style={{ color: 'var(--agy-fg-faint)' }}>None</span>
              ) : (
                data.settings.enabledPlugins.map((pl) => (
                  <span key={pl} className="px-2 py-0.5 rounded font-mono text-[11px]" style={{ background: 'var(--agy-elevated)' }}>
                    {pl}
                  </span>
                ))
              )}
            </div>
          </div>
          {data.settings.configPaths.length > 0 && (
            <div className="pt-2 border-t space-y-0.5" style={{ borderColor: 'var(--agy-border)' }}>
              <div className="text-[10.5px]" style={{ color: 'var(--agy-fg-faint)' }}>Config sources read:</div>
              {data.settings.configPaths.map((cp) => (
                <div key={cp} className="text-[10.5px] font-mono truncate" style={{ color: 'var(--agy-fg-faint)' }} title={cp}>
                  {cp}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Bug #14: Active MCP Servers in main list; removed cache_only leftovers tucked behind collapsed disclosure */}
        <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
          <h2 className="text-[14px] font-semibold flex items-center gap-1.5"><Plug className="w-4 h-4" /> MCP Servers ({activeMcp.length})</h2>
          <div className="space-y-2 max-h-80 overflow-y-auto overscroll-contain pr-1">
            {activeMcp.length === 0 && (
              <div className="text-[12.5px]" style={{ color: 'var(--agy-fg-faint)' }}>No active MCP servers configured.</div>
            )}
            {activeMcp.map((m) => (
              <details key={m.name} className="p-2.5 rounded-lg" style={{ background: 'var(--agy-bg)' }}>
                <summary className="cursor-pointer space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[12.5px] font-medium">
                    <span className="truncate font-mono">{m.name}</span>
                    <span
                      className="px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                      style={{ background: 'var(--agy-success-soft)', color: 'var(--agy-success)' }}
                    >
                      Active
                    </span>
                  </div>
                  <div className="text-[10.5px] flex items-center justify-between gap-2 flex-wrap" style={{ color: 'var(--agy-fg-faint)' }}>
                    <span>
                      scope: {m.scope}
                      {m.transportSummary ? ` · ${m.transportSummary}` : ''}
                    </span>
                    <span className="tabular-nums">
                      {m.toolCount} tools{m.cacheMtime ? ` · ${formatRelativeTime(m.cacheMtime)}` : ''}
                    </span>
                  </div>
                </summary>
                {m.sourcePath && (
                  <div className="mt-1.5 text-[10.5px] font-mono truncate" style={{ color: 'var(--agy-fg-faint)' }}>
                    {m.sourcePath}
                  </div>
                )}
                {m.tools.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {m.tools.map((t) => (
                      <span key={t} className="text-[10.5px] px-1.5 py-0.5 rounded font-mono" style={{ background: 'var(--agy-elevated)' }}>{t}</span>
                    ))}
                  </div>
                )}
              </details>
            ))}

            {staleMcp.length > 0 && (
              <details className="pt-2 border-t" style={{ borderColor: 'var(--agy-border)' }}>
                <summary className="cursor-pointer text-[11.5px] select-none" style={{ color: 'var(--agy-fg-faint)' }}>
                  {staleMcp.length} leftover schema cache(s) from removed servers
                </summary>
                <div className="mt-2 space-y-2">
                  {staleMcp.map((m) => (
                    <details key={m.name} className="p-2.5 rounded-lg" style={{ background: 'var(--agy-bg)' }}>
                      <summary className="cursor-pointer space-y-1">
                        <div className="flex items-center justify-between gap-2 text-[12px] font-medium">
                          <span className="truncate font-mono" style={{ color: 'var(--agy-fg-muted)' }}>{m.name}</span>
                          <span
                            className="px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                            style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-faint)' }}
                          >
                            Removed / cache only
                          </span>
                        </div>
                        <div className="text-[10.5px] flex items-center justify-between gap-2" style={{ color: 'var(--agy-fg-faint)' }}>
                          <span>cached schemas only</span>
                          <span className="tabular-nums">
                            {m.toolCount} tools{m.cacheMtime ? ` · ${formatRelativeTime(m.cacheMtime)}` : ''}
                          </span>
                        </div>
                      </summary>
                      {m.tools.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {m.tools.map((t) => (
                            <span key={t} className="text-[10.5px] px-1.5 py-0.5 rounded font-mono" style={{ background: 'var(--agy-elevated)' }}>{t}</span>
                          ))}
                        </div>
                      )}
                    </details>
                  ))}
                </div>
              </details>
            )}

            {data.mcpMeta.unmountedWorkspaces.length > 0 && (
              <div className="text-[10.5px] pt-1" style={{ color: 'var(--agy-fg-faint)' }}>
                Skipped {data.mcpMeta.unmountedWorkspaces.length} unmounted workspace(s) in read-only mode.
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Crashes (Bug #3: distinguish 0-byte active crash sink from real crashes) */}
      {data.crashes.length > 0 && (
        <section className="p-4 rounded-xl border space-y-2.5" style={{ background: 'var(--agy-card)' }}>
          <h2
            className="text-[14px] font-semibold flex items-center gap-1.5"
            style={{ color: realCrashCount > 0 ? 'var(--agy-warning)' : 'var(--agy-fg-muted)' }}
          >
            {realCrashCount > 0 && <AlertTriangle className="w-4 h-4" />}
            Crash Logs ({realCrashCount} recorded{data.crashes.length - realCrashCount > 0 ? `, ${data.crashes.length - realCrashCount} empty sink` : ''})
          </h2>
          <div className="flex flex-wrap gap-2">
            {data.crashes.map((c) => (
              <button
                key={c.name}
                type="button"
                onClick={() => openCrash(c.name)}
                className="px-3 py-1.5 rounded-lg border text-[12px] font-mono cursor-pointer"
                style={{
                  background: 'var(--agy-bg)',
                  borderColor: c.isEmptySink ? 'var(--agy-border)' : 'var(--agy-warning)',
                  color: c.isEmptySink ? 'var(--agy-fg-faint)' : 'var(--agy-fg)',
                }}
              >
                {c.isEmptySink ? `Active empty crash sink (${c.name} · 0 B)` : `${c.name} (${formatBytes(c.sizeBytes)})`}
              </button>
            ))}
          </div>
          {crashError && (
            <div
              className="px-3 py-2 rounded-lg border text-[12px]"
              style={{ background: 'var(--agy-error-soft)', borderColor: 'var(--agy-error)', color: 'var(--agy-error)' }}
            >
              {crashError}
            </div>
          )}
          {crashView && (
            <pre className="p-3 rounded-lg text-[11px] max-h-72 overflow-auto whitespace-pre-wrap" style={{ background: 'var(--agy-bg)' }}>
              {crashView.content || '(empty crash sink — no crash recorded)'}
            </pre>
          )}
        </section>
      )}
    </div>
  );
}
