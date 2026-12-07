import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';

import type { EnvService } from '../../src/config/env.service.js';
import type { AuthRoleGrantsRepository } from '../../src/modules/auth/auth-role-grants.repository.js';
import {
  SupabaseAuthService,
  signUpFailureException
} from '../../src/modules/auth/supabase-auth.service.js';

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn()
}));

const campusId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const vendorId = '33333333-3333-4333-8333-333333333333';

let signInWithPasswordMock: ReturnType<typeof vi.fn>;
let refreshSessionMock: ReturnType<typeof vi.fn>;
let resetPasswordForEmailMock: ReturnType<typeof vi.fn>;
let resendMock: ReturnType<typeof vi.fn>;
let signUpMock: ReturnType<typeof vi.fn>;
let verifyOtpMock: ReturnType<typeof vi.fn>;
let getUserMock: ReturnType<typeof vi.fn>;
let updateUserByIdMock: ReturnType<typeof vi.fn>;

function envMock(): EnvService {
  return {
    get: vi.fn((key: string) => {
      const values: Record<string, string | undefined> = {
        SUPABASE_ANON_KEY: 'anon-key',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_URL: 'https://project.supabase.co',
        APP_URL_CUSTOMER: 'https://user.example.com',
        APP_URL_VENDOR: 'https://vendor.example.com',
        APP_URL_RIDER: 'https://rider.example.com',
        APP_URL_ADMIN: 'https://admin.example.com'
      };
      return values[key];
    })
  } as unknown as EnvService;
}

function grantsMock(): AuthRoleGrantsRepository {
  return {
    findAdminGrantForUser: vi.fn().mockResolvedValue(undefined),
    findVendorGrantForUser: vi.fn().mockResolvedValue(undefined),
    findRiderIdForUser: vi.fn().mockResolvedValue(undefined),
    hasAnyAdminMembership: vi.fn().mockResolvedValue(false),
    hasFleetMembership: vi.fn().mockResolvedValue(false)
  } as unknown as AuthRoleGrantsRepository;
}

function authClient() {
  return {
    auth: {
      refreshSession: refreshSessionMock,
      signInWithPassword: signInWithPasswordMock,
      resetPasswordForEmail: resetPasswordForEmailMock,
      resend: resendMock,
      signUp: signUpMock,
      verifyOtp: verifyOtpMock,
      getUser: getUserMock,
      admin: {
        updateUserById: updateUserByIdMock
      }
    }
  };
}

function signInResponse() {
  return {
    data: {
      session: {
        access_token: 'old-token',
        expires_in: 3600,
        refresh_token: 'refresh-token'
      },
      user: {
        app_metadata: {},
        email: 'person@example.com',
        id: userId,
        user_metadata: {}
      }
    },
    error: null
  };
}

function refreshResponse(appMetadata: Record<string, unknown>, accessToken: string) {
  return {
    data: {
      session: {
        access_token: accessToken,
        expires_in: 3600,
        refresh_token: 'new-refresh-token'
      },
      user: {
        app_metadata: appMetadata,
        email: 'person@example.com',
        id: userId,
        user_metadata: {}
      }
    },
    error: null
  };
}

