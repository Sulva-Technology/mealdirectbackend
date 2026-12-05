import type { CreateOrderDto } from './dto/create-order.dto.js';

export type OrderStatus =
  | 'administratively_completed'
  | 'cancelled'
  | 'delivered'
  | 'expired'
  | 'out_for_delivery'
  | 'paid'
  | 'pending_payment'
  | 'ready'
  | 'refunded';

export type PaymentStatus =
  | 'abandoned'
  | 'failed'
  | 'initialized'
  | 'pending'
  | 'refunded'
  | 'successful';

export type FulfillmentType = 'delivery' | 'pickup';

export type OrderQuoteItem = {
  menuItemId: string;
  name: string;
  quantity: number;
  remainingQuantity: number;
  unitPriceKobo: number;
  lineTotalKobo: number;
  countsTowardSpoonLimit: boolean;
  // Whether an order containing this item pulls the flat takeaway/service fee. Independent of
  // the spoon-limit cap: a single-portion item (e.g. pepper soup) charges the fee without
  // counting toward the three-spoon takeaway limit.
  triggersTakeawayFee: boolean;
};

export type OrderQuote = {
  currency: 'NGN';
  fulfillmentType: FulfillmentType;
  foodSubtotalKobo: number;
  deliveryFeeKobo: number;
  serviceFeeKobo: number;
  discountKobo: number;
  // Large-order surcharge (1.5% + ₦100) applied when totalKobo would exceed the standard cap.
  // largeOrderSurchargeKobo is already included in totalKobo. exceedsStandardCap tells the
  // client to show the surcharge notice and require acceptLargeOrderSurcharge on create.
  largeOrderSurchargeKobo: number;
  exceedsStandardCap: boolean;
  totalKobo: number;
  items: OrderQuoteItem[];
};

export type LargeOrderSurchargeConfig = {
  surchargeBps: number;
  surchargeFlatKobo: number;
  accepted: boolean;
};

export type DeliveryHandoff = {
  code: string;
  instruction: string;
};

export type CreatedOrder = {
  orderId: string;
  deliveryHandoff: DeliveryHandoff | null;
};

export type OrderItem = {
  id: string;
  menuItemId: string;
  itemName: string;
  unitType: string;
  unitPriceKobo: number;
  quantity: number;
  lineTotalKobo: number;
  customization: Record<string, unknown>;
  // The soup chosen for this line when the menu item required one; null otherwise.
  soupOptionId: string | null;
  soupName: string | null;
};

export type PaymentSnapshot = {
  id: string;
  provider: string;
  providerReference: string;
  status: PaymentStatus;
  expectedAmountKobo: number;
  paidAmountKobo: number | null;
  currency: string;
  initializedAt: string;
  verifiedAt: string | null;
  paidAt: string | null;
};

export type OrderSummary = {
  id: string;
  orderNumber: string;
  customerId: string;
  // Customer contact, exposed only to vendor/admin/rider order views (not customer-facing
  // queries). Optional because most order queries do not join the profiles table.
  customerDisplayName?: string | null;
  customerPhone?: string | null;
  campusId: string;
  vendorId: string;
  vendorDisplayName: string;
  serviceDate: string;
  deliverySlotId: string;
  deliverySlotName: string;
  // Null for pickup orders, which have no delivery location.
  locationId: string | null;
  locationName: string | null;
  orderStatus: OrderStatus;
  deliveryMode: string;
  // 'pickup' orders are collected from the vendor: no location, zone, delivery fee or rider.
  fulfillmentType: FulfillmentType;
  // Where to collect a pickup order (the vendor's instructions). Customer queries only.
  pickupInstructions?: string | null;
  // The vendor's daily pickup window 'HH:MM' (Africa/Lagos). Customer queries only.
  pickupOpensAt?: string | null;
  pickupClosesAt?: string | null;
  specialInstructions: string | null;
  roomNumber: string | null;
  foodSubtotalKobo: number;
  deliveryFeeKobo: number;
  serviceFeeKobo: number;
  discountKobo: number;
  largeOrderSurchargeKobo: number;
  totalKobo: number;
  currency: string;
  createdAt: string;
  updatedAt: string;
  paidAt: string | null;
  deliveredAt: string | null;
  confirmedAt: string | null;
  // When the vendor marked the food ready (the -> ready transition). Null until then.
  readyAt: string | null;
  // Customer opted into delivery to a specific point (hostel room / classroom); adds the point
  // surcharge. Always present (defaults false), unlike the resolved-at-delivery fields below.
  pointDelivery: boolean;
  // Resolved rider/vendor delivery shares and the platform residual, set by
  // resolve_order_delivery_shares on the delivered transition. rider/vendor are null until then;
  // platformDeliveryShareKobo carries a placeholder default before delivery and is only
  // meaningful once deliveredOnTime is non-null.
  riderDeliveryShareKobo: number | null;
  vendorDeliveryShareKobo: number | null;
  platformDeliveryShareKobo: number;
  // Punctuality flags resolved at delivery: null until the order is delivered.
  readyOnTime: boolean | null;
  deliveredOnTime: boolean | null;
  // Hand-off code shown to the customer once the order is out for delivery; null otherwise.
  // Optional because most order queries do not select it.
  deliveryCode?: string | null;
  deliveryHandoff?: DeliveryHandoff | null;
  // Delivery batch this order belongs to, when batched. Powers the batch chat entry
  // point. Optional because most order queries do not join the batch mapping.
  batchId?: string | null;
};

export type OrderDetail = OrderSummary & {
  items: OrderItem[];
  latestPayment: PaymentSnapshot | null;
};

export type OrderListFilters = {
  status?: OrderStatus;
};

export type OrderPaymentStatus = {
  orderId: string;
  orderStatus: OrderStatus;
  payment: PaymentSnapshot | null;
};

export type OrdersRepositoryContract = {
  createOrder: (
    customerId: string,
    input: CreateOrderDto,
    idempotencyKey: string,
    requestHash: string,
    serviceFeeKobo: number,
    maxOrderTotalKobo: number,
    largeOrderSurcharge: LargeOrderSurchargeConfig
  ) => Promise<CreatedOrder>;
  createWalletOrder: (
    customerId: string,
    input: CreateOrderDto,
    idempotencyKey: string,
    requestHash: string,
    serviceFeeKobo: number,
    maxOrderTotalKobo: number | null,
    largeOrderSurcharge: LargeOrderSurchargeConfig
  ) => Promise<CreatedOrder>;
  quoteOrder: (input: CreateOrderDto) => Promise<OrderQuoteItem[]>;
  findLocationType: (locationId: string) => Promise<'department' | 'hostel' | undefined>;
  findZoneDeliveryFeeKobo: (locationId: string) => Promise<number | null>;
  findVendorServiceFeeConfig: (
    vendorId: string
  ) => Promise<{ serviceFeeKobo: number | null; maxServiceFeeKobo: number } | undefined>;
  findPickupWindow: (vendorId: string) => Promise<
    | { opensAt: string | null; closesAt: string | null; todayLocal: string; nowLocal: string }
    | undefined
  >;
  listCustomerOrders: (customerId: string, filters: OrderListFilters) => Promise<OrderSummary[]>;
  findCustomerOrderById: (customerId: string, orderId: string) => Promise<OrderDetail | undefined>;
  findPaymentStatus: (
    customerId: string,
    orderId: string
  ) => Promise<OrderPaymentStatus | undefined>;
};
