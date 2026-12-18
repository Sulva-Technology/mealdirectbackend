import { Inject, Injectable, NotFoundException } from '@nestjs/common';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { EnvService } from '../../config/env.service.js';

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** Derived URLs for the MCP endpoint and its OAuth discovery documents. */
@Injectable()
export class McpConfig {
  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  get enabled(): boolean {
    return this.env.get('MCP_ENABLED');
  }

  assertEnabled(): void {
    if (!this.enabled) {
      throw new NotFoundException({ code: ErrorCodes.NOT_FOUND, message: 'Not found.' });
    }
  }

  get apiPrefix(): string {
    return this.env.get('API_PREFIX');
  }

  get publicBaseUrl(): string {
    return trimSlash(this.env.get('MCP_PUBLIC_BASE_URL') ?? 'http://localhost:4000');
  }

  /** The MCP endpoint URL, which is also the OAuth protected resource identifier. */
  get resourceUrl(): string {
    return `${this.publicBaseUrl}/${this.apiPrefix}/mcp`;
  }

  /** RFC 9728 metadata URL for the resource (well-known segment inserted before the path). */
  get resourceMetadataUrl(): string {
    return `${this.publicBaseUrl}/.well-known/oauth-protected-resource/${this.apiPrefix}/mcp`;
  }

  get authorizationServer(): string {
    return trimSlash(
      this.env.get('MCP_AUTHORIZATION_SERVER_URL') ??
        `${trimSlash(this.env.get('SUPABASE_URL'))}/auth/v1`
    );
  }

  /** RFC 8414 metadata URL of the authorization server (well-known inserted before the path). */
  get authorizationServerMetadataUrl(): string {
    const issuer = new URL(this.authorizationServer);
    const path = issuer.pathname === '/' ? '' : trimSlash(issuer.pathname);
    return `${issuer.origin}/.well-known/oauth-authorization-server${path}`;
  }

  get userRequestsPerMinute(): number {
    return this.env.get('MCP_USER_REQUESTS_PER_MINUTE');
  }

  protectedResourceMetadata(): Record<string, unknown> {
    return {
      resource: this.resourceUrl,
      authorization_servers: [this.authorizationServer],
      scopes_supported: ['openid', 'email', 'profile'],
      bearer_methods_supported: ['header'],
      resource_name: 'MealDirect',
      resource_documentation: this.env.get('APP_URL_CUSTOMER')
    };
  }
}
