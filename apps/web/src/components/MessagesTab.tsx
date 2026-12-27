import {
  getModelInfo,
  type ConversationRelation,
  type FullMessageResponse,
  type MessagesResponse,
  type UnifiedMessageItem,
} from '@agy-dashboard/shared';
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Maximize2,
  Search,
  X,
} from 'lucide-react';
import { memo, type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiFetch, apiFetchSWR, getBasePath, getCached } from '../lib/api';
import { formatBytes, formatDurationMs, formatShortDateTime } from '../lib/format';
import { copyTextToClipboard, parseUserInputEnvelope, prepareMarkdownContent } from '../lib/markdownHelpers';
import { useDelayedFlag } from '../lib/useDelayedFlag';
import { ErrorBanner } from './ErrorBanner';
import { MarkdownView } from './MarkdownView';
import { UserInputExtras } from './UserInputExtras';

const isPlainLeftClick = (e: MouseEvent): boolean =>
  e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

function stampOriginMessage(conversationId: string, stepIndex: number | null): void {
  if (stepIndex === null || typeof window === 'undefined') return;
  const url = `${getBasePath()}/sessions/${encodeURIComponent(conversationId)}?tab=messages&msgStep=${stepIndex}`;
  window.history.replaceState(window.history.state, '', url);
}

export type MessageChannelFilter = 'all' | 'conversations' | 'user_agent' | 'peer' | 'task' | 'system';
export type MessageDirectionFilter = 'all' | 'sent' | 'received';
export type MessageOrder = 'desc' | 'asc';

const PAGE_SIZE = 50;
const SHOW_WORK_STORAGE_KEY = 'agy-messages-show-work';

