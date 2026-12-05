import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException
} from '@nestjs/common';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import type { AuthenticatedActor } from '../auth/actor-context.js';
import { SupabaseAuthService } from '../auth/supabase-auth.service.js';
import { PaystackClient } from '../payments/paystack.client.js';
import type { PaystackClientContract } from '../payments/payments.types.js';
import { MediaService } from '../storage/media.service.js';
import { StorageService } from '../storage/storage.service.js';
import type { SignedUploadTarget } from '../storage/storage.service.js';
import { MaxLogoBytes, MaxMenuImageBytes, StorageBuckets } from '../storage/storage.constants.js';
import { VendorsRepository } from './vendors.repository.js';
import type {
  AvailabilityUpdateInput,
  CreateMenuCategoryInput,
  CreateUnitTypeInput,
  CreateVendorSoupOptionInput,
  MenuCategoryRecord,
  MenuItemAvailabilityEntry,
  MenuItemRecord,
  MenuItemScheduleUpdateInput,
  MenuMetadata,
  StoreAvailabilityState,
  StoreAvailabilityUpdateInput,
  UnitTypeRecord,
  UpdateUnitTypeInput,
  UpdateVendorSoupOptionInput,
  UpsertMenuItemInput,
  VendorAvailabilityEntry,
  VendorOnboardInput,
  VendorPayoutAccount,
  VendorPayoutAccountInput,
  VendorProfile,
  VendorProfileUpdateInput,
  VendorSoupOptionRecord,
  VendorsRepositoryContract
} from './vendors.types.js';

const UNIT_TYPE_CODE_PATTERN = /^[a-z0-9_]+$/;

// Self-service vendors can request onboarding, but only an admin approval can
// make them active. Admin-created invite links are the trusted production path.
const VENDOR_AUTO_APPROVE = false;

