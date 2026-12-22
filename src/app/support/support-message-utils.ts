import {
  MessageDeliveryState,
  SupportAttachment,
  SupportEmailQuoteMode,
  SupportMessage,
} from '../../../functions/src/data-model/support';

export interface PendingSupportMessage {
  message: SupportMessage;
  state: 'sending' | 'failed';
  attachments: SupportAttachment[];
  sendEmail?: boolean;
  emailQuoteMode?: SupportEmailQuoteMode;
}

export interface DisplayedSupportMessage {
  message: SupportMessage;
  deliveryState: MessageDeliveryState;
}

export function createClientMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `client_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Determines the modern messaging delivery state for a Firestore-backed message
 * using Firestore's SnapshotMetadata (`hasPendingWrites`, `fromCache`) and
 * server-side `viewedByRecipient` / `serverUpdatedAt` fields.
 */
export function resolveServerMessageDeliveryState(
  msg: SupportMessage,
  docMeta?: { fromCache: boolean; hasPendingWrites: boolean },
): MessageDeliveryState {
  if (docMeta?.hasPendingWrites) {
    return 'sending';
  }
  if (docMeta?.fromCache && !msg.serverUpdatedAt) {
    return 'cached';
  }
  if (msg.viewedByRecipient?.viewedAt) {
    return 'viewed';
  }
  return 'sent';
}

/**
 * Merges Firestore-synced messages with local optimistic pending/failed sends,
 * dropping any pending entry whose `clientMessageId` has already arrived from
 * the server.
 */
export function mergeDisplayedMessages(
  serverMessages: SupportMessage[],
  pendingMessages: PendingSupportMessage[],
  docMetaMap: Record<string, { fromCache: boolean; hasPendingWrites: boolean }>,
): DisplayedSupportMessage[] {
  const confirmedClientIds = new Set(
    serverMessages.map((m) => m.clientMessageId).filter((id): id is string => Boolean(id)),
  );
  const synced: DisplayedSupportMessage[] = serverMessages.map((message) => ({
    message,
    deliveryState: resolveServerMessageDeliveryState(message, docMetaMap[message.docId]),
  }));
  const stillPending: DisplayedSupportMessage[] = pendingMessages
    .filter((p) => !p.message.clientMessageId || !confirmedClientIds.has(p.message.clientMessageId))
    .map((p) => ({
      message: p.message,
      deliveryState: p.state,
    }));
  return [...synced, ...stillPending];
}

export type PlainTextToken =
  | { type: 'text'; value: string }
  | { type: 'link'; href: string; label: string };

/**
 * Splits plain-text email content into literal text and safe `http://` / `https://`
 * link tokens so inbound email bodies render with exact whitespace and HTML escaping
 * (never mangling `<email@domain>`, `foo_bar_baz`, or raw `<tags>` through Markdown).
 */
export function tokenizePlainTextWithLinks(text: string): PlainTextToken[] {
  if (!text) return [];
  const urlRe = /https?:\/\/[^\s<>()]+/gi;
  const tokens: PlainTextToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = urlRe.exec(text)) !== null) {
    let url = match[0];
    const start = match.index;
    // Strip trailing sentence punctuation that is almost never part of the URL
    while (url.length > 0 && /[.,;:!?'"\]]$/.test(url)) {
      url = url.slice(0, -1);
    }
    if (start > lastIndex) {
      tokens.push({ type: 'text', value: text.slice(lastIndex, start) });
    }
    if (url.length > 'https://'.length) {
      tokens.push({ type: 'link', href: url, label: url });
      lastIndex = start + url.length;
    } else {
      tokens.push({ type: 'text', value: match[0] });
      lastIndex = start + match[0].length;
    }
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return tokens;
}

export function isImageAttachment(att: Pick<SupportAttachment, 'contentType'>): boolean {
  return (att.contentType || '').toLowerCase().startsWith('image/');
}

export function isPdfAttachment(att: Pick<SupportAttachment, 'contentType' | 'fileName'>): boolean {
  const ct = (att.contentType || '').toLowerCase();
  return ct === 'application/pdf' || (att.fileName || '').toLowerCase().endsWith('.pdf');
}

export function isPreviewableAttachment(
  att: Pick<SupportAttachment, 'contentType' | 'fileName'>,
): boolean {
  return isImageAttachment(att) || isPdfAttachment(att);
}

export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

export type TimelineSpeakerSide = 'admin' | 'requester';

export interface TimelineExchangeSlice<T> {
  hiddenItems: T[];
  visibleItems: T[];
  hiddenMessageCount: number;
}

/**
 * Splits a chronologically ordered support timeline so only the last
 * `maxSpeakerRuns` consecutive speaker blocks (default 2: i.e. at most one
 * alternation of speaker, such as `[their messages, your messages]` or
 * `[your messages, their messages]`) are shown by default.
 *
 * Consecutive messages from the same side stay grouped together in one run.
 * Non-message items (e.g. admin internal notes / system events where
 * `getSpeakerSide(item)` returns `null`) do not count as speaker alternations:
 * notes inside or after the last 2 exchanges remain visible, while notes before
 * the earliest visible message are collapsed alongside earlier messages.
 */
export function splitTimelineByLastExchanges<T>(
  items: T[],
  getSpeakerSide: (item: T) => TimelineSpeakerSide | null,
  maxSpeakerRuns = 2,
): TimelineExchangeSlice<T> {
  if (items.length === 0 || maxSpeakerRuns <= 0) {
    return {
      hiddenItems: [],
      visibleItems: items,
      hiddenMessageCount: 0,
    };
  }

  let lastSide: TimelineSpeakerSide | null = null;
  let runsSeen = 0;
  let cutoffIndex = 0;
  let hasEarlierExchange = false;

  for (let i = items.length - 1; i >= 0; i--) {
    const side = getSpeakerSide(items[i]);
    if (!side) continue;

    if (side !== lastSide) {
      if (runsSeen === maxSpeakerRuns) {
        hasEarlierExchange = true;
        break;
      }
      runsSeen++;
      lastSide = side;
    }
    cutoffIndex = i;
  }

  if (!hasEarlierExchange || cutoffIndex <= 0) {
    return {
      hiddenItems: [],
      visibleItems: items,
      hiddenMessageCount: 0,
    };
  }

  const hiddenItems = items.slice(0, cutoffIndex);
  const visibleItems = items.slice(cutoffIndex);
  const hiddenMessageCount = hiddenItems.filter((item) => getSpeakerSide(item) !== null).length;

  return {
    hiddenItems,
    visibleItems,
    hiddenMessageCount,
  };
}

/**
 * Builds the Show/Hide toggle label for collapsed earlier messages in a support thread.
 */
export function formatEarlierMessagesToggleLabel(
  expanded: boolean,
  hiddenMessageCount: number,
  hiddenNoteCount = 0,
): string {
  const verb = expanded ? 'Hide' : 'Show';
  const msgText =
    hiddenMessageCount === 1
      ? '1 previous message'
      : `${hiddenMessageCount} previous messages`;
  if (hiddenNoteCount > 0) {
    const noteText = hiddenNoteCount === 1 ? '1 note' : `${hiddenNoteCount} notes`;
    return `${verb} ${msgText} (${noteText})`;
  }
  return `${verb} ${msgText}`;
}
