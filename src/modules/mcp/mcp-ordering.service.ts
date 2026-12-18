import { createHash, randomBytes } from 'node:crypto';

import { HttpException, Inject, Injectable } from '@nestjs/common';

import type { AuthenticatedActor } from '../auth/actor-context.js';
import { EscalationsService } from '../escalations/escalations.service.js';
import { OrdersService } from '../orders/orders.service.js';
import type { CreateOrderDto } from '../orders/dto/create-order.dto.js';
import type { OrderDetail, OrderQuote, OrderSummary } from '../orders/orders.types.js';
import { PaymentsService } from '../payments/payments.service.js';
import { ProfilesService } from '../profiles/profiles.service.js';
import { WalletsService } from '../wallets/wallets.service.js';
import { localDate } from '../whatsapp/whatsapp-bot.service.js';
import {
  WhatsAppOrderingReadsRepository,
  type WhatsAppOrderingReadsContract
} from '../whatsapp/whatsapp-ordering-reads.repository.js';
import type { CustomerContext } from '../whatsapp/whatsapp.types.js';

/** Days after today a customer may order for (same window as the WhatsApp bot). */
export const MAX_DAYS_AHEAD = 3;
/** How long a quote id stays valid for place_order. Matches the ~30 min food reservation. */
export const QUOTE_TTL_MS = 30 * 60 * 1000;

export const supportCategories = {
  late: 'Order is late',
  missing: 'Missing or wrong item',
  quality: 'Food quality',
  payment: 'Payment or refund',
  rider: 'Rider issue',
  other: 'Something else'
} as const;
export type SupportCategory = keyof typeof supportCategories;

/** A user-correctable problem. Its message is safe to show the customer through their AI. */
export class McpToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpToolError';
  }
}

export type OrderLineInput = {
  menuItemId: string;
  quantity: number;
  soupOptionId?: string | undefined;
};

export type OrderInput = {
  date: string;
  slotId: string;
  vendorId: string;
  locationId: string;
  roomNumber?: string | undefined;
  doorDelivery?: boolean | undefined;
  promoCode?: string | undefined;
  items: OrderLineInput[];
};

export type PaymentChoice = 'card' | 'wallet';

// Plain-object view of the order DTO (the DTO is only a shape here; it is not re-validated).
type PlainOrder = Pick<CreateOrderDto, keyof CreateOrderDto>;

export function naira(kobo: number): string {
  const value = kobo / 100;
  return `₦${value.toLocaleString('en-NG', {
    minimumFractionDigits: kobo % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2
  })}`;
}

function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Opaque quote id: issue time + random nonce. Not a secret; prices are re-checked at order. */
export function issueQuoteId(now = Date.now()): string {
  return `q_${now.toString(36)}_${randomBytes(9).toString('base64url')}`;
}

export function quoteIdIssuedAt(quoteId: string): number | undefined {
  const match = /^q_([0-9a-z]+)_[A-Za-z0-9_-]{12}$/.exec(quoteId);
  if (match?.[1] === undefined) return undefined;
  const issuedAt = Number.parseInt(match[1], 36);
  return Number.isFinite(issuedAt) ? issuedAt : undefined;
}

/**
 * Idempotency key for an AI-placed order. A retried place_order call (same quote, same cart)
 * maps to the same key, so a model that repeats a call after a timeout can never buy twice.
 */
export function orderIdempotencyKey(
  userId: string,
  quoteId: string,
  order: PlainOrder,
  method: PaymentChoice
): string {
  const canonical = JSON.stringify({
    userId,
    quoteId,
    method,
    campusId: order.campusId,
    vendorId: order.vendorId,
    serviceDate: order.serviceDate,
    slot: order.deliverySlotId,
    location: order.locationId,
    room: order.roomNumber ?? null,
    door: order.pointDelivery ?? false,
    promo: order.promotionCode ?? null,
    items: order.items.map((item) => [item.menuItemId, item.quantity, item.soupOptionId ?? null])
  });
  return `mcp-${createHash('sha256').update(canonical).digest('hex').slice(0, 48)}`;
}

/** Turns a service exception into a sentence the AI can relay; hides server internals. */
export function userFacingMessage(error: unknown): string {
  if (error instanceof McpToolError) return error.message;
  if (error instanceof HttpException) {
    const status = error.getStatus();
    const body = error.getResponse();
    const record =
      typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    if (status === 402) {
      const details = record.details as { shortfallKobo?: unknown } | undefined;
      const shortfall =
        typeof details?.shortfallKobo === 'number'
          ? ` Short by ${naira(details.shortfallKobo)}.`
          : '';
      return `Wallet balance is not enough for this order.${shortfall} Pay by card instead, or top up the wallet first.`;
    }
    if (status >= 400 && status < 500 && typeof record.message === 'string') {
      return record.message;
    }
  }
  return 'MealDirect had a problem on its side. Try again in a moment.';
}

