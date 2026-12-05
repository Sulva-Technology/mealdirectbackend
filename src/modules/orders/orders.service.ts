import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { EnvService } from '../../config/env.service.js';
import { calculateOrderPricing } from '../../domain/pricing.js';
import type { AuthenticatedActor } from '../auth/actor-context.js';
import { PaymentsService } from '../payments/payments.service.js';
import type { CreateOrderDto } from './dto/create-order.dto.js';
import { hashOrderRequest, OrdersRepository } from './orders.repository.js';
import type {
  OrderDetail,
  OrderListFilters,
  OrderPaymentStatus,
  OrderQuote,
  OrderQuoteItem,
  CreatedOrder,
  OrdersRepositoryContract,
  OrderSummary
} from './orders.types.js';

function customerOnly(actor: AuthenticatedActor): void {
  if (actor.role !== 'customer') {
    throw new BadRequestException({
      code: ErrorCodes.VALIDATION_FAILED,
      message: 'Only customers can use customer order endpoints.'
    });
  }
}

function isPickup(input: CreateOrderDto): boolean {
  return input.fulfillmentType === 'pickup';
}

function notFound(message: string): NotFoundException {
  return new NotFoundException({
    code: ErrorCodes.NOT_FOUND,
    message
  });
}

@Injectable()
export class OrdersService {
  constructor(
    @Inject(OrdersRepository) private readonly repository: OrdersRepositoryContract,
    @Inject(EnvService) private readonly env: EnvService,
    @Inject(PaymentsService) private readonly payments: PaymentsService
  ) {}

  async quoteOrder(actor: AuthenticatedActor, input: CreateOrderDto): Promise<OrderQuote> {
    customerOnly(actor);
    return (await this.buildQuote(input)).quote;
  }