function readSavedShowWork(): boolean {
  try {
    return localStorage.getItem(SHOW_WORK_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

const CHANNEL_OPTIONS: Array<[MessageChannelFilter, string, keyof MessagesResponse['counts']]> = [
  ['all', 'All', 'all'],
  ['conversations', 'Chat & Peers', 'conversations'],
  ['user_agent', 'Chat', 'user_agent'],
  ['peer', 'Peers', 'peer'],
  ['task', 'Tasks', 'task'],
  ['system', 'System', 'system'],
];

const DIRECTION_OPTIONS: Array<[MessageDirectionFilter, string]> = [
  ['all', 'All'],
  ['sent', 'Sent'],
  ['received', 'Received'],
];

const ORDER_OPTIONS: Array<[MessageOrder, string]> = [
  ['desc', 'Newest'],
  ['asc', 'Oldest'],
];

function buildMessagesPath(
  conversationId: string,
  params: {
    channel: MessageChannelFilter;
    direction: MessageDirectionFilter;
    peerId: string;
    unreadOnly: boolean;
    includeWork: boolean;
    search: string;
    order: MessageOrder;
    offset: number;
    limit?: number;
    focusStep?: number | null;
    focusBoardSeq?: number | null;
  },
): string {
  const qs = new URLSearchParams();
  qs.set('channel', params.channel);
  if (params.direction !== 'all') qs.set('direction', params.direction);
  if (params.peerId) qs.set('peerId', params.peerId);
  if (params.unreadOnly) qs.set('unreadOnly', 'true');
  if (params.includeWork) qs.set('includeWork', 'true');
  const trimmedSearch = params.search.trim();
  if (trimmedSearch) qs.set('search', trimmedSearch);
  qs.set('order', params.order);
  if (params.focusStep !== null && params.focusStep !== undefined && params.offset === 0) {
    qs.set('focusStep', String(params.focusStep));
  } else if (params.focusBoardSeq !== null && params.focusBoardSeq !== undefined && params.offset === 0) {
    qs.set('focusBoardSeq', String(params.focusBoardSeq));
  } else if (params.offset > 0) {
    qs.set('offset', String(params.offset));
  }
  qs.set('limit', String(params.limit ?? PAGE_SIZE));
  return `/api/conversations/${encodeURIComponent(conversationId)}/messages?${qs.toString()}`;
}

interface PillMeta {
  label: string;
  bg: string;
  color: string;
  accent: string;
}

function getKindPillMeta(item: UnifiedMessageItem, relation: ConversationRelation): PillMeta {
  const isWorker = relation === 'subagent' || relation === 'swarm_worker';
  switch (item.kind) {
    case 'user_input':
      return {
        label: 'Chat',
        bg: 'var(--agy-primary-soft)',
        color: 'var(--agy-primary)',
        accent: item.undelivered ? 'var(--agy-warning)' : 'var(--agy-primary)',
      };
    case 'agent_reply':
      return {
        label: isWorker ? 'Note' : 'Chat',
        bg: 'var(--agy-elevated)',
        color: 'var(--agy-fg-2)',
        accent: 'var(--agy-border-strong)',
      };
    case 'send_message':
      return {
        label: 'Sent',
        bg: 'var(--agy-primary-soft)',
        color: 'var(--agy-primary)',
        accent: 'var(--agy-primary)',
      };
    case 'invoke_subagent':
      return {
        label: 'Spawn',
        bg: 'var(--agy-info-soft)',
        color: 'var(--agy-info)',
        accent: 'var(--agy-info)',
      };
    case 'peer_message':
      return {
        label: 'Recv',
        bg: 'var(--agy-success-soft)',
        color: 'var(--agy-success)',
        accent: item.undelivered ? 'var(--agy-warning)' : 'var(--agy-success)',
      };
    case 'swarm_post':
      return {
        label: 'Swarm',
        bg: 'var(--agy-primary-soft)',
        color: 'var(--agy-primary)',
        accent: 'var(--agy-primary)',
      };
    case 'swarm_add':
      return {
        label: 'Spawn',
        bg: 'var(--agy-info-soft)',
        color: 'var(--agy-info)',
        accent: 'var(--agy-info)',
      };
    case 'swarm_board_message':
      return {
        label: 'Swarm',
        bg: 'var(--agy-success-soft)',
        color: 'var(--agy-success)',
        accent: item.undelivered ? 'var(--agy-warning)' : 'var(--agy-success)',
      };
    case 'task_notification':
      return {
        label: 'Task',
        bg: 'var(--agy-elevated)',
        color: 'var(--agy-fg-muted)',
        accent: 'var(--agy-border-strong)',
      };
    case 'system_notice':
      return {
        label: 'System',
        bg: 'var(--agy-warning-soft)',
        color: 'var(--agy-warning)',
        accent: 'var(--agy-warning)',
      };
    case 'work_trace':
      return {
        label: 'Work',
        bg: 'var(--agy-elevated)',
        color: 'var(--agy-fg-muted)',
        accent: 'var(--agy-border-strong)',
      };
  }
}

function isContentTall(text: string): boolean {
  if (text.length > 700) return true;
  let nl = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      nl += 1;
      if (nl >= 12) return true;
    }
  }
  return false;
}

interface MessageCardProps {
  item: UnifiedMessageItem;
  conversationId: string;
  swarmId: string | null;
  relation: ConversationRelation;
  deferRender: boolean;
  isFlashing: boolean;
  fullText: string | undefined;
  fullLoading: boolean;
  fullError: string | undefined;
  renderMode: 'md' | 'raw';
  heightExpanded: boolean;
  copied: boolean;
  resolvingLinkKey: string | null;
  formatPeerLabel: (convId: string) => string;
  hasKnownPeer: (convId: string) => boolean;
  onToggleRenderMode: (id: string, nextMode: 'md' | 'raw') => void;
  onToggleHeight: (id: string) => void;
  onCopy: (id: string, text: string) => void;
  onLoadFull: (item: UnifiedMessageItem) => void;
  onJumpToLocalStep: (stepIndex: number, seq?: number) => void;
  onOpenImage?: (src: string, caption: string) => void;
  onResolveAndJumpToPeerMessage: (
    linkKey: string,
    targetId: string,
    direction: 'received' | 'sent',
    peerId: string,
    timestamp?: string,
    snippet?: string,
    fallbackStep?: number,
  ) => Promise<void> | void;
}

const MessageCard = memo(function MessageCard({
  item,
  conversationId,
  swarmId,
  relation,
  deferRender,
  isFlashing,
  fullText,
  fullLoading,
  fullError,
  renderMode,
  heightExpanded,
  copied,
  resolvingLinkKey,
  formatPeerLabel,
  hasKnownPeer,
  onToggleRenderMode,
  onToggleHeight,
  onCopy,
  onLoadFull,
  onJumpToLocalStep,
  onOpenImage,
  onResolveAndJumpToPeerMessage,
}: MessageCardProps) {
  const pill = getKindPillMeta(item, relation);
  const isWorker = relation === 'subagent' || relation === 'swarm_worker';
  const displayText = fullText ?? item.content;
  const isTruncatedUnloaded = item.truncated && fullText === undefined;
  const userEnvelope = useMemo(
    () => (item.kind === 'user_input' ? parseUserInputEnvelope(displayText) : null),
    [item.kind, displayText],
  );
  const preparedMd = useMemo(() => {
    if (renderMode !== 'md') return '';
    if (userEnvelope) return userEnvelope.body;
    return prepareMarkdownContent(displayText, item.kind);
  }, [renderMode, displayText, item.kind, userEnvelope]);
  const copyText = renderMode === 'md' && userEnvelope ? userEnvelope.body : displayText;
  const isTall = useMemo(
    () => isContentTall(renderMode === 'md' && userEnvelope ? userEnvelope.body : displayText),
    [renderMode, userEnvelope, displayText],
  );
  const modelTooltip = useMemo(() => {
    if (!item.model) return undefined;
    if (item.kind !== 'agent_reply' && item.kind !== 'invoke_subagent' && item.kind !== 'swarm_add') {
      return undefined;
    }
    return `Model: ${getModelInfo(item.model).displayName}`;
  }, [item.model, item.kind]);

  const linkKey = `msg-${item.id}`;
  const isResolving = resolvingLinkKey === linkKey;
  const resolvePeerDisplay = (id: string, fallbackName?: string | null): string => {
    if (hasKnownPeer(id)) return formatPeerLabel(id);
    if (fallbackName) return fallbackName;
    return formatPeerLabel(id);
  };

  const Arrow = (
    <span aria-hidden="true" style={{ color: 'var(--agy-fg-faint)' }}>
      →
    </span>
  );

  const renderPeerLink = (label: string, title: string, maxW = 'max-w-[220px]') => {
    if (!item.peerId) return null;
    const targetPeerId = item.peerId;
    const isSpawnKind = item.kind === 'invoke_subagent' || item.kind === 'swarm_add';
    const href =
      item.peerStepIndex !== null
        ? `/sessions/${encodeURIComponent(targetPeerId)}?tab=messages&msgStep=${item.peerStepIndex}`
        : isSpawnKind
          ? `/sessions/${encodeURIComponent(targetPeerId)}?tab=messages&msgStep=0`
          : `/sessions/${encodeURIComponent(targetPeerId)}?tab=messages`;

    return (
      <Link
        to={href}
        title={title}
        aria-disabled={isResolving || undefined}
        onClick={(e) => {
          if (!isPlainLeftClick(e)) return;
          if (isResolving) {
            e.preventDefault();
            return;
          }
          stampOriginMessage(conversationId, item.stepIndex);
          if (item.peerStepIndex !== null) {
            // Native <Link> handles exact 0-RTT jump
            return;
          }
          e.preventDefault();
          const remoteDir: 'sent' | 'received' = item.direction === 'received' ? 'sent' : 'received';
          const fallbackStep = isSpawnKind ? 0 : undefined;
          void onResolveAndJumpToPeerMessage(
            linkKey,
            targetPeerId,
            remoteDir,
            conversationId,
            item.timestamp,
            displayText,
            fallbackStep,
          );
        }}
        className={`font-medium hover:underline truncate ${maxW} ${isResolving ? 'opacity-60 pointer-events-none' : ''}`}
        style={{ color: 'var(--agy-primary)' }}
      >
        {isResolving ? 'Locating…' : `${label} ↗`}
      </Link>
    );
  };

  const renderSwarmSeqLink = (seq: number) => {
    if (!swarmId) {
      return (
        <span className="text-[11px] font-mono tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
          #{seq}
        </span>
      );
    }
    return (
      <Link
        to={`/swarms/${encodeURIComponent(swarmId)}?tab=board&msg=${seq}`}
        title={`Open board message #${seq}`}
        onClick={(e) => {
          if (isPlainLeftClick(e)) {
            stampOriginMessage(conversationId, item.stepIndex);
          }
        }}
        className="text-[11px] font-mono tabular-nums hover:underline whitespace-nowrap"
        style={{ color: 'var(--agy-primary)' }}
      >
        #{seq} ↗
      </Link>
    );
  };

  // Slot 2: consistent Sender → Recipient grammar on every card
  const renderParticipants = () => {
    switch (item.kind) {
      case 'user_input':
        return (
          <>
            <strong className="font-semibold" style={{ color: 'var(--agy-fg)' }}>User</strong>
            {Arrow}
            <strong className="font-semibold" style={{ color: 'var(--agy-fg-2)' }}>Agent</strong>
          </>
        );
      case 'agent_reply':
        if (isWorker) {
          return (
            <strong className="font-semibold" style={{ color: 'var(--agy-fg)' }} title={modelTooltip}>
              Agent
            </strong>
          );
        }
        return (
          <>
            <strong className="font-semibold" style={{ color: 'var(--agy-fg)' }} title={modelTooltip}>
              Agent
            </strong>
            {Arrow}
            <strong className="font-semibold" style={{ color: 'var(--agy-fg-2)' }}>User</strong>
          </>
        );
      case 'send_message': {
        const dest = item.peerId
          ? renderPeerLink(
              resolvePeerDisplay(item.peerId, item.peerName),
              `Jump to message in ${resolvePeerDisplay(item.peerId, item.peerName)}`,
            )
          : (
            <strong className="font-semibold truncate max-w-[200px]" style={{ color: 'var(--agy-fg-2)' }}>
              {item.recipient || 'peer'}
            </strong>
          );
        return (
          <>
            <strong className="font-semibold" style={{ color: 'var(--agy-fg)' }}>Agent</strong>
            {Arrow}
            {dest}
          </>
        );
      }
      case 'invoke_subagent': {
        const label = item.peerId
          ? resolvePeerDisplay(item.peerId, item.peerName)
          : item.peerName || 'subagent';
        return (
          <>
            <strong className="font-semibold" style={{ color: 'var(--agy-fg)' }} title={modelTooltip}>
              Agent
            </strong>
            {Arrow}
            {item.peerId
              ? renderPeerLink(label, `Jump to brief in ${label}`)
              : <strong className="font-semibold truncate max-w-[200px]" style={{ color: 'var(--agy-fg-2)' }}>{label}</strong>}
          </>
        );
      }
      case 'peer_message': {
        const label = item.peerId ? resolvePeerDisplay(item.peerId, item.peerName) : item.sender;
        return (
          <>
            {item.peerId
              ? renderPeerLink(
                  label,
                  item.peerStepIndex !== null
                    ? `Jump to message #${item.peerStepIndex} in ${label}`
                    : `Jump to sending message in ${label}`,
                )
              : <strong className="font-semibold truncate max-w-[200px]" style={{ color: 'var(--agy-fg)' }}>{label}</strong>}
            {Arrow}
            <strong className="font-semibold" style={{ color: 'var(--agy-fg-2)' }}>Agent</strong>
          </>
        );
      }
      case 'swarm_post': {
        const author = item.swarmAuthor || 'agent';
        const chan = item.swarmChannel || 'general';
        return (
          <>
            <strong className="font-semibold truncate max-w-[180px]" style={{ color: 'var(--agy-fg)' }}>
              @{author}
            </strong>
            {Arrow}
            <strong className="font-semibold truncate max-w-[160px]" style={{ color: 'var(--agy-fg-2)' }}>
              #{chan}
            </strong>
            {item.swarmBoardId != null && renderSwarmSeqLink(item.swarmBoardId)}
          </>
        );
      }
      case 'swarm_add': {
        const author = item.swarmAuthor || 'coordinator';
        const targetLabel = item.peerName ? `@${item.peerName}` : item.peerId ? resolvePeerDisplay(item.peerId) : 'worker';
        return (
          <>
            <strong
              className="font-semibold truncate max-w-[160px]"
              style={{ color: 'var(--agy-fg)' }}
              title={modelTooltip}
            >
              @{author}
            </strong>
            {Arrow}
            {item.peerId
              ? renderPeerLink(targetLabel, `Jump to brief in ${targetLabel}`)
              : <strong className="font-semibold truncate max-w-[180px]" style={{ color: 'var(--agy-fg-2)' }}>{targetLabel}</strong>}
          </>
        );
      }
      case 'swarm_board_message': {
        const authorName = item.swarmAuthor || item.peerName;
        const authorLabel = authorName ? `@${authorName}` : item.peerId ? resolvePeerDisplay(item.peerId) : 'swarm';
        const chan = item.swarmChannel || 'general';
        return (
          <>
            {item.peerId
              ? renderPeerLink(
                  authorLabel,
                  item.peerStepIndex !== null
                    ? `Jump to message #${item.peerStepIndex} in ${authorLabel}`
                    : `Jump to ${authorLabel}`,
                )
              : <strong className="font-semibold truncate max-w-[180px]" style={{ color: 'var(--agy-fg)' }}>{authorLabel}</strong>}
            {Arrow}
            <strong className="font-semibold truncate max-w-[160px]" style={{ color: 'var(--agy-fg-2)' }}>
              #{chan}
            </strong>
            {item.swarmBoardId != null && renderSwarmSeqLink(item.swarmBoardId)}
          </>
        );
      }
      case 'task_notification': {
        const taskLabel = item.sender.includes('/') ? (item.sender.split('/').pop() || item.sender) : item.sender;
        return (
          <>
            <strong className="font-semibold font-mono text-[11.5px] truncate max-w-[180px]" style={{ color: 'var(--agy-fg)' }} title={item.sender}>
              {taskLabel}
            </strong>
            {Arrow}
            <strong className="font-semibold" style={{ color: 'var(--agy-fg-2)' }}>Agent</strong>
          </>
        );
      }
      case 'system_notice':
        return (
          <>
            <strong className="font-semibold" style={{ color: 'var(--agy-fg)' }}>System</strong>
            {Arrow}
            <strong className="font-semibold" style={{ color: 'var(--agy-fg-2)' }}>Agent</strong>
          </>
        );
    }
  };

  // Slot 3: quiet metadata tags
  const renderTags = () => {
    const tags: ReactNode[] = [];
    if (item.kind === 'swarm_add' && item.swarmChannel) {
      tags.push(
        <span
          key="sw-chan"
          className="px-1.5 py-0.5 rounded text-[10.5px] font-medium whitespace-nowrap"
          style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}
        >
          #{item.swarmChannel}
        </span>,
      );
      if (swarmId && item.swarmBoardId != null) {
        tags.push(<span key="sw-seq">{renderSwarmSeqLink(item.swarmBoardId)}</span>);
      }
    }
    if (item.kind === 'agent_reply' && item.hasToolCalls) {
      tags.push(
        <span
          key="tools"
          className="px-1.5 py-0.5 rounded text-[10.5px] font-medium whitespace-nowrap"
          style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}
          title="This reply also executed tool calls"
        >
          +tools
        </span>,
      );
    }
    if (item.kind === 'user_input' && item.mediaCount && item.mediaCount > 0) {
      tags.push(
        <span
          key="img"
          className="px-1.5 py-0.5 rounded text-[10.5px] font-medium tabular-nums whitespace-nowrap"
          style={{ background: 'var(--agy-elevated)', color: 'var(--agy-fg-muted)' }}
        >
          {item.mediaCount} img
        </span>,
      );
    }
    if (item.undelivered) {
      tags.push(
        <span
          key="undelivered"
          className="px-1.5 py-0.5 rounded text-[10.5px] font-medium whitespace-nowrap"
          style={{ background: 'var(--agy-warning-soft)', color: 'var(--agy-warning)' }}
        >
          undelivered
        </span>,
      );
    } else if (item.read === false) {
      tags.push(
        <span
          key="unread"
          className="px-1.5 py-0.5 rounded text-[10.5px] font-medium whitespace-nowrap"
          style={{ background: 'var(--agy-primary-soft)', color: 'var(--agy-primary)' }}
        >
          unread
        </span>,
      );
    }
    if (
      item.title &&
      (item.kind === 'peer_message' || item.kind === 'task_notification' || item.kind === 'system_notice')
    ) {
      tags.push(
        <span
          key="title"
          className="text-[11px] truncate max-w-[260px]"
          style={{ color: 'var(--agy-fg-faint)' }}
          title={item.title}
        >
          {item.title}
        </span>,
      );
    }
    return tags;
  };

  const loadFullLabel =
    item.contentLength > item.content.length
      ? `Load full message (~${formatBytes(item.contentLength)})`
      : 'Load full message';

  const hasBody = displayText.trim().length > 0;

  return (
    <div
      data-msg-id={item.id}
      data-msg-step={item.stepIndex ?? undefined}
      className={`min-w-0 ${deferRender ? 'cv-auto-step' : ''}`}
    >
      <article
        className={`rounded-xl border p-3.5 space-y-2.5 min-w-0 overflow-hidden ${isFlashing ? 'agy-jump-flash' : ''}`}
        style={{
          background: 'var(--agy-card)',
          borderColor: isFlashing ? 'var(--agy-primary)' : 'var(--agy-border)',
          borderLeftWidth: '3px',
          borderLeftColor: pill.accent,
        }}
      >
        {/* Consistent 3-slot top line */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span
              className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium whitespace-nowrap shrink-0"
              style={{ background: pill.bg, color: pill.color }}
            >
              {pill.label}
            </span>
            {renderParticipants()}
            {renderTags()}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {hasBody && (
              <>
                <div
                  role="group"
                  aria-label="Message render mode"
                  className="inline-flex p-0.5 rounded-md border"
                  style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
                >
                  <button
                    type="button"
                    aria-pressed={renderMode === 'md'}
                    onClick={() => onToggleRenderMode(item.id, 'md')}
                    className="px-1.5 py-0.5 rounded text-[10.5px] font-medium transition-colors"
                    style={{
                      background: renderMode === 'md' ? 'var(--agy-primary-soft)' : 'transparent',
                      color: renderMode === 'md' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                    }}
                  >
                    MD
                  </button>
                  <button
                    type="button"
                    aria-pressed={renderMode === 'raw'}
                    onClick={() => onToggleRenderMode(item.id, 'raw')}
                    className="px-1.5 py-0.5 rounded text-[10.5px] font-medium transition-colors"
                    style={{
                      background: renderMode === 'raw' ? 'var(--agy-primary-soft)' : 'transparent',
                      color: renderMode === 'raw' ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                    }}
                  >
                    Raw
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => onCopy(item.id, copyText)}
                  aria-label={copied ? 'Copied' : 'Copy message'}
                  title={copied ? 'Copied' : 'Copy message'}
                  className="inline-flex items-center justify-center w-6 h-6 rounded-md border transition-colors"
                  style={{
                    background: 'var(--agy-elevated)',
                    borderColor: 'var(--agy-border)',
                    color: copied ? 'var(--agy-success)' : 'var(--agy-fg-muted)',
                  }}
                >
                  {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                </button>
              </>
            )}

            {item.stepIndex !== null && (
              <Link
                to={`/sessions/${encodeURIComponent(conversationId)}?tab=timeline&step=${item.stepIndex}`}
                onClick={(e) => {
                  if (!isPlainLeftClick(e)) return;
                  e.preventDefault();
                  stampOriginMessage(conversationId, item.stepIndex);
                  onJumpToLocalStep(item.stepIndex!, item.seq ?? undefined);
                }}
                title={`Jump to Timeline step #${item.stepIndex}`}
                className="px-1.5 py-0.5 rounded-md border text-[11px] font-mono tabular-nums transition-colors hover:underline"
                style={{
                  background: 'var(--agy-elevated)',
                  borderColor: 'var(--agy-border)',
                  color: 'var(--agy-fg-2)',
                }}
              >
                #{item.stepIndex}
              </Link>
            )}

            {item.timestamp && (
              <span
                className="text-[11px] tabular-nums whitespace-nowrap"
                style={{ color: 'var(--agy-fg-faint)' }}
              >
                {formatShortDateTime(item.timestamp)}
              </span>
            )}
          </div>
        </div>

        {/* Body */}
        {hasBody ? (
          <div className="space-y-2 min-w-0">
            {(renderMode === 'raw' || preparedMd.trim().length > 0) && (
              <div
                className={`p-3 rounded-lg min-w-0 max-w-full overflow-x-auto ${
                  heightExpanded || !isTall ? '' : 'max-h-72 overflow-y-auto'
                }`}
                style={{ background: 'var(--agy-bg)' }}
              >
                {renderMode === 'md' ? (
                  <MarkdownView content={preparedMd} compact />
                ) : (
                  <pre
                    className="text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] font-mono m-0"
                    style={{ color: 'var(--agy-fg-2)' }}
                  >
                    {displayText}
                  </pre>
                )}
              </div>
            )}

            {renderMode === 'md' && userEnvelope && (
              <UserInputExtras
                envelope={userEnvelope}
                mediaPaths={item.mediaPaths}
                onOpenImage={onOpenImage}
              />
            )}

            {(isTall || isTruncatedUnloaded) && (
              <div className="flex flex-wrap items-center gap-2">
                {isTruncatedUnloaded && (
                  <button
                    type="button"
                    disabled={fullLoading}
                    onClick={() => onLoadFull(item)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11.5px] font-medium transition-colors disabled:opacity-60"
                    style={{
                      background: 'var(--agy-primary-soft)',
                      borderColor: 'var(--agy-border)',
                      color: 'var(--agy-primary)',
                    }}
                  >
                    <Maximize2 className="w-3 h-3" />
                    <span>{fullLoading ? 'Loading full message…' : loadFullLabel}</span>
                  </button>
                )}
                {isTall && (
                  <button
                    type="button"
                    onClick={() => onToggleHeight(item.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11.5px] font-medium transition-colors"
                    style={{
                      background: 'var(--agy-elevated)',
                      borderColor: 'var(--agy-border)',
                      color: 'var(--agy-fg-muted)',
                    }}
                  >
                    {heightExpanded ? (
                      <>
                        <ChevronUp className="w-3 h-3" />
                        <span>Collapse</span>
                      </>
                    ) : (
                      <>
                        <ChevronDown className="w-3 h-3" />
                        <span>Expand</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            )}

            {fullError && (
              <ErrorBanner
                message={fullError}
                onRetry={() => onLoadFull(item)}
                retryLabel="Retry expand"
              />
            )}
          </div>
        ) : (
          <div className="text-[12px] italic" style={{ color: 'var(--agy-fg-faint)' }}>
            {item.undelivered ? 'Message payload queued for delivery.' : 'Empty message body.'}
          </div>
        )}
      </article>
    </div>
  );
});

interface WorkTraceCardProps {
  item: UnifiedMessageItem;
  conversationId: string;
  order: MessageOrder;
  deferRender: boolean;
  isFlashing: boolean;
  fullTexts: Record<string, string>;
  fullLoadingIds: Set<string>;
  fullErrors: Record<string, string>;
  onLoadFullThought: (thoughtKey: string) => void;
  onJumpToLocalStep: (stepIndex: number, seq?: number) => void;
}

const WorkTraceCard = memo(function WorkTraceCard({
  item,
  conversationId,
  order,
  deferRender,
  isFlashing,
  fullTexts,
  fullLoadingIds,
  fullErrors,
  onLoadFullThought,
  onJumpToLocalStep,
}: WorkTraceCardProps) {
  const wt = item.workTrace;
  const [expanded, setExpanded] = useState(false);
  const [expandAllThoughts, setExpandAllThoughts] = useState(false);
  const [thoughtOverrides, setThoughtOverrides] = useState<Record<number, boolean>>({});

  const toggleThoughtSeq = useCallback(
    (seq: number) => {
      setThoughtOverrides((prev) => {
        const current = prev[seq] ?? expandAllThoughts;
        return { ...prev, [seq]: !current };
      });
    },
    [expandAllThoughts],
  );

  const toggleExpandAllThoughts = useCallback(() => {
    setExpandAllThoughts((prev) => {
      const next = !prev;
      setThoughtOverrides({});
      return next;
    });
  }, []);

  const interleavedEntries = useMemo(() => {
    if (!wt) return [];
    type Entry =
      | { kind: 'thought'; seq: number; subOrder: number; thought: typeof wt.thoughts[number] }
      | { kind: 'tool'; seq: number; subOrder: number; tool: typeof wt.tools[number] };
    const list: Entry[] = [];
    for (const thought of wt.thoughts) {
      list.push({ kind: 'thought', seq: thought.seq, subOrder: -1, thought });
    }
    wt.tools.forEach((tool, idx) => {
      list.push({ kind: 'tool', seq: tool.seq, subOrder: idx, tool });
    });
    list.sort((a, b) => a.seq - b.seq || a.subOrder - b.subOrder);
    if (order === 'desc') list.reverse();
    return list;
  }, [wt, order]);

  if (!wt) return null;

  const isThoughtOnly = wt.tools.length === 0 && wt.thoughts.length > 0;
  const orderedThoughts = order === 'desc' ? [...wt.thoughts].reverse() : wt.thoughts;
  const stepRangeLabel =
    wt.startStepIndex === wt.endStepIndex
      ? `#${wt.startStepIndex}`
      : `#${wt.startStepIndex}–#${wt.endStepIndex}`;
  const durationLabel =
    wt.durationMs !== null && wt.durationMs >= 1000 ? formatDurationMs(wt.durationMs) : null;

  const renderThoughtBody = (th: typeof wt.thoughts[number], showHeader: boolean) => {
    const thoughtKey = `thought:${th.seq}`;
    const loadedFull = fullTexts[thoughtKey];
    const text = loadedFull ?? th.text;
    const isTruncated = th.truncated && loadedFull === undefined;
    const loadingFull = fullLoadingIds.has(thoughtKey);
    const fullErr = fullErrors[thoughtKey];
    return (
      <div
        key={thoughtKey}
        className="rounded-md border px-2.5 py-2 space-y-1.5"
        style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
      >
        {showHeader && (
          <div className="flex items-center justify-between gap-2 text-[10.5px]">
            <span style={{ color: 'var(--agy-fg-faint)' }}>
              Thought · {th.charCount.toLocaleString()} chars
            </span>
            <Link
              to={`/sessions/${encodeURIComponent(conversationId)}?tab=timeline&step=${th.stepIndex}`}
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                stampOriginMessage(conversationId, th.stepIndex);
                onJumpToLocalStep(th.stepIndex, th.seq);
              }}
              title={`Jump to Timeline step #${th.stepIndex}`}
              className="font-mono tabular-nums hover:underline"
              style={{ color: 'var(--agy-fg-faint)' }}
            >
              #{th.stepIndex}
            </Link>
          </div>
        )}
        <div
          className="text-[11.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] max-h-64 overflow-y-auto"
          style={{ color: 'var(--agy-fg-muted)' }}
        >
          {text}
        </div>
        {isTruncated && (
          <button
            type="button"
            disabled={loadingFull}
            onClick={() => onLoadFullThought(thoughtKey)}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-medium disabled:opacity-60"
            style={{
              background: 'var(--agy-elevated)',
              borderColor: 'var(--agy-border)',
              color: 'var(--agy-fg-2)',
            }}
          >
            <Maximize2 className="w-2.5 h-2.5" />
            <span>{loadingFull ? 'Loading full thought…' : 'Load full thought'}</span>
          </button>
        )}
        {fullErr && (
          <ErrorBanner
            message={fullErr}
            onRetry={() => onLoadFullThought(thoughtKey)}
            retryLabel="Retry"
          />
        )}
      </div>
    );
  };

  return (
    <div
      data-msg-id={item.id}
      className={`ml-4 sm:ml-6 ${deferRender ? 'cv-auto-step' : ''}`}
    >
      <div
        className={`rounded-lg border min-w-0 ${isFlashing ? 'agy-jump-flash' : ''}`}
        style={{
          background: 'var(--agy-bg)',
          borderColor: 'var(--agy-border)',
        }}
      >
        <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 min-w-0">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
          >
            {expanded ? (
              <ChevronDown className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--agy-fg-faint)' }} />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--agy-fg-faint)' }} />
            )}

            {isThoughtOnly ? (
              <span className="text-[11.5px] font-medium truncate" style={{ color: 'var(--agy-fg-muted)' }}>
                {wt.summary}
                {durationLabel && (
                  <span className="font-normal tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                    {' '}· {durationLabel}
                  </span>
                )}
              </span>
            ) : (
              <span className="flex items-center gap-1.5 min-w-0 text-[11.5px]">
                {durationLabel && (
                  <span className="font-medium shrink-0 tabular-nums" style={{ color: 'var(--agy-fg-2)' }}>
                    Worked {durationLabel}
                  </span>
                )}
                {durationLabel && (
                  <span className="shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>·</span>
                )}
                <span className="truncate" style={{ color: 'var(--agy-fg-muted)' }} title={wt.summary}>
                  {wt.summary}
                </span>
                {wt.errorCount > 0 && (
                  <span
                    className="px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 tabular-nums"
                    style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}
                  >
                    {wt.errorCount} err
                  </span>
                )}
              </span>
            )}
          </button>

          <div className="flex items-center gap-2 shrink-0">
            <Link
              to={`/sessions/${encodeURIComponent(conversationId)}?tab=timeline&step=${wt.startStepIndex}`}
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                stampOriginMessage(conversationId, wt.startStepIndex);
                onJumpToLocalStep(wt.startStepIndex, item.seq ?? undefined);
              }}
              title={`Jump to Timeline ${stepRangeLabel}`}
              className="text-[10.5px] font-mono tabular-nums hover:underline"
              style={{ color: 'var(--agy-fg-faint)' }}
            >
              {stepRangeLabel}
            </Link>
            {item.timestamp && (
              <span
                className="text-[10.5px] tabular-nums whitespace-nowrap"
                style={{ color: 'var(--agy-fg-faint)' }}
              >
                {formatShortDateTime(item.timestamp)}
              </span>
            )}
          </div>
        </div>

        {expanded && (
          <div
            className="px-3 pb-2.5 pt-2 border-t space-y-1.5"
            style={{ borderColor: 'var(--agy-border)' }}
          >
            {isThoughtOnly ? (
              <div className="space-y-1.5">
                {orderedThoughts.map((th) => renderThoughtBody(th, orderedThoughts.length > 1))}
              </div>
            ) : (
              <div className="space-y-1">
                {(wt.thoughts.length > 0 || expandAllThoughts) && (
                  <div
                    className="flex items-center justify-between gap-2 pb-1.5 mb-1 border-b text-[10.5px]"
                    style={{ borderColor: 'var(--agy-border)' }}
                  >
                    <span className="tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                      {wt.tools.length} tool{wt.tools.length !== 1 ? 's' : ''} · {wt.thoughts.length} thought{wt.thoughts.length !== 1 ? 's' : ''}
                    </span>
                    <button
                      type="button"
                      aria-pressed={expandAllThoughts}
                      onClick={toggleExpandAllThoughts}
                      className="font-medium hover:underline"
                      style={{ color: expandAllThoughts ? 'var(--agy-primary)' : 'var(--agy-fg-muted)' }}
                      title="Expand all thoughts in this block (including new thoughts as they stream in)"
                    >
                      {expandAllThoughts ? 'Collapse thoughts' : 'Expand all thoughts'}
                    </button>
                  </div>
                )}
                {interleavedEntries.map((entry, idx) => {
                  if (entry.kind === 'thought') {
                    const th = entry.thought;
                    const isOpen = thoughtOverrides[th.seq] ?? expandAllThoughts;
                    return (
                      <div key={`thought:${th.seq}`} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 text-[11.5px] leading-snug min-w-0">
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => toggleThoughtSeq(th.seq)}
                            className="inline-flex items-center gap-1 min-w-0 text-left hover:underline"
                            style={{ color: 'var(--agy-fg-muted)' }}
                          >
                            {isOpen ? (
                              <ChevronDown className="w-3 h-3 shrink-0" style={{ color: 'var(--agy-fg-faint)' }} />
                            ) : (
                              <ChevronRight className="w-3 h-3 shrink-0" style={{ color: 'var(--agy-fg-faint)' }} />
                            )}
                            <span className="font-medium">Thought</span>
                            <span className="text-[10.5px] tabular-nums" style={{ color: 'var(--agy-fg-faint)' }}>
                              · {th.charCount.toLocaleString()} chars
                            </span>
                          </button>
                          <Link
                            to={`/sessions/${encodeURIComponent(conversationId)}?tab=timeline&step=${th.stepIndex}`}
                            onClick={(e) => {
                              if (!isPlainLeftClick(e)) return;
                              e.preventDefault();
                              stampOriginMessage(conversationId, th.stepIndex);
                              onJumpToLocalStep(th.stepIndex, th.seq);
                            }}
                            title={`Jump to Timeline step #${th.stepIndex}`}
                            className="text-[10px] font-mono tabular-nums shrink-0 hover:underline"
                            style={{ color: 'var(--agy-fg-faint)' }}
                          >
                            #{th.stepIndex}
                          </Link>
                        </div>
                        {isOpen && (
                          <div className="pl-4 pb-1">
                            {renderThoughtBody(th, false)}
                          </div>
                        )}
                      </div>
                    );
                  }

                  const t = entry.tool;
                  const isFileOp = t.category === 'read' || t.category === 'edit' || t.category === 'write';
                  return (
                    <div
                      key={`tool:${t.seq}:${idx}`}
                      className="flex items-center justify-between gap-2 text-[11.5px] leading-snug min-w-0"
                    >
                      <div className="flex items-baseline gap-1.5 min-w-0">
                        <span className="shrink-0" style={{ color: 'var(--agy-fg-faint)' }}>
                          {t.verb}
                        </span>
                        <span
                          className={`truncate ${isFileOp ? 'font-mono text-[11px]' : ''}`}
                          style={{ color: 'var(--agy-fg-2)' }}
                          title={t.label}
                        >
                          {t.label}
                        </span>
                        {t.addedLines !== undefined && t.addedLines > 0 && (
                          <span
                            className="text-[10.5px] font-mono tabular-nums shrink-0"
                            style={{ color: 'var(--agy-success)' }}
                          >
                            +{t.addedLines}
                          </span>
                        )}
                        {t.removedLines !== undefined && t.removedLines > 0 && (
                          <span
                            className="text-[10.5px] font-mono tabular-nums shrink-0"
                            style={{ color: 'var(--agy-error)' }}
                          >
                            -{t.removedLines}
                          </span>
                        )}
                        {t.isError && (
                          <span
                            className="px-1 rounded text-[10px] font-medium shrink-0"
                            style={{ background: 'var(--agy-error-soft)', color: 'var(--agy-error)' }}
                          >
                            err
                          </span>
                        )}
                      </div>
                      <Link
                        to={`/sessions/${encodeURIComponent(conversationId)}?tab=timeline&step=${t.stepIndex}`}
                        onClick={(e) => {
                          if (!isPlainLeftClick(e)) return;
                          e.preventDefault();
                          stampOriginMessage(conversationId, t.stepIndex);
                          onJumpToLocalStep(t.stepIndex, t.seq);
                        }}
                        title={`Jump to Timeline step #${t.stepIndex}`}
                        className="text-[10px] font-mono tabular-nums shrink-0 hover:underline"
                        style={{ color: 'var(--agy-fg-faint)' }}
                      >
                        #{t.stepIndex}
                      </Link>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

export interface MessagesTabProps {
  conversationId: string;
  swarmId?: string | null;
  relation: ConversationRelation;
  streamVersion: number;
  liveRefreshTick: number;
  focusStep?: number | null;
  focusBoardSeq?: number | null;
  focusToken?: number;
  resolvingLinkKey: string | null;
  formatPeerLabel: (convId: string) => string;
  hasKnownPeer: (convId: string) => boolean;
  onJumpToLocalStep: (stepIndex: number, seq?: number) => void;
  onOpenImage?: (src: string, caption: string) => void;
  onResolveAndJumpToPeerMessage: (
    linkKey: string,
    targetId: string,
    direction: 'received' | 'sent',
    peerId: string,
    timestamp?: string,
    snippet?: string,
    fallbackStep?: number,
  ) => Promise<void> | void;
}

interface LoadedMessagesState {
  conversationId: string;
  queryKey: string;
  response: MessagesResponse;
  items: UnifiedMessageItem[];
}

export function MessagesTab({
  conversationId,
  swarmId = null,
  relation,
  streamVersion,
  liveRefreshTick,
  focusStep = null,
  focusBoardSeq = null,
  focusToken = 0,
  resolvingLinkKey,
  formatPeerLabel,
  hasKnownPeer,
  onJumpToLocalStep,
  onOpenImage,
  onResolveAndJumpToPeerMessage,
}: MessagesTabProps) {
  const [channel, setChannel] = useState<MessageChannelFilter>('conversations');
  const [direction, setDirection] = useState<MessageDirectionFilter>('all');
  const [peerId, setPeerId] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [showWork, setShowWork] = useState<boolean>(readSavedShowWork);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [order, setOrder] = useState<MessageOrder>('desc');

  const toggleShowWork = useCallback(() => {
    setShowWork((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SHOW_WORK_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const [renderModeOverrides, setRenderModeOverrides] = useState<Record<string, 'md' | 'raw'>>({});
  const [expandedHeightIds, setExpandedHeightIds] = useState<Set<string>>(() => new Set());
  const [fullTexts, setFullTexts] = useState<Record<string, string>>({});
  const [fullLoadingIds, setFullLoadingIds] = useState<Set<string>>(() => new Set());
  const [fullErrors, setFullErrors] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [flashingId, setFlashingId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  const listRef = useRef<HTMLDivElement | null>(null);
  const handledFocusKeyRef = useRef<string | null>(null);
  const autoWidenedFocusKeyRef = useRef<string | null>(null);

  const focusKey =
    focusStep !== null
      ? `${conversationId}:s:${focusStep}:${focusToken}`
      : focusBoardSeq !== null
        ? `${conversationId}:b:${focusBoardSeq}:${focusToken}`
        : null;
  const activeFocusStep =
    focusStep !== null && focusKey !== handledFocusKeyRef.current ? focusStep : null;
  const activeFocusBoardSeq =
    focusStep === null && focusBoardSeq !== null && focusKey !== handledFocusKeyRef.current
      ? focusBoardSeq
      : null;

  const prevConvIdRef = useRef(conversationId);
  const [loaded, setLoaded] = useState<LoadedMessagesState | null>(() => {
    const initialPath = buildMessagesPath(conversationId, {
      channel: 'conversations',
      direction: 'all',
      peerId: '',
      unreadOnly: false,
      includeWork: readSavedShowWork(),
      search: '',
      order: 'desc',
      offset: 0,
      focusStep,
      focusBoardSeq: focusStep === null ? focusBoardSeq : null,
    });
    const cached = getCached<MessagesResponse>(initialPath);
    if (!cached) return null;
    return {
      conversationId,
      queryKey: initialPath,
      response: cached,
      items: cached.messages,
    };
  });

  useEffect(() => {
    if (prevConvIdRef.current === conversationId) return;
    prevConvIdRef.current = conversationId;
    setPeerId('');
    setUnreadOnly(false);
    setSearchInput('');
    setDebouncedSearch('');
    setRenderModeOverrides({});
    setExpandedHeightIds(new Set());
    setFullTexts({});
    setFullLoadingIds(new Set());
    setFullErrors({});
    setFlashingId(null);
    setError(null);
    setLoadMoreError(null);
    setLoadingMore(false);
  }, [conversationId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const id = window.setTimeout(() => setDebouncedSearch(searchInput), 150);
    return () => window.clearTimeout(id);
  }, [searchInput]);

  const showPeerFilter =
    channel === 'conversations' || channel === 'peer' || channel === 'all';
  const showWorkToggle =
    channel === 'conversations' || channel === 'user_agent' || channel === 'peer' || channel === 'all';
  useEffect(() => {
    if (!showPeerFilter && peerId) setPeerId('');
  }, [showPeerFilter, peerId]);

  const isSameSession = prevConvIdRef.current === conversationId;
  const effectivePeerId = isSameSession && showPeerFilter ? peerId : '';
  const effectiveUnreadOnly = isSameSession ? unreadOnly : false;
  const effectiveSearch = isSameSession ? debouncedSearch : '';

  const page0Path = useMemo(
    () =>
      buildMessagesPath(conversationId, {
        channel,
        direction,
        peerId: effectivePeerId,
        unreadOnly: effectiveUnreadOnly,
        includeWork: showWork,
        search: effectiveSearch,
        order,
        offset: 0,
        focusStep: activeFocusStep,
        focusBoardSeq: activeFocusBoardSeq,
      }),
    [conversationId, channel, direction, effectivePeerId, effectiveUnreadOnly, showWork, effectiveSearch, order, activeFocusStep, activeFocusBoardSeq],
  );

  const lastLiveTickRef = useRef(liveRefreshTick);
  const loadedItemsLenRef = useRef(loaded?.items.length ?? 0);
  loadedItemsLenRef.current = loaded?.queryKey === page0Path ? loaded.items.length : 0;

  useEffect(() => {
    let active = true;
    const isLiveTick = liveRefreshTick !== lastLiveTickRef.current;
    lastLiveTickRef.current = liveRefreshTick;

    if (isLiveTick && loadedItemsLenRef.current > PAGE_SIZE) return;

    const cached = getCached<MessagesResponse>(page0Path);
    if (cached && !isLiveTick) {
      setLoaded({
        conversationId,
        queryKey: page0Path,
        response: cached,
        items: cached.messages,
      });
    }

    const forceFetch = isLiveTick || retryToken > 0;
    setLoading(true);
    setError(null);
    setLoadMoreError(null);

    apiFetchSWR<MessagesResponse>(page0Path, streamVersion, { force: forceFetch })
      .then((res) => {
        if (!active) return;
        setLoaded({
          conversationId,
          queryKey: page0Path,
          response: res,
          items: res.messages,
        });
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError((err as Error)?.message || 'Failed to load messages.');
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [page0Path, conversationId, streamVersion, liveRefreshTick, retryToken]);

  // Auto-widen to 'all' once if focusStep/focusBoardSeq wasn't found in the current channel, then scroll & flash
  useEffect(() => {
    if (!focusKey || (focusStep === null && focusBoardSeq === null) || loading) return;
    if (!loaded || loaded.conversationId !== conversationId || loaded.queryKey !== page0Path) return;
    if (handledFocusKeyRef.current === focusKey) return;

    const targetItem =
      (loaded.response.focusMessageId
        ? loaded.items.find((m) => m.id === loaded.response.focusMessageId)
        : undefined) ??
      (focusStep !== null
        ? loaded.items.find((m) => m.stepIndex === focusStep)
        : focusBoardSeq !== null
          ? loaded.items.find((m) => m.swarmBoardId === focusBoardSeq && m.direction === 'sent') ??
            loaded.items.find((m) => m.swarmBoardId === focusBoardSeq)
          : undefined);

    if (!targetItem) {
      if (channel !== 'all' && autoWidenedFocusKeyRef.current !== focusKey) {
        autoWidenedFocusKeyRef.current = focusKey;
        setChannel('all');
      }
      return;
    }

    handledFocusKeyRef.current = focusKey;
    const targetId = targetItem.id;
    window.requestAnimationFrame(() => {
      const container = listRef.current;
      const el = container?.querySelector(`[data-msg-id="${CSS.escape(targetId)}"]`) as HTMLElement | null;
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      setFlashingId(targetId);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => {
        setFlashingId((cur) => (cur === targetId ? null : cur));
      }, 1450);
    });
  }, [focusKey, focusStep, loaded, conversationId, page0Path, loading, channel]);

  const loadMore = useCallback(async () => {
    if (!loaded || loadingMore || loaded.items.length >= loaded.response.total) return;
    const nextOffset = loaded.response.offset + loaded.items.length;
    if (nextOffset >= loaded.response.total) return;
    const nextPath = buildMessagesPath(conversationId, {
      channel,
      direction,
      peerId: effectivePeerId,
      unreadOnly: effectiveUnreadOnly,
      includeWork: showWork,
      search: effectiveSearch,
      order,
      offset: nextOffset,
    });
    const currentKey = loaded.queryKey;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await apiFetch<MessagesResponse>(nextPath);
      setLoaded((prev) => {
        if (!prev || prev.queryKey !== currentKey) return prev;
        const seen = new Set(prev.items.map((m) => m.id));
        const appended = res.messages.filter((m) => !seen.has(m.id));
        return {
          ...prev,
          response: { ...res, offset: prev.response.offset },
          items: [...prev.items, ...appended],
        };
      });
    } catch (err) {
      setLoadMoreError((err as Error)?.message || 'Failed to load more messages.');
    } finally {
      setLoadingMore(false);
    }
  }, [loaded, loadingMore, conversationId, channel, direction, effectivePeerId, effectiveUnreadOnly, showWork, effectiveSearch, order]);

  const handleToggleRenderMode = useCallback((id: string, nextMode: 'md' | 'raw') => {
    setRenderModeOverrides((prev) => ({ ...prev, [id]: nextMode }));
  }, []);

  const handleToggleHeight = useCallback((id: string) => {
    setExpandedHeightIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleCopy = useCallback(async (id: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopiedId(id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1200);
  }, []);

  const handleLoadFullById = useCallback(
    async (id: string, expandHeight: boolean) => {
      setFullLoadingIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      setFullErrors((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      try {
        const res = await apiFetch<FullMessageResponse>(
          `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(id)}`,
        );
        setFullTexts((prev) => ({ ...prev, [id]: res.content }));
        if (expandHeight) {
          setExpandedHeightIds((prev) => {
            const next = new Set(prev);
            next.add(id);
            return next;
          });
        }
      } catch (err) {
        setFullErrors((prev) => ({
          ...prev,
          [id]: (err as Error)?.message || 'Failed to load full content.',
        }));
      } finally {
        setFullLoadingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [conversationId],
  );

  const handleLoadFull = useCallback(
    (item: UnifiedMessageItem) => handleLoadFullById(item.id, true),
    [handleLoadFullById],
  );

  const handleLoadFullThought = useCallback(
    (thoughtKey: string) => {
      void handleLoadFullById(thoughtKey, false);
    },
    [handleLoadFullById],
  );

  const visibleData = loaded?.conversationId === conversationId ? loaded : null;
  const counts = visibleData?.response.counts;
  const peers = visibleData?.response.peers ?? [];
  const items = visibleData?.items ?? [];
  const totalFiltered = visibleData?.response.total ?? 0;
  const pageStartOffset = visibleData?.response.offset ?? 0;
  const remainingCount = Math.max(0, totalFiltered - (pageStartOffset + items.length));
  const unreadTotal = (counts?.unread ?? 0) + (counts?.undelivered ?? 0);

  const showInitialSkeleton = useDelayedFlag(loading && visibleData === null, 120);
  const showColdLoading = useDelayedFlag(loading && visibleData !== null, 120);

  const formatPeerOption = (p: MessagesResponse['peers'][number]): string => {
    const name = hasKnownPeer(p.peerId)
      ? formatPeerLabel(p.peerId)
      : p.label || formatPeerLabel(p.peerId);
    return `${name} (↑${p.sentCount} ↓${p.receivedCount})`;
  };

  return (
    <div className="space-y-3 min-h-[240px]">
      {/* Toolbar */}
      <div
        className="p-3 rounded-xl border space-y-2.5"
        style={{ background: 'var(--agy-card)', borderColor: 'var(--agy-border)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            aria-label="Message channel"
            className="inline-flex flex-wrap p-0.5 rounded-lg border max-w-full"
            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
          >
            {CHANNEL_OPTIONS.map(([key, label, countKey]) => {
              const active = channel === key;
              const badgeCount = counts ? counts[countKey] : null;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setChannel(key)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11.5px] font-medium transition-colors whitespace-nowrap"
                  style={{
                    background: active ? 'var(--agy-primary-soft)' : 'transparent',
                    color: active ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                  }}
                >
                  <span>{label}</span>
                  {badgeCount !== null && (
                    <span
                      className="text-[10.5px] tabular-nums"
                      style={{ color: active ? 'var(--agy-primary)' : 'var(--agy-fg-faint)' }}
                    >
                      {badgeCount.toLocaleString()}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label="Message direction"
            className="inline-flex p-0.5 rounded-lg border shrink-0"
            style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
          >
            {DIRECTION_OPTIONS.map(([key, label]) => {
              const active = direction === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setDirection(key)}
                  className="px-2.5 py-1 rounded-md text-[11.5px] font-medium transition-colors whitespace-nowrap"
                  style={{
                    background: active ? 'var(--agy-primary-soft)' : 'transparent',
                    color: active ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
            {showPeerFilter && peers.length > 0 && (
              <select
                aria-label="Filter by peer"
                value={peerId}
                onChange={(e) => setPeerId(e.target.value)}
                className="px-2.5 py-1 rounded-lg border text-[12px] max-w-[260px] min-w-0"
                style={{
                  background: 'var(--agy-bg)',
                  borderColor: 'var(--agy-border)',
                  color: 'var(--agy-fg-2)',
                }}
              >
                <option value="">All peers ({peers.length})</option>
                {peers.map((p) => (
                  <option key={p.peerId} value={p.peerId}>
                    {formatPeerOption(p)}
                  </option>
                ))}
              </select>
            )}

            {showWorkToggle && (
              <button
                type="button"
                aria-pressed={showWork}
                onClick={toggleShowWork}
                title="Show indented thinking traces and summarized tool calls"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11.5px] font-medium transition-colors whitespace-nowrap"
                style={{
                  background: showWork ? 'var(--agy-primary-soft)' : 'var(--agy-bg)',
                  borderColor: showWork ? 'var(--agy-primary)' : 'var(--agy-border)',
                  color: showWork ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                }}
              >
                <span>Work</span>
                {counts && (
                  <span className="tabular-nums text-[10.5px]">
                    {counts.work.toLocaleString()}
                  </span>
                )}
              </button>
            )}

            {(unreadTotal > 0 || unreadOnly) && (
              <button
                type="button"
                aria-pressed={unreadOnly}
                onClick={() => setUnreadOnly((v) => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11.5px] font-medium transition-colors whitespace-nowrap"
                style={{
                  background: unreadOnly ? 'var(--agy-warning-soft)' : 'var(--agy-bg)',
                  borderColor: unreadOnly ? 'var(--agy-warning)' : 'var(--agy-border)',
                  color: unreadOnly ? 'var(--agy-warning)' : 'var(--agy-fg-muted)',
                }}
              >
                <span>Unread / Undelivered</span>
                <span className="tabular-nums text-[10.5px]">{unreadTotal.toLocaleString()}</span>
              </button>
            )}

            <div className="relative flex-1 min-w-[160px] max-w-xs">
              <Search
                className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                style={{ color: 'var(--agy-fg-faint)' }}
              />
              <input
                type="search"
                aria-label="Search messages"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search messages…"
                className="w-full pl-8 pr-7 py-1 rounded-lg border text-[12px]"
                style={{
                  background: 'var(--agy-bg)',
                  borderColor: 'var(--agy-border)',
                  color: 'var(--agy-fg)',
                }}
              />
              {searchInput && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearchInput('');
                    setDebouncedSearch('');
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2"
                  style={{ color: 'var(--agy-fg-faint)' }}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <div
              role="group"
              aria-label="Sort order"
              className="inline-flex p-0.5 rounded-lg border"
              style={{ background: 'var(--agy-bg)', borderColor: 'var(--agy-border)' }}
            >
              {ORDER_OPTIONS.map(([key, label]) => {
                const active = order === key;
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setOrder(key)}
                    className="px-2 py-0.5 rounded-md text-[11.5px] font-medium transition-colors"
                    style={{
                      background: active ? 'var(--agy-primary-soft)' : 'transparent',
                      color: active ? 'var(--agy-primary)' : 'var(--agy-fg-muted)',
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {visibleData && (
              <span
                className="text-[11.5px] tabular-nums whitespace-nowrap"
                style={{ color: 'var(--agy-fg-faint)' }}
              >
                {pageStartOffset > 0 && items.length > 0
                  ? `Showing ${(pageStartOffset + 1).toLocaleString()}–${(pageStartOffset + items.length).toLocaleString()} of ${totalFiltered.toLocaleString()}`
                  : `Showing ${items.length.toLocaleString()} of ${totalFiltered.toLocaleString()}`}
              </span>
            )}
          </div>
        </div>
      </div>

      {error && (
        <ErrorBanner
          message={error}
          onRetry={() => setRetryToken((t) => t + 1)}
        />
      )}

      <div className="relative min-h-[240px]">
        {showColdLoading && (
          <div className="cold-loading-bar-overlay" role="status" aria-label="Updating messages">
            <div className="cold-loading-bar" />
          </div>
        )}

        <div ref={listRef} className={`space-y-2.5 ${showColdLoading ? 'is-revalidating' : ''}`}>
          {visibleData === null && showInitialSkeleton && (
            <div className="space-y-2.5" aria-label="Loading messages">
              <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
              <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
              <div className="h-24 rounded-xl animate-pulse" style={{ background: 'var(--agy-card)' }} />
            </div>
          )}

          {visibleData !== null && items.length === 0 && !loading && (
            <div
              className="p-8 rounded-xl border text-center text-[13px]"
              style={{
                background: 'var(--agy-card)',
                borderColor: 'var(--agy-border)',
                color: 'var(--agy-fg-faint)',
              }}
            >
              {debouncedSearch.trim() || effectivePeerId || unreadOnly || direction !== 'all'
                ? 'No messages match the current filters.'
                : 'No messages recorded in this channel.'}
            </div>
          )}

          {items.map((m, idx) => {
            const isTarget =
              flashingId === m.id ||
              (activeFocusStep !== null && (visibleData?.response.focusMessageId === m.id || m.stepIndex === activeFocusStep)) ||
              (activeFocusBoardSeq !== null && (visibleData?.response.focusMessageId === m.id || m.swarmBoardId === activeFocusBoardSeq));
            if (m.kind === 'work_trace') {
              return (
                <WorkTraceCard
                  key={m.id}
                  item={m}
                  conversationId={conversationId}
                  order={order}
                  deferRender={idx >= 8 && !isTarget}
                  isFlashing={flashingId === m.id}
                  fullTexts={fullTexts}
                  fullLoadingIds={fullLoadingIds}
                  fullErrors={fullErrors}
                  onLoadFullThought={handleLoadFullThought}
                  onJumpToLocalStep={onJumpToLocalStep}
                />
              );
            }
            const defaultMode: 'md' | 'raw' = m.kind === 'task_notification' ? 'raw' : 'md';
            const mode = renderModeOverrides[m.id] ?? defaultMode;
            return (
              <MessageCard
                key={m.id}
                item={m}
                conversationId={conversationId}
                swarmId={swarmId ?? visibleData?.response.swarmId ?? null}
                relation={relation}
                deferRender={idx >= 8 && !isTarget}
                isFlashing={flashingId === m.id}
                fullText={fullTexts[m.id]}
                fullLoading={fullLoadingIds.has(m.id)}
                fullError={fullErrors[m.id]}
                renderMode={mode}
                heightExpanded={expandedHeightIds.has(m.id)}
                copied={copiedId === m.id}
                resolvingLinkKey={resolvingLinkKey}
                formatPeerLabel={formatPeerLabel}
                hasKnownPeer={hasKnownPeer}
                onToggleRenderMode={handleToggleRenderMode}
                onToggleHeight={handleToggleHeight}
                onCopy={handleCopy}
                onLoadFull={handleLoadFull}
                onJumpToLocalStep={onJumpToLocalStep}
                onOpenImage={onOpenImage}
                onResolveAndJumpToPeerMessage={onResolveAndJumpToPeerMessage}
              />
            );
          })}

          {loadMoreError && (
            <ErrorBanner
              message={loadMoreError}
              onRetry={() => void loadMore()}
              retryLabel="Retry load more"
            />
          )}

          {remainingCount > 0 && (
            <div className="pt-1 flex justify-center">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void loadMore()}
                className="px-4 py-1.5 rounded-lg border text-[12.5px] font-medium transition-colors disabled:opacity-60"
                style={{
                  background: 'var(--agy-card)',
                  borderColor: 'var(--agy-border)',
                  color: 'var(--agy-fg-2)',
                }}
              >
                {loadingMore
                  ? 'Loading…'
                  : `Load more (${remainingCount.toLocaleString()} remaining)`}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
