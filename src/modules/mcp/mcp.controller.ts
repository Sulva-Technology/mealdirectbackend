import { Controller, Delete, Get, Inject, Logger, Post, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { FastifyReply, FastifyRequest } from 'fastify';

import type { AuthenticatedActor } from '../auth/actor-context.js';
import { SupabaseJwtService } from '../auth/supabase-jwt.service.js';
import { McpConfig } from './mcp-config.service.js';
import { McpOrderingService } from './mcp-ordering.service.js';
import { McpUserRateLimiter } from './mcp-rate-limiter.js';
import { createMealDirectMcpServer } from './mcp-server.factory.js';

function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !/^Bearer\s+/i.test(header)) return undefined;
  const token = header.replace(/^Bearer\s+/i, '').trim();
  return token.length === 0 ? undefined : token;
}

function jsonRpcError(code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/**
 * Model Context Protocol endpoint (Streamable HTTP, stateless, JSON responses). AI assistants
 * such as ChatGPT and Claude connect here with an OAuth access token issued by the Supabase
 * OAuth 2.1 server after the customer signs in and approves on the customer app.
 */
@ApiExcludeController()
@Controller('mcp')
export class McpController {
  private readonly logger = new Logger(McpController.name);
  private readonly limiter: McpUserRateLimiter;

  constructor(
    @Inject(McpConfig) private readonly config: McpConfig,
    @Inject(SupabaseJwtService) private readonly jwt: SupabaseJwtService,
    @Inject(McpOrderingService) private readonly ordering: McpOrderingService
  ) {
    this.limiter = new McpUserRateLimiter(() => this.config.userRequestsPerMinute);
  }

  @Post()
  async handle(@Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    this.config.assertEnabled();

    const actor = await this.authenticate(request, reply);
    if (actor === undefined) return;

    const retryAfter = this.limiter.hit(actor.userId);
    if (retryAfter > 0) {
      await reply
        .status(429)
        .header('retry-after', String(retryAfter))
        .header('content-type', 'application/json')
        .send(jsonRpcError(-32000, 'Too many requests. Slow down and retry shortly.'));
      return;
    }

    const server = createMealDirectMcpServer(this.ordering, actor);
    // No sessionIdGenerator: stateless mode, every request stands alone.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });

    try {
      await server.connect(transport);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined) continue;
        headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      // We always answer with JSON (no SSE stream). Some clients omit one of the two types.
      headers.set('accept', 'application/json, text/event-stream');
      const webRequest = new Request(this.config.resourceUrl, {
        method: 'POST',
        headers,
        body: request.rawBody ?? JSON.stringify(request.body ?? null)
      });
      const response = await transport.handleRequest(webRequest, { parsedBody: request.body });

      reply.status(response.status);
      response.headers.forEach((value, name) => {
        void reply.header(name, value);
      });
      await reply.send(response.body === null ? '' : await response.text());
    } catch (error) {
      this.logger.error(
        `MCP request failed: ${error instanceof Error ? error.message : 'unknown error'}`
      );
      if (!reply.sent) {
        await reply
          .status(500)
          .header('content-type', 'application/json')
          .send(jsonRpcError(-32603, 'Internal error.'));
      }
    } finally {
      await server.close().catch(() => undefined);
    }
  }

  // Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
  @Get()
  async stream(@Res() reply: FastifyReply): Promise<void> {
    this.config.assertEnabled();
    await reply
      .status(405)
      .header('allow', 'POST')
      .send(jsonRpcError(-32000, 'Method not allowed.'));
  }

  @Delete()
  async end(@Res() reply: FastifyReply): Promise<void> {
    this.config.assertEnabled();
    await reply
      .status(405)
      .header('allow', 'POST')
      .send(jsonRpcError(-32000, 'Method not allowed.'));
  }

  private async authenticate(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<AuthenticatedActor | undefined> {
    const token = bearerToken(request);
    let actor: AuthenticatedActor | undefined;
    if (token !== undefined) {
      try {
        actor = await this.jwt.verifyToken(token);
      } catch {
        actor = undefined;
      }
    }
    if (actor !== undefined) return actor;

    // RFC 9728 / MCP authorization: point the client at our protected resource metadata so it
    // can discover the authorization server and start the OAuth flow.
    const challenge = [
      'Bearer',
      ...(token === undefined ? [] : ['error="invalid_token",']),
      `resource_metadata="${this.config.resourceMetadataUrl}"`
    ].join(' ');
    await reply
      .status(401)
      .header('www-authenticate', challenge)
      .header('content-type', 'application/json')
      .send(
        jsonRpcError(
          -32001,
          token === undefined
            ? 'Sign in to MealDirect to continue.'
            : 'Access token is invalid or expired.'
        )
      );
    return undefined;
  }
}
