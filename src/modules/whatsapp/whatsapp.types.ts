// A WhatsApp number as Meta reports it: digits only, country code included, no "+".
export type WaId = string;

export type InboundKind = 'text' | 'button' | 'list' | 'unsupported';

export type InboundMessage = {
  messageId: string;
  waId: WaId;
  profileName: string | null;
  receivedAt: Date;
  kind: InboundKind;
  // Free text typed by the user (kind 'text').
  text: string | null;
  // Id of the button/list row the user tapped (kinds 'button' and 'list').
  replyId: string | null;
  replyTitle: string | null;
  // Meta message type as received, kept for logging unsupported kinds (image, audio, ...).
  rawType: string;
};

export type DeliveryState = 'sent' | 'delivered' | 'read' | 'failed';

export type DeliveryStatusUpdate = {
  messageId: string;
  waId: WaId;
  status: DeliveryState;
  errorCode: string | null;
  errorDetail: string | null;
};

export type ParsedWebhook = {
  messages: InboundMessage[];
  statuses: DeliveryStatusUpdate[];
};

export type OutboundButton = { id: string; title: string };

export type OutboundListRow = { id: string; title: string; description?: string };

export type OutboundListSection = { title?: string; rows: OutboundListRow[] };

export type OutboundMessage =
  | { type: 'text'; body: string }
  | { type: 'buttons'; body: string; buttons: OutboundButton[] }
  | { type: 'list'; body: string; buttonLabel: string; sections: OutboundListSection[] }
  | { type: 'template'; name: string; language: string; bodyParams: string[] };

export type SendResult = { messageId: string };

export type WhatsAppSender = {
  send(waId: WaId, message: OutboundMessage): Promise<SendResult>;
};

export type WhatsAppContact = {
  waId: WaId;
  userId: string | null;
  profileName: string | null;
  linkedAt: string | null;
  optedOutAt: string | null;
  lastInboundAt: string | null;
};

// ---- Conversation state ------------------------------------------------------------------

export type ConversationState =
  | 'idle'
  | 'choosing_slot'
  | 'choosing_vendor'
  | 'browsing_menu'
  | 'choosing_quantity'
  | 'choosing_soup'
  | 'cart'
  | 'choosing_location'
  | 'entering_room'
  | 'confirming'
  | 'entering_topup'
  | 'entering_promo'
  | 'choosing_support_category'
  | 'describing_issue'
  | 'entering_name'
  | 'choosing_default_location';

export type CartLine = {
  menuItemId: string;
  name: string;
  unitPriceKobo: number;
  quantity: number;
  soupOptionId?: string;
  soupName?: string;
};

export type PendingItem = {
  menuItemId: string;
  name: string;
  unitPriceKobo: number;
  requiresSoup: boolean;
  soupOptionId?: string;
  soupName?: string;
};

export type SessionContext = {
  // Random per order attempt; seeds the idempotency key so a double-tapped Pay can never
  // create two orders.
  nonce?: string;
  campusId?: string;
  serviceDate?: string;
  slotId?: string;
  slotName?: string;
  vendorId?: string;
  vendorName?: string;
  cart?: CartLine[];
  pending?: PendingItem;
  menuPage?: number;
  locationPage?: number;
  locationId?: string;
  locationName?: string;
  locationType?: 'department' | 'hostel';
  roomNumber?: string;
  // Promo code the customer typed at the summary; the order quote is what validates it.
  promoCode?: string;
  // Deliver-to-the-door surcharge opted in at the summary.
  pointDelivery?: boolean;
  // Where to drop the customer after a wallet top-up link is sent (usually the summary).
  topupReturn?: ConversationState;
  // Support report in progress.
  supportOrderId?: string;
  supportOrderNumber?: string;
  supportCategory?: string;
  // Page of the "change my delivery spot" list.
  accountLocationPage?: number;
};

export type ConversationSession = {
  waId: WaId;
  state: ConversationState;
  context: SessionContext;
};

// ---- Ordering reads ----------------------------------------------------------------------

export type CustomerContext = {
  userId: string;
  accountActive: boolean;
  displayName: string | null;
  email: string | null;
  campusId: string | null;
  campusTimezone: string | null;
  defaultLocationId: string | null;
};

export type SlotOption = { id: string; name: string; deliveryTime: string };

export type VendorOption = { id: string; name: string; description: string | null };

export type MenuOption = {
  id: string;
  name: string;
  priceKobo: number;
  remainingQuantity: number | null;
  requiresSoup: boolean;
};

export type SoupOption = { id: string; name: string };

export type LocationOption = { id: string; name: string; type: 'department' | 'hostel' };

export type RecentOrder = {
  id: string;
  orderNumber: string;
  status: string;
  totalKobo: number;
  vendorName: string;
  createdAt: string;
};

export type WhatsAppOverview = {
  contactsTotal: number;
  contactsLinked: number;
  inboundLast24h: number;
  inboundFailedLast24h: number;
  outboundLast24h: number;
  outboundFailedLast24h: number;
};

export type FailedWhatsAppMessage = {
  direction: 'inbound' | 'outbound';
  waId: string;
  detail: string | null;
  occurredAt: string;
};
