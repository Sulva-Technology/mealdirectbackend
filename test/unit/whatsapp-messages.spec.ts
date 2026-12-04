import { describe, expect, it } from 'vitest';

import {
  WhatsAppLimits,
  buttons,
  clamp,
  formatNaira,
  list,
  text,
  toCloudApiPayload
} from '../../src/modules/whatsapp/whatsapp-messages.js';

describe('WhatsApp message builders', () => {
  it('clamps long strings with an ellipsis and leaves short ones alone', () => {
    expect(clamp('Jollof Rice', 24)).toBe('Jollof Rice');
    const long = clamp('Special Fried Rice with Grilled Chicken and Plantain', 24);
    expect(long).toHaveLength(24);
    expect(long.endsWith('…')).toBe(true);
  });

  it('limits buttons to 3 and titles to 20 characters', () => {
    const message = buttons('Pick', [
      { id: 'a', title: 'A very long button title indeed' },
      { id: 'b', title: 'B' },
      { id: 'c', title: 'C' },
      { id: 'd', title: 'D' }
    ]);
    expect(message.type === 'buttons' && message.buttons).toHaveLength(WhatsAppLimits.maxButtons);
    expect(message.type === 'buttons' && message.buttons[0]?.title.length).toBeLessThanOrEqual(
      WhatsAppLimits.buttonTitle
    );
  });

  it('limits list rows to 10 and clamps row title/description', () => {
    const rows = Array.from({ length: 14 }, (_, i) => ({
      id: `row:${String(i)}`,
      title: 'T'.repeat(60),
      description: 'D'.repeat(200)
    }));
    const message = list(
      'Choose',
      'Open the menu please now',
      rows,
      'A section title that is far too long'
    );
    if (message.type !== 'list') throw new Error('expected list');
    const section = message.sections[0];
    expect(section?.rows).toHaveLength(WhatsAppLimits.maxListRows);
    expect(section?.rows[0]?.title.length).toBeLessThanOrEqual(WhatsAppLimits.rowTitle);
    expect(section?.rows[0]?.description?.length).toBeLessThanOrEqual(
      WhatsAppLimits.rowDescription
    );
    expect(message.buttonLabel.length).toBeLessThanOrEqual(WhatsAppLimits.listButtonLabel);
    expect(section?.title?.length).toBeLessThanOrEqual(WhatsAppLimits.sectionTitle);
  });

  it('omits empty row descriptions', () => {
    const message = list('Choose', 'Open', [{ id: 'a', title: 'A', description: '   ' }]);
    if (message.type !== 'list') throw new Error('expected list');
    expect(message.sections[0]?.rows[0]).toEqual({ id: 'a', title: 'A' });
  });

  it('formats naira from kobo', () => {
    expect(formatNaira(150_000)).toBe('₦1,500');
    expect(formatNaira(150_050)).toBe('₦1,500.50');
    expect(formatNaira(0)).toBe('₦0');
  });
});

describe('toCloudApiPayload', () => {
  it('builds a text message', () => {
    expect(toCloudApiPayload('234801', text('hello'))).toMatchObject({
      messaging_product: 'whatsapp',
      to: '234801',
      type: 'text',
      text: { body: 'hello' }
    });
  });

  it('builds reply buttons', () => {
    const payload = toCloudApiPayload(
      '234801',
      buttons('Pick', [{ id: 'order', title: 'Order food' }])
    );
    expect(payload).toMatchObject({
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: 'Pick' },
        action: { buttons: [{ type: 'reply', reply: { id: 'order', title: 'Order food' } }] }
      }
    });
  });

  it('builds a list', () => {
    const payload = toCloudApiPayload(
      '234801',
      list('Pick', 'Menu', [{ id: 'item:1', title: 'Jollof', description: '₦1,500' }])
    );
    expect(payload).toMatchObject({
      interactive: {
        type: 'list',
        action: {
          button: 'Menu',
          sections: [{ rows: [{ id: 'item:1', title: 'Jollof', description: '₦1,500' }] }]
        }
      }
    });
  });

  it('builds a template and strips newlines Meta rejects in variables', () => {
    const payload = toCloudApiPayload('234801', {
      type: 'template',
      name: 'order_update',
      language: 'en',
      bodyParams: ['*Delivered*\nYour order was delivered.']
    });
    expect(payload).toMatchObject({
      type: 'template',
      template: {
        name: 'order_update',
        language: { code: 'en' },
        components: [
          {
            type: 'body',
            parameters: [{ type: 'text', text: '*Delivered* · Your order was delivered.' }]
          }
        ]
      }
    });
  });
});
