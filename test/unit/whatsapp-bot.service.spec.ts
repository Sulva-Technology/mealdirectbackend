/* eslint-disable @typescript-eslint/require-await -- async fakes mirror the real async contracts */
import { BadRequestException, HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WhatsAppBotService,
  parseAction,
  parseNairaAmount,
  describeServiceDate,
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

const ORDER_DETAIL = {
  id: 'o1',
  orderNumber: 'MD-100',
  orderStatus: 'out_for_delivery',
  vendorDisplayName: 'Mama Put',
  items: [{ quantity: 2, itemName: 'Jollof Rice', soupName: null }],
  totalKobo: 315_000,
  locationName: 'Science Block',
  roomNumber: null,
  deliverySlotName: 'Lunch',
  deliveryCode: '9911',
  deliveryHandoff: null
};

type Harness = ReturnType<typeof build>;

function build(options: { defaultLocationId?: string | null; walletKobo?: number } = {}) {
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
    })),
    getCustomerOrder: vi.fn(async () => ORDER_DETAIL as never)
  };
  const payments = {
    initializePaystack: vi.fn(async () => ({
      accessCode: 'ac',
      authorizationUrl: 'https://checkout.paystack.test/abc',
      paymentId: 'pay-1',
      reference: 'ref-1'
    }))
  };
  const wallets = {
    getWallet: vi.fn(async () => ({ balanceKobo: options.walletKobo ?? 0, minTopupKobo: 10_000 })),
    initializeTopup: vi.fn(async (_actor: unknown, amountKobo: number) => ({
      reference: 'topup-1',
      authorizationUrl: 'https://checkout.paystack.test/topup',
      accessCode: 'ac',
      amountKobo,
      feeKobo: 0,
      chargeKobo: amountKobo
    }))
  };
  const escalations = { openEscalation: vi.fn(async () => ({ id: 'esc-1' })) };
  const profiles = {
    updateProfile: vi.fn(async () => ({})),
    setDefaultLocation: vi.fn(async () => ({}))
  };
  const bot = new WhatsAppBotService(
    repository,
    reads,
    links as never,
    messenger as never,
    orders,
    payments,
    fakeEnv(),
    wallets as never,
    escalations as never,
    profiles as never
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
    wallets,
    escalations,
    profiles,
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
      expect(h.last()).toContain('typed messages and button taps');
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

describe('parseNairaAmount', () => {
  it('reads plain, formatted and k amounts as kobo', () => {
    expect(parseNairaAmount('3000')).toBe(300_000);
    expect(parseNairaAmount('₦3,000')).toBe(300_000);
    expect(parseNairaAmount('2.5k')).toBe(250_000);
    expect(parseNairaAmount('1500 naira')).toBe(150_000);
  });

  it('rejects anything that is not a positive amount', () => {
    expect(parseNairaAmount('')).toBeUndefined();
    expect(parseNairaAmount('0')).toBeUndefined();
    expect(parseNairaAmount('abc')).toBeUndefined();
    expect(parseNairaAmount('-5')).toBeUndefined();
  });
});

describe('describeServiceDate', () => {
  it('formats the campus calendar day', () => {
    expect(describeServiceDate('2026-12-09')).toContain('9');
  });
});

describe('WhatsApp bot extras', () => {
  let h: Harness;
  beforeEach(() => {
    h = build({ walletKobo: 0 });
  });

  it('shows the wallet balance with a top-up button', async () => {
    await h.say('wallet');
    expect(h.last()).toContain('Wallet balance');
    expect(h.last()).toContain('topup|Top up wallet');
  });

  it('sends a top-up link for a preset amount', async () => {
    await h.tap('topup:200000');
    expect(h.wallets.initializeTopup).toHaveBeenCalledWith(expect.anything(), 200_000);
    expect(h.last()).toContain('https://checkout.paystack.test/topup');
  });

  it('takes a typed top-up amount', async () => {
    await h.tap('topup:other');
    await h.say('₦3,000');
    expect(h.wallets.initializeTopup).toHaveBeenCalledWith(expect.anything(), 300_000);
  });

  it('asks again for an amount it cannot read', async () => {
    await h.tap('topup:other');
    await h.say('lots');
    expect(h.wallets.initializeTopup).not.toHaveBeenCalled();
    expect(h.last()).toContain('amount in naira');
  });

  it('offers a top-up at the summary when the wallet is too low, and returns to the order', async () => {
    await toSummary(h);
    expect(h.last()).toContain('topup|Top up wallet');
    expect(h.last()).not.toContain('pay:wallet');
    await h.tap('topup:100000');
    expect(h.last()).toContain('resume|Back to my order');
    await h.tap('resume');
    expect(h.last()).toContain('pay:card');
  });

  it('applies a promo code that gives a discount', async () => {
    await toSummary(h);
    h.orders.quoteOrder.mockResolvedValue(quote(300_000, { discountKobo: 15_000 }));
    await h.tap('opts');
    expect(h.last()).toContain('promo:add');
    await h.tap('promo:add');
    await h.say('save10');
    expect(h.orders.quoteOrder).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ promotionCode: 'SAVE10' })
    );
    expect(h.session()?.context.promoCode).toBe('SAVE10');
    expect(h.last()).toContain('Promo SAVE10');
  });

  it('drops a promo code that the quote rejects', async () => {
    await toSummary(h);
    h.orders.quoteOrder.mockRejectedValueOnce(new BadRequestException('Promo code has expired.'));
    await h.tap('promo:add');
    await h.say('OLDCODE');
    expect(h.session()?.context.promoCode).toBeUndefined();
    expect(h.sent.some((m) => describeOutbound(m).includes('Promo code has expired.'))).toBe(true);
  });

  it('toggles door delivery and sends pointDelivery on the order', async () => {
    await toSummary(h);
    await h.tap('door:on');
    await h.tap('pay:card');
    expect(h.orders.createOrder).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ pointDelivery: true }),
      expect.any(String)
    );
  });

  it('shows one order with a Pay now button while unpaid and sends a fresh link', async () => {
    h.orders.getCustomerOrder.mockResolvedValueOnce({
      ...ORDER_DETAIL,
      orderStatus: 'pending_payment'
    } as never);
    await h.tap('view:o1');
    expect(h.last()).toContain('payorder:o1|Pay now');
    await h.tap('payorder:o1');
    expect(h.payments.initializePaystack).toHaveBeenCalledWith(expect.anything(), 'o1');
    expect(h.last()).toContain('https://checkout.paystack.test/abc');
  });

  it('shows the delivery code while an order is on the way', async () => {
    await h.tap('view:o1');
    expect(h.last()).toContain('9911');
  });

  it('files a support report against an order', async () => {
    await h.tap('support:o1');
    expect(h.last()).toContain('cat:late');
    await h.tap('cat:missing');
    await h.say('short');
    expect(h.escalations.openEscalation).not.toHaveBeenCalled();
    await h.say('My jollof rice was missing from the bag.');
    expect(h.escalations.openEscalation).toHaveBeenCalledWith(expect.anything(), 'o1', {
      category: 'Missing or wrong item',
      description: 'My jollof rice was missing from the bag.'
    });
    expect(h.last()).toContain('passed your report');
  });

  it('lets the customer pick which order to report', async () => {
    h.reads.recentOrders = vi.fn(async () => [
      {
        id: 'o1',
        orderNumber: 'MD-100',
        status: 'paid',
        totalKobo: 315_000,
        vendorName: 'Mama Put',
        createdAt: '2026-12-04'
      }
    ]);
    await h.say('support');
    expect(h.last()).toContain('support:o1');
  });

  it('changes the name', async () => {
    await h.tap('account:name');
    await h.say('Ada Lovelace Obi');
    expect(h.profiles.updateProfile).toHaveBeenCalledWith(expect.anything(), {
      firstName: 'Ada',
      lastName: 'Lovelace Obi',
      displayName: 'Ada Lovelace Obi'
    });
  });

  it('changes the default delivery spot', async () => {
    await h.tap('account:spot');
    expect(h.last()).toContain('dloc:loc-dept');
    await h.tap('dloc:loc-dept');
    expect(h.profiles.setDefaultLocation).toHaveBeenCalledWith(expect.anything(), {
      campusId: 'campus-1',
      locationId: 'loc-dept'
    });
  });

  it('answers a photo with a Menu button', async () => {
    await h.bot.handle({ ...inboundText('wamid.x', ''), kind: 'unsupported', rawType: 'image' });
    expect(h.last()).toContain('home|Menu');
  });
});
