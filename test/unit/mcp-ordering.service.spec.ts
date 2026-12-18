/* eslint-disable @typescript-eslint/require-await -- async fakes mirror the real async contracts */
import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import type { AuthenticatedActor } from '../../src/modules/auth/actor-context.js';
import {
  issueQuoteId,
  McpOrderingService,
  McpToolError,
  naira,
  orderIdempotencyKey,
  QUOTE_TTL_MS,
  quoteIdIssuedAt,
  userFacingMessage,
  type OrderInput
} from '../../src/modules/mcp/mcp-ordering.service.js';
import type { OrderQuote } from '../../src/modules/orders/orders.types.js';
import { localDate } from '../../src/modules/whatsapp/whatsapp-bot.service.js';

const USER = '22222222-2222-4222-8222-222222222222';
const CAMPUS = '11111111-1111-4111-8111-111111111111';
const HOSTEL = '44444444-4444-4444-8444-444444444444';
const DEPT = '55555555-5555-4555-8555-555555555555';
const TZ = 'Africa/Lagos';

const actor: AuthenticatedActor = { userId: USER, role: 'customer', email: 'ada@example.com' };

function quote(overrides: Partial<OrderQuote> = {}): OrderQuote {
  return {
    currency: 'NGN',
    foodSubtotalKobo: 150_000,
    deliveryFeeKobo: 20_000,
    serviceFeeKobo: 10_000,
    discountKobo: 0,
    largeOrderSurchargeKobo: 0,
    exceedsStandardCap: false,
    totalKobo: 180_000,
    items: [],
    ...overrides
  };
}

function build(
  options: { campusId?: string | null; balanceKobo?: number; quote?: OrderQuote } = {}
) {
  const reads = {
    findCustomer: vi.fn(async () => ({
      userId: USER,
      accountActive: true,
      displayName: 'Ada Obi',
      email: 'ada@example.com',
      campusId: options.campusId === undefined ? CAMPUS : options.campusId,
      campusTimezone: TZ,
      defaultLocationId: null
    })),
    findLocation: vi.fn(async (_campus: string, id: string) =>
      id === HOSTEL
        ? { id, name: 'Queens Hall', type: 'hostel' as const }
        : id === DEPT
          ? { id, name: 'Faculty of Law', type: 'department' as const }
          : undefined
    ),
    walletBalanceKobo: vi.fn(async () => options.balanceKobo ?? 0),
    listOpenSlots: vi.fn(),
    listVendors: vi.fn(),
    listMenu: vi.fn(),
    listSoups: vi.fn(),
    listLocations: vi.fn(),
    recentOrders: vi.fn()
  };
  const orders = {
    quoteOrder: vi.fn(async () => options.quote ?? quote()),
    createOrder: vi.fn(async () => ({ orderId: 'order-1', deliveryHandoff: null })),
    getCustomerOrder: vi.fn(),
    listCustomerOrders: vi.fn()
  };
  const payments = {
    initializePaystack: vi.fn(async () => ({
      paymentId: 'p1',
      authorizationUrl: 'https://checkout.paystack.com/abc',
      accessCode: 'abc',
      reference: 'ref'
    }))
  };
  const service = new McpOrderingService(
    reads,
    orders,
    payments,
    { getWallet: vi.fn(), initializeTopup: vi.fn() },
    { openEscalation: vi.fn() },
    { setDefaultLocation: vi.fn() }
  );
  return { service, reads, orders, payments };
}

function cart(overrides: Partial<OrderInput> = {}): OrderInput {
  return {
    date: localDate(new Date(), TZ),
    slotId: '66666666-6666-4666-8666-666666666666',
    vendorId: '77777777-7777-4777-8777-777777777777',
    locationId: DEPT,
    items: [{ menuItemId: '88888888-8888-4888-8888-888888888888', quantity: 2 }],
    ...overrides
  };
}

