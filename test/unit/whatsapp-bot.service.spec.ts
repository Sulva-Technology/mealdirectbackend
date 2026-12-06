/* eslint-disable @typescript-eslint/require-await -- async fakes mirror the real async contracts */
import { BadRequestException, HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WhatsAppBotService,
  parseAction,
  localDate
} from '../../src/modules/whatsapp/whatsapp-bot.service.js';
import type { WhatsAppOrderingReadsContract } from '../../src/modules/whatsapp/whatsapp-ordering-reads.repository.js';
import type { OutboundMessage } from '../../src/modules/whatsapp/whatsapp.types.js';
import {
  WA_ID,
  describeOutbound,
  fakeEnv,
  fakeRepository,
  inboundTap,
  inboundText,
  type FakeRepository
} from '../helpers/whatsapp-fakes.js';

const SLOT = { id: 'slot-1', name: 'Lunch', deliveryTime: '13:00' };
const VENDOR = { id: 'vendor-1', name: 'Mama Put', description: 'Home cooking' };
const JOLLOF = {
  id: 'item-1',
  name: 'Jollof Rice',
  priceKobo: 150_000,
  remainingQuantity: 20,
  requiresSoup: false
};
const EBA = {
  id: 'item-2',
  name: 'Eba',
  priceKobo: 100_000,
  remainingQuantity: 3,
  requiresSoup: true
};
const DEPT = { id: 'loc-dept', name: 'Science Block', type: 'department' as const };
const HOSTEL = { id: 'loc-hostel', name: 'Hall A', type: 'hostel' as const };

const quote = (totalKobo: number, extra: Record<string, unknown> = {}) => ({
  currency: 'NGN' as const,
  fulfillmentType: 'delivery' as const,
  foodSubtotalKobo: totalKobo - 15_000,
  deliveryFeeKobo: 15_000,
  serviceFeeKobo: 0,
  discountKobo: 0,
  largeOrderSurchargeKobo: 0,
  exceedsStandardCap: false,
  totalKobo,
  items: [],
  ...extra
});

type Harness = ReturnType<typeof build>;

function build(
  options: {
    defaultLocationId?: string | null;
    walletKobo?: number;
    pickup?: { pickupEnabled: boolean; pickupInstructions: string | null };
  } = {}
) {
  const repository: FakeRepository = fakeRepository();
  const sent: OutboundMessage[] = [];
  const messenger = {
    reply: vi.fn(async (_waId: string, message: OutboundMessage) => {
      sent.push(message);
      return true;
    })
  };
  const reads: WhatsAppOrderingReadsContract = {
    findCustomer: vi.fn(async () => ({
      userId: 'user-1',
      accountActive: true,
      displayName: 'Ada Obi',
      email: 'ada@example.com',
      campusId: 'campus-1',
      campusTimezone: 'Africa/Lagos',
      defaultLocationId: options.defaultLocationId ?? null
    })),
    listOpenSlots: vi.fn(async () => [SLOT]),
    listVendors: vi.fn(async () => [VENDOR]),
    listMenu: vi.fn(async () => [JOLLOF, EBA]),
    listSoups: vi.fn(async () => [{ id: 'soup-1', name: 'Egusi' }]),
    findVendorPickup: vi.fn(
      async () => options.pickup ?? { pickupEnabled: false, pickupInstructions: null }
    ),
    listLocations: vi.fn(async () => [DEPT, HOSTEL]),
    findLocation: vi.fn(async (_campus: string, id: string) =>
      [DEPT, HOSTEL].find((l) => l.id === id)
    ),
    walletBalanceKobo: vi.fn(async () => options.walletKobo ?? 0),
    recentOrders: vi.fn(async () => [])
  };
  const links = { issueCode: vi.fn(async () => ({ code: 'ABCD-2345', ttlMinutes: 10 })) };
  const orders = {
    quoteOrder: vi.fn(async () => quote(315_000)),
    createOrder: vi.fn(async () => ({
      orderId: 'order-1',
      deliveryHandoff: { code: '4821', instruction: 'Show this to the rider.' }
    }))
  };
  const payments = {
    initializePaystack: vi.fn(async () => ({
      accessCode: 'ac',
      authorizationUrl: 'https://checkout.paystack.test/abc',
      paymentId: 'pay-1',
      reference: 'ref-1'
    }))
  };
  const bot = new WhatsAppBotService(
    repository,
    reads,
    links as never,
    messenger as never,
    orders,
    payments,
    fakeEnv()
  );

  let counter = 0;
  const id = () => `wamid.${String((counter += 1))}`;
  return {
    bot,
    repository,
    reads,
    links,
    orders,
    payments,
    messenger,
    sent,
    say: (body: string) => bot.handle(inboundText(id(), body)),
    tap: (replyId: string) => bot.handle(inboundTap(id(), replyId)),
    last: () => {
      const message = sent.at(-1);
      if (message === undefined) throw new Error('the bot has not said anything yet');
      return describeOutbound(message);
    },
    session: () => repository.sessions.get(WA_ID)
  };
}

