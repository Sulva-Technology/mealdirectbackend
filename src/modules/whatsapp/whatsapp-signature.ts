import { createHmac, timingSafeEqual } from 'node:crypto';

const signaturePrefix = 'sha256=';

/**
 * Verifies Meta's `X-Hub-Signature-256` header: `sha256=` + hex HMAC-SHA256 of the exact raw
 * request body keyed with the app secret. Compared in constant time. Any malformed header
 * (missing, wrong scheme, wrong length, non-hex) is simply "invalid", never an exception.
 */
export function verifyWhatsAppSignature(
  rawBody: string,
  header: string | undefined,
  appSecret: string
): boolean {
  if (!header?.startsWith(signaturePrefix)) {
    return false;
  }

  const provided = header.slice(signaturePrefix.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) {
    return false;
  }

  const expected = createHmac('sha256', appSecret).update(rawBody, 'utf8').digest();
  return timingSafeEqual(expected, Buffer.from(provided, 'hex'));
}

/** Test/support helper: produces the header value Meta would send. */
export function signWhatsAppBody(rawBody: string, appSecret: string): string {
  return `${signaturePrefix}${createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex')}`;
}
