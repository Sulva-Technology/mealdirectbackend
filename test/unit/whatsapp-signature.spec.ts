import { describe, expect, it } from 'vitest';

import {
  signWhatsAppBody,
  verifyWhatsAppSignature
} from '../../src/modules/whatsapp/whatsapp-signature.js';

const secret = 'app-secret-for-tests';
const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });

describe('verifyWhatsAppSignature', () => {
  it('accepts the signature Meta would send for the exact body', () => {
    expect(verifyWhatsAppSignature(body, signWhatsAppBody(body, secret), secret)).toBe(true);
  });

  it('rejects a body that changed by a single byte', () => {
    const header = signWhatsAppBody(body, secret);
    expect(verifyWhatsAppSignature(`${body} `, header, secret)).toBe(false);
  });

  it('rejects a signature made with a different secret', () => {
    expect(verifyWhatsAppSignature(body, signWhatsAppBody(body, 'other-secret'), secret)).toBe(
      false
    );
  });

  it.each([
    ['missing header', undefined],
    ['empty header', ''],
    ['wrong scheme', `sha1=${'a'.repeat(40)}`],
    ['no scheme', 'a'.repeat(64)],
    ['too short', 'sha256=abc'],
    ['non-hex', `sha256=${'z'.repeat(64)}`],
    ['too long', `sha256=${'a'.repeat(65)}`]
  ])('rejects a malformed header: %s', (_label, header) => {
    expect(verifyWhatsAppSignature(body, header, secret)).toBe(false);
  });

  it('is case-insensitive about the hex digest', () => {
    const header = signWhatsAppBody(body, secret);
    expect(
      verifyWhatsAppSignature(body, header.toUpperCase().replace('SHA256=', 'sha256='), secret)
    ).toBe(true);
  });
});