async function toSummary(h: Harness, location = DEPT.id): Promise<void> {
  await h.tap('order');
  await h.tap(`item:${JOLLOF.id}`);
  await h.tap('qty:2');
  await h.tap('cart:checkout');
  await h.tap(`loc:${location}`);
}

describe('parseAction', () => {
  const msg = (text: string) => inboundText('m', text);

  it('maps typed commands and greetings, ignoring case and trailing punctuation', () => {
    expect(parseAction(msg('Hi!'))).toEqual({ verb: 'home' });
    expect(parseAction(msg('MENU'))).toEqual({ verb: 'order' });
    expect(parseAction(msg('my orders'))).toEqual({ verb: 'orders' });
    expect(parseAction(msg('cancel'))).toEqual({ verb: 'cancel' });
  });

  it('splits tapped ids into verb and argument', () => {
    expect(parseAction(inboundTap('m', 'item:abc-123'))).toEqual({ verb: 'item', arg: 'abc-123' });
    expect(parseAction(inboundTap('m', 'order'))).toEqual({ verb: 'order' });
  });

  it('keeps other text as free text', () => {
    expect(parseAction(msg(' 204B '))).toEqual({ verb: 'text', value: '204B' });
  });
});

describe('localDate', () => {
  it('uses the campus timezone, not UTC', () => {
    // 23:30 UTC on the 4th is already 00:30 on the 5th in Lagos (UTC+1).
    expect(localDate(new Date('2026-12-04T23:30:00Z'), 'Africa/Lagos')).toBe('2026-12-05');
  });
});

