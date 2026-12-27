import type { StepItem } from '@agy-dashboard/shared';
import { Check, ChevronDown, ChevronRight, Copy, Maximize2, Minimize2 } from 'lucide-react';
import { type MouseEvent, type ReactNode, memo } from 'react';
import { Link } from 'react-router-dom';
import { formatShortDateTime, formatTokens } from '../lib/format';
import {
  estimateContentTokens,
  isDefaultMarkdownStep,
  parseUserInputEnvelope,
  prepareMarkdownContent,
} from '../lib/markdownHelpers';
import { MarkdownView } from './MarkdownView';
import { ModelBadge } from './ModelBadge';
import { UserInputExtras } from './UserInputExtras';

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isPlainLeftClick = (e: MouseEvent): boolean =>
  e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

function unwrapToolArg(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed;
    } catch {
      s = s.slice(1, -1);
    }
  } else if (s.startsWith('"')) {
    s = s
      .slice(1)
      .replace(/\s*<truncated\s+\d+\s+bytes>\s*$/i, '')
      .replace(/\\([nrt"\\])/g, (_, ch: string) =>
        ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch,
      );
  }
  return s;
}

function parseSystemMessageMeta(
  content: string,
): { timestamp: string | undefined; sender: string; content: string } | null {
  if (!content.includes('[Message]')) return null;
  const senderMatch = /sender=([^\s\]]+)/i.exec(content);
  const sender = senderMatch?.[1] ?? '';
  if (!UUID_LIKE_RE.test(sender)) return null;
  const tsMatch = /timestamp=([^ \n]+)/i.exec(content);
  const bodyMatch = /content=([\s\S]*)$/i.exec(content);
  return {
    timestamp: tsMatch?.[1],
    sender,
    content: bodyMatch?.[1]?.trim() ?? content,
  };
}

function extractSpawnedConvId(content: string): string | null {
  const m = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i.exec(content);
  return m?.[1] ?? null;
}

function formatCompactArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return '';
  const summary = args.toolSummary ?? args.Path ?? args.CommandLine ?? args.query;
  if (typeof summary === 'string') return summary.replace(/^"|"$/g, '').slice(0, 60);
  const first = Object.entries(args)[0];
  return first ? `${first[0]}=${String(first[1]).slice(0, 40)}` : '';
}

export interface TimelineStepCardProps {
  step: StepItem;
  prevModel: string | null;
  stepOrder: 'desc' | 'asc';
  detailId: string;
  compactMode: boolean;
  timelineMarkdown: boolean;
  isHighlighted: boolean;
  isFlashing: boolean;
  isExpandedCompact: boolean;
  expandedFullContent: string | undefined;
  renderOverride: 'md' | 'raw' | undefined;
  isThinkingOpen: boolean;
  isHeightExpanded: boolean;
  isCopied: boolean;
  resolvingLinkKey: string | null;
  deferRender: boolean;
  formatPeerLabel: (convId: string) => string;
  hasKnownPeer: (convId: string) => boolean;
  onStepBadgeClick: (e: MouseEvent, step: StepItem) => void;
  onToggleCompactExpand: (seq: number, expand: boolean) => void;
  onToggleRenderMode: (seq: number, next: 'md' | 'raw') => void;
  onToggleHeight: (seq: number) => void;
  onToggleThinking: (seq: number) => void;
  onCopyContent: (seq: number, text: string) => void;
  onJumpToStep: (stepIndex: number, seq?: number) => void;
  onLoadFullStep: (stepIndex: number, seq: number) => void;
  onStampHistory: (stepIndex: number, undone?: boolean) => void;
  onOpenImage?: (src: string, caption: string) => void;
  onResolvePeerMessage: (
    linkKey: string,
    targetId: string,
    direction: 'received' | 'sent',
    peerId: string,
    timestamp?: string,
    snippet?: string,
    originStep?: { stepIndex: number; undone?: boolean },
  ) => void;
}