describe('SupabaseAuthService', () => {
  let grants: AuthRoleGrantsRepository;
  let service: SupabaseAuthService;

  beforeEach(() => {
    signInWithPasswordMock = vi.fn().mockResolvedValue(signInResponse());
    refreshSessionMock = vi.fn();
    resetPasswordForEmailMock = vi.fn().mockResolvedValue({ data: {}, error: null });
    resendMock = vi.fn().mockResolvedValue({ data: {}, error: null });
    signUpMock = vi.fn();
    verifyOtpMock = vi.fn();
    getUserMock = vi.fn().mockResolvedValue({
      data: { user: { id: userId, email: 'person@example.com' } },
      error: null
    });
    updateUserByIdMock = vi.fn().mockResolvedValue({ data: { user: { id: userId } }, error: null });
    vi.mocked(createClient).mockReturnValue(authClient() as never);
    grants = grantsMock();
    service = new SupabaseAuthService(envMock(), undefined, grants);
    vi.spyOn(service, 'setUserAppMetadata').mockResolvedValue(undefined);
  });

  it('confirms a vendor signup token and returns the vendor session', async () => {
    verifyOtpMock.mockResolvedValue(
      refreshResponse({ meal_direct_role: 'vendor', vendor_id: vendorId }, 'vendor-token')
    );
    const tokenHash = 'a'.repeat(56);

    await expect(service.confirmVendorEmail(tokenHash)).resolves.toMatchObject({
      accessToken: 'vendor-token',
      user: { id: userId, role: 'vendor' }
    });
    expect(verifyOtpMock).toHaveBeenCalledWith({ token_hash: tokenHash, type: 'signup' });
  });

  it('reports a used or expired confirmation token as gone', async () => {
    verifyOtpMock.mockResolvedValue({ data: {}, error: { code: 'otp_expired', status: 403 } });

    await expect(service.confirmVendorEmail('a'.repeat(56))).rejects.toMatchObject({ status: 410 });
  });

  it('does not return a vendor portal session for a customer token', async () => {
    verifyOtpMock.mockResolvedValue(
      refreshResponse({ meal_direct_role: 'customer' }, 'customer-token')
    );

    await expect(service.confirmVendorEmail('a'.repeat(56))).rejects.toMatchObject({ status: 403 });
  });

  it('signs a fleet manager in without touching their role', async () => {
    vi.mocked(grants.hasFleetMembership).mockResolvedValue(true);

    const result = await service.signInFleetManager(' Person@Example.com ', 'Password123!');

    expect(signInWithPasswordMock).toHaveBeenCalledWith({
      email: 'person@example.com',
      password: 'Password123!'
    });
    expect(grants.hasFleetMembership).toHaveBeenCalledWith(userId);
    expect(service.setUserAppMetadata).not.toHaveBeenCalled();
    expect(refreshSessionMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      accessToken: 'old-token',
      user: { id: userId, role: 'customer' }
    });
  });

  it('refuses fleet sign-in for accounts that manage no fleet', async () => {
    await expect(service.signInFleetManager('person@example.com', 'Password123!')).rejects.toThrow(
      'Your account is not permitted to sign in to this portal.'
    );
  });

  it('repairs DB-only campus admin grants during admin login', async () => {
    vi.mocked(grants.findAdminGrantForUser).mockResolvedValue({
      campusId,
      role: 'campus_admin'
    });
    refreshSessionMock.mockResolvedValue(
      refreshResponse({ campus_id: campusId, meal_direct_role: 'campus_admin' }, 'admin-token')
    );

    const result = await service.signIn('person@example.com', 'Password123!', [
      'campus_admin',
      'super_admin'
    ]);

    expect(grants.findAdminGrantForUser).toHaveBeenCalledWith(userId);
    expect(service.setUserAppMetadata).toHaveBeenCalledWith(userId, {
      meal_direct_roles: ['campus_admin', 'customer'],
      meal_direct_role: 'campus_admin',
      campus_id: campusId,
      vendor_id: null,
      rider_id: null
    });
    expect(refreshSessionMock).toHaveBeenCalledWith({ refresh_token: 'refresh-token' });
    expect(result).toMatchObject({
      accessToken: 'admin-token',
      refreshToken: 'new-refresh-token',
      user: { role: 'campus_admin' }
    });
  });

  it('repairs DB-only vendor grants during vendor login', async () => {
    vi.mocked(grants.findVendorGrantForUser).mockResolvedValue({ vendorId });
    refreshSessionMock.mockResolvedValue(
      refreshResponse({ meal_direct_role: 'vendor', vendor_id: vendorId }, 'vendor-token')
    );

    const result = await service.signIn('person@example.com', 'Password123!', ['vendor']);

    expect(grants.findVendorGrantForUser).toHaveBeenCalledWith(userId);
    expect(service.setUserAppMetadata).toHaveBeenCalledWith(userId, {
      meal_direct_roles: ['vendor', 'customer'],
      meal_direct_role: 'vendor',
      campus_id: null,
      vendor_id: vendorId,
      rider_id: null
    });
    expect(result).toMatchObject({
      accessToken: 'vendor-token',
      refreshToken: 'new-refresh-token',
      user: { role: 'vendor' }
    });
  });

  it('lets a rider whose base role was overwritten by an admin grant back into the rider portal', async () => {
    // The account signed up as a rider (user_metadata.meal_direct_role='rider'),
    // then was granted campus_admin, which overwrote app_metadata.meal_direct_role.
    vi.mocked(grants.findAdminGrantForUser).mockResolvedValue({ campusId, role: 'campus_admin' });
    signInWithPasswordMock.mockResolvedValue({
      data: {
        session: {
          access_token: 'old-token',
          expires_in: 3600,
          refresh_token: 'refresh-token'
        },
        user: {
          app_metadata: { campus_id: campusId, meal_direct_role: 'campus_admin' },
          email: 'person@example.com',
          id: userId,
          user_metadata: { meal_direct_role: 'rider' }
        }
      },
      error: null
    });
    refreshSessionMock.mockResolvedValue(
      refreshResponse({ meal_direct_role: 'rider' }, 'rider-token')
    );

    const result = await service.signIn('person@example.com', 'Password123!', ['rider']);

    // The role set is rebuilt from the grant tables + the signup tag, so the admin grant no
    // longer erases the rider identity: the account holds BOTH and can use either portal.
    expect(service.setUserAppMetadata).toHaveBeenCalledWith(userId, {
      meal_direct_roles: ['campus_admin', 'rider', 'customer'],
      meal_direct_role: 'campus_admin',
      campus_id: campusId,
      vendor_id: null,
      rider_id: null
    });
    expect(result).toMatchObject({
      accessToken: 'rider-token',
      user: { role: 'rider' }
    });
  });

  it('lets a legacy customer whose base role was overwritten by an admin grant back into the customer portal', async () => {
    // Seeded/legacy customer: no meal_direct_role in user_metadata, then granted
    // campus_admin, which wrote app_metadata.meal_direct_role='campus_admin'. The
    // erased default no longer resolves to 'customer' and there is no customer
    // grant table, so the customer portal must fall back to the base identity.
    vi.mocked(grants.findAdminGrantForUser).mockResolvedValue({ campusId, role: 'campus_admin' });
    signInWithPasswordMock.mockResolvedValue({
      data: {
        session: {
          access_token: 'old-token',
          expires_in: 3600,
          refresh_token: 'refresh-token'
        },
        user: {
          app_metadata: { campus_id: campusId, meal_direct_role: 'campus_admin' },
          email: 'person@example.com',
          id: userId,
          user_metadata: {}
        }
      },
      error: null
    });
    refreshSessionMock.mockResolvedValue(
      refreshResponse({ meal_direct_role: 'customer' }, 'customer-token')
    );

    const result = await service.signIn('person@example.com', 'Password123!', ['customer']);

    expect(service.setUserAppMetadata).toHaveBeenCalledWith(userId, {
      meal_direct_roles: ['campus_admin', 'customer'],
      meal_direct_role: 'campus_admin',
      campus_id: campusId,
      vendor_id: null,
      rider_id: null
    });
    expect(result).toMatchObject({
      accessToken: 'customer-token',
      user: { role: 'customer' }
    });
  });

  it('normalizes the email (trim + lowercase) before authenticating', async () => {
    await service.signIn('  Person@Example.COM ', 'Password123!', ['customer']);
    expect(signInWithPasswordMock).toHaveBeenCalledWith({
      email: 'person@example.com',
      password: 'Password123!'
    });
  });

  it('rejects a valid credential on the wrong portal with a non-credential message', async () => {
    await expect(service.signIn('person@example.com', 'Password123!', ['rider'])).rejects.toThrow(
      'Your account is not permitted to sign in to this portal.'
    );
  });

  it('routes the password reset redirect to the requested portal', async () => {
    await service.requestPasswordReset('person@example.com', 'admin');
    expect(resetPasswordForEmailMock).toHaveBeenCalledWith('person@example.com', {
      redirectTo: 'https://admin.example.com/auth/callback'
    });
  });

  it('defaults the reset redirect to the customer portal', async () => {
    await service.requestPasswordReset('person@example.com');
    expect(resetPasswordForEmailMock).toHaveBeenCalledWith('person@example.com', {
      redirectTo: 'https://user.example.com/auth/callback'
    });
  });

  it('routes the confirmation resend redirect to the requested portal', async () => {
    await service.resendConfirmation('person@example.com', 'vendor');
    expect(resendMock).toHaveBeenCalledWith({
      type: 'signup',
      email: 'person@example.com',
      options: { emailRedirectTo: 'https://vendor.example.com/auth/callback' }
    });
  });

  it('updates the password for the user the recovery token identifies', async () => {
    await service.updatePassword('recovery-token', 'NewPassword123!');
    // Validates the token by resolving the user it belongs to...
    expect(getUserMock).toHaveBeenCalledWith('recovery-token');
    // ...then sets the new password via the service-role admin API.
    expect(updateUserByIdMock).toHaveBeenCalledWith(userId, { password: 'NewPassword123!' });
  });

  it('backfills a missing role from an active grant after a password reset', async () => {
    getUserMock.mockResolvedValue({
      data: {
        user: { id: userId, email: 'person@example.com', app_metadata: {}, user_metadata: {} }
      },
      error: null
    });
    vi.mocked(grants.findVendorGrantForUser).mockResolvedValue({ vendorId });

    await service.updatePassword('recovery-token', 'NewPassword123!');

    expect(service.setUserAppMetadata).toHaveBeenCalledWith(userId, {
      meal_direct_roles: ['vendor', 'customer'],
      meal_direct_role: 'vendor',
      campus_id: null,
      vendor_id: vendorId,
      rider_id: null
    });
  });

  it('keeps a legacy token-only admin role through a password reset', async () => {
    getUserMock.mockResolvedValue({
      data: {
        user: {
          id: userId,
          email: 'person@example.com',
          app_metadata: { meal_direct_role: 'campus_admin', campus_id: campusId },
          user_metadata: {}
        }
      },
      error: null
    });

    await service.updatePassword('recovery-token', 'NewPassword123!');

    // No admin_memberships row exists at all, so this is a legacy token-only admin: the role
    // is carried into the new role set rather than being demoted to customer.
    expect(service.setUserAppMetadata).toHaveBeenCalledWith(userId, {
      meal_direct_roles: ['campus_admin', 'customer'],
      meal_direct_role: 'campus_admin',
      campus_id: campusId,
      vendor_id: null,
      rider_id: null
    });
  });

  it('rejects an invalid or expired recovery token', async () => {
    getUserMock.mockResolvedValue({ data: { user: null }, error: { message: 'invalid token' } });
    await expect(service.updatePassword('bad-token', 'NewPassword123!')).rejects.toThrow(
      /invalid|expired/i
    );
    expect(updateUserByIdMock).not.toHaveBeenCalled();
  });

  it('never surfaces the "{}" message Supabase gives for a failed signup email', async () => {
    signUpMock.mockResolvedValue({
      data: { user: null, session: null },
      error: { name: 'AuthRetryableFetchError', message: '{}', status: 500 }
    });

    const failure = service.signUp('new@example.com', 'Password123!', 'customer');

    await expect(failure).rejects.toMatchObject({ status: 503 });
    await expect(failure).rejects.toThrow(/verification email could not be sent/);
  });

  it('keeps actionable Supabase signup messages as a 400', () => {
    const exception = signUpFailureException({
      message: 'Password should be at least 8 characters.',
      status: 422
    });
    expect(exception.getStatus()).toBe(400);
    expect(exception.getResponse()).toMatchObject({
      message: 'Password should be at least 8 characters.'
    });
  });

  it('treats an unanswered Supabase request (status 0) as unavailable', () => {
    expect(signUpFailureException({ message: 'fetch failed', status: 0 }).getStatus()).toBe(503);
  });
});

