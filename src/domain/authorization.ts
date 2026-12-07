export const actorRoles = ['customer', 'vendor', 'rider', 'campus_admin', 'super_admin'] as const;

export type ActorRole = (typeof actorRoles)[number];

export type AuthorizationContext = {
  actorId: string;
  /** The effective (or primary) role. */
  role: ActorRole;
  /** Every role the account holds. Absent for single-role callers, which means `[role]`. */
  roles?: readonly ActorRole[];
  campusId?: string;
  vendorId?: string;
  riderId?: string;
};

export type OrderAccessTarget = {
  customerId: string;
  campusId: string;
  vendorId: string;
  riderId?: string;
};

/** The set of roles an actor holds. A single-role context is a one-element set. */
export function rolesOf(actor: {
  role: ActorRole;
  roles?: readonly ActorRole[];
}): readonly ActorRole[] {
  return actor.roles !== undefined && actor.roles.length > 0 ? actor.roles : [actor.role];
}

export function hasRole(
  actor: { role: ActorRole; roles?: readonly ActorRole[] },
  role: ActorRole
): boolean {
  return rolesOf(actor).includes(role);
}

/**
 * "May this human see this record": evaluated as a union over every held role, so an account
 * that is both a customer and a rider still reads its own orders.
 */
export function canReadOrder(actor: AuthorizationContext, order: OrderAccessTarget): boolean {
  const roles = rolesOf(actor);
  if (roles.includes('super_admin')) return true;
  if (roles.includes('campus_admin') && actor.campusId === order.campusId) return true;
  if (roles.includes('vendor') && actor.vendorId === order.vendorId) return true;
  if (roles.includes('rider') && actor.riderId !== undefined && actor.riderId === order.riderId) {
    return true;
  }
  return actor.actorId === order.customerId;
}

export function canManageAdmin(actor: AuthorizationContext, targetCampusId?: string): boolean {
  const roles = rolesOf(actor);
  if (roles.includes('super_admin')) return true;
  return (
    roles.includes('campus_admin') &&
    targetCampusId !== undefined &&
    actor.campusId === targetCampusId
  );
}

export function canAccessVendorSettlement(
  actor: AuthorizationContext,
  settlement: { campusId: string; vendorId: string }
): boolean {
  const roles = rolesOf(actor);
  if (roles.includes('super_admin')) return true;
  if (roles.includes('campus_admin') && actor.campusId === settlement.campusId) return true;
  return roles.includes('vendor') && actor.vendorId === settlement.vendorId;
}
