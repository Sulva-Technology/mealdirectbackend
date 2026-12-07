import { describe, expect, it } from 'vitest';

import {
  addRoleClaim,
  claimsMatch,
  deriveRoleClaims,
  rolesFromClaims,
  sortRoles
} from '../../src/domain/role-claims.js';

const campusId = '11111111-1111-4111-8111-111111111111';
const vendorId = '22222222-2222-4222-8222-222222222222';
const riderId = '33333333-3333-4333-8333-333333333333';

describe('role claims', () => {
  describe('deriveRoleClaims', () => {
    it('gives every account the customer role', () => {
      expect(deriveRoleClaims({})).toEqual({
        meal_direct_roles: ['customer'],
        meal_direct_role: 'customer',
        campus_id: null,
        vendor_id: null,
        rider_id: null
      });
    });

    it('holds rider and customer together once a riders row exists', () => {
      const claims = deriveRoleClaims({ riderId });
      expect(claims.meal_direct_roles).toEqual(['rider', 'customer']);
      expect(claims.meal_direct_role).toBe('rider');
      expect(claims.rider_id).toBe(riderId);
    });

    it('lets the rider signup tag reach onboarding before a riders row exists', () => {
      const claims = deriveRoleClaims({ signupRole: 'rider' });
      expect(claims.meal_direct_roles).toEqual(['rider', 'customer']);
      expect(claims.rider_id).toBeNull();
    });

    it('never grants vendor or admin from the user-editable signup tag', () => {
      expect(deriveRoleClaims({ signupRole: 'vendor' }).meal_direct_roles).toEqual(['customer']);
      expect(deriveRoleClaims({ signupRole: 'super_admin' }).meal_direct_roles).toEqual([
        'customer'
      ]);
    });

    it('keeps every role when several grants coexist (rider + vendor + campus admin)', () => {
      const claims = deriveRoleClaims({
        riderId,
        vendorId,
        admin: { role: 'campus_admin', campusId },
        adminMembershipOnRecord: true
      });
      expect(claims.meal_direct_roles).toEqual(['campus_admin', 'vendor', 'rider', 'customer']);
      expect(claims.meal_direct_role).toBe('campus_admin');
      expect(claims).toMatchObject({ campus_id: campusId, vendor_id: vendorId, rider_id: riderId });
    });

    it('makes a super admin global (no campus scope)', () => {
      const claims = deriveRoleClaims({
        admin: { role: 'super_admin', campusId: null },
        adminMembershipOnRecord: true
      });
      expect(claims.meal_direct_roles).toEqual(['super_admin', 'customer']);
      expect(claims.campus_id).toBeNull();
    });

    it('drops a revoked admin (membership on record, none active)', () => {
      const claims = deriveRoleClaims({
        existingAppMetadata: { meal_direct_role: 'campus_admin', campus_id: campusId },
        adminMembershipOnRecord: true
      });
      expect(claims.meal_direct_roles).toEqual(['customer']);
      expect(claims.campus_id).toBeNull();
    });

    it('keeps a legacy token-only admin that has no membership row at all', () => {
      const claims = deriveRoleClaims({
        existingAppMetadata: { meal_direct_role: 'super_admin' },
        adminMembershipOnRecord: false
      });
      expect(claims.meal_direct_roles).toEqual(['super_admin', 'customer']);
    });

    it('keeps a vendor that was invited but has not onboarded yet', () => {
      const claims = deriveRoleClaims({ existingAppMetadata: { meal_direct_role: 'vendor' } });
      expect(claims.meal_direct_roles).toEqual(['vendor', 'customer']);
    });

    it('drops a vendor whose vendor_users grant was removed', () => {
      const claims = deriveRoleClaims({
        existingAppMetadata: { meal_direct_role: 'vendor', vendor_id: vendorId }
      });
      expect(claims.meal_direct_roles).toEqual(['customer']);
      expect(claims.vendor_id).toBeNull();
    });
  });

  describe('addRoleClaim', () => {
    it('adds rider without erasing an existing campus admin role', () => {
      const claims = addRoleClaim(
        { meal_direct_role: 'campus_admin', campus_id: campusId },
        'rider',
        { riderId }
      );
      expect(claims.meal_direct_roles).toEqual(['campus_admin', 'rider', 'customer']);
      expect(claims).toMatchObject({ campus_id: campusId, rider_id: riderId });
    });

    it('upgrades a legacy single-role account to a full set', () => {
      const claims = addRoleClaim({ meal_direct_role: 'rider', rider_id: riderId }, 'customer');
      expect(claims.meal_direct_roles).toEqual(['rider', 'customer']);
      expect(claims.rider_id).toBe(riderId);
    });
  });

  describe('rolesFromClaims', () => {
    it('reads the roles array, then the legacy single role, then defaults to customer', () => {
      expect(rolesFromClaims({ meal_direct_roles: ['rider', 'customer'] })).toEqual([
        'rider',
        'customer'
      ]);
      expect(rolesFromClaims({ meal_direct_role: 'vendor' })).toEqual(['vendor']);
      expect(rolesFromClaims({})).toEqual(['customer']);
      expect(rolesFromClaims({ meal_direct_roles: ['nonsense'] })).toEqual(['customer']);
    });

    it('sorts by privilege and drops unknown values', () => {
      expect(sortRoles(['customer', 'rider', 'bogus', 'campus_admin', 'rider'])).toEqual([
        'campus_admin',
        'rider',
        'customer'
      ]);
    });
  });

  describe('claimsMatch', () => {
    it('is true when the stored claims already equal the derived set', () => {
      const claims = deriveRoleClaims({ riderId });
      expect(claimsMatch({ ...claims }, claims)).toBe(true);
    });

    it('is false when a role is missing from the stored set', () => {
      const claims = deriveRoleClaims({ riderId });
      expect(
        claimsMatch({ meal_direct_roles: ['customer'], meal_direct_role: 'customer' }, claims)
      ).toBe(false);
    });

    it('lets a plain legacy customer skip the write, but upgrades legacy riders once', () => {
      expect(claimsMatch({}, deriveRoleClaims({}))).toBe(true);
      expect(claimsMatch({ meal_direct_role: 'customer' }, deriveRoleClaims({}))).toBe(true);
      expect(
        claimsMatch({ meal_direct_role: 'rider', rider_id: riderId }, deriveRoleClaims({ riderId }))
      ).toBe(false);
    });
  });
});
