import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  SetMetadata
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';

import { ErrorCodes } from '../errors/error-codes.js';

export type ActorThrottleOptions = { max: number; windowMs: number };

const ACTOR_THROTTLE_KEY = 'actorThrottle';

/** Limit a route to `max` calls per `windowMs` for each signed-in user. */
export const ActorThrottle = (options: ActorThrottleOptions): MethodDecorator =>
  SetMetadata(ACTOR_THROTTLE_KEY, options);

type Window = { count: number; resetAt: number };

/**
 * Per-user fixed-window limiter for money-moving routes (withdrawals, payout-account edits).
 * Keyed by user id, not IP: campus users share NATed addresses, and a stolen session must be
 * slowed down wherever it connects from. Must run after the auth guard so request.actor exists.
 * In-memory like the other limiters, so the limit is per instance.
 */
@Injectable()
export class ActorThrottleGuard implements CanActivate {
  private readonly windows = new Map<string, Window>();
  private lastSweep = 0;

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const options = this.reflector.get<ActorThrottleOptions | undefined>(
      ACTOR_THROTTLE_KEY,
      context.getHandler()
    );
    if (options === undefined) {
      return true;
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const userId = request.actor?.userId;
    if (userId === undefined) {
      return true;
    }

    const now = Date.now();
    this.sweep(now);

    const key = `${userId}:${request.method}:${request.routeOptions.url ?? request.url}`;
    const existing = this.windows.get(key);
    if (existing === undefined || existing.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + options.windowMs });
      return true;
    }

    if (existing.count >= options.max) {
      throw new HttpException(
        {
          code: ErrorCodes.RATE_LIMITED,
          message: 'Too many attempts. Please wait a moment and try again.',
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000))
        },
        HttpStatus.TOO_MANY_REQUESTS
      );
    }

    existing.count += 1;
    return true;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) {
      return;
    }
    this.lastSweep = now;
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) {
        this.windows.delete(key);
      }
    }
  }
}