describe('SupabaseAuthService multi-role accounts', () => {
  const fullSet = {
    meal_direct_roles: ['campus_admin', 'rider', 'customer'],
    meal_direct_role: 'campus_admin',
    campus_id: campusId,
    vendor_id: null,
    rider_id: '44444444-4444-4444-8444-444444444444'
  };
  let grants: AuthRoleGrantsRepository;
  let service: SupabaseAuthService;

  function signInAs(
    appMetadata: Record<string, unknown>,
    userMetadata: Record<string, unknown> = {}
  ) {
    signInWithPasswordMock.mockResolvedValue({
      data: {
        session: { access_token: 'tok', expires_in: 3600, refresh_token: 'refresh-token' },
        user: {
          app_metadata: appMetadata,
          email: 'person@example.com',
          id: userId,
          user_metadata: userMetadata
        }
      },
      error: null
    });
  }

  beforeEach(() => {
    signInWithPasswordMock = vi.fn();
    refreshSessionMock = vi.fn();
    signUpMock = vi.fn();
    vi.mocked(createClient).mockReturnValue(authClient() as never);
    grants = grantsMock();
    service = new SupabaseAuthService(envMock(), undefined, grants);
    vi.spyOn(service, 'setUserAppMetadata').mockResolvedValue(undefined);
  });

  it('keeps the SAME account signed in to the rider and admin portals without rewriting its role', async () => {
    // The original bug: each portal login overwrote the single role, so the other portal's
    // session broke on its next refresh. With a derived set both logins are read-only.
    vi.mocked(grants.findAdminGrantForUser).mockResolvedValue({ campusId, role: 'campus_admin' });
    vi.mocked(grants.findRiderIdForUser).mockResolvedValue(fullSet.rider_id);
    signInAs(fullSet);

    const rider = await service.signIn('person@example.com', 'Password123!', ['rider']);
    const admin = await service.signIn('person@example.com', 'Password123!', [
      'campus_admin',
      'super_admin'
    ]);
    const customer = await service.signIn('person@example.com', 'Password123!', ['customer']);

    expect(rider.user.role).toBe('rider');
    expect(admin.user.role).toBe('campus_admin');
    expect(customer.user.role).toBe('customer');
    expect(service.setUserAppMetadata).not.toHaveBeenCalled();
    expect(refreshSessionMock).not.toHaveBeenCalled();
  });

  it('adds the rider role to an existing customer once their riders row exists', async () => {
    vi.mocked(grants.findRiderIdForUser).mockResolvedValue(fullSet.rider_id);
    signInAs({ meal_direct_roles: ['customer'], meal_direct_role: 'customer' });
    refreshSessionMock.mockResolvedValue(
      refreshResponse({ meal_direct_roles: ['rider', 'customer'] }, 'rider-token')
    );

    const result = await service.signIn('person@example.com', 'Password123!', ['rider']);

    expect(service.setUserAppMetadata).toHaveBeenCalledWith(userId, {
      meal_direct_roles: ['rider', 'customer'],
      meal_direct_role: 'rider',
      campus_id: null,
      vendor_id: null,
      rider_id: fullSet.rider_id
    });
    expect(result).toMatchObject({ accessToken: 'rider-token', user: { role: 'rider' } });
  });

  it('refuses the rider portal to a plain customer and writes nothing', async () => {
    signInAs({ meal_direct_roles: ['customer'], meal_direct_role: 'customer' });

    await expect(service.signIn('person@example.com', 'Password123!', ['rider'])).rejects.toThrow(
      'Your account is not permitted to sign in to this portal.'
    );
    expect(service.setUserAppMetadata).not.toHaveBeenCalled();
  });

  it('drops a revoked admin role at the next sign-in', async () => {
    // A membership row exists but none is active: the role must not outlive the revocation.
    vi.mocked(grants.hasAnyAdminMembership).mockResolvedValue(true);
    signInAs({
      meal_direct_roles: ['campus_admin', 'customer'],
      meal_direct_role: 'campus_admin',
      campus_id: campusId
    });
    refreshSessionMock.mockResolvedValue(
      refreshResponse({ meal_direct_roles: ['customer'] }, 'customer-token')
    );

    await expect(
      service.signIn('person@example.com', 'Password123!', ['campus_admin', 'super_admin'])
    ).rejects.toThrow('not permitted');
    // The refused login still cleans the stale admin claim out of app_metadata.
    expect(service.setUserAppMetadata).toHaveBeenCalledWith(userId, {
      meal_direct_roles: ['customer'],
      meal_direct_role: 'customer',
      campus_id: null,
      vendor_id: null,
      rider_id: null
    });
  });

  describe('signup on an existing email', () => {
    const riderDto = {
      firstName: 'Ada',
      lastName: 'Rider',
      email: 'Person@Example.com',
      phone: '+2348012345678',
      gender: 'Female',
      password: 'Password123!'
    } as never;

    beforeEach(() => {
      // Supabase's obfuscated response for an already-registered, confirmed email.
      signUpMock.mockResolvedValue({
        data: { user: { id: userId, identities: [] }, session: null },
        error: null
      });
    });

    it('signs an existing customer in and asks them to finish rider onboarding', async () => {
      signInAs({ meal_direct_roles: ['customer'], meal_direct_role: 'customer' });

      const result = await service.signUpRider(riderDto);

      expect(result).toMatchObject({
        accessToken: 'tok',
        user: { id: userId, role: 'rider' },
        onboardingRequired: true
      });
      expect(service.setUserAppMetadata).not.toHaveBeenCalled();
    });

    it('does not ask an account that is already a rider to onboard again', async () => {
      vi.mocked(grants.findRiderIdForUser).mockResolvedValue(fullSet.rider_id);
      signInAs({ meal_direct_roles: ['rider', 'customer'], meal_direct_role: 'rider' });

      await expect(service.signUpRider(riderDto)).resolves.toMatchObject({
        onboardingRequired: false
      });
    });

    it('returns the generic already-exists error for a wrong password (no enumeration)', async () => {
      signInWithPasswordMock.mockResolvedValue({
        data: { session: null, user: null },
        error: { message: 'Invalid login credentials', status: 400 }
      });

      await expect(service.signUpRider(riderDto)).rejects.toMatchObject({
        status: 409,
        response: { message: 'An account with this email already exists.' }
      });
    });

    it('never grants vendor or admin through signup on an existing account', async () => {
      await expect(
        service.signUp('person@example.com', 'Password123!', 'vendor')
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        service.signUp('person@example.com', 'Password123!', 'super_admin')
      ).rejects.toMatchObject({ status: 409 });
      expect(signInWithPasswordMock).not.toHaveBeenCalled();
      expect(service.setUserAppMetadata).not.toHaveBeenCalled();
    });
  });
});
