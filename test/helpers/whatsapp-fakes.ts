/* eslint-disable @typescript-eslint/require-await -- async fakes mirror the real async contracts */
import { vi } from 'vitest';

import type { EnvService } from '../../src/config/env.service.js';
import type { WhatsAppRepositoryContract } from '../../src/modules/whatsapp/whatsapp.repository.js';
import type {
  ConversationSession,
  InboundMessage,
  OutboundMessage,
  WhatsAppContact
} from '../../src/modules/whatsapp/whatsapp.types.js';

export const WA_ID = '2348012345678';

export function fakeEnv(overrides: Record<string, unknown> = {}): EnvService {
  const values: Record<string, unknown> = {
    WHATSAPP_ENABLED: true,
    WHATSAPP_PHONE_NUMBER_ID: 'phone-id',
    WHATSAPP_ACCESS_TOKEN: 'token',
    WHATSAPP_APP_SECRET: 'secret',
    WHATSAPP_VERIFY_TOKEN: 'verify-me',
    WHATSAPP_GRAPH_BASE_URL: 'https://graph.example.test',
    WHATSAPP_API_VERSION: 'v21.0',
    WHATSAPP_ORDER_UPDATE_TEMPLATE: undefined,
    WHATSAPP_TEMPLATE_LANGUAGE: 'en',
    WHATSAPP_LINK_CODE_TTL_SECONDS: 1800,
    WHATSAPP_SUPPORT_EMAIL: 'support@mealdirect.com',
    WHATSAPP_SESSION_TTL_SECONDS: 3600,
    APP_URL_CUSTOMER: 'https://user.mealdirectly.com',
    ...overrides
  };
  return { get: (key: string) => values[key] } as unknown as EnvService;
}

export function inboundText(id: string, body: string, waId = WA_ID): InboundMessage {
  return {
    messageId: id,
    waId,
    profileName: 'Ada',
    receivedAt: new Date(),
    kind: 'text',
    text: body,
    replyId: null,
    replyTitle: null,
    rawType: 'text'
  };
}

export function inboundTap(id: string, replyId: string, waId = WA_ID): InboundMessage {
  return {
    messageId: id,
    waId,
    profileName: 'Ada',
    receivedAt: new Date(),
    kind: 'button',
    text: null,
    replyId,
    replyTitle: replyId,
    rawType: 'interactive'
  };
}

export type FakeRepository = WhatsAppRepositoryContract & {
  contact: WhatsAppContact;
  sessions: Map<string, ConversationSession>;
  recentInbound: number;
};

export function fakeRepository(contactOverrides: Partial<WhatsAppContact> = {}): FakeRepository {
  const sessions = new Map<string, ConversationSession>();
  const repo: FakeRepository = {
    contact: {
      waId: WA_ID,
      userId: 'user-1',
      profileName: 'Ada',
      linkedAt: '2026-12-01T00:00:00Z',
      optedOutAt: null,
      lastInboundAt: new Date().toISOString(),
      ...contactOverrides
    },
    sessions,
    recentInbound: 0,
    upsertContactOnInbound: vi.fn(async () => repo.contact),
    findContact: vi.fn(async () => repo.contact),
    findContactByUser: vi.fn(async () => repo.contact),
    recordInbound: vi.fn(async () => true),
    finishInbound: vi.fn(async () => undefined),
    countRecentInbound: vi.fn(async () => repo.recentInbound),
    getSession: vi.fn(async (waId: string) => sessions.get(waId)),
    saveSession: vi.fn(async (session: ConversationSession) => {
      sessions.set(session.waId, structuredClone(session));
    }),
    clearSession: vi.fn(async (waId: string) => {
      sessions.delete(waId);
    }),
    issueLinkCode: vi.fn(async () => undefined),
    consumeLinkCode: vi.fn(async () => undefined),
    unlinkByUser: vi.fn(async () => undefined),
    markOptedOut: vi.fn(async () => undefined),
    logOutbound: vi.fn(async () => 'log-1'),
    markOutboundSent: vi.fn(async () => undefined),
    markOutboundFailed: vi.fn(async () => undefined),
    applyDeliveryStatus: vi.fn(async () => undefined)
  };
  return repo;
}

/** Collects what the bot said, as plain text, for readable assertions. */
export function describeOutbound(message: OutboundMessage): string {
  switch (message.type) {
    case 'text':
      return message.body;
    case 'buttons':
      return `${message.body}\n[${message.buttons.map((b) => `${b.id}|${b.title}`).join(', ')}]`;
    case 'list':
      return `${message.body}\n[${message.sections.flatMap((s) => s.rows.map((r) => `${r.id}|${r.title}${r.description === undefined ? '' : ` (${r.description})`}`)).join(', ')}]`;
    case 'template':
      return `template:${message.name}:${message.bodyParams.join('|')}`;
  }
}
