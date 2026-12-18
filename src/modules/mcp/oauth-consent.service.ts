import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException
} from '@nestjs/common';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { EnvService } from '../../config/env.service.js';

export type ConsentDetails =
  | {
      status: 'needs_consent';
      authorizationId: string;
      client: { id: string; name: string; uri: string | null; logoUri: string | null };
      scopes: string[];
      redirectUri: string;
    }
  | { status: 'redirect'; redirectUrl: string };

export type ConsentDecision = { redirectUrl: string };

const AUTHORIZATION_ID = /^[A-Za-z0-9_-]{8,128}$/;

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Server-side half of the OAuth consent screen. The customer app keeps the Supabase session in
 * httpOnly cookies, so it cannot call Supabase Auth from the browser; it calls these instead and
 * we forward the customer's own access token to the Supabase OAuth 2.1 server endpoints
 * (`/oauth/authorizations/{id}` and `/consent`, the same ones supabase-js uses).
 */
@Injectable()
export class OAuthConsentService {
  private readonly logger = new Logger(OAuthConsentService.name);

  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  async details(accessToken: string, authorizationId: string): Promise<ConsentDetails> {
    const data = await this.call(
      accessToken,
      'GET',
      `/oauth/authorizations/${this.checkId(authorizationId)}`
    );
    const redirectUrl = str(data.redirect_url);
    if (str(data.authorization_id) === null && redirectUrl !== null) {
      return { status: 'redirect', redirectUrl };
    }
    const client = (
      typeof data.client === 'object' && data.client !== null ? data.client : {}
    ) as Record<string, unknown>;
    return {
      status: 'needs_consent',
      authorizationId: str(data.authorization_id) ?? authorizationId,
      client: {
        id: str(client.id) ?? '',
        name: str(client.name) ?? 'An app',
        uri: str(client.uri),
        logoUri: str(client.logo_uri)
      },
      scopes: (str(data.scope) ?? '').split(/\s+/).filter((scope) => scope.length > 0),
      redirectUri: str(data.redirect_uri) ?? ''
    };
  }

  async decide(
    accessToken: string,
    authorizationId: string,
    action: 'approve' | 'deny'
  ): Promise<ConsentDecision> {
    const data = await this.call(
      accessToken,
      'POST',
      `/oauth/authorizations/${this.checkId(authorizationId)}/consent`,
      { action }
    );
    const redirectUrl = str(data.redirect_url);
    if (redirectUrl === null) {
      throw new BadGatewayException({
        code: ErrorCodes.INTERNAL_SERVER_ERROR,
        message: 'Sign-in service did not return a redirect.'
      });
    }
    return { redirectUrl };
  }

  private checkId(authorizationId: string): string {
    if (!AUTHORIZATION_ID.test(authorizationId)) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_FAILED,
        message: 'Invalid authorization request.'
      });
    }
    return authorizationId;
  }

  private async call(
    accessToken: string,
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const base = this.env.get('SUPABASE_URL').replace(/\/+$/, '');
    let response: Response;
    try {
      response = await fetch(`${base}/auth/v1${path}`, {
        method,
        headers: {
          apikey: this.env.get('SUPABASE_ANON_KEY'),
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          'x-supabase-api-version': '2024-01-01'
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000)
      });
    } catch (error) {
      this.logger.warn(
        `OAuth consent call failed: ${error instanceof Error ? error.message : 'unknown'}`
      );
      throw new BadGatewayException({
        code: ErrorCodes.INTERNAL_SERVER_ERROR,
        message: 'Sign-in service is unreachable. Try again.'
      });
    }

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.ok) return data;

    const message =
      str(data.msg) ?? str(data.message) ?? str(data.error_description) ?? 'Request failed.';
    if (response.status === 404) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        message: 'This connection request has expired. Start connecting again from your AI app.'
      });
    }
    if (response.status >= 400 && response.status < 500) {
      throw new BadRequestException({ code: ErrorCodes.VALIDATION_FAILED, message });
    }
    this.logger.warn(`OAuth consent upstream ${String(response.status)}: ${message}`);
    throw new BadGatewayException({
      code: ErrorCodes.INTERNAL_SERVER_ERROR,
      message: 'Sign-in service had a problem. Try again.'
    });
  }
}
