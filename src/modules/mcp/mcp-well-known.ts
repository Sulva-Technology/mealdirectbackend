import { Inject, Injectable, Logger } from '@nestjs/common';
import type { FastifyInstance, FastifyReply } from 'fastify';

import { McpConfig } from './mcp-config.service.js';

const AS_METADATA_TTL_MS = 10 * 60 * 1000;

/**
 * OAuth discovery documents for AI clients. The protected resource metadata (RFC 9728) is what
 * MCP requires; the authorization server metadata is a cached mirror of Supabase's for clients
 * that still look for it on the resource origin (MCP 2025-03-26 behaviour).
 */
@Injectable()
export class McpWellKnown {
  private readonly logger = new Logger(McpWellKnown.name);
  private cachedAs?: { body: Record<string, unknown>; fetchedAt: number };

  constructor(@Inject(McpConfig) private readonly config: McpConfig) {}

  async authorizationServerMetadata(): Promise<Record<string, unknown> | undefined> {
    const now = Date.now();
    if (this.cachedAs !== undefined && now - this.cachedAs.fetchedAt < AS_METADATA_TTL_MS) {
      return this.cachedAs.body;
    }
    try {
      const response = await fetch(this.config.authorizationServerMetadataUrl, {
        signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) throw new Error(`status ${String(response.status)}`);
      const body = (await response.json()) as Record<string, unknown>;
      this.cachedAs = { body, fetchedAt: now };
      return body;
    } catch (error) {
      this.logger.warn(
        `Authorization server metadata unavailable: ${error instanceof Error ? error.message : 'unknown'}`
      );
      return this.cachedAs?.body;
    }
  }

  /**
   * Registered straight on Fastify (not as a Nest controller) because these must live at the
   * origin root, outside the API prefix, and include a wildcard path.
   */
  register(fastify: FastifyInstance): void {
    const notFound = { error: { code: 'NOT_FOUND', message: 'Not found.' } };
    const resource = async (_request: unknown, reply: FastifyReply): Promise<void> => {
      if (!this.config.enabled) {
        await reply.status(404).send(notFound);
        return;
      }
      await reply
        .header('cache-control', 'public, max-age=300')
        .send(this.config.protectedResourceMetadata());
    };
    fastify.get('/.well-known/oauth-protected-resource', resource);
    fastify.get('/.well-known/oauth-protected-resource/*', resource);

    fastify.get('/.well-known/oauth-authorization-server', async (_request, reply) => {
      if (!this.config.enabled) {
        await reply.status(404).send(notFound);
        return;
      }
      const body = await this.authorizationServerMetadata();
      if (body === undefined) {
        await reply.status(503).send({
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Authorization server metadata is unavailable.'
          }
        });
        return;
      }
      await reply.header('cache-control', 'public, max-age=300').send(body);
    });
  }
}
