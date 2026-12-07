import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { createClient } from '@supabase/supabase-js';
import { createHash } from 'node:crypto';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { EnvService } from '../../config/env.service.js';
import type { ActorRole } from '../../domain/authorization.js';
import {
  addRoleClaim,
  claimsMatch,
  deriveRoleClaims,
  type RoleClaims,
  type RoleScope
} from '../../domain/role-claims.js';
import { WalletsRepository } from '../wallets/wallets.repository.js';
import { AuthRoleGrantsRepository } from './auth-role-grants.repository.js';
import type {
  AuthPortal,
  AuthTokensResponseDto,
  RiderSignUpDto,
  CustomerRegistrationDto
} from './dto/auth.dto.js';
import { VendorInvitationsRepository } from './vendor-invitations.repository.js';

type WalletProvisioner = { ensureWallet: (userId: string) => Promise<string> };

const walletProvisioningLogger = new Logger('WalletProvisioning');

/**
 * Queue wallet + DVA provisioning for a brand-new customer. Vendors and riders hold no
 * wallet — they are paid by Paystack transfer through payout.service.ts. Failure is
 * swallowed and logged: a customer who cannot be given a wallet at signup still gets one
 * lazily on their first GET /wallet, and a wallet problem must never block a signup.
 */
export async function provisionWalletForRole(
  wallets: WalletProvisioner,
  role: string,
  userId: string
): Promise<void> {
  if (role !== 'customer') return;
  try {
    await wallets.ensureWallet(userId);
  } catch (error) {
    walletProvisioningLogger.warn(
      `Failed to provision wallet for ${userId}: ${
        error instanceof Error ? error.message : 'unknown error'
      }`
    );
  }
}

type MealDirectUserMetadata = {
  meal_direct_role?: unknown;
  role?: unknown;
};

type SupabaseSession = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
};

type SupabaseUser = {
  id: string;
  email?: string;
  app_metadata?: Record<string, unknown>;
  user_metadata?: Record<string, unknown>;
};

type SupabaseAuthErrorLike = {
  message?: string | undefined;
  status?: number | undefined;
  code?: string | undefined;
  name?: string | undefined;
};

/**
 * Turn a Supabase signup error into a client-facing exception. When Supabase Auth itself
 * fails (5xx, or the request never got an answer: status 0) older supabase-js builds
 * replace the reason with `JSON.stringify(response)`, i.e. the literal "{}", which the
 * customer app then showed verbatim. The usual cause on signup is the confirmation email
 * failing to send (SMTP settings or provider limits), so the account is not created and
 * the user can simply retry once that is fixed. The real reason only goes to the logs.
 */
export function signUpFailureException(
  error: SupabaseAuthErrorLike
): BadRequestException | ServiceUnavailableException {
  const status = typeof error.status === 'number' ? error.status : undefined;
  const message = (error.message ?? '').trim();
  const unreadable = message === '' || message === '{}' || message === '[object Object]';

  if (status === 0 || (status !== undefined && status >= 500) || unreadable) {
    return new ServiceUnavailableException({
      code: ErrorCodes.AUTH_FAILED,
      message:
        "We couldn't create your account right now because our verification email could not be sent. Please try again in a few minutes."
    });
  }

  return new BadRequestException({ code: ErrorCodes.AUTH_FAILED, message });
}

@Injectable()
export class SupabaseAuthService {
  private readonly logger = new Logger(SupabaseAuthService.name);

  constructor(
    @Inject(EnvService) private readonly env: EnvService,
    @Optional()
    @Inject(VendorInvitationsRepository)
    private readonly invitations?: VendorInvitationsRepository,
    @Optional()
    @Inject(AuthRoleGrantsRepository)
    private readonly roleGrants?: AuthRoleGrantsRepository,
    @Optional()
    @Inject(WalletsRepository)
    private readonly wallets?: WalletsRepository
  ) {}

