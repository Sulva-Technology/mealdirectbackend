import type {
  OutboundButton,
  OutboundListRow,
  OutboundListSection,
  OutboundMessage
} from './whatsapp.types.js';

// Hard limits from the WhatsApp Cloud API. Exceeding any of them makes Meta reject the whole
// message, so every builder clamps instead of trusting its caller (menu item names, vendor
// names and descriptions are vendor-authored and unbounded).
export const WhatsAppLimits = {
  textBody: 4096,
  interactiveBody: 1024,
  buttonTitle: 20,
  maxButtons: 3,
  listButtonLabel: 20,
  rowTitle: 24,
  rowDescription: 72,
  sectionTitle: 24,
  maxListRows: 10,
  replyId: 200
} as const;

const ellipsis = '…';

export function clamp(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, Math.max(0, max - ellipsis.length)).trimEnd()}${ellipsis}`;
}

export function formatNaira(kobo: number): string {
  const naira = kobo / 100;
  const hasKobo = kobo % 100 !== 0;
  return `₦${naira.toLocaleString('en-NG', {
    minimumFractionDigits: hasKobo ? 2 : 0,
    maximumFractionDigits: 2
  })}`;
}

export function text(body: string): OutboundMessage {
  return { type: 'text', body: clamp(body, WhatsAppLimits.textBody) };
}

export function buttons(body: string, options: readonly OutboundButton[]): OutboundMessage {
  return {
    type: 'buttons',
    body: clamp(body, WhatsAppLimits.interactiveBody),
    buttons: options.slice(0, WhatsAppLimits.maxButtons).map((button) => ({
      id: button.id.slice(0, WhatsAppLimits.replyId),
      title: clamp(button.title, WhatsAppLimits.buttonTitle)
    }))
  };
}

export function list(
  body: string,
  buttonLabel: string,
  rows: readonly OutboundListRow[],
  sectionTitle?: string
): OutboundMessage {
  const clamped: OutboundListRow[] = rows.slice(0, WhatsAppLimits.maxListRows).map((row) => ({
    id: row.id.slice(0, WhatsAppLimits.replyId),
    title: clamp(row.title, WhatsAppLimits.rowTitle),
    ...(row.description === undefined || row.description.trim().length === 0
      ? {}
      : { description: clamp(row.description, WhatsAppLimits.rowDescription) })
  }));
  const section: OutboundListSection = {
    ...(sectionTitle === undefined
      ? {}
      : { title: clamp(sectionTitle, WhatsAppLimits.sectionTitle) }),
    rows: clamped
  };
  return {
    type: 'list',
    body: clamp(body, WhatsAppLimits.interactiveBody),
    buttonLabel: clamp(buttonLabel, WhatsAppLimits.listButtonLabel),
    sections: [section]
  };
}

/** Cloud API request body for `POST /{phone-number-id}/messages`. */
export function toCloudApiPayload(waId: string, message: OutboundMessage): Record<string, unknown> {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to: waId };

  switch (message.type) {
    case 'text':
      return { ...base, type: 'text', text: { preview_url: true, body: message.body } };
    case 'buttons':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: message.body },
          action: {
            buttons: message.buttons.map((button) => ({
              type: 'reply',
              reply: { id: button.id, title: button.title }
            }))
          }
        }
      };
    case 'list':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'list',
          body: { text: message.body },
          action: {
            button: message.buttonLabel,
            sections: message.sections.map((section) => ({
              ...(section.title === undefined ? {} : { title: section.title }),
              rows: section.rows.map((row) => ({
                id: row.id,
                title: row.title,
                ...(row.description === undefined ? {} : { description: row.description })
              }))
            }))
          }
        }
      };
    case 'template':
      return {
        ...base,
        type: 'template',
        template: {
          name: message.name,
          language: { code: message.language },
          components:
            message.bodyParams.length === 0
              ? []
              : [
                  {
                    type: 'body',
                    parameters: message.bodyParams.map((param) => ({
                      type: 'text',
                      // Template variables cannot contain newlines or 4+ consecutive spaces.
                      text: param.replace(/\s*\n+\s*/g, ' · ').replace(/ {4,}/g, '   ')
                    }))
                  }
                ]
        }
      };
  }
}

export function messageKind(message: OutboundMessage): 'text' | 'interactive' | 'template' {
  if (message.type === 'text') return 'text';
  if (message.type === 'template') return 'template';
  return 'interactive';
}