describe('WhatsAppBotService', () => {
  let h: Harness;
  beforeEach(() => {
    h = build();
  });

  describe('unlinked numbers', () => {
    it('sends a one-time link code and never reaches the ordering flow', async () => {
      h.repository.contact.userId = null;
      h.repository.contact.linkedAt = null;

      await h.say('hi');

      expect(h.links.issueCode).toHaveBeenCalledWith(WA_ID);
      expect(h.last()).toContain('ABCD-2345');
      expect(h.last()).toContain('https://user.mealdirectly.com/#/whatsapp');
      expect(h.last()).toContain('Profile → Order on WhatsApp');
      expect(h.reads.findCustomer).not.toHaveBeenCalled();
    });

    it('ignores order taps from an unlinked number', async () => {
      h.repository.contact.userId = null;
      await h.tap('pay:card');
      expect(h.orders.createOrder).not.toHaveBeenCalled();
    });
  });

  describe('housekeeping', () => {
    it('opts the number out on STOP and clears its session', async () => {
      await h.say('STOP');
      expect(h.repository.markOptedOut).toHaveBeenCalledWith(WA_ID);
      expect(h.last()).toContain("won't get order updates");
    });

    it('goes quiet when a number floods the bot', async () => {
      h.repository.recentInbound = 31;
      expect(await h.say('hi')).toBe('ignored');
      expect(h.sent).toHaveLength(0);
    });

    it('explains politely when the user sends media', async () => {
      const outcome = await h.bot.handle({
        ...inboundText('m1', ''),
        kind: 'unsupported',
        rawType: 'image',
        text: null
      });
      expect(outcome).toBe('ok');
      expect(h.last()).toContain('text and button taps');
    });

    it('refuses inactive accounts', async () => {
      vi.mocked(h.reads.findCustomer).mockResolvedValueOnce({
        userId: 'user-1',
        accountActive: false,
        displayName: null,
        email: null,
        campusId: null,
        campusTimezone: null,
        defaultLocationId: null
      });
      await h.say('hi');
      expect(h.last()).toContain('not active');
    });

    it('greets by first name with the three main actions', async () => {
      await h.say('hello');
      expect(h.last()).toContain('Hi Ada');
      expect(h.last()).toContain('order|Order food');
      expect(h.last()).toContain('orders|My orders');
    });

    it('shows recent orders with friendly statuses', async () => {
      vi.mocked(h.reads.recentOrders).mockResolvedValueOnce([
        {
          id: 'o1',
          orderNumber: 'MD-100',
          status: 'out_for_delivery',
          totalKobo: 315_000,
          vendorName: 'Mama Put',
          createdAt: '2026-12-04'
        }
      ]);
      await h.say('orders');
      expect(h.last()).toContain('#MD-100');
      expect(h.last()).toContain('On the way');
      expect(h.last()).toContain('₦3,150');
    });
  });

  describe('ordering flow', () => {
    it('auto-selects a single slot and vendor and lists the menu', async () => {
      await h.tap('order');

      expect(h.last()).toContain('Mama Put');
      expect(h.last()).toContain(`item:${JOLLOF.id}`);
      expect(h.session()?.state).toBe('browsing_menu');
      expect(h.session()?.context).toMatchObject({
        slotId: 'slot-1',
        vendorId: 'vendor-1',
        cart: []
      });
    });

    it('lets the user choose when several slots and vendors exist', async () => {
      vi.mocked(h.reads.listOpenSlots).mockResolvedValue([
        SLOT,
        { id: 'slot-2', name: 'Dinner', deliveryTime: '18:30' }
      ]);
      vi.mocked(h.reads.listVendors).mockResolvedValue([
        VENDOR,
        { id: 'vendor-2', name: 'Chop Bar', description: null }
      ]);

      await h.tap('order');
      expect(h.session()?.state).toBe('choosing_slot');
      expect(h.last()).toContain('slot:slot-2');

      await h.tap('slot:slot-2');
      expect(h.session()?.state).toBe('choosing_vendor');

      await h.tap('vendor:vendor-2');
      expect(h.session()?.state).toBe('browsing_menu');
      expect(h.session()?.context.vendorName).toBe('Chop Bar');
    });

    it('falls back to tomorrow when nothing is open today, and says nothing is open when it is not', async () => {
      vi.mocked(h.reads.listOpenSlots).mockResolvedValueOnce([]).mockResolvedValueOnce([SLOT]);
      await h.tap('order');
      expect(h.session()?.context.serviceDate).toBe(
        localDate(new Date(Date.now() + 86_400_000), 'Africa/Lagos')
      );

      h = build();
      vi.mocked(h.reads.listOpenSlots).mockResolvedValue([]);
      await h.tap('order');
      expect(h.last()).toContain('No vendors are taking orders');
      expect(h.session()).toBeUndefined();
    });

    it('asks for a soup when the item needs one, then the quantity', async () => {
      await h.tap('order');
      await h.tap(`item:${EBA.id}`);
      expect(h.session()?.state).toBe('choosing_soup');
      expect(h.last()).toContain('soup:soup-1');

      await h.tap('soup:soup-1');
      expect(h.session()?.state).toBe('choosing_quantity');
      await h.tap('qty:1');

      expect(h.session()?.context.cart).toEqual([
        {
          menuItemId: EBA.id,
          name: 'Eba',
          unitPriceKobo: 100_000,
          quantity: 1,
          soupOptionId: 'soup-1',
          soupName: 'Egusi'
        }
      ]);
    });

    it('accepts a typed quantity, merges repeats of the same line, and rejects nonsense', async () => {
      await h.tap('order');
      await h.tap(`item:${JOLLOF.id}`);
      await h.say('abc');
      expect(h.last()).toContain('between 1 and 20');
      await h.say('3');
      expect(h.session()?.context.cart?.[0]?.quantity).toBe(3);

      await h.tap('cart:add');
      await h.tap(`item:${JOLLOF.id}`);
      await h.tap('qty:2');
      expect(h.session()?.context.cart).toHaveLength(1);
      expect(h.session()?.context.cart?.[0]?.quantity).toBe(5);
    });

    it('clears the cart on request', async () => {
      await h.tap('order');
      await h.tap(`item:${JOLLOF.id}`);
      await h.tap('qty:1');
      await h.tap('cart:clear');
      expect(h.session()?.context.cart).toEqual([]);
      expect(h.session()?.state).toBe('browsing_menu');
    });

    it('offers the profile default location first', async () => {
      h = build({ defaultLocationId: DEPT.id });
      await h.tap('order');
      await h.tap(`item:${JOLLOF.id}`);
      await h.tap('qty:1');
      await h.tap('cart:checkout');
      expect(h.last()).toContain('Deliver to *Science Block*');
      expect(h.last()).toContain(`loc:${DEPT.id}`);
    });

    it('asks for a room number for hostels and re-asks on blank input', async () => {
      await toSummary(h, HOSTEL.id);
      expect(h.session()?.state).toBe('entering_room');
      expect(h.last()).toContain('room number');

      await h.say('x'.repeat(40));
      expect(h.session()?.state).toBe('entering_room');

      await h.say('204B');
      expect(h.session()?.state).toBe('confirming');
      expect(h.last()).toContain('Hall A, room 204B');
      expect(h.orders.quoteOrder).toHaveBeenLastCalledWith(
        expect.objectContaining({ userId: 'user-1', role: 'customer' }),
        expect.objectContaining({ roomNumber: '204B', locationId: HOSTEL.id })
      );
    });

    describe('pickup', () => {
      const pickupVendor = { pickupEnabled: true, pickupInstructions: 'Kitchen window, Gate B' };

      async function toCheckout(h: Harness): Promise<void> {
        await h.tap('order');
        await h.tap(`item:${JOLLOF.id}`);
        await h.tap('qty:2');
        await h.tap('cart:checkout');
      }

      it('goes straight to delivery when the vendor does not offer pickup', async () => {
        await toCheckout(h);
        expect(h.session()?.state).toBe('choosing_location');
        expect(h.last()).not.toContain('fulfil:');
      });

      it('asks delivery or pickup when the vendor offers it', async () => {
        h = build({ pickup: pickupVendor });
        await toCheckout(h);
        expect(h.session()?.state).toBe('choosing_fulfillment');
        expect(h.last()).toContain('fulfil:delivery');
        expect(h.last()).toContain('fulfil:pickup');
      });

      it('continues to the delivery places when delivery is chosen', async () => {
        h = build({ pickup: pickupVendor });
        await toCheckout(h);
        await h.tap('fulfil:delivery');
        expect(h.session()?.state).toBe('choosing_location');
        await h.tap(`loc:${DEPT.id}`);
        expect(h.session()?.state).toBe('confirming');
        expect(h.orders.quoteOrder).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ locationId: DEPT.id })
        );
      });

      it('skips the place and room, prices with no delivery fee, and shows the collect point', async () => {
        h = build({ pickup: pickupVendor });
        h.orders.quoteOrder.mockResolvedValue(
          quote(300_000, {
            fulfillmentType: 'pickup',
            deliveryFeeKobo: 0,
            foodSubtotalKobo: 300_000
          })
        );
        await toCheckout(h);
        await h.tap('fulfil:pickup');

        expect(h.session()?.state).toBe('confirming');
        expect(h.last()).toContain('Delivery: none (pickup)');
        expect(h.last()).toContain('Pickup from');
        expect(h.last()).toContain('Kitchen window, Gate B');
        const input = (h.orders.quoteOrder.mock.calls as unknown as unknown[][]).at(
          -1
        )?.[1] as Record<string, unknown>;
        expect(input).toMatchObject({ fulfillmentType: 'pickup' });
        expect(input).not.toHaveProperty('locationId');
        expect(input).not.toHaveProperty('roomNumber');
      });

      it('places a pickup order without a location and shows the pickup code on wallet payment', async () => {
        h = build({ pickup: pickupVendor, walletKobo: 500_000 });
        h.orders.quoteOrder.mockResolvedValue(
          quote(300_000, {
            fulfillmentType: 'pickup',
            deliveryFeeKobo: 0,
            foodSubtotalKobo: 300_000
          })
        );
        await toCheckout(h);
        await h.tap('fulfil:pickup');
        await h.tap('pay:wallet');

        const input = (h.orders.createOrder.mock.calls as unknown as unknown[][])[0]?.[1] as Record<
          string,
          unknown
        >;
        expect(input).toMatchObject({ fulfillmentType: 'pickup', paymentMethod: 'wallet' });
        expect(input).not.toHaveProperty('locationId');
        expect(h.last()).toContain('Pickup code: *4821*');
      });

      it('includes the pickup code with the card payment link for a pickup order', async () => {
        h = build({ pickup: pickupVendor });
        h.orders.quoteOrder.mockResolvedValue(
          quote(300_000, {
            fulfillmentType: 'pickup',
            deliveryFeeKobo: 0,
            foodSubtotalKobo: 300_000
          })
        );
        await toCheckout(h);
        await h.tap('fulfil:pickup');
        await h.tap('pay:card');

        expect(h.last()).toContain('https://checkout.paystack.test/abc');
        expect(h.last()).toContain('Pickup code: *4821*');
      });

      it('forgets the pickup choice when the customer starts a new order', async () => {
        h = build({ pickup: pickupVendor });
        await toCheckout(h);
        await h.tap('fulfil:pickup');
        await h.tap('cancel');
        await h.tap('order');
        expect(h.session()?.context.fulfillmentType).toBeUndefined();
      });
    });

    it('shows a priced summary with fees, and only offers the wallet when it covers the order', async () => {
      await toSummary(h);
      expect(h.session()?.state).toBe('confirming');
      expect(h.last()).toContain('2 × Jollof Rice');
      expect(h.last()).toContain('Delivery: ₦150');
      expect(h.last()).toContain('*Total: ₦3,150*');
      expect(h.last()).toContain('pay:card');
      expect(h.last()).not.toContain('pay:wallet');

      h = build({ walletKobo: 500_000 });
      await toSummary(h);
      expect(h.last()).toContain('pay:wallet');
      expect(h.last()).toContain('Wallet balance: ₦5,000');
    });

    it('creates a pending order and sends the Paystack link for card payment', async () => {
      await toSummary(h);
      await h.tap('pay:card');

      expect(h.orders.createOrder).toHaveBeenCalledTimes(1);
      const [actor, input, key] = h.orders.createOrder.mock.calls[0] as unknown as [
        unknown,
        Record<string, unknown>,
        string
      ];
      expect(actor).toMatchObject({ userId: 'user-1', role: 'customer', email: 'ada@example.com' });
      expect(input).toMatchObject({
        campusId: 'campus-1',
        vendorId: 'vendor-1',
        deliverySlotId: 'slot-1',
        locationId: DEPT.id,
        paymentMethod: 'paystack',
        items: [{ menuItemId: JOLLOF.id, quantity: 2 }]
      });
      expect(input.acceptLargeOrderSurcharge).toBeUndefined();
      expect(key).toMatch(/^wa-[0-9a-f-]{36}-paystack$/);
      expect(h.payments.initializePaystack).toHaveBeenCalledWith(expect.anything(), 'order-1');
      expect(h.last()).toContain('https://checkout.paystack.test/abc');
      expect(h.session()).toBeUndefined();
    });

    it('treats tapping Pay on a summary that listed the large-order fee as consent', async () => {
      vi.mocked(h.orders.quoteOrder).mockResolvedValue(
        quote(400_000, { exceedsStandardCap: true, largeOrderSurchargeKobo: 16_000 })
      );
      await toSummary(h);
      expect(h.last()).toContain('Large-order card fee: ₦160');
      await h.tap('pay:card');
      expect(h.orders.createOrder).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ acceptLargeOrderSurcharge: true }),
        expect.any(String)
      );
    });

    it('pays from the wallet and shows the hand-off code', async () => {
      h = build({ walletKobo: 500_000 });
      await toSummary(h);
      await h.tap('pay:wallet');

      expect(h.orders.createOrder).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ paymentMethod: 'wallet' }),
        expect.stringMatching(/-wallet$/)
      );
      expect(h.payments.initializePaystack).not.toHaveBeenCalled();
      expect(h.last()).toContain('paid from your wallet');
      expect(h.last()).toContain('4821');
    });

    it('keeps the order if the payment page fails to open, and says how to finish', async () => {
      vi.mocked(h.payments.initializePaystack).mockRejectedValueOnce(new Error('boom'));
      await toSummary(h);
      await h.tap('pay:card');
      expect(h.last()).toContain('Your order was created');
      expect(h.last()).toContain('MealDirect app');
      expect(h.session()).toBeUndefined();
    });
  });

  describe('safety', () => {
    it('cannot be tricked into paying from a stale tap with no live order', async () => {
      await h.tap('pay:card');
      expect(h.orders.createOrder).not.toHaveBeenCalled();
      expect(h.last()).toContain('What would you like to do?');
    });

    it('cannot place the same order twice with a double tap', async () => {
      await toSummary(h);
      await h.tap('pay:card');
      await h.tap('pay:card');
      expect(h.orders.createOrder).toHaveBeenCalledTimes(1);
    });

    it('re-renders the current step instead of erroring on an out-of-order tap', async () => {
      await h.tap('order');
      await h.tap('loc:loc-dept');
      expect(h.session()?.state).toBe('browsing_menu');
      expect(h.last()).toContain(`item:${JOLLOF.id}`);
    });

    it('re-checks availability at tap time and recovers when an item sells out', async () => {
      await h.tap('order');
      vi.mocked(h.reads.listMenu).mockResolvedValueOnce([EBA]);
      await h.tap(`item:${JOLLOF.id}`);
      expect(h.sent.map(describeOutbound).join('\n')).toContain('just ran out');
    });

    it('cancel drops the cart', async () => {
      await h.tap('order');
      await h.say('cancel');
      expect(h.session()).toBeUndefined();
      expect(h.last()).toContain('dropped that order');
    });

    it('shows validation messages from the orders service and returns to the cart', async () => {
      vi.mocked(h.orders.quoteOrder).mockRejectedValueOnce(
        new BadRequestException({
          code: 'VALIDATION_FAILED',
          message: 'One or more order items are unavailable for the requested date and slot.'
        })
      );
      await toSummary(h);
      expect(h.sent.map(describeOutbound).join('\n')).toContain('items are unavailable');
      expect(h.session()?.state).toBe('cart');
    });

    it('turns a 402 into a friendly wallet message with the shortfall', async () => {
      h = build({ walletKobo: 500_000 });
      vi.mocked(h.orders.createOrder).mockRejectedValueOnce(
        new HttpException(
          { code: 'WALLET_INSUFFICIENT_BALANCE', message: 'x', details: { shortfallKobo: 25_000 } },
          402
        )
      );
      await toSummary(h);
      await h.tap('pay:wallet');
      expect(h.last()).toContain('short by ₦250');
    });

    it('never leaks internal error text to the customer', async () => {
      vi.mocked(h.orders.quoteOrder).mockRejectedValue(
        new Error('relation "orders" does not exist')
      );
      await toSummary(h);
      const spoken = h.sent.map(describeOutbound).join('\n');
      expect(spoken).not.toContain('relation');
      expect(spoken).toContain('Something went wrong');
    });
  });
});
