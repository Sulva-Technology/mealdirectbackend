import { actorRoles, type ActorRole } from '../../domain/authorization.js';

export type AuthenticatedActor = {
  userId: string;
  /**
   * The effective role for this request. `RolesGuard` sets it to the role the route
   * requires; on routes with no role gate it is the account's primary (highest) role.
   */
  role: ActorRole;
  /** Every role the account holds. Absent on legacy single-role actors, which means `[role]`. */
  roles?: ActorRole[];
  email?: string;
  campusId?: string;
  vendorId?: string;
  riderId?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  gender?: 'Male' | 'Female';
};

export function isActorRole(value: unknown): value is ActorRole {
  return typeof value === 'string' && actorRoles.includes(value as ActorRole);
}
