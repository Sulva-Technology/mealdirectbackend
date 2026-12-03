export type PaymentStatus = 'failed' | 'initialized' | 'pending' | 'refunded' | 'successful';

export type RefundStatus =
  | 'approved'
  | 'cancelled'
  | 'failed'
  | 'processing'
  | 'requested'
  | 'succeeded';

export type PaymentInitializationRecord = {
  id: string;
  orderId: string;
  orderNumber: string;
  customerId: string;
  customerEmail: string | null;
  campusId: string;
  orderStatus: string;
  orderTotalKobo: number;
  providerReference: string;
  paymentStatus: PaymentStatus;
  expectedAmountKobo: number;
  currency: string;
};

export type PaymentRecord = PaymentInitializationRecord & {
  paidAmountKobo: number | null;
  providerTransactionId: string | null;
  providerPayload: Record<string, unknown>;
  initializedAt: string;
  paidAt: string | null;
  verifiedAt: string | null;
};

/**
 * Admin payment rows also carry the field names the mealadmin UI renders
 * (paymentReference, customerName, vendorDisplayName, amountExpectedKobo, …)
 * alongside the legacy names so existing consumers keep working.
 */
export type AdminPaymentRecord = Omit<PaymentRecord, 'providerPayload'> & {
  paymentReference?: string;
  paystackReference?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  vendorId?: string | null;
  vendorDisplayName?: string | null;
  campusName?: string | null;
  amountExpectedKobo?: number;
  amountPaidKobo?: number | null;
  webhookReceived?: boolean;
  verificationStatus?: 'verified' | 'unverified';
  refundStatus?: RefundStatus | 'none';
  requiresAdminReview?: boolean;
  createdAt?: string;
  updatedAt?: string;
};

export type AdminPaymentListFilter = {
  status?: PaymentStatus;
  vendorId?: string;
  customerId?: string;
  reference?: string;
  dateFrom?: string;
  dateTo?: string;
};

export type AdminPaymentListResult = {
  items: AdminPaymentRecord[];
  hasMore: boolean;
  limit: number;
  nextCursor?: string;
};

export type AdminPaymentNote = {
  id: string;
  authorAdminId: string | null;
  note: string;
  createdAt: string;
};

export type AdminPaymentDetail = AdminPaymentRecord & {
  webhookReceived: boolean;
  webhookCount: number;
  verificationStatus: 'verified' | 'unverified';
  refundStatus: RefundStatus | 'none';
  refundedAmountKobo: number;
  settlementImpactKobo: number;
  adminNotes?: AdminPaymentNote[];
};

export type PaymentTimelineEvent = {
  at: string;
  type: string;
  source: 'order' | 'payment_event' | 'refund';
  detail: Record<string, unknown>;
};

export type PaymentWebhookRecord = {
  id: string;
  eventType: string;
  providerReference: string | null;
  signatureValid: boolean;
  receivedAt: string;
  processedAt: string | null;
  processingError: string | null;
};

export type RefundRecord = {
  id: string;
  paymentId: string;
  orderId: string;
  providerRefundReference: string | null;
  amountKobo: number;
  reasonCode: string;
  reasonText: string | null;
  status: RefundStatus;
  requestedBy: string | null;
  requestedAt: string;
  processedAt: string | null;
};

export type PaystackInitializeInput = {
  email: string;
  amountKobo: number;
  currency: string;
  reference: string;
  metadata: Record<string, string>;
  /** Where Paystack returns the customer after checkout; defaults to the order status page. */
  callbackUrl?: string;
};

export type PaystackInitializeResult = {
  authorizationUrl: string;
  accessCode: string;
  reference: string;
  providerPayload: Record<string, unknown>;
};

export type PaystackVerifyResult = {
  status: string;
  reference: string;
  amountKobo: number;
  currency: string;
  transactionId: string;
  providerPayload: Record<string, unknown>;
};

export type PaystackRefundInput = {
  transaction: string;
  amountKobo: number;
  reasonText?: string;
};

export type PaystackRefundResult = {
  id: string | number;
  status: string;
  amountKobo: number;
  providerPayload: Record<string, unknown>;
};

export type PaystackRecipientInput = {
  name: string;
  accountNumber: string;
  bankCode: string;
  currency: string;
};

export type PaystackResolveAccountInput = {
  accountNumber: string;
  bankCode: string;
};

export type PaystackResolveAccountResult = {
  accountName: string;
};

export type PaystackRecipientResult = {
  recipientCode: string;
  providerPayload: Record<string, unknown>;
};

export type PaystackRecipientDetails = {
  accountNumber: string;
  accountName: string;
  bankName: string;
  bankCode: string;
};

