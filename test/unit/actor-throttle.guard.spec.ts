import { HttpException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';

import { ActorThrottleGuard } from '../../src/common/http/actor-throttle.guard.js';

function contextFor(userId: string | undefined): ExecutionContext {
  const request = {
    actor: userId === undefined ? undefined : { userId },
    method: 'POST',
    routeOptions: { url: '/v1/vendor/withdrawals' },
    url: '/v1/vendor/withdrawals'
  };
  return {
    getHandler: () => () => undefined,
    switchToHttp: () => ({ getRequest: () => request })
  } as unknown as ExecutionContext;
}

function guardWith(options: { max: number; windowMs: number } | undefined): ActorThrottleGuard {
  const reflector = { get: vi.fn().mockReturnValue(options) } as unknown as Reflector;
  return new ActorThrottleGuard(reflector);
}

describe('ActorThrottleGuard', () => {
  it('allows calls up to the limit and then answers 429', () => {
    const guard = guardWith({ max: 2, windowMs: 60_000 });

    expect(guard.canActivate(contextFor('user-a'))).toBe(true);
    expect(guard.canActivate(contextFor('user-a'))).toBe(true);
    expect(() => guard.canActivate(contextFor('user-a'))).toThrow(HttpException);
  });

  it('counts each user separately', () => {
    const guard = guardWith({ max: 1, windowMs: 60_000 });

    expect(guard.canActivate(contextFor('user-a'))).toBe(true);
    expect(guard.canActivate(contextFor('user-b'))).toBe(true);
    expect(() => guard.canActivate(contextFor('user-a'))).toThrow(HttpException);
  });

  it('does nothing on a route without a throttle', () => {
    const guard = guardWith(undefined);

    for (let i = 0; i < 10; i += 1) {
      expect(guard.canActivate(contextFor('user-a'))).toBe(true);
    }
  });
});