export type VendorOnboardResult = {
  vendor: VendorProfile;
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

function postgresConstraint(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null
    ? (error as { constraint?: string }).constraint
    : undefined;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function randomSlugSuffix(): string {
  return Math.random()
    .toString(36)
    .slice(2, 6)
    .replace(/[^a-z0-9]/g, '0');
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

function defaultStoreAvailability(): StoreAvailabilityState {
  return {
    acceptingOrders: false,
    state: 'closed',
    pauseUntil: null,
    cutoffTime: null,
    maxOrdersPerDay: null,
    unavailableDates: []
  };
}

function notFound(message: string): NotFoundException {
  return new NotFoundException({
    code: ErrorCodes.NOT_FOUND,
    message
  });
}

function normalizeNullableString(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;

  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.trim();
}

function maskAccountNumber(accountNumber: string): string {
  const digits = accountNumber.replace(/\D/g, '');
  if (digits.length < 6) {
    throw badRequest('Account number must contain at least 6 digits.');
  }

  return `${'*'.repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
}

function scheduleKey(entry: {
  deliverySlotId: string;
  dayOfWeek: number;
  validFrom?: string | null;
  validUntil?: string | null;
}): string {
  return [
    entry.deliverySlotId,
    entry.dayOfWeek,
    entry.validFrom ?? '',
    entry.validUntil ?? ''
  ].join('|');
}

function assertScheduleEntries(
  entries: {
    deliverySlotId: string;
    dayOfWeek: number;
    validFrom?: string | null;
    validUntil?: string | null;
  }[]
): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (
      entry.validFrom !== undefined &&
      entry.validFrom !== null &&
      entry.validUntil !== undefined &&
      entry.validUntil !== null &&
      entry.validFrom > entry.validUntil
    ) {
      throw badRequest('Availability validFrom cannot be after validUntil.');
    }

    const key = scheduleKey(entry);
    if (seen.has(key)) {
      throw badRequest('Availability entries must not contain duplicates.');
    }
    seen.add(key);
  }
}

function normalizeMenuItemInput(input: UpsertMenuItemInput): UpsertMenuItemInput {
  return {
    ...(Object.hasOwn(input, 'categoryId') ? { categoryId: input.categoryId ?? null } : {}),
    ...(input.unitTypeId === undefined ? {} : { unitTypeId: input.unitTypeId }),
    ...(input.name === undefined ? {} : { name: input.name.trim() }),
    ...(Object.hasOwn(input, 'description')
      ? { description: normalizeNullableString(input.description) ?? null }
      : {}),
    ...(Object.hasOwn(input, 'imageUrl')
      ? { imageUrl: normalizeNullableString(input.imageUrl) ?? null }
      : {}),
    ...(input.priceKobo === undefined ? {} : { priceKobo: input.priceKobo }),
    ...(input.requiresSoup === undefined ? {} : { requiresSoup: input.requiresSoup }),
    ...(input.displayOrder === undefined ? {} : { displayOrder: input.displayOrder })
  };
}

@Injectable()
export class VendorsService {
  constructor(
    @Inject(VendorsRepository) private readonly repository: VendorsRepositoryContract,
    @Inject(SupabaseAuthService) private readonly auth: SupabaseAuthService,
    @Inject(PaystackClient) private readonly paystack: PaystackClientContract,
    @Inject(MediaService) private readonly media: MediaService,
    @Inject(StorageService) private readonly storage: StorageService
  ) {}

  // Private buckets: stored logo/image values are opaque keys, so every profile or
  // menu item leaving the service is signed into a short-lived read URL first.
  private async signProfile(profile: VendorProfile): Promise<VendorProfile> {
    return {
      ...profile,
      logoUrl: (await this.storage.signKey(StorageBuckets.vendorLogos, profile.logoUrl)) ?? null
    };
  }

  private async signItem(item: MenuItemRecord): Promise<MenuItemRecord> {
    return {
      ...item,
      imageUrl: (await this.storage.signKey(StorageBuckets.menuItemImages, item.imageUrl)) ?? null
    };
  }

  private async signItems(items: MenuItemRecord[]): Promise<MenuItemRecord[]> {
    const signed = await this.storage.signKeys(
      StorageBuckets.menuItemImages,
      items.map((item) => item.imageUrl)
    );
    return items.map((item, index) => ({
      ...item,
      imageUrl: (signed[index] as string | null) ?? null
    }));
  }

  /**
   * Self-service vendor onboarding: provisions the vendor record + owner link and
   * writes meal_direct_role + vendor_id into the caller's app_metadata. The new
   * vendor_id only reaches the JWT after the client refreshes its session, hence
   * tokenRefreshRequired.
   */
  async onboardVendor(
    actor: AuthenticatedActor,
    input: VendorOnboardInput
  ): Promise<VendorOnboardResult> {
    if (actor.role !== 'vendor') {
      throw forbidden('Vendor access is required.');
    }

    const alreadyLinked = await this.repository.findVendorIdForUser(actor.userId);
    if (alreadyLinked !== undefined) {
      throw conflict('This account is already linked to a vendor.');
    }

    const legalName = input.legalName.trim();
    const displayName = input.displayName.trim();
    const phone = normalizeOptionalString(input.phone);
    const baseSlug = slugify(displayName);
    if (baseSlug.length === 0) {
      throw badRequest('Display name must contain at least one letter or digit.');
    }

    let vendor: VendorProfile | undefined;
    for (let attempt = 0; attempt < 4 && vendor === undefined; attempt += 1) {
      const slug = attempt === 0 ? baseSlug : `${baseSlug}-${randomSlugSuffix()}`;
      try {
        vendor = await this.repository.onboardVendor({
          campusId: input.campusId,
          legalName,
          displayName,
          ...(phone === undefined ? {} : { phone }),
          slug,
          userId: actor.userId,
          userEmail: actor.email ?? null,
          autoApprove: VENDOR_AUTO_APPROVE
        });
      } catch (error) {
        const code = postgresErrorCode(error);
        if (code === '23503') {
          // Foreign key violation. Only the campus_id FK is user-correctable;
          // any other FK (e.g. the profiles link) is an internal fault we must
          // not mislabel as a bad campus.
          const constraint = postgresConstraint(error);
          if (constraint === undefined || constraint.includes('campus')) {
            throw badRequest('Campus was not found.');
          }
          throw error;
        }
        if (code === '23505' && attempt < 3) {
          // unique (campus_id, slug) collision — retry with a suffixed slug
          continue;
        }
        throw error;
      }
    }

    if (vendor === undefined) {
      throw conflict('Could not generate a unique vendor handle; try a different display name.');
    }

    await this.auth.setUserAppMetadata(actor.userId, {
      meal_direct_role: 'vendor',
      vendor_id: vendor.id
    });

    return { vendor, tokenRefreshRequired: true };
  }

  async getProfile(actor: AuthenticatedActor, vendorId: string): Promise<VendorProfile> {
    await this.assertActorCanUseVendor(actor, vendorId);

    const profile = await this.repository.findVendorProfile(vendorId);
    if (profile === undefined) {
      throw notFound('Vendor was not found.');
    }

    return this.signProfile(profile);
  }

  async updateProfile(
    actor: AuthenticatedActor,
    vendorId: string,
    input: VendorProfileUpdateInput
  ): Promise<VendorProfile> {
    await this.assertActorCanUseVendor(actor, vendorId);

    const update: VendorProfileUpdateInput = {};
    const displayName = normalizeOptionalString(input.displayName);
    const description = normalizeNullableString(input.description);
    const phone = normalizeNullableString(input.phone);
    const email = normalizeNullableString(input.email);
    const logoUrl = normalizeNullableString(input.logoUrl);
    const kitchenLocation = normalizeNullableString(input.kitchenLocation);

    if (displayName !== undefined) update.displayName = displayName;
    if (description !== undefined) update.description = description;
    if (phone !== undefined) update.phone = phone;
    if (email !== undefined) update.email = email;
    if (logoUrl !== undefined) update.logoUrl = logoUrl;
    if (kitchenLocation !== undefined) update.kitchenLocation = kitchenLocation;
    if (input.serviceFeeKobo !== undefined) {
      update.serviceFeeKobo = await this.resolveServiceFeeKobo(vendorId, input.serviceFeeKobo);
    }
    if (input.defaultDeliveryMode !== undefined) {
      update.defaultDeliveryMode = input.defaultDeliveryMode;
    }
    if (input.pickupEnabled !== undefined) update.pickupEnabled = input.pickupEnabled;
    const pickupInstructions = normalizeNullableString(input.pickupInstructions);
    if (pickupInstructions !== undefined) update.pickupInstructions = pickupInstructions;
    if (input.pickupOpensAt !== undefined || input.pickupClosesAt !== undefined) {
      const opens = input.pickupOpensAt ?? null;
      const closes = input.pickupClosesAt ?? null;
      if ((opens === null) !== (closes === null)) {
        throw new BadRequestException({
          code: ErrorCodes.VALIDATION_FAILED,
          message: 'Send both pickupOpensAt and pickupClosesAt, or null for both.'
        });
      }
      if (opens !== null && closes !== null && opens >= closes) {
        throw new BadRequestException({
          code: ErrorCodes.VALIDATION_FAILED,
          message: 'Pickup closing time must be after the opening time.'
        });
      }
      update.pickupOpensAt = opens;
      update.pickupClosesAt = closes;
    }

    const profile = await this.repository.updateVendorProfile(vendorId, update);
    if (profile === undefined) {
      throw notFound('Vendor was not found.');
    }

    return this.signProfile(profile);
  }

  // Validate a vendor's requested takeaway/packaging fee against the campus-set ceiling.
  // null clears the override back to the global default.
  private async resolveServiceFeeKobo(
    vendorId: string,
    requested: number | null
  ): Promise<number | null> {
    if (requested === null) {
      return null;
    }
    const ceiling = await this.repository.findCampusMaxServiceFeeKobo(vendorId);
    if (ceiling === undefined) {
      throw notFound('Vendor was not found.');
    }
    if (requested > ceiling) {
      throw badRequest(
        `serviceFeeKobo may not exceed the campus maximum of ${String(ceiling)} kobo.`
      );
    }
    return requested;
  }

  async getPayoutAccount(
    actor: AuthenticatedActor,
    vendorId: string
  ): Promise<VendorPayoutAccount | null> {
    await this.assertActorCanUseVendor(actor, vendorId);
    return (await this.repository.findActivePayoutAccount(vendorId)) ?? null;
  }

  async upsertPayoutAccount(
    actor: AuthenticatedActor,
    vendorId: string,
    input: VendorPayoutAccountInput
  ): Promise<VendorPayoutAccount> {
    await this.assertActorCanUseVendor(actor, vendorId);

    const accountName = input.accountName.trim();
    const bankName = input.bankName.trim();
    const bankCode = normalizeOptionalString(input.bankCode);
    // A recipient code is a bank account the reviewing admin never sees (only the mask is
    // stored), so a vendor-supplied code would let money go somewhere other than the account
    // that was approved. Only an admin may supply one; vendors always get a server-provisioned
    // recipient built from the account number they typed.
    const suppliedRecipientCode =
      actor.role === 'campus_admin' || actor.role === 'super_admin'
        ? normalizeOptionalString(input.paystackRecipientCode)
        : undefined;

    // Provision the Paystack transfer recipient here, while the full account number
    // is still in hand — it is masked before storage and never persisted, so payouts
    // can only reference the recipient code, not re-derive the account number later.
    let recipientCode = suppliedRecipientCode;
    let verifiedAccountName = accountName;
    if (recipientCode === undefined) {
      if (bankCode === undefined || bankCode.length === 0) {
        throw badRequest('bankCode is required to provision payouts for this account.');
      }
      // The bank's own account name is the source of truth: it is what the reviewing admin
      // sees and what the transfer recipient is created under, never free text from the caller.
      verifiedAccountName = await this.verifiedAccountName(input.accountNumber, bankCode);
      const recipient = await this.paystack.createTransferRecipient({
        name: verifiedAccountName,
        accountNumber: input.accountNumber,
        bankCode,
        currency: 'NGN'
      });
      recipientCode = recipient.recipientCode;
    }

    return this.repository.upsertPayoutAccount(vendorId, {
      accountName: verifiedAccountName,
      bankName,
      maskedAccountNumber: maskAccountNumber(input.accountNumber),
      paystackRecipientCode: recipientCode,
      ...(bankCode === undefined ? {} : { bankCode })
    });
  }

  private async verifiedAccountName(accountNumber: string, bankCode: string): Promise<string> {
    try {
      return (await this.paystack.resolveAccount({ accountNumber, bankCode })).accountName;
    } catch {
      throw badRequest(
        'We could not verify that bank account. Check the account number and bank, then try again.'
      );
    }
  }

  async getMenuMetadata(actor: AuthenticatedActor, vendorId: string): Promise<MenuMetadata> {
    await this.assertActorCanUseVendor(actor, vendorId);
    const [categories, unitTypes] = await Promise.all([
      this.repository.listMenuCategories(vendorId),
      this.repository.listUnitTypes()
    ]);

    return { categories, unitTypes };
  }

  async createMenuCategory(
    actor: AuthenticatedActor,
    vendorId: string,
    input: CreateMenuCategoryInput
  ): Promise<MenuCategoryRecord> {
    await this.assertActorCanUseVendor(actor, vendorId);

    const name = input.name.trim();
    const slug = slugify(name);
    if (slug.length === 0) {
      throw badRequest('Category name must contain at least one letter or digit.');
    }

    try {
      return await this.repository.upsertMenuCategory(vendorId, {
        name,
        slug,
        active: true,
        ...(input.displayOrder === undefined ? {} : { displayOrder: input.displayOrder })
      });
    } catch (error) {
      if (postgresErrorCode(error) === '23505') {
        throw badRequest('Category already exists.');
      }
      throw error;
    }
  }

  // Vendor soup options: a shared per-vendor list of labelled soups reused by any menu
  // item flagged requires_soup. Vendor-scoped like menu categories.
  async listSoupOptions(
    actor: AuthenticatedActor,
    vendorId: string
  ): Promise<VendorSoupOptionRecord[]> {
    await this.assertActorCanUseVendor(actor, vendorId);
    return this.repository.listVendorSoupOptions(vendorId, false);
  }

  async createSoupOption(
    actor: AuthenticatedActor,
    vendorId: string,
    input: CreateVendorSoupOptionInput
  ): Promise<VendorSoupOptionRecord> {
    await this.assertActorCanUseVendor(actor, vendorId);

    const name = input.name.trim();
    if (name.length === 0) {
      throw badRequest('Soup name must contain at least one character.');
    }

    try {
      return await this.repository.createVendorSoupOption(vendorId, {
        name,
        ...(input.displayOrder === undefined ? {} : { displayOrder: input.displayOrder })
      });
    } catch (error) {
      if (postgresErrorCode(error) === '23505') {
        throw badRequest('A soup with this name already exists.');
      }
      throw error;
    }
  }

  async updateSoupOption(
    actor: AuthenticatedActor,
    vendorId: string,
    soupOptionId: string,
    input: UpdateVendorSoupOptionInput
  ): Promise<VendorSoupOptionRecord> {
    await this.assertActorCanUseVendor(actor, vendorId);

    const update: UpdateVendorSoupOptionInput = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (name.length === 0) {
        throw badRequest('Soup name must contain at least one character.');
      }
      update.name = name;
    }
    if (input.active !== undefined) update.active = input.active;
    if (input.displayOrder !== undefined) update.displayOrder = input.displayOrder;

    try {
      const soup = await this.repository.updateVendorSoupOption(vendorId, soupOptionId, update);
      if (soup === undefined) {
        throw notFound('Soup option was not found.');
      }
      return soup;
    } catch (error) {
      if (postgresErrorCode(error) === '23505') {
        throw badRequest('A soup with this name already exists.');
      }
      throw error;
    }
  }

  // Unit types are a global, admin-managed catalogue shared across all vendors;
  // the admin role guard on the controller is the only authorization gate.
  async adminListUnitTypes(): Promise<UnitTypeRecord[]> {
    return this.repository.listAllUnitTypes();
  }

  async adminCreateUnitType(input: CreateUnitTypeInput): Promise<UnitTypeRecord> {
    const code = input.code.trim().toLowerCase();
    if (!UNIT_TYPE_CODE_PATTERN.test(code)) {
      throw badRequest('Unit type code must match ^[a-z0-9_]+$.');
    }

    try {
      return await this.repository.createUnitType({
        code,
        displayName: input.displayName.trim(),
        countsTowardSpoonLimit: input.countsTowardSpoonLimit ?? false,
        triggersTakeawayFee: input.triggersTakeawayFee ?? false,
        maxQuantity: input.maxQuantity ?? null
      });
    } catch (error) {
      if (postgresErrorCode(error) === '23505') {
        throw badRequest('Unit type code already exists.');
      }
      throw error;
    }
  }

  async adminUpdateUnitType(id: string, input: UpdateUnitTypeInput): Promise<UnitTypeRecord> {
    const update: UpdateUnitTypeInput = {};
    if (input.displayName !== undefined) update.displayName = input.displayName.trim();
    if (input.countsTowardSpoonLimit !== undefined) {
      update.countsTowardSpoonLimit = input.countsTowardSpoonLimit;
    }
    if (input.triggersTakeawayFee !== undefined) {
      update.triggersTakeawayFee = input.triggersTakeawayFee;
    }
    if (Object.hasOwn(input, 'maxQuantity')) {
      update.maxQuantity = input.maxQuantity ?? null;
    }
    if (input.active !== undefined) update.active = input.active;

    const unitType = await this.repository.updateUnitType(id, update);
    if (unitType === undefined) {
      throw notFound('Unit type was not found.');
    }
    return unitType;
  }

  async listMenuItems(actor: AuthenticatedActor, vendorId: string): Promise<MenuItemRecord[]> {
    await this.assertActorCanUseVendor(actor, vendorId);
    return this.signItems(await this.repository.listMenuItems(vendorId));
  }

  async getMenuItem(
    actor: AuthenticatedActor,
    vendorId: string,
    menuItemId: string
  ): Promise<MenuItemRecord> {
    await this.assertActorCanUseVendor(actor, vendorId);

    const item = await this.repository.findMenuItemById(vendorId, menuItemId);
    if (item === undefined) {
      throw notFound('Menu item was not found.');
    }

    return this.signItem(item);
  }

  async createMenuItem(
    actor: AuthenticatedActor,
    vendorId: string,
    input: UpsertMenuItemInput
  ): Promise<MenuItemRecord> {
    await this.assertActorCanUseVendor(actor, vendorId);
    await this.assertCategoryBelongsToVendor(vendorId, input.categoryId);

    const item = await this.repository.upsertMenuItem(
      vendorId,
      undefined,
      normalizeMenuItemInput(input)
    );
    if (item === undefined) {
      throw badRequest('Menu item could not be created.');
    }

    return this.signItem(item);
  }

  async updateMenuItem(
    actor: AuthenticatedActor,
    vendorId: string,
    menuItemId: string,
    input: UpsertMenuItemInput
  ): Promise<MenuItemRecord> {
    await this.assertActorCanUseVendor(actor, vendorId);
    await this.assertMenuItemBelongsToVendor(vendorId, menuItemId);
    await this.assertCategoryBelongsToVendor(vendorId, input.categoryId);

    const item = await this.repository.upsertMenuItem(
      vendorId,
      menuItemId,
      normalizeMenuItemInput(input)
    );
    if (item === undefined) {
      throw notFound('Menu item was not found.');
    }

    return this.signItem(item);
  }

  async activateMenuItem(
    actor: AuthenticatedActor,
    vendorId: string,
    menuItemId: string
  ): Promise<MenuItemRecord> {
    return this.setMenuItemActive(actor, vendorId, menuItemId, true);
  }

  async deactivateMenuItem(
    actor: AuthenticatedActor,
    vendorId: string,
    menuItemId: string
  ): Promise<MenuItemRecord> {
    return this.setMenuItemActive(actor, vendorId, menuItemId, false);
  }

  async issueMenuItemImageUpload(
    actor: AuthenticatedActor,
    vendorId: string,
    menuItemId: string,
    input: { contentType: string; sizeBytes: number }
  ): Promise<SignedUploadTarget> {
    await this.assertActorCanUseVendor(actor, vendorId);
    await this.assertMenuItemBelongsToVendor(vendorId, menuItemId);
    return this.media.issueUpload({
      bucket: StorageBuckets.menuItemImages,
      ownerPrefix: `${vendorId}/${menuItemId}`,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      maxBytes: MaxMenuImageBytes
    });
  }

  async confirmMenuItemImage(
    actor: AuthenticatedActor,
    vendorId: string,
    menuItemId: string,
    key: string
  ): Promise<MenuItemRecord> {
    await this.assertActorCanUseVendor(actor, vendorId);
    await this.assertMenuItemBelongsToVendor(vendorId, menuItemId);
    await this.media.confirmUpload({
      bucket: StorageBuckets.menuItemImages,
      key,
      ownerPrefix: `${vendorId}/${menuItemId}`,
      maxBytes: MaxMenuImageBytes
    });

    const existing = await this.repository.findMenuItemById(vendorId, menuItemId);
    const previousKey = existing?.imageUrl ?? null;

    const item = await this.repository.upsertMenuItem(vendorId, menuItemId, { imageUrl: key });
    if (item === undefined) {
      throw notFound('Menu item was not found.');
    }
    if (previousKey !== null && previousKey !== key) {
      await this.media.removeIfKey(StorageBuckets.menuItemImages, previousKey);
    }
    return this.signItem(item);
  }

  async issueLogoUpload(
    actor: AuthenticatedActor,
    vendorId: string,
    input: { contentType: string; sizeBytes: number }
  ): Promise<SignedUploadTarget> {
    await this.assertActorCanUseVendor(actor, vendorId);
    return this.media.issueUpload({
      bucket: StorageBuckets.vendorLogos,
      ownerPrefix: vendorId,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      maxBytes: MaxLogoBytes
    });
  }

  async confirmLogo(
    actor: AuthenticatedActor,
    vendorId: string,
    key: string
  ): Promise<VendorProfile> {
    await this.assertActorCanUseVendor(actor, vendorId);
    await this.media.confirmUpload({
      bucket: StorageBuckets.vendorLogos,
      key,
      ownerPrefix: vendorId,
      maxBytes: MaxLogoBytes
    });

    const existing = await this.repository.findVendorProfile(vendorId);
    const previousKey = existing?.logoUrl ?? null;

    const profile = await this.repository.updateVendorProfile(vendorId, { logoUrl: key });
    if (profile === undefined) {
      throw notFound('Vendor was not found.');
    }
    if (previousKey !== null && previousKey !== key) {
      await this.media.removeIfKey(StorageBuckets.vendorLogos, previousKey);
    }
    return this.signProfile(profile);
  }

  async listVendorAvailability(
    actor: AuthenticatedActor,
    vendorId: string
  ): Promise<VendorAvailabilityEntry[]> {
    await this.assertActorCanUseVendor(actor, vendorId);
    return this.repository.listVendorAvailability(vendorId);
  }

  async replaceVendorAvailability(
    actor: AuthenticatedActor,
    vendorId: string,
    input: AvailabilityUpdateInput
  ): Promise<VendorAvailabilityEntry[]> {
    await this.assertActorCanUseVendor(actor, vendorId);
    assertScheduleEntries(input.entries);

    const result = await this.repository.replaceVendorAvailability(
      vendorId,
      input.entries.map((entry) => ({
        deliverySlotId: entry.deliverySlotId,
        dayOfWeek: entry.dayOfWeek,
        available: entry.available,
        validFrom: entry.validFrom ?? null,
        validUntil: entry.validUntil ?? null
      }))
    );

    // Vendor slot availability gates inventory generation; refresh the horizon so
    // items become stockable today instead of after the nightly cron.
    await this.repository.regenerateInventoryHorizon(vendorId);

    return result;
  }

  async getStoreAvailability(
    actor: AuthenticatedActor,
    vendorId: string
  ): Promise<StoreAvailabilityState> {
    await this.assertActorCanUseVendor(actor, vendorId);
    return (await this.repository.getStoreAvailability(vendorId)) ?? defaultStoreAvailability();
  }

  async updateStoreAvailability(
    actor: AuthenticatedActor,
    vendorId: string,
    input: StoreAvailabilityUpdateInput
  ): Promise<StoreAvailabilityState> {
    await this.assertActorCanUseVendor(actor, vendorId);

    const current =
      (await this.repository.getStoreAvailability(vendorId)) ?? defaultStoreAvailability();

    const next: StoreAvailabilityState = {
      acceptingOrders: input.acceptingOrders ?? current.acceptingOrders,
      state: input.state ?? current.state,
      pauseUntil: input.pauseUntil !== undefined ? input.pauseUntil : current.pauseUntil,
      // cutoffTime is admin-controlled; vendor input can never change it.
      cutoffTime: current.cutoffTime,
      maxOrdersPerDay:
        input.maxOrdersPerDay !== undefined ? input.maxOrdersPerDay : current.maxOrdersPerDay,
      unavailableDates: input.unavailableDates ?? current.unavailableDates
    };

    return this.repository.upsertStoreAvailability(vendorId, next);
  }

  async listMenuItemSchedules(
    actor: AuthenticatedActor,
    vendorId: string,
    menuItemId: string
  ): Promise<MenuItemAvailabilityEntry[]> {
    await this.assertActorCanUseVendor(actor, vendorId);
    await this.assertMenuItemBelongsToVendor(vendorId, menuItemId);
    return this.repository.listMenuItemAvailability(menuItemId);
  }

  async replaceMenuItemSchedules(
    actor: AuthenticatedActor,
    vendorId: string,
    menuItemId: string,
    input: MenuItemScheduleUpdateInput
  ): Promise<MenuItemAvailabilityEntry[]> {
    await this.assertActorCanUseVendor(actor, vendorId);
    await this.assertMenuItemBelongsToVendor(vendorId, menuItemId);
    assertScheduleEntries(input.entries);

    const result = await this.repository.replaceMenuItemAvailability(
      menuItemId,
      input.entries.map((entry) => ({
        deliverySlotId: entry.deliverySlotId,
        dayOfWeek: entry.dayOfWeek,
        available: entry.available,
        validFrom: entry.validFrom ?? null,
        validUntil: entry.validUntil ?? null
      }))
    );

    // Menu-item slot availability gates inventory generation; refresh the horizon
    // so the item becomes stockable today instead of after the nightly cron.
    await this.repository.regenerateInventoryHorizon(vendorId);

    return result;
  }

  private async setMenuItemActive(
    actor: AuthenticatedActor,
    vendorId: string,
    menuItemId: string,
    active: boolean
  ): Promise<MenuItemRecord> {
    await this.assertActorCanUseVendor(actor, vendorId);
    await this.assertMenuItemBelongsToVendor(vendorId, menuItemId);

    const item = await this.repository.setMenuItemActive(vendorId, menuItemId, active);
    if (item === undefined) {
      throw notFound('Menu item was not found.');
    }

    return this.signItem(item);
  }

  // ---- Admin menu management -------------------------------------------------
  // Platform admins (campus_admin/super_admin, enforced by the controller role
  // guard) manage any vendor's menu by explicit vendorId, bypassing the vendor
  // membership check the vendor-facing methods above require.

  private async assertVendorExists(vendorId: string): Promise<void> {
    const profile = await this.repository.findVendorProfile(vendorId);
    if (profile === undefined) {
      throw notFound('Vendor was not found.');
    }
  }

  async adminGetMenuMetadata(vendorId: string): Promise<MenuMetadata> {
    await this.assertVendorExists(vendorId);
    const [categories, unitTypes] = await Promise.all([
      this.repository.listMenuCategories(vendorId),
      this.repository.listUnitTypes()
    ]);

    return { categories, unitTypes };
  }

  async adminCreateMenuCategory(
    vendorId: string,
    input: CreateMenuCategoryInput
  ): Promise<MenuCategoryRecord> {
    await this.assertVendorExists(vendorId);

    const name = input.name.trim();
    const slug = slugify(name);
    if (slug.length === 0) {
      throw badRequest('Category name must contain at least one letter or digit.');
    }

    try {
      return await this.repository.upsertMenuCategory(vendorId, {
        name,
        slug,
        active: true,
        ...(input.displayOrder === undefined ? {} : { displayOrder: input.displayOrder })
      });
    } catch (error) {
      if (postgresErrorCode(error) === '23505') {
        throw badRequest('Category already exists.');
      }
      throw error;
    }
  }

  async adminListMenuItems(vendorId: string): Promise<MenuItemRecord[]> {
    await this.assertVendorExists(vendorId);
    return this.signItems(await this.repository.listMenuItems(vendorId));
  }

  async adminGetMenuItem(vendorId: string, menuItemId: string): Promise<MenuItemRecord> {
    const item = await this.repository.findMenuItemById(vendorId, menuItemId);
    if (item === undefined) {
      throw notFound('Menu item was not found.');
    }

    return this.signItem(item);
  }

  async adminCreateMenuItem(vendorId: string, input: UpsertMenuItemInput): Promise<MenuItemRecord> {
    await this.assertVendorExists(vendorId);
    await this.assertCategoryBelongsToVendor(vendorId, input.categoryId);

    const item = await this.repository.upsertMenuItem(
      vendorId,
      undefined,
      normalizeMenuItemInput(input)
    );
    if (item === undefined) {
      throw badRequest('Menu item could not be created.');
    }

    return this.signItem(item);
  }

  async adminUpdateMenuItem(
    vendorId: string,
    menuItemId: string,
    input: UpsertMenuItemInput
  ): Promise<MenuItemRecord> {
    await this.assertMenuItemBelongsToVendor(vendorId, menuItemId);
    await this.assertCategoryBelongsToVendor(vendorId, input.categoryId);

    const item = await this.repository.upsertMenuItem(
      vendorId,
      menuItemId,
      normalizeMenuItemInput(input)
    );
    if (item === undefined) {
      throw notFound('Menu item was not found.');
    }

    return this.signItem(item);
  }

  async adminSetMenuItemActive(
    vendorId: string,
    menuItemId: string,
    active: boolean
  ): Promise<MenuItemRecord> {
    await this.assertMenuItemBelongsToVendor(vendorId, menuItemId);

    const item = await this.repository.setMenuItemActive(vendorId, menuItemId, active);
    if (item === undefined) {
      throw notFound('Menu item was not found.');
    }

    return this.signItem(item);
  }

  private async assertActorCanUseVendor(
    actor: AuthenticatedActor,
    vendorId: string
  ): Promise<void> {
    if (actor.role !== 'vendor' || actor.vendorId !== vendorId) {
      throw forbidden('Vendor access is required.');
    }

    if (!(await this.repository.assertVendorAccess(vendorId, actor.userId))) {
      throw forbidden('Vendor access is required.');
    }
  }

  private async assertMenuItemBelongsToVendor(vendorId: string, menuItemId: string): Promise<void> {
    const ownerVendorId = await this.repository.findMenuItemOwner(menuItemId);
    if (ownerVendorId !== vendorId) {
      throw notFound('Menu item was not found.');
    }
  }

  private async assertCategoryBelongsToVendor(
    vendorId: string,
    categoryId: string | null | undefined
  ): Promise<void> {
    if (categoryId === undefined || categoryId === null) {
      return;
    }

    const ownerVendorId = await this.repository.findMenuCategoryOwner(categoryId);
    if (ownerVendorId !== vendorId) {
      throw badRequest('Menu category must belong to the current vendor.');
    }
  }
}
