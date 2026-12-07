import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException
} from '@nestjs/common';

import { AuditService, actorTypeForRole } from '../../common/audit/audit.service.js';
import { createCursorPage, decodeCursor, encodeCursor } from '../../common/api/pagination.js';
import type { CursorPage, CursorPayload } from '../../common/api/pagination.js';
import { ErrorCodes } from '../../common/errors/error-codes.js';
import type { AuthenticatedActor } from '../auth/actor-context.js';
import { SupabaseAuthService } from '../auth/supabase-auth.service.js';
import type { OrderStatus } from '../orders/orders.types.js';
import { PaystackClient } from '../payments/paystack.client.js';
import type { PaystackClientContract } from '../payments/payments.types.js';
import type {
  CreateRiderIssueDto,
  OnboardRiderDto,
  RiderAssignmentListQueryDto,
  RiderEarningsQueryDto,
  RiderOutForDeliveryDto,
  RiderProfileUpdateDto,
  UpsertRiderPayoutAccountDto,
  RiderSettlementListQueryDto
} from './dto/rider.dto.js';
import { RidersRepository } from './riders.repository.js';
import type {
  RiderAssignmentDetail,
  RiderAssignmentSummary,
  RiderEarningsSummary,
  RiderIssueRecord,
  RiderOrderDetail,
  RiderPayoutAccount,
  RiderPayoutAccountView,
  RiderPayoutTransfer,
  RiderProfile,
  RiderSettlementDetail,
  RiderSettlementSummary,
  RidersRepositoryContract
} from './riders.types.js';

// Manual payout mode at launch: bank details + Paystack recipient captured, but rider
// settlement payouts are disbursed by an admin, not auto-transferred.
function toPayoutView(account: RiderPayoutAccount): RiderPayoutAccountView {
  return {
    id: account.id,
    riderId: account.riderId,
    bankName: account.bankName,
    bankCode: account.bankCode,
    accountName: account.accountName,
    maskedAccountNumber: account.maskedAccountNumber,
    verificationStatus: account.verifiedAt === null ? 'pending' : 'verified',
    status: account.adminReviewStatus,
    payoutMode: 'manual',
    updatedAt: account.updatedAt
  };
}

// Rider payouts settle in Naira; Paystack recipients are provisioned in the same currency.
const RIDER_PAYOUT_CURRENCY = 'NGN';

export type RiderOnboardResult = {
  rider: RiderProfile;
  tokenRefreshRequired: boolean;
};

function conflict(message: string): ConflictException {
  return new ConflictException({ code: ErrorCodes.CONFLICT, message });
}

function postgresErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null
    ? (error as { code?: string }).code
    : undefined;
}

function forbidden(message: string): ForbiddenException {
  return new ForbiddenException({
    code: ErrorCodes.FORBIDDEN,
    message
  });
}

function badRequest(message: string): BadRequestException {
  return new BadRequestException({
    code: ErrorCodes.VALIDATION_FAILED,
    message
  });
}

function notFound(message: string): NotFoundException {
  return new NotFoundException({
    code: ErrorCodes.NOT_FOUND,
    message
  });
}

function tooManyRequests(message: string): HttpException {
  return new HttpException(
    { code: ErrorCodes.RATE_LIMITED, message },
    HttpStatus.TOO_MANY_REQUESTS
  );
}

function maskAccountNumber(accountNumber: string): string {
  const digits = accountNumber.replace(/\D/g, '');
  if (!/^\d{10}$/.test(accountNumber)) {
    throw badRequest('Account number must contain exactly 10 digits.');
  }

  return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
}

function decodeTwoPartCursor(cursor: string, label: string, firstKey: string): string {
  let payload: CursorPayload;
  try {
    payload = decodeCursor(cursor);
  } catch {
    throw badRequest(`Invalid ${label} cursor.`);
  }

  if (typeof payload[firstKey] !== 'string' || typeof payload.id !== 'string') {
    throw badRequest(`Invalid ${label} cursor.`);
  }

  return `${payload[firstKey]}|${payload.id}`;
}

