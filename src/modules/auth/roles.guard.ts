import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { rolesOf, type ActorRole } from '../../domain/authorization.js';
import { requiredRolesMetadataKey } from './roles.decorator.js';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles =
      this.reflector.getAllAndOverride<readonly ActorRole[]>(requiredRolesMetadataKey, [
        context.getHandler(),
        context.getClass()
      ]) ?? [];

    if (requiredRoles.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const actor = request.actor;

    if (actor !== undefined) {
      // Any held role satisfies the route. When several match, the order declared on the
      // route decides which one is the effective role for this request.
      const held = rolesOf(actor);
      const matched = requiredRoles.find((role) => held.includes(role));
      if (matched !== undefined) {
        request.actor = { ...actor, role: matched };
        return true;
      }
    }

    throw new ForbiddenException({
      code: ErrorCodes.FORBIDDEN,
      message: 'Insufficient permissions.'
    });
  }
}