  private getAdminClient() {
    const serviceRoleKey = this.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (serviceRoleKey === undefined) {
      return undefined;
    }
    return createClient(this.env.get('SUPABASE_URL'), serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    });
  }

  /**
   * Merge keys into a user's app_metadata using the service_role key. app_metadata
   * is the authoritative, non-user-editable store for role and tenancy ids
   * (meal_direct_role, vendor_id, rider_id). Requires SUPABASE_SERVICE_ROLE_KEY.
   * The change only appears in the user's JWT after the session is refreshed.
   */
  async setUserAppMetadata(userId: string, metadata: Record<string, unknown>): Promise<void> {
    const admin = this.getAdminClient();
    if (admin === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message:
          'Server is not configured to update user roles (SUPABASE_SERVICE_ROLE_KEY missing).'
      });
    }

    const existing = await admin.auth.admin.getUserById(userId);
    if (existing.error) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: existing.error.message
      });
    }

    const merged = { ...(existing.data.user?.app_metadata ?? {}), ...metadata };
    const { error } = await admin.auth.admin.updateUserById(userId, { app_metadata: merged });
    if (error) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: error.message
      });
    }
  }

  /**
   * Send a Supabase invite email to a brand-new admin or fleet manager. The link lands
   * on that portal's /auth/callback, where the invitee sets a password. Returns the new
   * auth user id so the caller can grant the membership straight away. Requires the
   * service_role key.
   */
  async inviteAdminByEmail(
    email: string,
    portal: 'admin' | 'fleet' = 'admin'
  ): Promise<{ userId: string }> {
    const admin = this.getAdminClient();
    if (admin === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Server is not configured to invite users (SUPABASE_SERVICE_ROLE_KEY missing).'
      });
    }

    const { data, error } = await admin.auth.admin.inviteUserByEmail(email, {
      redirectTo: this.authRedirectUrl(portal)
    });
    if (error || !data.user) {
      this.logger.error(
        `${portal === 'fleet' ? 'Fleet manager' : 'Admin'} invite failed for ${email}: status=${String(error?.status)} message=${error?.message ?? 'no user returned'}`
      );
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: /already been registered|already exists/i.test(error?.message ?? '')
          ? 'An account with this email already exists but has no profile yet. Ask them to sign in once, then try again.'
          : "We couldn't send the invite email. Please try again in a few minutes."
      });
    }

    return { userId: data.user.id };
  }

  /**
   * Permanently delete a Supabase Auth user via the service_role admin API. Callers must
   * first remove the public.profiles row (profiles.id references auth.users on delete
   * restrict), otherwise the delete is rejected. Idempotent: a missing user is treated as
   * already deleted.
   */
  async deleteAuthUser(userId: string): Promise<void> {
    const admin = this.getAdminClient();
    if (admin === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Server is not configured to delete users (SUPABASE_SERVICE_ROLE_KEY missing).'
      });
    }

    const { error } = await admin.auth.admin.deleteUser(userId);
    if (error && !/not found|does not exist/i.test(error.message)) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: error.message
      });
    }
  }

  /**
   * Ban a Supabase Auth user indefinitely so they can no longer sign in. Used when a user
   * has append-only history and cannot be hard-deleted; combined with a PII scrub this makes
   * the account effectively removed. Requires the service_role key.
   */
  async banAuthUser(userId: string): Promise<void> {
    const admin = this.getAdminClient();
    if (admin === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Server is not configured to ban users (SUPABASE_SERVICE_ROLE_KEY missing).'
      });
    }

    // 876000h ~= 100 years: an effectively permanent ban.
    const { error } = await admin.auth.admin.updateUserById(userId, { ban_duration: '876000h' });
    if (error) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: error.message
      });
    }
  }

  /**
   * Public base URL of the web app that the given role signs in to. Confirmation
   * and password-reset emails must redirect back to the matching front-end.
   */
  private appBaseUrlForRole(role: string): string {
    switch (role) {
      case 'vendor':
        return this.env.get('APP_URL_VENDOR');
      case 'rider':
        return this.env.get('APP_URL_RIDER');
      case 'admin':
      case 'super_admin':
      case 'campus_admin':
        return this.env.get('APP_URL_ADMIN');
      case 'fleet':
        return this.env.get('APP_URL_FLEET');
      default:
        return this.env.get('APP_URL_CUSTOMER');
    }
  }

  /** Supabase auth redirect target (the front-end route that handles the email link). */
  private authRedirectUrl(role: string): string {
    return `${this.appBaseUrlForRole(role)}/auth/callback`;
  }

  private getClient(accessToken?: string) {
    const supabaseUrl = this.env.get('SUPABASE_URL');
    const supabaseAnonKey = this.env.get('SUPABASE_ANON_KEY');
    return createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      },
      ...(accessToken
        ? {
            global: {
              headers: {
                Authorization: `Bearer ${accessToken}`
              }
            }
          }
        : {})
    });
  }

  private logSignUpFailure(email: string, role: string, error: SupabaseAuthErrorLike) {
    this.logger.error(
      `Supabase signUp failed for ${email} (role: ${role}): status=${String(error.status)} ` +
        `code=${error.code ?? 'none'} name=${error.name ?? 'unknown'}`
    );
  }

  async signUp(
    email: string,
    password: string,
    role: string,
    fullName?: string,
    redirectTo?: string,
    metadata: Record<string, unknown> = {}
  ): Promise<AuthTokensResponseDto> {
    const { data, error } = await this.getClient().auth.signUp({
      email,
      password,
      options: {
        // Honor a caller-supplied redirect (e.g. the front-end's own callback),
        // falling back to the role's default app. Supabase only follows
        // allow-listed URLs, so an unknown value safely degrades to site_url.
        emailRedirectTo: redirectTo ?? this.authRedirectUrl(role),
        data: {
          meal_direct_role: role,
          ...metadata,
          ...(fullName ? { full_name: fullName } : {})
        }
      }
    });

    if (error) {
      this.logSignUpFailure(email, role, error);
      if (
        error.code === 'user_already_exists' ||
        /already registered|already exists/i.test(error.message ?? '')
      ) {
        throw new ConflictException({
          code: ErrorCodes.CONFLICT,
          message: 'An account with this email already exists.'
        });
      }
      throw signUpFailureException(error);
    }

    const user = data.user;
    if (!user) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Failed to create user.'
      });
    }

    // Supabase hides whether an email is registered: for an existing confirmed account it
    // returns an obfuscated user with no identities and sends NO email. Treating that as a
    // fresh signup left people waiting for a verification email that never comes.
    if (Array.isArray(user.identities) && user.identities.length === 0) {
      return this.signUpOnExistingAccount(email, password, role);
    }

    // Promote the role into app_metadata (authoritative, non-user-editable).
    // Best-effort: if the service_role key is not configured the role still lives
    // in user_metadata, which the JWT verifier honors transitionally.
    if (this.env.get('SUPABASE_SERVICE_ROLE_KEY') !== undefined) {
      try {
        await this.setUserAppMetadata(user.id, { meal_direct_role: role });
      } catch (error) {
        this.logger.error(
          `Failed to set app_metadata.meal_direct_role for ${user.id}`,
          error instanceof Error ? error.stack : String(error)
        );
      }
    }

    if (this.wallets !== undefined) {
      await provisionWalletForRole(this.wallets, role, user.id);
    }

    const appMetadata = (user.app_metadata ?? {}) as MealDirectUserMetadata;
    const userMetadata = (user.user_metadata ?? {}) as MealDirectUserMetadata;
    const rawRole =
      appMetadata.meal_direct_role ?? appMetadata.role ?? userMetadata.meal_direct_role;
    const resolvedRole = typeof rawRole === 'string' ? rawRole : role;

    const response: AuthTokensResponseDto = {
      user: {
        id: user.id,
        email: user.email ?? '',
        role: resolvedRole
      }
    };

    if (data.session) {
      response.accessToken = data.session.access_token;
      response.refreshToken = data.session.refresh_token;
      response.expiresIn = data.session.expires_in;
    } else {
      response.message = 'Registration successful. Please check your email for verification.';
    }

    return response;
  }

  /**
   * Signup with an email that already has an account. A correct password signs the person in
   * and, for the self-service roles, lets them add the role (a rider then completes
   * POST /rider/onboard). A wrong password gets the same generic "already exists" error as
   * before, so this is not an account-enumeration oracle. `vendor` and the admin roles are
   * never granted this way.
   */
  private async signUpOnExistingAccount(
    email: string,
    password: string,
    role: string
  ): Promise<AuthTokensResponseDto> {
    const alreadyExists = new ConflictException({
      code: ErrorCodes.CONFLICT,
      message: 'An account with this email already exists.'
    });
    if (role !== 'rider' && role !== 'customer') {
      throw alreadyExists;
    }

    let authenticated: { session: SupabaseSession; user: SupabaseUser };
    try {
      authenticated = await this.authenticate(email, password, role);
    } catch {
      throw alreadyExists;
    }

    const { session, user } = authenticated;
    const riderId =
      role === 'rider' ? await this.roleGrants?.findRiderIdForUser(user.id) : undefined;

    return {
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      expiresIn: session.expires_in,
      user: { id: user.id, email: user.email ?? email, role },
      onboardingRequired: role === 'rider' && riderId === undefined,
      message:
        role === 'rider' && riderId === undefined
          ? 'You already have an account. Finish rider onboarding to start delivering.'
          : 'You already have an account, so we signed you in.'
    };
  }

  async signUpRider(dto: RiderSignUpDto): Promise<AuthTokensResponseDto> {
    const firstName = dto.firstName.trim();
    const lastName = dto.lastName.trim();
    return this.signUp(
      dto.email.trim().toLowerCase(),
      dto.password,
      'rider',
      `${firstName} ${lastName}`,
      dto.redirectTo,
      {
        first_name: firstName,
        last_name: lastName,
        display_name: `${firstName} ${lastName}`,
        phone: dto.phone.trim(),
        gender: dto.gender
      }
    );
  }

  async registerCustomer(dto: CustomerRegistrationDto): Promise<AuthTokensResponseDto> {
    const firstName = dto.firstName.trim();
    const lastName = dto.lastName.trim();
    return this.signUp(
      dto.email.trim().toLowerCase(),
      dto.password,
      'customer',
      `${firstName} ${lastName}`,
      undefined,
      {
        first_name: firstName,
        last_name: lastName,
        display_name: `${firstName} ${lastName}`,
        phone: dto.phone.trim(),
        gender: dto.gender,
        declaration_confirmed: dto.declarationConfirmed
      }
    );
  }

  async acceptVendorInvite(input: {
    email: string;
    password: string;
    fullName?: string;
    redirectTo?: string;
    token: string;
  }): Promise<AuthTokensResponseDto> {
    if (this.invitations === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Vendor invitations are not configured.'
      });
    }

    const email = input.email.trim().toLowerCase();
    const tokenHash = hashInviteToken(input.token);
    const invite = await this.invitations.findOpenByToken({ email, tokenHash });
    if (invite === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Vendor invitation is invalid or expired.'
      });
    }

    const { data, error } = await this.getClient().auth.signUp({
      email,
      password: input.password,
      options: {
        emailRedirectTo: input.redirectTo ?? this.authRedirectUrl('vendor'),
        data: {
          meal_direct_role: 'vendor',
          ...(input.fullName ? { full_name: input.fullName } : {})
        }
      }
    });

    if (error) {
      this.logSignUpFailure(email, 'vendor', error);
      throw signUpFailureException(error);
    }

    const user = data.user;
    if (!user) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Failed to create user.'
      });
    }

    const accepted = await this.invitations.accept({
      email,
      tokenHash,
      userId: user.id
    });
    if (accepted === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Vendor invitation is invalid or expired.'
      });
    }

    await this.addRoleToAccount(user.id, 'vendor', { vendorId: accepted.vendorId });

    const response: AuthTokensResponseDto = {
      user: {
        id: user.id,
        email: user.email ?? email,
        role: 'vendor'
      }
    };

    if (data.session) {
      response.accessToken = data.session.access_token;
      response.refreshToken = data.session.refresh_token;
      response.expiresIn = data.session.expires_in;
    } else {
      response.message = 'Registration successful. Please check your email for verification.';
    }

    return response;
  }

  async confirmVendorEmail(tokenHash: string): Promise<AuthTokensResponseDto> {
    const { data, error } = await this.getClient().auth.verifyOtp({
      token_hash: tokenHash,
      type: 'signup'
    });
    if (error?.code === 'otp_expired') {
      throw new GoneException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'This confirmation link can no longer be used.'
      });
    }
    if (error?.status === 403) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        message: 'This account cannot be confirmed. Please contact support.'
      });
    }
    if (error || !data.session || !data.user) {
      throw new ServiceUnavailableException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'We could not confirm your email right now. Please try again.'
      });
    }
    const role = this.resolveUserRole(data.user);
    if (role !== 'vendor') {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        message: 'This account is not permitted to sign in to the vendor portal.'
      });
    }
    return {
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresIn: data.session.expires_in,
      user: { id: data.user.id, email: data.user.email ?? '', role }
    };
  }

  async signIn(
    email: string,
    password: string,
    allowedRoles: string[]
  ): Promise<AuthTokensResponseDto> {
    const authenticated = await this.authenticate(email, password, allowedRoles.join(','));
    let session: SupabaseSession = authenticated.session;
    let user: SupabaseUser = authenticated.user;

    // Roles are DERIVED from the grant tables on every sign-in, never assigned one at a time,
    // so signing in to one portal can no longer erase the role another portal relies on.
    const claims = await this.deriveClaims(user);
    const portalRole = allowedRoles.find((role) =>
      (claims.meal_direct_roles as string[]).includes(role)
    ) as ActorRole | undefined;
    const claimsStale = !claimsMatch(user.app_metadata ?? {}, claims);
    if (portalRole === undefined) {
      if (claimsStale) {
        // Heal stale elevated claims (e.g. a revoked admin) even though this login is refused,
        // so the next session refresh on another app cannot mint a token with a role the
        // account no longer holds. Best-effort: the refusal below is what matters.
        await this.setUserAppMetadata(user.id, claims).catch((error: unknown) => {
          this.logger.error(
            `Failed to heal role claims for ${user.id}`,
            error instanceof Error ? error.stack : String(error)
          );
        });
      }
      // Credentials were valid; the account simply is not permitted on this portal.
      // Distinct from the pre-auth "Invalid login credentials" above.
      throw new ForbiddenException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Your account is not permitted to sign in to this portal.'
      });
    }

    if (!claimsMatch(user.app_metadata ?? {}, claims)) {
      await this.setUserAppMetadata(user.id, claims);
      const refreshed = await this.refreshSessionAfterMetadataSync(session.refresh_token);
      session = refreshed.session;
      user = refreshed.user;
    }

    return {
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      expiresIn: session.expires_in,
      user: {
        id: user.id,
        email: user.email ?? '',
        role: portalRole
      }
    };
  }

  /**
   * Sign in to the fleet partner dashboard. Fleet access comes from an active
   * fleet_partner_members row rather than a JWT role, so the account keeps whatever
   * role it already has (usually customer or rider) and nothing in app_metadata changes.
   */
  async signInFleetManager(email: string, password: string): Promise<AuthTokensResponseDto> {
    const { session, user } = await this.authenticate(email, password, 'fleet');

    const hasFleet =
      this.roleGrants !== undefined && (await this.roleGrants.hasFleetMembership(user.id));
    if (!hasFleet) {
      throw new ForbiddenException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Your account is not permitted to sign in to this portal.'
      });
    }

    return {
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      expiresIn: session.expires_in,
      user: {
        id: user.id,
        email: user.email ?? '',
        role: this.resolveUserRole(user)
      }
    };
  }

  private async authenticate(
    email: string,
    password: string,
    portals: string
  ): Promise<{ session: SupabaseSession; user: SupabaseUser }> {
    // Normalize the email the way signup stores it so copy-paste whitespace/case is never
    // the cause of a failed sign-in.
    const normalizedEmail = email.trim().toLowerCase();
    const { data, error } = await this.getClient().auth.signInWithPassword({
      email: normalizedEmail,
      password
    });

    if (error) {
      // Log the underlying Supabase reason server-side (distinguishes "no such user" vs
      // "bad password" vs "email not confirmed") without leaking it to the client.
      this.logger.warn(
        `Sign-in failed for ${normalizedEmail} (portals: ${portals}): ${error.message}`
      );
      if (
        /email not confirmed|email_not_confirmed/i.test(error.message ?? '') ||
        error.code === 'email_not_confirmed'
      ) {
        throw new ForbiddenException({
          code: ErrorCodes.FORBIDDEN,
          message: 'Please verify your email address before signing in.'
        });
      }
      throw new UnauthorizedException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Invalid email or password.'
      });
    }

    if (!data.session) {
      throw new UnauthorizedException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'No active session was returned.'
      });
    }

    return { session: data.session, user: data.user };
  }

  private resolveUserRole(user: {
    app_metadata?: Record<string, unknown>;
    user_metadata?: Record<string, unknown>;
  }): ActorRole {
    const appMetadata = (user.app_metadata ?? {}) as MealDirectUserMetadata;
    const userMetadata = (user.user_metadata ?? {}) as MealDirectUserMetadata;
    const rawRole =
      appMetadata.meal_direct_role ?? appMetadata.role ?? userMetadata.meal_direct_role;
    return typeof rawRole === 'string' ? (rawRole as ActorRole) : 'customer';
  }

  /**
   * The full, authoritative role set for an account, derived from the grant tables
   * (admin_memberships, vendor_users, riders). Without a grants repository (unit tests,
   * partial wiring) it can only preserve what the token already says.
   */
  private async deriveClaims(user: SupabaseUser): Promise<RoleClaims> {
    const appMetadata = user.app_metadata ?? {};
    if (this.roleGrants === undefined) {
      return addRoleClaim(appMetadata, 'customer');
    }
    const [admin, vendor, riderId] = await Promise.all([
      this.roleGrants.findAdminGrantForUser(user.id),
      this.roleGrants.findVendorGrantForUser(user.id),
      this.roleGrants.findRiderIdForUser(user.id)
    ]);
    // Only needed to tell a revoked admin from a legacy token-only admin.
    const adminMembershipOnRecord =
      admin === undefined ? await this.roleGrants.hasAnyAdminMembership(user.id) : true;
    const userMetadata = (user.user_metadata ?? {}) as MealDirectUserMetadata;
    return deriveRoleClaims({
      signupRole: userMetadata.meal_direct_role,
      existingAppMetadata: appMetadata,
      adminMembershipOnRecord,
      ...(admin === undefined
        ? {}
        : {
            admin: {
              role: admin.role === 'super_admin' ? 'super_admin' : 'campus_admin',
              campusId: admin.campusId
            }
          }),
      ...(vendor === undefined ? {} : { vendorId: vendor.vendorId }),
      ...(riderId === undefined ? {} : { riderId })
    });
  }

  /**
   * Recompute an account's whole role set from the grant tables and store it in app_metadata.
   * Call after any grant mutation (rider/vendor onboarding, admin grants and revocations).
   * It only becomes visible in a JWT after the client refreshes its session.
   */
  async syncRoleClaims(userId: string): Promise<RoleClaims> {
    const user = await this.loadAdminUser(userId);
    const claims = await this.deriveClaims(user);
    if (!claimsMatch(user.app_metadata ?? {}, claims)) {
      await this.setUserAppMetadata(userId, claims);
    }
    return claims;
  }

  /**
   * Add one role to an account without disturbing the others. For grant sites that have just
   * written the grant row themselves and so do not need a full recomputation.
   */
  async addRoleToAccount(
    userId: string,
    role: ActorRole,
    scope: RoleScope = {}
  ): Promise<RoleClaims> {
    const user = await this.loadAdminUser(userId);
    const claims = addRoleClaim(user.app_metadata ?? {}, role, scope);
    await this.setUserAppMetadata(userId, claims);
    return claims;
  }

  private async loadAdminUser(userId: string): Promise<SupabaseUser> {
    const admin = this.getAdminClient();
    if (admin === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message:
          'Server is not configured to update user roles (SUPABASE_SERVICE_ROLE_KEY missing).'
      });
    }
    const { data, error } = await admin.auth.admin.getUserById(userId);
    if (error || !data.user) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: error?.message ?? 'User was not found.'
      });
    }
    return data.user;
  }

  private async refreshSessionAfterMetadataSync(
    refreshToken: string
  ): Promise<{ session: SupabaseSession; user: SupabaseUser }> {
    const { data, error } = await this.getClient().auth.refreshSession({
      refresh_token: refreshToken
    });

    if (error) {
      throw new UnauthorizedException({
        code: ErrorCodes.AUTH_FAILED,
        message: error.message
      });
    }

    if (!data.session) {
      throw new UnauthorizedException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'No active session was returned.'
      });
    }

    return {
      session: data.session,
      user: data.user ?? data.session.user
    };
  }

  async refresh(refreshToken: string): Promise<AuthTokensResponseDto> {
    const { data, error } = await this.getClient().auth.refreshSession({
      refresh_token: refreshToken
    });

    if (error) {
      throw new UnauthorizedException({
        code: ErrorCodes.AUTH_FAILED,
        message: error.message
      });
    }

    if (!data.session) {
      throw new UnauthorizedException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'No active session was returned.'
      });
    }

    const user = data.user ?? data.session.user;
    const appMetadata = (user.app_metadata ?? {}) as MealDirectUserMetadata;
    const userMetadata = (user.user_metadata ?? {}) as MealDirectUserMetadata;
    const rawRole =
      appMetadata.meal_direct_role ?? appMetadata.role ?? userMetadata.meal_direct_role;
    const role = typeof rawRole === 'string' ? rawRole : 'customer';

    return {
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      expiresIn: data.session.expires_in,
      user: {
        id: user.id,
        email: user.email ?? '',
        role
      }
    };
  }

  async requestPasswordReset(
    email: string,
    portal: AuthPortal = 'customer',
    redirectTo?: string
  ): Promise<void> {
    // Swallow provider errors so the response never reveals whether an account exists.
    try {
      const { error } = await this.getClient().auth.resetPasswordForEmail(email.trim(), {
        redirectTo: redirectTo ?? this.authRedirectUrl(portal)
      });
      if (error) {
        this.logger.warn(
          `Password reset email failed (portal: ${portal}): status=${String(error.status)} message=${error.message}`
        );
      }
    } catch {
      // intentionally ignored to prevent user enumeration
    }
  }

  async resendConfirmation(email: string, portal: AuthPortal = 'customer'): Promise<void> {
    try {
      const { error } = await this.getClient().auth.resend({
        type: 'signup',
        email: email.trim(),
        options: {
          emailRedirectTo: this.authRedirectUrl(portal)
        }
      });
      if (error) {
        this.logger.warn(
          `Confirmation email resend failed (portal: ${portal}): status=${String(error.status)} message=${error.message}`
        );
      }
    } catch {
      // intentionally ignored to prevent user enumeration
    }
  }

  /**
   * Complete a password reset. The front-end hands back the short-lived recovery
   * access token Supabase returned to its `/auth/callback` page. We validate that
   * token by resolving the user it belongs to (an expired/forged token yields no
   * user), then set the new password via the service-role admin API. Only the
   * holder of a valid recovery token — i.e. the person who received the reset
   * email — can reach this, so it needs no separate credential check.
   */
  async updatePassword(accessToken: string, newPassword: string): Promise<void> {
    const { data, error } = await this.getClient(accessToken).auth.getUser(accessToken);
    if (error || !data.user) {
      throw new UnauthorizedException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Your password reset link is invalid or has expired. Please request a new one.'
      });
    }

    const admin = this.getAdminClient();
    if (admin === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: 'Server is not configured to update passwords (SUPABASE_SERVICE_ROLE_KEY missing).'
      });
    }

    const { error: updateError } = await admin.auth.admin.updateUserById(data.user.id, {
      password: newPassword
    });
    if (updateError) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: updateError.message
      });
    }

    // Self-heal a missing/stale role so the reset doesn't strand the user on the
    // "not permitted to sign in to this portal" barrier at their next login.
    // Best-effort: the password is already changed; a backfill failure must not
    // fail the reset.
    try {
      const claims = await this.deriveClaims(data.user);
      if (!claimsMatch(data.user.app_metadata ?? {}, claims)) {
        await this.setUserAppMetadata(data.user.id, claims);
      }
    } catch (error) {
      this.logger.error(
        `Failed to backfill app_metadata.meal_direct_role after password reset for ${data.user.id}`,
        error instanceof Error ? error.stack : String(error)
      );
    }
  }

  async signOut(accessToken: string): Promise<void> {
    const { error } = await this.getClient(accessToken).auth.signOut();
    if (error) {
      throw new BadRequestException({
        code: ErrorCodes.AUTH_FAILED,
        message: error.message
      });
    }
  }
}

function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