@Injectable()
export class RidersService {
  constructor(
    @Inject(RidersRepository)
    private readonly repository: RidersRepositoryContract,
    @Inject(SupabaseAuthService)
    private readonly auth: SupabaseAuthService,
    @Inject(PaystackClient)
    private readonly paystack: PaystackClientContract,
    @Inject(AuditService)
    private readonly audit: AuditService
  ) {}

  /**
   * Self-service rider onboarding: provisions the rider record and writes
   * meal_direct_role + rider_id into the caller's app_metadata. The rider starts
   * `pending`/inactive and an admin must verify it before delivery access. The new
   * rider_id only reaches the JWT after the client refreshes its session, hence
   * tokenRefreshRequired.
   */
  async onboardRider(
    actor: AuthenticatedActor,
    input: OnboardRiderDto
  ): Promise<RiderOnboardResult> {
    // Any signed-in account may become a rider (a customer adds the role). Admin verification
    // still gates delivery access: the new rider starts pending.
    const alreadyLinked = await this.repository.findRiderIdForUser(actor.userId);
    if (alreadyLinked !== undefined) {
      throw conflict('This account is already linked to a rider.');
    }

    let rider: RiderProfile;
    try {
      rider = await this.repository.onboardRider({
        campusId: input.campusId,
        displayName: input.displayName.trim(),
        phone: input.phone.trim(),
        userId: actor.userId
      });
    } catch (error) {
      const code = postgresErrorCode(error);
      if (code === '23503') {
        // foreign key violation — campus_id does not exist
        throw badRequest('Campus was not found.');
      }
      if (code === '23505') {
        // unique (campus_id, user_id) — already onboarded on this campus
        throw conflict('This account is already linked to a rider.');
      }
      throw error;
    }

    // Add `rider` to the account's role set; every role it already holds is kept.
    await this.auth.addRoleToAccount(actor.userId, 'rider', { riderId: rider.id });

    return { rider, tokenRefreshRequired: true };
  }

  async getProfile(actor: AuthenticatedActor): Promise<RiderProfile> {
    return this.resolveRiderProfile(actor, { requireActiveVerified: false });
  }