  async createOrder(
    actor: AuthenticatedActor,
    input: CreateOrderDto,
    idempotencyKey: string
  ): Promise<CreatedOrder> {
    customerOnly(actor);
    await this.assertRoomNumberWhenHostel(input);
    const { quote, serviceFeeKobo } = await this.buildQuote(input);
    // The large-order surcharge passes Paystack's card fee on to the customer. A wallet order
    // makes no Paystack charge (the fee was settled at top-up), so it has no cap and no surcharge.
    const isWallet = input.paymentMethod === 'wallet';
    const maxOrderTotalKobo = isWallet ? null : this.env.get('MAX_ORDER_TOTAL_KOBO');
    const accepted = input.acceptLargeOrderSurcharge === true;

    // The quoted total already includes delivery + service fees (and the large-order surcharge)
    // but not promo discounts (applied inside the RPC). With no promo code the quote IS the final
    // total, so we can reject an un-accepted over-cap order before any charge. When a promo code
    // is present the RPC is the authoritative gate (it knows the discount) so we defer to it.
    if (input.promotionCode === undefined && quote.exceedsStandardCap && !accepted) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_FAILED,
        message:
          'Order total exceeds the standard ₦2490 cap. Set acceptLargeOrderSurcharge to accept the 1.5% + ₦100 surcharge.'
      });
    }

    const surcharge = {
      surchargeBps: this.env.get('LARGE_ORDER_SURCHARGE_BPS'),
      surchargeFlatKobo: this.env.get('LARGE_ORDER_SURCHARGE_FLAT_KOBO'),
      accepted
    };

    // Wallet orders are created already paid inside one transaction — no pending_payment,
    // no reservation timer, no webhook. Everything before this point (quote, room number,
    // large-order guard) is identical for both funding sources.
    if (isWallet) {
      return this.repository.createWalletOrder(
        actor.userId,
        input,
        idempotencyKey,
        hashOrderRequest(input),
        serviceFeeKobo,
        maxOrderTotalKobo,
        surcharge
      );
    }

    return this.repository.createOrder(
      actor.userId,
      input,
      idempotencyKey,
      hashOrderRequest(input),
      serviceFeeKobo,
      this.env.get('MAX_ORDER_TOTAL_KOBO'),
      surcharge
    );
  }

  private async buildQuote(
    input: CreateOrderDto
  ): Promise<{ quote: OrderQuote; serviceFeeKobo: number }> {
    const quotedItems = await this.repository.quoteOrder(input);
    this.assertAllItemsQuoted(input, quotedItems);
    if (isPickup(input)) await this.assertPickupOpen(input);

    // Pickup orders have no location or zone and pay no delivery fee.
    const pickup = isPickup(input);
    const zoneFeeKobo =
      pickup || input.locationId === undefined
        ? null
        : await this.repository.findZoneDeliveryFeeKobo(input.locationId);
    const serviceFeeKobo = quotedItems.some((item) => item.triggersTakeawayFee)
      ? await this.resolveServiceFeeKobo(input.vendorId)
      : 0;

    const pricing = calculateOrderPricing({
      lines: quotedItems.map((item) => ({
        unitPriceCents: item.unitPriceKobo,
        quantity: item.quantity
      })),
      deliveryFeeCents: pickup ? 0 : (zoneFeeKobo ?? this.env.get('DELIVERY_FEE_KOBO')),
      serviceFeeCents: serviceFeeKobo,
      ...(input.paymentMethod === 'wallet'
        ? {}
        : { largeOrderThresholdCents: this.env.get('MAX_ORDER_TOTAL_KOBO') }),
      largeOrderSurchargeBps: this.env.get('LARGE_ORDER_SURCHARGE_BPS'),
      largeOrderSurchargeFlatCents: this.env.get('LARGE_ORDER_SURCHARGE_FLAT_KOBO')
    });

    return {
      quote: {
        currency: 'NGN',
        fulfillmentType: pickup ? 'pickup' : 'delivery',
        deliveryFeeKobo: pricing.deliveryFeeCents,
        serviceFeeKobo: pricing.serviceFeeCents,
        discountKobo: pricing.discountCents,
        foodSubtotalKobo: pricing.subtotalCents,
        largeOrderSurchargeKobo: pricing.largeOrderSurchargeCents,
        exceedsStandardCap: pricing.exceedsLargeOrderThreshold,
        items: quotedItems,
        totalKobo: pricing.totalCents
      },
      serviceFeeKobo
    };
  }

  // A pickup order for today can't be collected once the vendor's pickup window has closed.
  // Future service dates are fine: the window is a daily one.
  private async assertPickupOpen(input: CreateOrderDto): Promise<void> {
    const window = await this.repository.findPickupWindow(input.vendorId);
    if (window === undefined || window.closesAt === null) return;
    if (input.serviceDate === window.todayLocal && window.nowLocal >= window.closesAt) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_FAILED,
        message: `Pickup for today closed at ${window.closesAt}. Choose delivery or order for another day.`
      });
    }
  }

  private async assertRoomNumberWhenHostel(input: CreateOrderDto): Promise<void> {
    if (isPickup(input) || input.locationId === undefined) {
      return;
    }

    const locationType = await this.repository.findLocationType(input.locationId);
    const roomNumber = input.roomNumber?.trim();

    if (locationType === 'hostel' && (roomNumber === undefined || roomNumber.length === 0)) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_FAILED,
        message: 'Room number is required for hostel delivery locations.'
      });
    }
  }

  // Effective takeaway/packaging fee: the vendor's own value when set, otherwise the global
  // default, clamped to the vendor campus ceiling as a safety net against stale overrides.
  private async resolveServiceFeeKobo(vendorId: string): Promise<number> {
    const globalDefault = this.env.get('SERVICE_FEE_KOBO');
    const config = await this.repository.findVendorServiceFeeConfig(vendorId);
    if (config === undefined) {
      return globalDefault;
    }
    const base = config.serviceFeeKobo ?? globalDefault;
    return Math.min(base, config.maxServiceFeeKobo);
  }

  async listCustomerOrders(
    actor: AuthenticatedActor,
    filters: OrderListFilters
  ): Promise<OrderSummary[]> {
    customerOnly(actor);
    return this.repository.listCustomerOrders(actor.userId, filters);
  }

  async getCustomerOrder(actor: AuthenticatedActor, orderId: string): Promise<OrderDetail> {
    customerOnly(actor);
    const order = await this.repository.findCustomerOrderById(actor.userId, orderId);
    if (order === undefined) {
      throw notFound('Order was not found.');
    }
    return order;
  }

  async getPaymentStatus(actor: AuthenticatedActor, orderId: string): Promise<OrderPaymentStatus> {
    customerOnly(actor);
    // Webhook is production truth; this active verify is the fallback so polling still
    // resolves when no public webhook reached us (local/test, or a missed delivery).
    await this.payments.verifyPendingOrderPayment(actor.userId, orderId);
    const status = await this.repository.findPaymentStatus(actor.userId, orderId);
    if (status === undefined) {
      throw notFound('Order was not found.');
    }
    return status;
  }

  private assertAllItemsQuoted(
    input: CreateOrderDto,
    quotedItems: readonly OrderQuoteItem[]
  ): void {
    const quotedByMenuItemId = new Map(quotedItems.map((item) => [item.menuItemId, item]));
    const unavailableItem = input.items.find((item) => {
      const quoted = quotedByMenuItemId.get(item.menuItemId);
      return quoted?.quantity !== item.quantity;
    });

    if (unavailableItem !== undefined) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_FAILED,
        message: 'One or more order items are unavailable for the requested date and slot.'
      });
    }
  }
}
