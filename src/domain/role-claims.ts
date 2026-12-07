import { actorRoles, type ActorRole } from './authorization.js';

/**
 * Multi-role accounts. An account's roles are a DERIVED SET, not a single assigned value:
 * the grant tables (riders, vendor_users, admin_memberships) are the source of truth and
 * the JWT `app_metadata` claims are a cache of that set. Recomputing the whole set (rather
 * than overwriting one string) means one grant can never erase another, and two portals
 * can stay signed in on the same account.
 */

/** Highest privilege first. The first held role becomes the primary `meal_direct_role`. */
const rolePrecedence: readonly ActorRole[] = [
  'super_admin',
  'campus_admin',
  'vendor',
  'rider',
  'customer'
];

export type RoleClaims = {
  meal_direct_roles: ActorRole[];
  meal_direct_role: ActorRole;
  campus_id: string | null;
  vendor_id: string | null;
  rider_id: string | null;
};

export type RoleScope = {
  campusId?: string | null;
  vendorId?: string | null;
  riderId?: string | null;
};

export type RoleClaimInput = {
  /** `user_metadata.meal_direct_role`: the self-service role chosen at signup. Never grants privilege. */
  signupRole?: unknown;
  /** The account's current `app_metadata` (only used for the not-yet-onboarded vendor carry-over). */
  existingAppMetadata?: Record<string, unknown>;
  admin?: { role: 'super_admin' | 'campus_admin'; campusId: string | null };
  /**
   * True when the account has ANY admin_memberships row, active or not. An account with no
   * active grant but a row on record was revoked. An account with no row at all is a legacy
   * token-only admin (e.g. the bootstrap super admin), which must not be demoted.
   */
  adminMembershipOnRecord?: boolean;
  vendorId?: string;
  riderId?: string;
};

export function isActorRoleValue(value: unknown): value is ActorRole {
  return typeof value === 'string' && actorRoles.includes(value as ActorRole);
}

/** Order a set of roles by precedence and drop duplicates / unknowns. */
export function sortRoles(roles: Iterable<unknown>): ActorRole[] {
  const held = new Set<ActorRole>();
  for (const role of roles) {
    if (isActorRoleValue(role)) held.add(role);
  }
  return rolePrecedence.filter((role) => held.has(role));
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Read the roles held according to a set of `app_metadata` claims: the `meal_direct_roles`
 * array when present, else the legacy single `meal_direct_role`, else just `customer`.
 */
export function rolesFromClaims(appMetadata: Record<string, unknown>): ActorRole[] {
  const array = appMetadata.meal_direct_roles;
  if (Array.isArray(array)) {
    const roles = sortRoles(array);
    if (roles.length > 0) return roles;
  }
  const single = appMetadata.meal_direct_role ?? appMetadata.role;
  if (isActorRoleValue(single)) return [single];
  return ['customer'];
}

function build(roles: ActorRole[], scope: Required<RoleScope>): RoleClaims {
  const sorted = sortRoles(roles.includes('customer') ? roles : [...roles, 'customer']);
  return {
    meal_direct_roles: sorted,
    meal_direct_role: sorted[0] ?? 'customer',
    campus_id: sorted.includes('campus_admin') ? scope.campusId : null,
    vendor_id: sorted.includes('vendor') ? scope.vendorId : null,
    rider_id: sorted.includes('rider') ? scope.riderId : null
  };
}

/**
 * Derive the full role set from the grant tables. Every account is a customer. Privileged
 * roles come only from `admin_memberships`; `vendor` only from `vendor_users` (plus the
 * invited-but-not-yet-onboarded carry-over below); `rider` from a `riders` row, or from the
 * rider self-service signup tag so a new rider can reach onboarding.
 */
export function deriveRoleClaims(input: RoleClaimInput): RoleClaims {
  const roles: ActorRole[] = ['customer'];
  const scope: Required<RoleScope> = { campusId: null, vendorId: null, riderId: null };

  if (input.admin !== undefined) {
    roles.push(input.admin.role);
    if (input.admin.role === 'campus_admin') scope.campusId = input.admin.campusId;
    // An active campus admin keeps the campus scope; a super admin is global.
  } else if (input.adminMembershipOnRecord !== true) {
    const existing = input.existingAppMetadata ?? {};
    const held = rolesFromClaims(existing);
    for (const role of ['super_admin', 'campus_admin'] as const) {
      if (held.includes(role)) roles.push(role);
    }
    if (held.includes('campus_admin')) scope.campusId = stringOrNull(existing.campus_id);
  }

  if (input.vendorId !== undefined) {
    roles.push('vendor');
    scope.vendorId = input.vendorId;
  } else {
    // Vendor signup / accepted invite writes the role before the vendor_users row exists.
    // Keep that pending state only while no vendor has ever been linked (no vendor_id claim),
    // so a deactivated vendor still loses the role.
    const existing = input.existingAppMetadata ?? {};
    const hadVendorRole = rolesFromClaims(existing).includes('vendor');
    if (hadVendorRole && stringOrNull(existing.vendor_id) === null) roles.push('vendor');
  }

  if (input.riderId !== undefined) {
    roles.push('rider');
    scope.riderId = input.riderId;
  } else if (input.signupRole === 'rider') {
    roles.push('rider');
  }

  return build(roles, scope);
}

/**
 * Add one role to an existing set without touching the others. Used at grant mutation points
 * (onboarding, invite acceptance, admin grants) where the grant write has just happened.
 */
export function addRoleClaim(
  appMetadata: Record<string, unknown>,
  role: ActorRole,
  scope: RoleScope = {}
): RoleClaims {
  const roles = [...rolesFromClaims(appMetadata), role];
  const merged: Required<RoleScope> = {
    campusId: scope.campusId ?? stringOrNull(appMetadata.campus_id),
    vendorId: scope.vendorId ?? stringOrNull(appMetadata.vendor_id),
    riderId: scope.riderId ?? stringOrNull(appMetadata.rider_id)
  };
  // A super admin grant is global: clear any inherited campus scope.
  if (role === 'super_admin' && scope.campusId === undefined) merged.campusId = null;
  return build(roles, merged);
}

/** True when the stored claims already match, so a login can skip the write + session refresh. */
export function claimsMatch(appMetadata: Record<string, unknown>, claims: RoleClaims): boolean {
  const current = appMetadata.meal_direct_roles;
  if (!Array.isArray(current)) {
    // A legacy account with no explicit set only matches when it is a plain customer, so the
    // common case needs no write. Anyone with a rider/vendor/admin role gets the full set once.
    return (
      claims.meal_direct_roles.length === 1 &&
      claims.meal_direct_role === 'customer' &&
      rolesFromClaims(appMetadata).length === 1 &&
      rolesFromClaims(appMetadata)[0] === 'customer' &&
      stringOrNull(appMetadata.campus_id) === null &&
      stringOrNull(appMetadata.vendor_id) === null &&
      stringOrNull(appMetadata.rider_id) === null
    );
  }
  const sameRoles =
    current.length === claims.meal_direct_roles.length &&
    claims.meal_direct_roles.every((role, index) => current[index] === role);
  return (
    sameRoles &&
    appMetadata.meal_direct_role === claims.meal_direct_role &&
    stringOrNull(appMetadata.campus_id) === claims.campus_id &&
    stringOrNull(appMetadata.vendor_id) === claims.vendor_id &&
    stringOrNull(appMetadata.rider_id) === claims.rider_id
  );
}