export const TimelineStepCard = memo(function TimelineStepCard({
  step: s,
  prevModel,
  stepOrder,
  detailId,
  compactMode,
  timelineMarkdown,
  isHighlighted,
  isFlashing,
  isExpandedCompact,
  expandedFullContent,
  renderOverride,
  isThinkingOpen,
  isHeightExpanded,
  isCopied,
  resolvingLinkKey,
  deferRender,
  formatPeerLabel,
  hasKnownPeer,
  onStepBadgeClick,
  onToggleCompactExpand,
  onToggleRenderMode,
  onToggleHeight,
  onToggleThinking,
  onCopyContent,
  onJumpToStep,
  onLoadFullStep,
  onStampHistory,
  onOpenImage,
  onResolvePeerMessage,
}: TimelineStepCardProps) {
  const isModelSwitch = Boolean(prevModel && s.model && s.model !== prevModel);
  const isHandoff = s.toolCalls.some((tc) => tc.name === 'exit_plan_mode' || tc.name === 'enter_plan_mode');
  const hasErr = Boolean(s.error || s.status === 'ERROR' || (s.exitCode !== null && s.exitCode !== 0));
  const isUndone = Boolean(s.undone);
  const displayContent = expandedFullContent ?? s.content;
  const hasContent = Boolean(displayContent);
  const isTruncatedContent = Boolean(s.truncatedFields?.includes('content') && !expandedFullContent);
  const shouldRenderMd = renderOverride ? renderOverride === 'md' : (timelineMarkdown && isDefaultMarkdownStep(s.type));
  const shouldRenderThinkingMd = renderOverride ? renderOverride === 'md' : timelineMarkdown;
  const isTallContent = hasContent && (displayContent.length > 420 || displayContent.split('\n').length > 10);
  const showEstTok = s.type !== 'PLANNER_RESPONSE' && s.inputTokens === null && hasContent;
  const hasLoadedFull = Boolean(expandedFullContent);
  const heightCapClass = isHeightExpanded
    ? ''
    : hasLoadedFull
      ? 'max-h-[32rem] overflow-y-auto'
      : 'max-h-80 overflow-y-auto';

  const links: ReactNode[] = [];
  if (!(compactMode && !isExpandedCompact)) {
    if (s.type === 'PLANNER_RESPONSE') {
      s.toolCalls.forEach((tc, i) => {
        if (tc.name !== 'send_message') return;
        const recipientId = unwrapToolArg(tc.args?.Recipient);
        if (!UUID_LIKE_RE.test(recipientId)) return;
        const msgSnippet = unwrapToolArg(tc.args?.Message);
        const resMeta = s.pairedResultSteps?.[i];
        const failed = Boolean(resMeta?.isError);
        const peerLabel = formatPeerLabel(recipientId);
        const linkKey = `sent-${s.seq}-${i}`;
        if (failed) {
          links.push(
            <div
              key={linkKey}
              className="inline-flex items-center gap-1.5 flex-wrap px-2 py-1 rounded-md border text-[11px]"
              style={{
                background: 'var(--agy-error-soft)',
                borderColor: 'var(--agy-error)',
                color: 'var(--agy-error)',
              }}
            >
              <span className="font-mono text-[10px] px-1.5 py-0.2 rounded" style={{ background: 'rgba(248, 113, 113, 0.16)', color: 'var(--agy-error)' }}>
                send_message
              </span>
              {hasKnownPeer(recipientId) ? (
                <Link
                  to={`/sessions/${recipientId}`}
                  onClick={() => onStampHistory(s.stepIndex, s.undone)}
                  className="font-medium hover:underline"
                  style={{ color: 'var(--agy-error)' }}
                >
                  Failed → {peerLabel}
                </Link>
              ) : (
                <span className="font-medium">Failed → {peerLabel}</span>
              )}
            </div>,
          );
        } else {
          links.push(
            <Link
              key={linkKey}
              to={`/sessions/${encodeURIComponent(recipientId)}?tab=timeline`}
              aria-disabled={resolvingLinkKey === linkKey || undefined}
              title={`Jump to received message in ${peerLabel}`}
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                if (resolvingLinkKey === linkKey) return;
                onResolvePeerMessage(
                  linkKey,
                  recipientId,
                  'received',
                  detailId,
                  resMeta?.completedAt ?? s.createdAt ?? undefined,
                  msgSnippet,
                  { stepIndex: s.stepIndex, undone: s.undone },
                );
              }}
              className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium hover:opacity-90 ${resolvingLinkKey === linkKey ? 'opacity-60 pointer-events-none' : ''}`}
              style={{
                background: 'var(--agy-bg)',
                borderColor: 'var(--agy-border)',
                color: 'var(--agy-primary)',
              }}
            >
              <span className="font-mono text-[10px] px-1.5 py-0.2 rounded font-normal" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}>
                send_message
              </span>
              <span className="hover:underline">
                {resolvingLinkKey === linkKey ? 'Locating…' : `→ To ${peerLabel} ↗`}
              </span>
            </Link>,
          );
        }
      });
    } else if (s.type === 'GENERIC' && s.pairedToolCall?.name === 'invoke_subagent') {
      const childId = extractSpawnedConvId(displayContent);
      if (childId) {
        links.push(
          <Link
            key={`spawn-${s.seq}`}
            to={`/sessions/${childId}`}
            onClick={() => onStampHistory(s.stepIndex, s.undone)}
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium hover:underline"
            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)', color: 'var(--agy-primary)' }}
          >
            <span className="font-mono text-[10px] px-1.5 py-0.2 rounded font-normal" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}>
              invoke_subagent
            </span>
            <span>Spawned {formatPeerLabel(childId)} ↗</span>
          </Link>,
        );
      }
    } else if (s.type === 'GENERIC' && s.pairedToolCall?.name === 'send_message') {
      const recipientId = unwrapToolArg(s.pairedToolCall.args?.Recipient);
      if (UUID_LIKE_RE.test(recipientId)) {
        const msgSnippet = unwrapToolArg(s.pairedToolCall.args?.Message).slice(0, 100);
        const completedAt =
          /Completed At:\s*(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/i.exec(s.content)?.[1] ??
          s.createdAt ??
          undefined;
        const peerLabel = formatPeerLabel(recipientId);
        const linkKey = `gen-sent-${s.seq}`;
        if (hasErr) {
          links.push(
            <div
              key={linkKey}
              className="inline-flex items-center gap-1.5 flex-wrap px-2 py-1 rounded-md border text-[11px]"
              style={{
                background: 'var(--agy-error-soft)',
                borderColor: 'var(--agy-error)',
                color: 'var(--agy-error)',
              }}
            >
              <span className="font-mono text-[10px] px-1.5 py-0.2 rounded" style={{ background: 'rgba(248, 113, 113, 0.16)', color: 'var(--agy-error)' }}>
                send_message
              </span>
              {hasKnownPeer(recipientId) ? (
                <Link
                  to={`/sessions/${recipientId}`}
                  onClick={() => onStampHistory(s.stepIndex, s.undone)}
                  className="font-medium hover:underline"
                  style={{ color: 'var(--agy-error)' }}
                >
                  Failed → {peerLabel}
                </Link>
              ) : (
                <span className="font-medium">Failed → {peerLabel}</span>
              )}
            </div>,
          );
        } else {
          links.push(
            <Link
              key={linkKey}
              to={`/sessions/${encodeURIComponent(recipientId)}?tab=timeline`}
              aria-disabled={resolvingLinkKey === linkKey || undefined}
              title={`Jump to received message in ${peerLabel}`}
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                if (resolvingLinkKey === linkKey) return;
                onResolvePeerMessage(
                  linkKey,
                  recipientId,
                  'received',
                  detailId,
                  completedAt,
                  msgSnippet,
                  { stepIndex: s.stepIndex, undone: s.undone },
                );
              }}
              className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium hover:opacity-90 ${resolvingLinkKey === linkKey ? 'opacity-60 pointer-events-none' : ''}`}
              style={{
                background: 'var(--agy-bg)',
                borderColor: 'var(--agy-border)',
                color: 'var(--agy-primary)',
              }}
            >
              <span className="font-mono text-[10px] px-1.5 py-0.2 rounded font-normal" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}>
                send_message
              </span>
              <span className="hover:underline">
                {resolvingLinkKey === linkKey ? 'Locating…' : `→ To ${peerLabel} ↗`}
              </span>
            </Link>,
          );
        }
      }
    } else if (s.type === 'SYSTEM_MESSAGE') {
      const meta = parseSystemMessageMeta(displayContent);
      if (meta) {
        const senderLabel = formatPeerLabel(meta.sender);
        const linkKey = `recv-${s.seq}`;
        links.push(
          <Link
            key={linkKey}
            to={`/sessions/${encodeURIComponent(meta.sender)}?tab=timeline`}
            aria-disabled={resolvingLinkKey === linkKey || undefined}
            title={`Jump to sending step in ${senderLabel}`}
            onClick={(e) => {
              if (!isPlainLeftClick(e)) return;
              e.preventDefault();
              if (resolvingLinkKey === linkKey) return;
              onResolvePeerMessage(
                linkKey,
                meta.sender,
                'sent',
                detailId,
                meta.timestamp ?? s.createdAt ?? undefined,
                meta.content,
                { stepIndex: s.stepIndex, undone: s.undone },
              );
            }}
            className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium hover:opacity-90 ${resolvingLinkKey === linkKey ? 'opacity-60 pointer-events-none' : ''}`}
            style={{
              background: 'var(--agy-bg)',
              borderColor: 'var(--agy-border)',
              color: 'var(--agy-primary)',
            }}
          >
            <span className="font-mono text-[10px] px-1.5 py-0.2 rounded font-normal" style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}>
              message
            </span>
            <span className="hover:underline">
              {resolvingLinkKey === linkKey ? 'Locating…' : `← From ${senderLabel} ↗`}
            </span>
          </Link>,
        );
      }
    }
  }

  const contentControls = hasContent ? (
    <div className="inline-flex items-center gap-1 shrink-0">
      <button
        type="button"
        onClick={() => onToggleRenderMode(s.seq, shouldRenderMd ? 'raw' : 'md')}
        title={shouldRenderMd ? 'Show raw text' : 'Render Markdown'}
        aria-label={shouldRenderMd ? 'Show raw text' : 'Render Markdown'}
        className="px-1.5 py-0.5 rounded text-[10px] font-medium text-[var(--agy-fg-muted)] hover:text-[var(--agy-fg)] transition-colors cursor-pointer"
        style={{ background: 'var(--agy-bg)', border: '1px solid var(--agy-border)' }}
      >
        {shouldRenderMd ? 'Raw' : 'MD'}
      </button>
      {isTallContent && (
        <button
          type="button"
          onClick={() => onToggleHeight(s.seq)}
          title={isHeightExpanded ? 'Limit height' : 'Full height'}
          aria-label={isHeightExpanded ? 'Limit height' : 'Full height'}
          className="p-1 rounded text-[var(--agy-fg-muted)] hover:text-[var(--agy-fg)] transition-colors cursor-pointer"
          style={{ background: 'var(--agy-bg)', border: '1px solid var(--agy-border)' }}
        >
          {isHeightExpanded ? (
            <Minimize2 className="h-3 w-3" aria-hidden="true" />
          ) : (
            <Maximize2 className="h-3 w-3" aria-hidden="true" />
          )}
        </button>
      )}
      <button
        type="button"
        onClick={() => onCopyContent(s.seq, displayContent)}
        title={isCopied ? 'Copied' : 'Copy content'}
        aria-label={isCopied ? 'Copied' : 'Copy content'}
        className="p-1 rounded text-[var(--agy-fg-muted)] hover:text-[var(--agy-fg)] transition-colors cursor-pointer"
        style={{ background: 'var(--agy-bg)', border: '1px solid var(--agy-border)' }}
      >
        {isCopied ? (
          <Check className="h-3 w-3" style={{ color: 'var(--agy-success)' }} aria-hidden="true" />
        ) : (
          <Copy className="h-3 w-3" aria-hidden="true" />
        )}
      </button>
    </div>
  ) : null;

  if (compactMode && !isExpandedCompact) {
    const preview = s.pairedToolCall
      ? `${s.pairedToolCall.name} {${formatCompactArgs(s.pairedToolCall.args)}} → ${(s.error || s.content || '').replace(/\s+/g, ' ').slice(0, 90)}`
      : s.toolCalls.length > 0
        ? `${s.toolCalls.map((c) => c.name).join(', ')} ${(s.content || '').replace(/\s+/g, ' ').slice(0, 60)}`
        : (s.error || s.content || '').replace(/\s+/g, ' ').slice(0, 120);
    return (
      <div
        id={`step-seq-${s.seq}`}
        role="button"
        tabIndex={-1}
        onClick={() => onToggleCompactExpand(s.seq, true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggleCompactExpand(s.seq, true);
          }
        }}
        className={`w-full h-9 px-3 flex items-center gap-2 text-left text-[11.5px] hover:opacity-90 cursor-pointer ${isUndone ? 'opacity-75' : ''} ${isFlashing ? 'step-jump-flash' : ''}`}
        style={{
          background: isHighlighted ? 'var(--agy-primary-soft)' : hasErr ? 'var(--agy-error-soft)' : 'transparent',
        }}
      >
        <button
          type="button"
          onClick={(e) => onStepBadgeClick(e, s)}
          title={`Show #${s.stepIndex} in full Timeline (All)`}
          className="font-mono text-[10.5px] w-10 shrink-0 tabular-nums text-left hover:underline cursor-pointer"
          style={{ color: 'var(--agy-fg-faint)' }}
        >
          #{s.stepIndex}
        </button>
        {isUndone && (
          <span
            className="px-1 py-0.2 rounded text-[9.5px] font-semibold uppercase shrink-0"
            style={{ background: 'rgba(245, 158, 11, 0.14)', color: '#fbbf24' }}
          >
            UNDONE
          </span>
        )}
        <span
          className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase shrink-0"
          style={{
            background: hasErr ? 'var(--agy-error-soft)' : 'var(--agy-elevated)',
            color: hasErr ? 'var(--agy-error)' : 'var(--agy-fg-2)',
          }}
        >
          {s.type === 'PLANNER_RESPONSE' ? 'PLAN' : s.type === 'USER_INPUT' ? 'USER' : s.type === 'SYSTEM_MESSAGE' ? 'SYS' : s.type === 'CHECKPOINT' ? 'CMP' : 'TOOL'}
        </span>
        {s.model && <span className="hidden sm:inline shrink-0"><ModelBadge model={s.model} /></span>}
        <span className="flex-1 min-w-0 truncate font-mono" style={{ color: 'var(--agy-fg-2)' }}>
          {preview || '(empty)'}
        </span>
        <span className="text-[10.5px] tabular-nums shrink-0 hidden md:inline" style={{ color: 'var(--agy-fg-faint)' }}>
          {formatShortDateTime(s.createdAt)}
        </span>
      </div>
    );
  }

  return (
    <div className={`min-w-0 ${deferRender ? 'cv-auto-step' : ''}`}>
      {(isModelSwitch || isHandoff) && (
        <div className="my-1 px-3 py-1 text-[10.5px] font-medium flex items-center gap-2" style={{ color: 'var(--agy-info)' }}>
          <span className="flex-1 border-t border-dashed" style={{ borderColor: 'color-mix(in srgb, var(--agy-info) 40%, transparent)' }} />
          <span>
            {isHandoff
              ? 'Plan/Execute handoff'
              : `Model switch (${stepOrder === 'desc' ? `${s.model} → ${prevModel}` : `${prevModel} → ${s.model}`})`}
          </span>
          <span className="flex-1 border-t border-dashed" style={{ borderColor: 'color-mix(in srgb, var(--agy-info) 40%, transparent)' }} />
        </div>
      )}
      <div
        id={`step-seq-${s.seq}`}
        tabIndex={-1}
        className={`p-3 rounded-xl border space-y-2 min-w-0 max-w-full overflow-hidden focus:outline-none ${isUndone ? 'opacity-75 border-dashed' : ''} ${isFlashing ? 'step-jump-flash' : ''}`}
        style={{
          background: 'var(--agy-card)',
          borderColor: isHighlighted ? 'var(--agy-primary)' : hasErr ? 'var(--agy-error)' : isUndone ? 'var(--agy-warning)' : 'var(--agy-border)',
        }}
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 text-[12px] flex-wrap">
            {compactMode && (
              <button
                type="button"
                onClick={() => onToggleCompactExpand(s.seq, false)}
                className="text-[10.5px] underline cursor-pointer"
                style={{ color: 'var(--agy-primary)' }}
              >
                collapse
              </button>
            )}
            <button
              type="button"
              onClick={(e) => onStepBadgeClick(e, s)}
              title={`Show #${s.stepIndex} in full Timeline (All)`}
              className="font-mono text-[11px] px-1.5 py-0.5 rounded hover:underline cursor-pointer"
              style={{ background: 'var(--agy-elevated)' }}
            >
              #{s.stepIndex}
            </button>
            {isUndone && (
              <span
                className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase"
                style={{ background: 'rgba(245, 158, 11, 0.14)', color: '#fbbf24' }}
                title="Rewound / undone step (tokens still counted in quota)"
              >
                UNDONE
              </span>
            )}
            <span className="font-semibold">{s.type}</span>
            {s.pairedToolCall && (
              <span className="font-mono text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'rgba(251, 146, 60, 0.14)', color: '#fb923c' }}>
                {s.pairedToolCall.name}
              </span>
            )}
            {s.pairedPlannerStepIndex !== undefined && (
              <button
                type="button"
                onClick={() => onJumpToStep(s.pairedPlannerStepIndex!, s.pairedPlannerSeq)}
                className="font-mono text-[10.5px] px-1.5 py-0.5 rounded border hover:underline cursor-pointer"
                style={{
                  background: 'var(--agy-bg)',
                  borderColor: 'var(--agy-border)',
                  color: 'var(--agy-primary)',
                }}
                title={`Jump to ${s.pairedOriginLabel ?? 'Called by'} step #${s.pairedPlannerStepIndex}`}
              >
                ← {s.pairedOriginLabel ?? 'Called by'} #{s.pairedPlannerStepIndex}
              </button>
            )}
            {s.model && <ModelBadge model={s.model} />}
            {s.exitCode !== null && s.exitCode !== 0 && (
              <span className="text-[11px] px-1.5 py-0.5 rounded" style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}>
                exit {s.exitCode}
              </span>
            )}
          </div>
          <span className="inline-flex items-center gap-1.5 text-[11px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
            {showEstTok && (
              <span
                className="px-1.5 py-0.2 rounded text-[10px] font-mono"
                style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg-muted)' }}
                title={
                  isTruncatedContent
                    ? 'Estimated tokens (~chars/4) of preview only — content truncated'
                    : 'Estimated tokens (~chars/4)'
                }
              >
                ~{formatTokens(estimateContentTokens(displayContent))}{isTruncatedContent ? '+' : ''} tok
              </span>
            )}
            <span>
              {s.inputTokens !== null ? `in ${formatTokens(s.inputTokens)} · cr ${formatTokens(s.cacheReadTokens)} · out ${formatTokens(s.outputTokens)} · ` : ''}
              {formatShortDateTime(s.createdAt)}
            </span>
            {hasContent && (
              <span
                className="inline-flex items-center border-l pl-2"
                style={{ borderColor: 'color-mix(in srgb, var(--agy-border) 60%, transparent)' }}
              >
                {contentControls}
              </span>
            )}
          </span>
        </div>

        {s.thinking && (
          <div className="text-[12px] min-w-0 max-w-full">
            <button
              type="button"
              aria-expanded={isThinkingOpen}
              onClick={() => onToggleThinking(s.seq)}
              className="inline-flex items-center gap-1 select-none cursor-pointer hover:opacity-90"
              style={{ color: 'var(--agy-fg-muted)' }}
            >
              <ChevronRight
                className={`w-3.5 h-3.5 shrink-0 transition-transform ${isThinkingOpen ? 'rotate-90' : ''}`}
                aria-hidden="true"
              />
              <span>Thinking trace</span>
            </button>
            {isThinkingOpen && (
              shouldRenderThinkingMd ? (
                <div className="mt-1.5 p-2.5 rounded-lg min-w-0 max-w-full max-h-80 overflow-y-auto overflow-x-auto" style={{ background: 'var(--agy-bg)' }}>
                  <MarkdownView content={s.thinking} compact />
                </div>
              ) : (
                <pre className="mt-1.5 p-2.5 rounded-lg min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-[11.5px]" style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg-2)' }}>
                  {s.thinking}
                </pre>
              )
            )}
          </div>
        )}

        {s.toolCalls.length > 0 && (
          <div className="flex flex-wrap gap-1.5 min-w-0 max-w-full">
            {s.toolCalls.map((tc, i) => {
              const resStep = s.pairedResultSteps?.[i];
              return (
                <div key={i} className="inline-flex items-start flex-wrap gap-1 min-w-0 max-w-full has-[details[open]]:w-full">
                  <details className="group text-[11.5px] min-w-0 max-w-full open:w-full">
                    <summary
                      title="Click to inspect tool arguments"
                      className="inline-flex items-center gap-1 list-none [&::-webkit-details-marker]:hidden cursor-pointer px-2 py-0.5 rounded border font-mono max-w-full transition-colors hover:opacity-90"
                      style={{ background: 'var(--agy-elevated)', borderColor: 'var(--agy-border)', color: 'var(--agy-fg-2)' }}
                    >
                      <span className="truncate">{tc.name}</span>
                      <ChevronDown className="w-3 h-3 shrink-0 transition-transform group-open:rotate-180" style={{ color: 'var(--agy-fg-muted)' }} aria-hidden="true" />
                    </summary>
                    <pre className="mt-1 p-2 rounded min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-[11px]" style={{ background: 'var(--agy-bg)' }}>
                      {JSON.stringify(tc.args, null, 2)}
                    </pre>
                  </details>
                  {resStep && (
                    <button
                      type="button"
                      onClick={() => onJumpToStep(resStep.stepIndex, resStep.seq)}
                      className="font-mono text-[10.5px] px-1.5 py-0.5 rounded border hover:underline cursor-pointer shrink-0"
                      style={{
                        background: resStep.isError ? 'var(--agy-error-soft)' : 'var(--agy-bg)',
                        borderColor: resStep.isError ? 'var(--agy-error)' : 'var(--agy-border)',
                        color: resStep.isError ? 'var(--agy-error)' : 'var(--agy-primary)',
                      }}
                      title={`Jump to ${resStep.toolName} result at step #${resStep.stepIndex}`}
                    >
                      → #{resStep.stepIndex}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {links.length > 0 && (
          <div className="flex flex-wrap gap-1.5 min-w-0 max-w-full">{links}</div>
        )}

        {s.error && (
          <div className="p-2 rounded-lg text-[12px] font-mono min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere]" style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}>
            {s.error}
          </div>
        )}

        {hasContent && (() => {
          const userEnvelope = s.type === 'USER_INPUT' ? parseUserInputEnvelope(displayContent) : null;
          if (shouldRenderMd) {
            const mdText = userEnvelope ? userEnvelope.body : prepareMarkdownContent(displayContent, s.type);
            return (
              <div className="space-y-2 min-w-0 max-w-full">
                {mdText.trim().length > 0 && (
                  <div
                    className={`p-2.5 rounded-lg min-w-0 max-w-full overflow-x-auto ${heightCapClass}`}
                    style={{ background: 'var(--agy-bg)' }}
                  >
                    <MarkdownView content={mdText} compact />
                  </div>
                )}
                {userEnvelope && (
                  <UserInputExtras
                    envelope={userEnvelope}
                    mediaPaths={s.mediaPaths}
                    onOpenImage={onOpenImage}
                  />
                )}
              </div>
            );
          }
          return (
            <pre
              className={`p-2.5 rounded-lg text-[12px] min-w-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] ${heightCapClass}`}
              style={{ background: 'var(--agy-bg)', color: 'var(--agy-fg-2)' }}
            >
              {displayContent}
            </pre>
          );
        })()}

        {isTruncatedContent && (
          <button
            type="button"
            onClick={() => onLoadFullStep(s.stepIndex, s.seq)}
            className="text-[11px] cursor-pointer hover:underline"
            style={{ color: 'var(--agy-primary)' }}
          >
            Load full untruncated content
          </button>
        )}
      </div>
    </div>
  );
});