  async updateProfile(
    actor: AuthenticatedActor,
    input: RiderProfileUpdateDto
  ): Promise<RiderProfile> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: false });
    const update = {
      ...(input.displayName === undefined ? {} : { displayName: input.displayName.trim() }),
      ...(input.phone === undefined ? {} : { phone: input.phone.trim() })
    };

    const updated = await this.repository.updateRiderProfile(profile.id, actor.userId, update);
    if (updated === undefined) {
      throw notFound('Rider profile was not found.');
    }
    return updated;
  }

  async setAvailability(actor: AuthenticatedActor, available: boolean): Promise<RiderProfile> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const updated = await this.repository.setRiderAvailability(profile.id, actor.userId, available);
    if (updated === undefined) {
      throw notFound('Rider profile was not found.');
    }
    return updated;
  }

  async getPayoutAccount(actor: AuthenticatedActor): Promise<RiderPayoutAccountView | null> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: false });
    const account = await this.repository.findActivePayoutAccount(profile.id);
    return account === undefined ? null : toPayoutView(account);
  }

  /**
   * Captures a rider's bank details, provisioning a Paystack transfer recipient from the
   * FULL account number before persistence. Only the mask + returned recipient code are
   * stored; the full number never touches the database. Mirrors the vendor payout path so
   * rider settlement payouts have a transfer recipient ready.
   */
  async upsertPayoutAccount(
    actor: AuthenticatedActor,
    input: UpsertRiderPayoutAccountDto
  ): Promise<RiderPayoutAccountView> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: false });

    const bankCode = input.bankCode?.trim();
    const maskedAccountNumber = maskAccountNumber(input.accountNumber);

    // The bank's own account name is the source of truth: it is what the reviewing admin sees
    // and what the transfer recipient is created under, never free text from the caller.
    let accountName = input.accountName.trim();
    if (bankCode !== undefined) {
      try {
        accountName = (
          await this.paystack.resolveAccount({ accountNumber: input.accountNumber, bankCode })
        ).accountName;
      } catch {
        throw new BadRequestException({
          code: ErrorCodes.VALIDATION_FAILED,
          message:
            'We could not verify that bank account. Check the account number and bank, then try again.'
        });
      }
    }

    const recipient =
      bankCode === undefined
        ? undefined
        : await this.paystack.createTransferRecipient({
            name: accountName,
            accountNumber: input.accountNumber,
            bankCode,
            currency: RIDER_PAYOUT_CURRENCY
          });

    const account = await this.repository.upsertPayoutAccount(profile.id, {
      accountName,
      bankName: input.bankName.trim(),
      ...(bankCode === undefined ? {} : { bankCode }),
      maskedAccountNumber,
      paystackRecipientCode: recipient?.recipientCode ?? null
    });

    // Audit the change; full account number never logged, only the mask.
    await this.audit.record({
      actorUserId: actor.userId,
      actorType: actorTypeForRole(actor.role),
      action: 'rider.payout_account.upsert',
      entityType: 'rider_payout_account',
      entityId: account.id,
      metadata: { riderId: profile.id, maskedAccountNumber, bankName: account.bankName }
    });

    return toPayoutView(account);
  }

  async getPayoutHistory(
    actor: AuthenticatedActor,
    query: { cursor?: string; limit?: number }
  ): Promise<CursorPage<RiderPayoutTransfer>> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: false });
    const limit = query.limit ?? 20;
    const rows = await this.repository.listPayoutTransfers(profile.id, {
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      limit
    });
    return createCursorPage(rows, limit, (transfer) =>
      encodeCursor({ createdAt: transfer.createdAt, id: transfer.id })
    );
  }

  async listAssignments(
    actor: AuthenticatedActor,
    query: RiderAssignmentListQueryDto
  ): Promise<CursorPage<RiderAssignmentSummary>> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const limit = query.limit ?? 20;
    const rows = await this.repository.listAssignments(profile.id, {
      ...(query.cursor === undefined
        ? {}
        : { cursor: decodeTwoPartCursor(query.cursor, 'assignment', 'assignedAt') }),
      ...(query.date === undefined ? {} : { date: query.date }),
      ...(query.status === undefined ? {} : { status: query.status }),
      limit
    });

    return createCursorPage(rows, limit, (assignment) =>
      encodeCursor({
        assignedAt: assignment.assignedAt,
        id: assignment.id
      })
    );
  }

  async getAssignment(
    actor: AuthenticatedActor,
    assignmentId: string
  ): Promise<RiderAssignmentDetail> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const assignment = await this.repository.findAssignmentById(profile.id, assignmentId);
    if (assignment === undefined) {
      throw notFound('Assignment was not found.');
    }

    return {
      ...assignment,
      orders: await this.repository.findAssignmentOrders(assignment.batchId)
    };
  }

  async acceptAssignment(
    actor: AuthenticatedActor,
    assignmentId: string
  ): Promise<RiderAssignmentDetail> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const assignment = await this.repository.acceptAssignment(profile.id, assignmentId);
    if (assignment === undefined) {
      throw notFound('Assignment was not found.');
    }
    if (assignment.status !== 'accepted') {
      throw badRequest('Assignment cannot be accepted from its current status.');
    }

    return {
      ...assignment,
      orders: await this.repository.findAssignmentOrders(assignment.batchId)
    };
  }

  /**
   * Rider turns down an assignment. The assignment is cancelled, the batch reopens
   * (closed) for admin re-assignment, and the decline is audited with the reason so
   * ops can follow up from the admin panel.
   */
  async declineAssignment(
    actor: AuthenticatedActor,
    assignmentId: string,
    reason?: string
  ): Promise<RiderAssignmentDetail> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const existing = await this.repository.findAssignmentById(profile.id, assignmentId);
    if (existing === undefined) {
      throw notFound('Assignment was not found.');
    }
    if (existing.status !== 'assigned' && existing.status !== 'accepted') {
      throw badRequest('Assignment cannot be declined from its current status.');
    }

    const assignment = await this.repository.declineAssignment(profile.id, assignmentId);
    if (assignment === undefined) {
      throw notFound('Assignment was not found.');
    }

    await this.audit.record({
      actorUserId: actor.userId,
      actorType: actorTypeForRole(actor.role),
      action: 'assignment.declined',
      entityType: 'delivery_assignment',
      entityId: assignmentId,
      before: { status: existing.status },
      after: { status: assignment.status },
      metadata: { batchId: existing.batchId, ...(reason === undefined ? {} : { reason }) }
    });

    return {
      ...assignment,
      orders: await this.repository.findAssignmentOrders(assignment.batchId)
    };
  }

  async markAssignmentPickedUp(
    actor: AuthenticatedActor,
    assignmentId: string
  ): Promise<RiderAssignmentDetail> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const assignment = await this.repository.markAssignmentPickedUp(profile.id, assignmentId);
    if (assignment === undefined) {
      throw notFound('Assignment was not found.');
    }
    if (assignment.status !== 'picked_up') {
      throw badRequest('Assignment cannot be marked picked up from its current status.');
    }

    return {
      ...assignment,
      orders: await this.repository.findAssignmentOrders(assignment.batchId)
    };
  }

  async getOrder(actor: AuthenticatedActor, orderId: string): Promise<RiderOrderDetail> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const order = await this.repository.findAssignedOrderById(profile.id, orderId);
    if (order === undefined) {
      throw notFound('Order was not found.');
    }
    return order;
  }

  async markOrderOutForDelivery(
    actor: AuthenticatedActor,
    orderId: string,
    input?: RiderOutForDeliveryDto
  ): Promise<RiderOrderDetail> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const foodWasReady = input?.foodWasReady ?? true;
    await this.transitionOrderForProfile(
      profile.id,
      orderId,
      'out_for_delivery',
      actor.userId,
      foodWasReady
    );
    // The customer reads this code to the rider on hand-off to confirm delivery.
    await this.repository.assignDeliveryCode(profile.id, orderId);
    return this.requireAssignedOrder(profile.id, orderId);
  }

  async markOrderDelivered(actor: AuthenticatedActor, orderId: string): Promise<RiderOrderDetail> {
    return this.transitionOrder(actor, orderId, 'delivered');
  }

  // Rider confirms delivery by entering the customer's 4-digit code. No order id is
  // supplied: the code alone resolves to the rider's one matching out-for-delivery
  // order. Guarded by a per-rider brute-force lock (see register_delivery_code_failure).
  async confirmDeliveryByCode(actor: AuthenticatedActor, code: string): Promise<RiderOrderDetail> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });

    const lockedUntil = await this.repository.getDeliveryCodeLock(profile.id);
    if (lockedUntil !== null) {
      throw tooManyRequests(`Too many incorrect codes. Try again after ${lockedUntil}.`);
    }

    const lookup = await this.repository.findActiveOrderIdByDeliveryCode(profile.id, code);

    if (lookup.matchCount > 1) {
      // Should be impossible given code uniqueness among active orders; surface rather
      // than guess which order to mark delivered.
      throw conflict('This code matches more than one active order. Contact support.');
    }

    if (lookup.orderId === null) {
      const attempt = await this.repository.registerDeliveryCodeFailure(profile.id);
      if (attempt.lockedUntil !== null) {
        throw tooManyRequests(`Too many incorrect codes. Try again after ${attempt.lockedUntil}.`);
      }
      throw notFound('No active delivery matches that code.');
    }

    await this.transitionOrderForProfile(profile.id, lookup.orderId, 'delivered', actor.userId);
    await this.repository.resetDeliveryCodeAttempts(profile.id);
    return this.requireAssignedOrder(profile.id, lookup.orderId);
  }

  async createIssue(
    actor: AuthenticatedActor,
    orderId: string,
    input: CreateRiderIssueDto
  ): Promise<RiderIssueRecord> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const issue = await this.repository.createOrderIssue(profile.id, orderId, actor.userId, input);
    if (issue === undefined) {
      throw notFound('Order was not found.');
    }
    return issue;
  }

  async getEarnings(
    actor: AuthenticatedActor,
    query: RiderEarningsQueryDto
  ): Promise<RiderEarningsSummary> {
    this.assertDateRange(query.dateFrom, query.dateTo);
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    return this.repository.getEarningsSummary(profile.id, query.dateFrom, query.dateTo);
  }

  async listSettlements(
    actor: AuthenticatedActor,
    query: RiderSettlementListQueryDto
  ): Promise<CursorPage<RiderSettlementSummary>> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const limit = query.limit ?? 20;
    const rows = await this.repository.listRiderSettlements(profile.id, {
      ...(query.cursor === undefined
        ? {}
        : { cursor: decodeTwoPartCursor(query.cursor, 'settlement', 'settlementDate') }),
      ...(query.status === undefined ? {} : { status: query.status }),
      limit
    });

    return createCursorPage(rows, limit, (settlement) =>
      encodeCursor({
        id: settlement.id,
        settlementDate: settlement.settlementDate
      })
    );
  }

  async getSettlement(
    actor: AuthenticatedActor,
    settlementId: string
  ): Promise<RiderSettlementDetail> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    const settlement = await this.repository.findRiderSettlementById(profile.id, settlementId);
    if (settlement === undefined) {
      throw notFound('Settlement was not found.');
    }
    return settlement;
  }

  private async transitionOrder(
    actor: AuthenticatedActor,
    orderId: string,
    toStatus: OrderStatus
  ): Promise<RiderOrderDetail> {
    const profile = await this.resolveRiderProfile(actor, { requireActiveVerified: true });
    await this.transitionOrderForProfile(profile.id, orderId, toStatus, actor.userId);
    return this.requireAssignedOrder(profile.id, orderId);
  }

  private async transitionOrderForProfile(
    profileId: string,
    orderId: string,
    toStatus: OrderStatus,
    actorUserId: string,
    foodWasReady?: boolean
  ): Promise<void> {
    const before = await this.repository.findAssignedOrderById(profileId, orderId);
    if (before === undefined) {
      throw notFound('Order was not found.');
    }

    try {
      // foodWasReady is only ever set by the out_for_delivery pickup path; every other
      // caller omits it so the repository forwards the transition without that arg.
      if (foodWasReady === undefined) {
        await this.repository.transitionAssignedOrderStatus(
          profileId,
          orderId,
          toStatus,
          actorUserId
        );
      } else {
        await this.repository.transitionAssignedOrderStatus(
          profileId,
          orderId,
          toStatus,
          actorUserId,
          foodWasReady
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Order status transition failed.';
      throw badRequest(message);
    }
  }

  private async requireAssignedOrder(
    profileId: string,
    orderId: string
  ): Promise<RiderOrderDetail> {
    const order = await this.repository.findAssignedOrderById(profileId, orderId);
    if (order === undefined) {
      throw notFound('Order was not found.');
    }
    return order;
  }

  private async resolveRiderProfile(
    actor: AuthenticatedActor,
    options: { requireActiveVerified: boolean }
  ): Promise<RiderProfile> {
    if (actor.role !== 'rider') {
      throw forbidden('Rider access is required.');
    }

    const profile = await this.repository.findRiderProfileForActor(actor.userId, actor.riderId);
    if (profile === undefined) {
      throw notFound('Rider profile was not found.');
    }

    if (options.requireActiveVerified && (!profile.active || profile.status !== 'verified')) {
      throw forbidden('Verified active rider access is required.');
    }

    if (
      options.requireActiveVerified &&
      !(await this.repository.assertRiderAccess(profile.id, actor.userId))
    ) {
      throw forbidden('Verified active rider access is required.');
    }

    return profile;
  }

  private assertDateRange(dateFrom: string | undefined, dateTo: string | undefined): void {
    for (const [field, value] of [
      ['dateFrom', dateFrom],
      ['dateTo', dateTo]
    ] as const) {
      if (value !== undefined) {
        const timestamp = Date.parse(`${value}T00:00:00.000Z`);
        if (
          !Number.isFinite(timestamp) ||
          new Date(timestamp).toISOString().slice(0, 10) !== value
        ) {
          throw badRequest(`${field} must be a valid YYYY-MM-DD date.`);
        }
      }
    }
    if (dateFrom !== undefined && dateTo !== undefined && dateFrom > dateTo) {
      throw badRequest('dateFrom must be before or equal to dateTo.');
    }
  }
}