describe('McpOrderingService', () => {
  it('places a card order and returns the Paystack link', async () => {
    const { service, orders } = build();
    const result = await service.placeOrder(actor, {
      ...cart(),
      quoteId: issueQuoteId(),
      paymentMethod: 'card'
    });
    expect(result).toMatchObject({
      orderId: 'order-1',
      status: 'pending_payment',
      paymentUrl: 'https://checkout.paystack.com/abc',
      total: '₦1,800'
    });
    const [asCustomer, order] = orders.createOrder.mock.calls[0] as unknown as [
      AuthenticatedActor,
      Record<string, unknown>
    ];
    expect(asCustomer).toMatchObject({ userId: USER, role: 'customer', campusId: CAMPUS });
    expect(order).toMatchObject({ campusId: CAMPUS, paymentMethod: 'paystack' });
  });

  it('gives a retried place_order the same idempotency key (no double orders)', async () => {
    const { service, orders } = build();
    const quoteId = issueQuoteId();
    const input = { ...cart(), quoteId, paymentMethod: 'card' as const };
    await service.placeOrder(actor, input);
    await service.placeOrder(actor, input);
    const keys = orders.createOrder.mock.calls.map((call) => (call as unknown[])[2]);
    expect(keys[0]).toBe(keys[1]);
    expect(String(keys[0]).length).toBeLessThanOrEqual(128);
  });

  it('refuses an expired or forged quote id', async () => {
    const { service, orders } = build();
    for (const quoteId of [issueQuoteId(Date.now() - QUOTE_TTL_MS - 1000), 'q_made_up']) {
      await expect(
        service.placeOrder(actor, { ...cart(), quoteId, paymentMethod: 'card' })
      ).rejects.toBeInstanceOf(McpToolError);
    }
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it('asks for a room number for hostel delivery instead of guessing', async () => {
    const { service } = build();
    await expect(service.quoteOrder(actor, cart({ locationId: HOSTEL }))).rejects.toThrow(
      /room number/
    );
    await expect(
      service.quoteOrder(actor, cart({ locationId: HOSTEL, roomNumber: 'B12' }))
    ).resolves.toMatchObject({ payByCard: { total: '₦1,800' } });
  });

  it('keeps orders inside the ordering window', async () => {
    const { service } = build();
    await expect(service.quoteOrder(actor, cart({ date: '2001-01-01' }))).rejects.toThrow(
      /outside that window/
    );
  });

  it('needs explicit consent for the large-order surcharge on card', async () => {
    const big = quote({
      exceedsStandardCap: true,
      largeOrderSurchargeKobo: 5_000,
      totalKobo: 300_000
    });
    const { service, orders } = build({ quote: big });
    const base = { ...cart(), quoteId: issueQuoteId(), paymentMethod: 'card' as const };
    await expect(service.placeOrder(actor, base)).rejects.toThrow(/surcharge/);
    expect(orders.createOrder).not.toHaveBeenCalled();
    await service.placeOrder(actor, { ...base, acceptLargeOrderSurcharge: true });
    expect((orders.createOrder.mock.calls[0] as unknown[])[1]).toMatchObject({
      acceptLargeOrderSurcharge: true
    });
  });

  it('pays wallet orders immediately without a payment link', async () => {
    const { service, payments } = build({ balanceKobo: 500_000 });
    const result = await service.placeOrder(actor, {
      ...cart(),
      quoteId: issueQuoteId(),
      paymentMethod: 'wallet'
    });
    expect(result).toMatchObject({ status: 'paid' });
    expect(payments.initializePaystack).not.toHaveBeenCalled();
  });

  it('sends customers without a campus to the app first', async () => {
    const { service } = build({ campusId: null });
    await expect(service.getAccount(actor)).rejects.toThrow(/campus/);
  });
});

describe('MCP ordering helpers', () => {
  it('round-trips quote ids', () => {
    const now = Date.now();
    expect(quoteIdIssuedAt(issueQuoteId(now))).toBe(now);
    expect(quoteIdIssuedAt('nonsense')).toBeUndefined();
  });

  it('formats Naira', () => {
    expect(naira(250_000)).toBe('₦2,500');
    expect(naira(12_345)).toBe('₦123.45');
  });

  it('keys differ per customer and per cart', () => {
    const order = {
      campusId: CAMPUS,
      vendorId: 'v',
      serviceDate: '2026-12-18',
      deliverySlotId: 's',
      locationId: 'l',
      items: [{ menuItemId: 'm', quantity: 1 }]
    };
    const a = orderIdempotencyKey(USER, 'q', order, 'card');
    expect(orderIdempotencyKey('other', 'q', order, 'card')).not.toBe(a);
    expect(
      orderIdempotencyKey(
        USER,
        'q',
        { ...order, items: [{ menuItemId: 'm', quantity: 2 }] },
        'card'
      )
    ).not.toBe(a);
  });

  it('only relays client errors, never server internals', () => {
    expect(userFacingMessage(new BadRequestException({ message: 'Slot is closed.' }))).toBe(
      'Slot is closed.'
    );
    expect(userFacingMessage(new Error('connection refused at 10.0.0.3'))).not.toContain(
      '10.0.0.3'
    );
  });
});