function summarizeOrder(order: OrderSummary): Record<string, unknown> {
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    status: order.orderStatus,
    vendor: order.vendorDisplayName,
    deliveryDate: order.serviceDate,
    deliverySlot: order.deliverySlotName,
    deliveryLocation: order.locationName,
    total: naira(order.totalKobo),
    totalKobo: order.totalKobo
  };
}

function describeQuote(quote: OrderQuote): Record<string, unknown> {
  return {
    items: quote.items.map((item) => ({
      menuItemId: item.menuItemId,
      name: item.name,
      quantity: item.quantity,
      unitPrice: naira(item.unitPriceKobo),
      lineTotal: naira(item.lineTotalKobo)
    })),
    food: naira(quote.foodSubtotalKobo),
    delivery: naira(quote.deliveryFeeKobo),
    packaging: naira(quote.serviceFeeKobo),
    discount: naira(quote.discountKobo),
    largeOrderSurcharge: naira(quote.largeOrderSurchargeKobo),
    total: naira(quote.totalKobo),
    totalKobo: quote.totalKobo
  };
}

/**
 * Everything an AI assistant can do for a signed-in customer. It adds no business rules of its
 * own: availability, cut-offs, pricing, fees, promos, inventory and payment all go through the
 * same services the customer app and the WhatsApp bot use, so an AI order is an app order.
 */
@Injectable()
export class McpOrderingService {
  constructor(
    @Inject(WhatsAppOrderingReadsRepository) private readonly reads: WhatsAppOrderingReadsContract,
    @Inject(OrdersService)
    private readonly orders: Pick<
      OrdersService,
      'quoteOrder' | 'createOrder' | 'getCustomerOrder' | 'listCustomerOrders'
    >,
    @Inject(PaymentsService) private readonly payments: Pick<PaymentsService, 'initializePaystack'>,
    @Inject(WalletsService)
    private readonly wallets: Pick<WalletsService, 'getWallet' | 'initializeTopup'>,
    @Inject(EscalationsService)
    private readonly escalations: Pick<EscalationsService, 'openEscalation'>,
    @Inject(ProfilesService)
    private readonly profiles: Pick<ProfilesService, 'setDefaultLocation'>
  ) {}

  // ---- Context ----------------------------------------------------------------------------

  private async customer(actor: AuthenticatedActor): Promise<{
    customer: CustomerContext & { campusId: string; campusTimezone: string };
    asCustomer: AuthenticatedActor;
  }> {
    const customer = await this.reads.findCustomer(actor.userId);
    if (customer === undefined) {
      throw new McpToolError(
        'This MealDirect account has not finished setting up. Open the MealDirect app once to finish sign-up, then try again.'
      );
    }
    if (!customer.accountActive) {
      throw new McpToolError('This MealDirect account is not active. Contact MealDirect support.');
    }
    if (customer.campusId === null || customer.campusTimezone === null) {
      throw new McpToolError(
        'Choose your campus in the MealDirect app first (Profile), then ordering here will work.'
      );
    }
    const asCustomer: AuthenticatedActor = {
      userId: customer.userId,
      role: 'customer',
      roles: ['customer'],
      campusId: customer.campusId,
      ...(customer.email === null
        ? actor.email === undefined
          ? {}
          : { email: actor.email }
        : { email: customer.email })
    };
    return {
      customer: {
        ...customer,
        campusId: customer.campusId,
        campusTimezone: customer.campusTimezone
      },
      asCustomer
    };
  }

  private checkDate(date: string, timeZone: string): void {
    const today = localDate(new Date(), timeZone);
    const last = addDays(today, MAX_DAYS_AHEAD);
    if (date < today || date > last) {
      throw new McpToolError(
        `Orders can be placed for ${today} up to ${last} (campus local time). ${date} is outside that window.`
      );
    }
  }

