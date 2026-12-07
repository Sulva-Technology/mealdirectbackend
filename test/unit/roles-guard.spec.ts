import { describe, expect, it } from 'vitest';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';

import type { ActorRole } from '../../src/domain/authorization.js';
import type { AuthenticatedActor } from '../../src/modules/auth/actor-context.js';
import { RolesGuard } from '../../src/modules/auth/roles.guard.js';

function run(required: ActorRole[], actor: AuthenticatedActor | undefined) {
  const request: { actor?: AuthenticatedActor } = actor === undefined ? {} : { actor };
  const reflector = { getAllAndOverride: () => required } as unknown as Reflector;
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request })
  } as unknown as ExecutionContext;
  const allowed = new RolesGuard(reflector).canActivate(context);
  return { allowed, request };
}

const base = { userId: 'u1' };

describe('RolesGuard (multi-role)', () => {
  it('lets any held role satisfy the route and sets it as the effective role', () => {
    const actor: AuthenticatedActor = {
      ...base,
      role: 'campus_admin',
      roles: ['campus_admin', 'rider', 'customer']
    };
    const { allowed, request } = run(['rider'], actor);
    expect(allowed).toBe(true);
    expect(request.actor?.role).toBe('rider');
    expect(request.actor?.roles).toEqual(['campus_admin', 'rider', 'customer']);
  });

  it('uses the order declared on the route when several roles match', () => {
    const actor: AuthenticatedActor = {
      ...base,
      role: 'campus_admin',
      roles: ['campus_admin', 'super_admin']
    };
    expect(run(['super_admin', 'campus_admin'], actor).request.actor?.role).toBe('super_admin');
    expect(run(['campus_admin', 'super_admin'], actor).request.actor?.role).toBe('campus_admin');
  });

  it('rejects an account that holds none of the required roles', () => {
    const actor: AuthenticatedActor = { ...base, role: 'customer', roles: ['customer'] };
    expect(() => run(['rider'], actor)).toThrow(ForbiddenException);
    expect(() => run(['rider'], undefined)).toThrow(ForbiddenException);
  });

  it('still works for legacy single-role actors with no roles array', () => {
    expect(run(['rider'], { ...base, role: 'rider' }).allowed).toBe(true);
    expect(() => run(['rider'], { ...base, role: 'customer' })).toThrow(ForbiddenException);
  });

  it('allows everyone through a route with no role requirement', () => {
    expect(run([], { ...base, role: 'customer' }).allowed).toBe(true);
  });
});