export type PaystackTransferInput = {
  amountKobo: number;
  recipientCode: string;
  reference: string;
  reason?: string;
};

export type PaystackTransferResult = {
  transferCode: string;
  status: string;
  providerPayload: Record<string, unknown>;
};

export type PaystackFetchTransferResult = {
  status: string;
  providerPayload: Record<string, unknown>;
};

export type PaystackCustomerInput = {
  email: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
};

export type PaystackCustomerResult = {
  customerCode: string;
  providerPayload: Record<string, unknown>;
};

export type PaystackDedicatedAccountInput = {
  customerCode: string;
  preferredBank?: string;
  // Paystack requires the customer to have a name and phone before it issues an account;
  // sending them here also fills them in on a customer created earlier without them.
  firstName?: string;
  lastName?: string;
  phone?: string;
};

export type PaystackDedicatedAccountResult = {
  accountNumber: string;
  accountName: string;
  bankName: string;
  bankSlug: string;
  providerPayload: Record<string, unknown>;
};

export type PaystackClientContract = {
  initializeTransaction: (input: PaystackInitializeInput) => Promise<PaystackInitializeResult>;
  verifyTransaction: (reference: string) => Promise<PaystackVerifyResult>;
  createRefund: (input: PaystackRefundInput) => Promise<PaystackRefundResult>;
  resolveAccount: (input: PaystackResolveAccountInput) => Promise<PaystackResolveAccountResult>;
  createTransferRecipient: (input: PaystackRecipientInput) => Promise<PaystackRecipientResult>;
  fetchTransferRecipient: (recipientCode: string) => Promise<PaystackRecipientDetails>;
  initiateTransfer: (input: PaystackTransferInput) => Promise<PaystackTransferResult>;
  fetchTransfer: (referenceOrCode: string) => Promise<PaystackFetchTransferResult>;
  createCustomer: (input: PaystackCustomerInput) => Promise<PaystackCustomerResult>;
  createDedicatedAccount: (
    input: PaystackDedicatedAccountInput
  ) => Promise<PaystackDedicatedAccountResult>;
};

export type RefundDestination = 'wallet' | 'paystack';

export type RefundInput = {
  amountKobo: number;
  reasonCode: string;
  reasonText?: string;
  destination?: RefundDestination;
};

export type PaymentsRepositoryContract = {
  findCustomerInitializationPayment: (
    customerId: string,
    orderId: string
  ) => Promise<PaymentInitializationRecord | undefined>;
  findStuckPaystackPayments: (
    staleSeconds: number,
    limit: number
  ) => Promise<PaymentInitializationRecord[]>;
  markPaymentInitializationPayload: (
    paymentId: string,
    providerPayload: Record<string, unknown>
  ) => Promise<PaymentRecord>;
  extendReservationWindow: (orderId: string, minutes: number) => Promise<void>;
  listAdminPaymentsPaged: (
    filter: AdminPaymentListFilter,
    pagination: { cursor?: string; limit: number },
    campusId?: string
  ) => Promise<AdminPaymentListResult>;
  findAdminPaymentById: (
    paymentId: string,
    campusId?: string
  ) => Promise<PaymentRecord | undefined>;
  getPaymentDetail: (
    paymentId: string,
    campusId?: string
  ) => Promise<AdminPaymentDetail | undefined>;
  getPaymentTimeline: (paymentId: string) => Promise<PaymentTimelineEvent[]>;
  getPaymentWebhooks: (providerReference: string) => Promise<PaymentWebhookRecord[]>;
  markPaymentSuccessfulFromProvider: (
    providerReference: string,
    providerTransactionId: string,
    paidAmountKobo: number,
    providerPayload: Record<string, unknown>
  ) => Promise<string>;
  forcePaymentPaidManual: (
    providerReference: string,
    paidAmountKobo: number,
    providerPayload: Record<string, unknown>
  ) => Promise<string>;
  getRefundedAmountKobo: (paymentId: string) => Promise<number>;
  createRefundRequest: (
    paymentId: string,
    input: RefundInput,
    requestedBy: string
  ) => Promise<RefundRecord>;
  updateRefundProviderPayload: (
    refundId: string,
    providerRefundReference: string,
    providerPayload: Record<string, unknown>,
    status: RefundStatus
  ) => Promise<RefundRecord>;
  creditRefundToWallet: (
    orderId: string,
    amountKobo: number,
    reason: string,
    actorUserId: string
  ) => Promise<string>;
};

export type PaymentInitializationResponse = {
  paymentId: string;
  authorizationUrl: string;
  accessCode: string;
  reference: string;
};

export type PaymentReconciliationResponse = {
  paymentId: string;
  orderId: string;
  providerReference: string;
  status: 'successful';
};
