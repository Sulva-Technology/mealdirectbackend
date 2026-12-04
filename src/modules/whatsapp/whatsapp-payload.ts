import type {
  DeliveryState,
  DeliveryStatusUpdate,
  InboundMessage,
  ParsedWebhook
} from './whatsapp.types.js';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseTimestamp(value: unknown): Date {
  const seconds = typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date();
}

const deliveryStates: readonly DeliveryState[] = ['sent', 'delivered', 'read', 'failed'];

function parseMessage(raw: Json, profileNames: Map<string, string>): InboundMessage | undefined {
  const messageId = asString(raw.id);
  const waId = asString(raw.from);
  const rawType = asString(raw.type) ?? 'unknown';
  if (messageId === null || waId === null) {
    return undefined;
  }

  const base = {
    messageId,
    waId,
    profileName: profileNames.get(waId) ?? null,
    receivedAt: parseTimestamp(raw.timestamp),
    rawType,
    text: null,
    replyId: null,
    replyTitle: null
  };

  if (rawType === 'text' && isObject(raw.text)) {
    return { ...base, kind: 'text', text: asString(raw.text.body) };
  }

  if (rawType === 'interactive' && isObject(raw.interactive)) {
    const interactive = raw.interactive;
    if (interactive.type === 'button_reply' && isObject(interactive.button_reply)) {
      return {
        ...base,
        kind: 'button',
        replyId: asString(interactive.button_reply.id),
        replyTitle: asString(interactive.button_reply.title)
      };
    }
    if (interactive.type === 'list_reply' && isObject(interactive.list_reply)) {
      return {
        ...base,
        kind: 'list',
        replyId: asString(interactive.list_reply.id),
        replyTitle: asString(interactive.list_reply.title)
      };
    }
  }

  // Quick-reply buttons on an approved template arrive as type "button".
  if (rawType === 'button' && isObject(raw.button)) {
    return {
      ...base,
      kind: 'button',
      replyId: asString(raw.button.payload),
      replyTitle: asString(raw.button.text)
    };
  }

  return { ...base, kind: 'unsupported' };
}

function parseStatus(raw: Json): DeliveryStatusUpdate | undefined {
  const messageId = asString(raw.id);
  const waId = asString(raw.recipient_id);
  const status = asString(raw.status);
  if (
    messageId === null ||
    waId === null ||
    status === null ||
    !deliveryStates.includes(status as DeliveryState)
  ) {
    return undefined;
  }

  const firstError = asArray(raw.errors).find(isObject);
  const errorData =
    firstError !== undefined && isObject(firstError.error_data) ? firstError.error_data : undefined;
  const code = firstError?.code;
  return {
    messageId,
    waId,
    status: status as DeliveryState,
    errorCode: typeof code === 'number' || typeof code === 'string' ? String(code) : null,
    errorDetail:
      (errorData !== undefined ? asString(errorData.details) : null) ??
      (firstError !== undefined
        ? (asString(firstError.message) ?? asString(firstError.title))
        : null)
  };
}

/**
 * Normalises a Meta WhatsApp Cloud API webhook body into inbound messages and delivery-status
 * updates. Fully defensive: unknown shapes are skipped, never thrown on, so a payload Meta adds
 * a field to tomorrow can't turn into a 500 (and a redelivery storm). Changes addressed to a
 * different phone number id than ours are ignored.
 */
export function parseWhatsAppWebhook(body: unknown, expectedPhoneNumberId: string): ParsedWebhook {
  const parsed: ParsedWebhook = { messages: [], statuses: [] };
  if (!isObject(body) || body.object !== 'whatsapp_business_account') {
    return parsed;
  }

  for (const entry of asArray(body.entry)) {
    if (!isObject(entry)) continue;
    for (const change of asArray(entry.changes)) {
      if (!isObject(change) || change.field !== 'messages' || !isObject(change.value)) continue;
      const value = change.value;
      const metadata = isObject(value.metadata) ? value.metadata : {};
      if (asString(metadata.phone_number_id) !== expectedPhoneNumberId) continue;

      const profileNames = new Map<string, string>();
      for (const contact of asArray(value.contacts)) {
        if (!isObject(contact)) continue;
        const waId = asString(contact.wa_id);
        const name = isObject(contact.profile) ? asString(contact.profile.name) : null;
        if (waId !== null && name !== null) {
          profileNames.set(waId, name);
        }
      }

      for (const message of asArray(value.messages)) {
        if (!isObject(message)) continue;
        const normalised = parseMessage(message, profileNames);
        if (normalised !== undefined) parsed.messages.push(normalised);
      }

      for (const status of asArray(value.statuses)) {
        if (!isObject(status)) continue;
        const normalised = parseStatus(status);
        if (normalised !== undefined) parsed.statuses.push(normalised);
      }
    }
  }

  return parsed;
}