  private async buildOrder(
    campusId: string,
    timeZone: string,
    input: OrderInput,
    method: PaymentChoice
  ): Promise<PlainOrder> {
    this.checkDate(input.date, timeZone);
    const location = await this.reads.findLocation(campusId, input.locationId);
    if (location === undefined) {
      throw new McpToolError(
        'That delivery location is not on your campus. Call list_delivery_locations for valid ids.'
      );
    }
    const room = input.roomNumber?.trim();
    if (location.type === 'hostel' && (room === undefined || room.length === 0)) {
      throw new McpToolError(
        `${location.name} is a hostel: ask the customer for their room number and pass roomNumber.`
      );
    }
    return {
      campusId,
      vendorId: input.vendorId,
      serviceDate: input.date,
      deliverySlotId: input.slotId,
      locationId: input.locationId,
      paymentMethod: method === 'card' ? 'paystack' : 'wallet',
      ...(room === undefined || room.length === 0 ? {} : { roomNumber: room }),
      ...(input.promoCode === undefined || input.promoCode.trim().length === 0
        ? {}
        : { promotionCode: input.promoCode.trim() }),
      ...(input.doorDelivery === true ? { pointDelivery: true } : {}),
      items: input.items.map((item) => ({
        menuItemId: item.menuItemId,
        quantity: item.quantity,
        ...(item.soupOptionId === undefined ? {} : { soupOptionId: item.soupOptionId })
      }))
    };
  }

  // ---- Tools ------------------------------------------------------------------------------

  async getAccount(actor: AuthenticatedActor): Promise<Record<string, unknown>> {
    const { customer, asCustomer } = await this.customer(actor);
    const wallet = await this.wallets.getWallet(asCustomer);
    const location =
      customer.defaultLocationId === null
        ? undefined
        : await this.reads.findLocation(customer.campusId, customer.defaultLocationId);
    const today = localDate(new Date(), customer.campusTimezone);
    return {
      name: customer.displayName,
      email: customer.email,
      today,
      orderingWindow: { from: today, to: addDays(today, MAX_DAYS_AHEAD) },
      timezone: customer.campusTimezone,
      defaultDeliveryLocation:
        location === undefined
          ? null
          : { locationId: location.id, name: location.name, type: location.type },
      wallet: {
        balance: naira(wallet.balanceKobo),
        balanceKobo: wallet.balanceKobo,
        status: wallet.status,
        minimumTopUp: naira(wallet.minTopupKobo)
      }
    };
  }

  async listDeliverySlots(
    actor: AuthenticatedActor,
    date: string | undefined
  ): Promise<Record<string, unknown>> {
    const { customer } = await this.customer(actor);
    const today = localDate(new Date(), customer.campusTimezone);
    const serviceDate = date ?? today;
    this.checkDate(serviceDate, customer.campusTimezone);
    const slots = await this.reads.listOpenSlots(customer.campusId, serviceDate);
    return {
      date: serviceDate,
      slots: slots.map((slot) => ({
        slotId: slot.id,
        name: slot.name,
        deliveryTime: slot.deliveryTime
      })),
      ...(slots.length === 0
        ? {
            note:
              serviceDate === addDays(today, MAX_DAYS_AHEAD)
                ? 'Nothing is open for this date.'
                : `Nothing is open for ${serviceDate}. Try the next day (${addDays(serviceDate, 1)}).`
          }
        : {})
    };
  }

  async browseMenu(
    actor: AuthenticatedActor,
    input: {
      date: string;
      slotId: string;
      vendorId?: string | undefined;
      search?: string | undefined;
    }
  ): Promise<Record<string, unknown>> {
    const { customer } = await this.customer(actor);
    this.checkDate(input.date, customer.campusTimezone);
    const vendors = await this.reads.listVendors(customer.campusId, input.date, input.slotId);
    const chosen =
      input.vendorId === undefined
        ? vendors
        : vendors.filter((vendor) => vendor.id === input.vendorId);
    if (input.vendorId !== undefined && chosen.length === 0) {
      throw new McpToolError(
        'That vendor is not taking orders for this date and delivery slot. Call browse_menu without vendorId to see who is.'
      );
    }
    const needle = input.search?.trim().toLowerCase();

    const result = [];
    for (const vendor of chosen) {
      const menu = await this.reads.listMenu(
        customer.campusId,
        input.date,
        input.slotId,
        vendor.id
      );
      const items =
        needle === undefined || needle.length === 0
          ? menu
          : menu.filter((item) => item.name.toLowerCase().includes(needle));
      if (items.length === 0 && needle !== undefined && needle.length > 0) continue;
      const soups = items.some((item) => item.requiresSoup)
        ? await this.reads.listSoups(vendor.id)
        : [];
      result.push({
        vendorId: vendor.id,
        name: vendor.name,
        description: vendor.description,
        items: items.map((item) => ({
          menuItemId: item.id,
          name: item.name,
          price: naira(item.priceKobo),
          priceKobo: item.priceKobo,
          remaining: item.remainingQuantity,
          requiresSoup: item.requiresSoup
        })),
        ...(soups.length === 0
          ? {}
          : { soupOptions: soups.map((soup) => ({ soupOptionId: soup.id, name: soup.name })) })
      });
    }
    return {
      date: input.date,
      slotId: input.slotId,
      vendors: result,
      note: 'One order is from one vendor. Items marked requiresSoup need a soupOptionId from that vendor.'
    };
  }

