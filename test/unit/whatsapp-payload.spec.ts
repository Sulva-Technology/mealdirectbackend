import { describe, expect, it } from 'vitest';

import { parseWhatsAppWebhook } from '../../src/modules/whatsapp/whatsapp-payload.js';

const PHONE_ID = '1234567890';

function envelope(value: Record<string, unknown>, phoneNumberId = PHONE_ID): unknown {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: phoneNumberId },
              ...value
            }
          }
        ]
      }
    ]
  };
}

describe('parseWhatsAppWebhook', () => {
  it('parses a text message with the sender profile name', () => {
    const parsed = parseWhatsAppWebhook(
      envelope({
        contacts: [{ profile: { name: 'Ada' }, wa_id: '2348012345678' }],
        messages: [
          {
            from: '2348012345678',
            id: 'wamid.1',
            timestamp: '1700000000',
            type: 'text',
            text: { body: 'hi' }
          }
        ]
      }),
      PHONE_ID
    );

    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]).toMatchObject({
      messageId: 'wamid.1',
      waId: '2348012345678',
      profileName: 'Ada',
      kind: 'text',
      text: 'hi'
    });
    expect(parsed.messages[0]?.receivedAt.toISOString()).toBe('2023-11-14T22:13:20.000Z');
  });

  it('parses button and list replies', () => {
    const parsed = parseWhatsAppWebhook(
      envelope({
        messages: [
          {
            from: '2348012345678',
            id: 'wamid.2',
            type: 'interactive',
            interactive: {
              type: 'button_reply',
              button_reply: { id: 'pay:card', title: 'Pay with card' }
            }
          },
          {
            from: '2348012345678',
            id: 'wamid.3',
            type: 'interactive',
            interactive: {
              type: 'list_reply',
              list_reply: { id: 'item:abc', title: 'Jollof', description: '₦1,500' }
            }
          }
        ]
      }),
      PHONE_ID
    );

    expect(parsed.messages.map((m) => [m.kind, m.replyId, m.replyTitle])).toEqual([
      ['button', 'pay:card', 'Pay with card'],
      ['list', 'item:abc', 'Jollof']
    ]);
  });

  it('marks media and unknown types as unsupported instead of dropping them', () => {
    const parsed = parseWhatsAppWebhook(
      envelope({
        messages: [{ from: '2348012345678', id: 'wamid.4', type: 'image', image: { id: 'x' } }]
      }),
      PHONE_ID
    );
    expect(parsed.messages[0]).toMatchObject({ kind: 'unsupported', rawType: 'image' });
  });

  it('parses delivery statuses including the failure reason', () => {
    const parsed = parseWhatsAppWebhook(
      envelope({
        statuses: [
          { id: 'wamid.9', status: 'delivered', recipient_id: '2348012345678' },
          {
            id: 'wamid.10',
            status: 'failed',
            recipient_id: '2348012345678',
            errors: [
              {
                code: 131047,
                title: 'Re-engagement message',
                error_data: { details: 'More than 24 hours' }
              }
            ]
          }
        ]
      }),
      PHONE_ID
    );

    expect(parsed.statuses).toEqual([
      {
        messageId: 'wamid.9',
        waId: '2348012345678',
        status: 'delivered',
        errorCode: null,
        errorDetail: null
      },
      {
        messageId: 'wamid.10',
        waId: '2348012345678',
        status: 'failed',
        errorCode: '131047',
        errorDetail: 'More than 24 hours'
      }
    ]);
  });

  it('ignores changes addressed to a different phone number id', () => {
    const parsed = parseWhatsAppWebhook(
      envelope(
        {
          messages: [{ from: '2348012345678', id: 'wamid.5', type: 'text', text: { body: 'hi' } }]
        },
        'someone-elses-number'
      ),
      PHONE_ID
    );
    expect(parsed.messages).toEqual([]);
  });

  it.each([
    ['null', null],
    ['a string', 'nope'],
    ['an array', []],
    ['wrong object type', { object: 'page', entry: [] }],
    ['entry is not an array', { object: 'whatsapp_business_account', entry: 'x' }],
    [
      'garbage inside',
      { object: 'whatsapp_business_account', entry: [null, 5, { changes: [null, { value: 1 }] }] }
    ]
  ])('never throws on malformed input: %s', (_label, body) => {
    expect(parseWhatsAppWebhook(body, PHONE_ID)).toEqual({ messages: [], statuses: [] });
  });

  it('skips messages missing an id or sender, and statuses with an unknown state', () => {
    const parsed = parseWhatsAppWebhook(
      envelope({
        messages: [
          { id: 'wamid.6', type: 'text', text: { body: 'x' } },
          { from: '2348012345678', type: 'text' }
        ],
        statuses: [{ id: 'wamid.7', status: 'teleported', recipient_id: '2348012345678' }]
      }),
      PHONE_ID
    );
    expect(parsed).toEqual({ messages: [], statuses: [] });
  });
});
