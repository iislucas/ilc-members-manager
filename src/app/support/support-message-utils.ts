import {
  MessageDeliveryState,
  SupportAttachment,
  SupportMessage,
} from '../../../functions/src/data-model/support';

export interface PendingSupportMessage {
  message: SupportMessage;
  state: 'sending' | 'failed';
  attachments: SupportAttachment[];
  sendEmail?: boolean;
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