  async listDeliveryLocations(actor: AuthenticatedActor): Promise<Record<string, unknown>> {
    const { customer } = await this.customer(actor);
    const locations = await this.reads.listLocations(customer.campusId);
    return {
      defaultLocationId: customer.defaultLocationId,
      locations: locations.map((location) => ({
        locationId: location.id,
        name: location.name,
        type: location.type,
        needsRoomNumber: location.type === 'hostel'
      }))
    };
  }

  async quoteOrder(actor: AuthenticatedActor, input: OrderInput): Promise<Record<string, unknown>> {
    const { customer, asCustomer } = await this.customer(actor);
    const cardOrder = await this.buildOrder(
      customer.campusId,
      customer.campusTimezone,
      input,
      'card'
    );
    const cardQuote = await this.orders.quoteOrder(asCustomer, cardOrder);

    const balanceKobo = await this.reads.walletBalanceKobo(customer.userId);
    let walletQuote: OrderQuote | undefined;
    if (balanceKobo > 0) {
      try {
        walletQuote = await this.orders.quoteOrder(asCustomer, {
          ...cardOrder,
          paymentMethod: 'wallet'
        });
      } catch {
        walletQuote = undefined;
      }
    }

    return {
      quoteId: issueQuoteId(),
      validForMinutes: QUOTE_TTL_MS / 60_000,
      payByCard: {
        ...describeQuote(cardQuote),
        requiresLargeOrderSurchargeConsent: cardQuote.exceedsStandardCap
      },
      payByWallet:
        walletQuote === undefined
          ? null
          : { ...describeQuote(walletQuote), affordable: balanceKobo >= walletQuote.totalKobo },
      walletBalance: naira(balanceKobo),
      nextStep:
        'Show the customer this summary (items, fees, total, delivery place and time) and ask them to confirm and choose card or wallet. Only then call place_order with this quoteId and the same order details.'
    };
  }

  async placeOrder(
    actor: AuthenticatedActor,
    input: OrderInput & {
      quoteId: string;
      paymentMethod: PaymentChoice;
      acceptLargeOrderSurcharge?: boolean | undefined;
    }
  ): Promise<Record<string, unknown>> {
    const issuedAt = quoteIdIssuedAt(input.quoteId);
    if (
      issuedAt === undefined ||
      Date.now() - issuedAt > QUOTE_TTL_MS ||
      issuedAt > Date.now() + 60_000
    ) {
      throw new McpToolError(
        'This quote has expired or is not valid. Call quote_order again, show the customer the new total, and confirm before ordering.'
      );
    }

    const { customer, asCustomer } = await this.customer(actor);
    const order = await this.buildOrder(
      customer.campusId,
      customer.campusTimezone,
      input,
      input.paymentMethod
    );
    // Re-quote now: prices and stock may have moved since the customer saw the summary.
    const quote = await this.orders.quoteOrder(asCustomer, order);
    if (
      input.paymentMethod === 'card' &&
      quote.exceedsStandardCap &&
      input.acceptLargeOrderSurcharge !== true
    ) {
      throw new McpToolError(
        `This card order is above the standard cap, so a large-order surcharge of ${naira(quote.largeOrderSurchargeKobo)} applies (total ${naira(quote.totalKobo)}). Ask the customer to accept it, then call place_order again with acceptLargeOrderSurcharge: true. Paying from the wallet has no surcharge.`
      );
    }

    const created = await this.orders.createOrder(
      asCustomer,
      {
        ...order,
        ...(input.paymentMethod === 'card' && quote.exceedsStandardCap
          ? { acceptLargeOrderSurcharge: true }
          : {})
      },
      orderIdempotencyKey(customer.userId, input.quoteId, order, input.paymentMethod)
    );

    const base = {
      orderId: created.orderId,
      total: naira(quote.totalKobo),
      deliveryHandoff: created.deliveryHandoff
    };

    if (input.paymentMethod === 'wallet') {
      return {
        ...base,
        status: 'paid',
        message:
          'Order placed and paid from the MealDirect wallet. Updates arrive in the MealDirect app.'
      };
    }

    try {
      const checkout = await this.payments.initializePaystack(asCustomer, created.orderId);
      return {
        ...base,
        status: 'pending_payment',
        paymentUrl: checkout.authorizationUrl,
        message:
          'Order created. Give the customer the paymentUrl as a clickable link: they pay by card, bank transfer or USSD on Paystack. Food is held for about 30 minutes. Use get_order to check payment.'
      };
    } catch (error) {
      return {
        ...base,
        status: 'pending_payment',
        paymentUrl: null,
        message: `Order created, but the payment page could not be opened (${userFacingMessage(error)}). Call get_payment_link with this orderId to try again.`
      };
    }
  }

  async getPaymentLink(
    actor: AuthenticatedActor,
    orderId: string
  ): Promise<Record<string, unknown>> {
    const { asCustomer } = await this.customer(actor);
    const checkout = await this.payments.initializePaystack(asCustomer, orderId);
    return { orderId, paymentUrl: checkout.authorizationUrl };
  }

  async listOrders(
    actor: AuthenticatedActor,
    input: { view?: 'active' | 'archived' | undefined; limit?: number | undefined }
  ): Promise<Record<string, unknown>> {
    const { asCustomer } = await this.customer(actor);
    const orders = await this.orders.listCustomerOrders(asCustomer, {
      ...(input.view === undefined ? {} : { view: input.view })
    });
    return { orders: orders.slice(0, input.limit ?? 10).map(summarizeOrder) };
  }

  async getOrder(actor: AuthenticatedActor, orderId: string): Promise<Record<string, unknown>> {
    const { asCustomer } = await this.customer(actor);
    const order: OrderDetail = await this.orders.getCustomerOrder(asCustomer, orderId);
    const handoffCode = order.deliveryCode ?? order.deliveryHandoff?.code ?? null;
    return {
      ...summarizeOrder(order),
      roomNumber: order.roomNumber,
      items: order.items.map((item) => ({
        name: item.itemName,
        quantity: item.quantity,
        soup: item.soupName,
        lineTotal: naira(item.lineTotalKobo)
      })),
      fees: {
        food: naira(order.foodSubtotalKobo),
        delivery: naira(order.deliveryFeeKobo),
        packaging: naira(order.serviceFeeKobo),
        discount: naira(order.discountKobo)
      },
      payment:
        order.latestPayment === null
          ? null
          : { status: order.latestPayment.status, paidAt: order.latestPayment.paidAt },
      ...(order.orderStatus === 'out_for_delivery' && handoffCode !== null
        ? { handoffCode, handoffNote: 'Give this code to the rider on delivery.' }
        : {}),
      ...(order.orderStatus === 'pending_payment'
        ? { nextStep: 'Unpaid. Call get_payment_link to get a fresh payment link.' }
        : {})
    };
  }

  async topUpWallet(
    actor: AuthenticatedActor,
    amountNaira: number
  ): Promise<Record<string, unknown>> {
    const { asCustomer } = await this.customer(actor);
    const checkout = await this.wallets.initializeTopup(asCustomer, Math.round(amountNaira * 100));
    return {
      paymentUrl: checkout.authorizationUrl,
      amount: naira(checkout.amountKobo),
      fee: naira(checkout.feeKobo),
      charge: naira(checkout.chargeKobo),
      message: 'Give the customer the paymentUrl. The wallet is credited once Paystack confirms.'
    };
  }

  async reportProblem(
    actor: AuthenticatedActor,
    input: { orderId: string; category: SupportCategory; description: string }
  ): Promise<Record<string, unknown>> {
    const { asCustomer } = await this.customer(actor);
    const escalation = await this.escalations.openEscalation(asCustomer, input.orderId, {
      category: supportCategories[input.category],
      description: input.description.trim()
    });
    return {
      ticketId: escalation.id,
      message: 'Reported to the MealDirect support team. They follow up in the app.'
    };
  }

  async setDefaultLocation(
    actor: AuthenticatedActor,
    locationId: string
  ): Promise<Record<string, unknown>> {
    const { customer, asCustomer } = await this.customer(actor);
    const location = await this.reads.findLocation(customer.campusId, locationId);
    if (location === undefined) {
      throw new McpToolError('That location is not on your campus.');
    }
    await this.profiles.setDefaultLocation(asCustomer, {
      campusId: customer.campusId,
      locationId
    });
    return { defaultDeliveryLocation: { locationId, name: location.name } };
  }
}
