import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../../src/app.factory.js';
import { McpOrderingService, McpToolError } from '../../src/modules/mcp/mcp-ordering.service.js';

const secret = new TextEncoder().encode('test-jwt-secret-at-least-32-characters-long');
const USER_ID = '22222222-2222-4222-8222-222222222222';
const mcpPath = '/v1/mcp';

async function customerToken(): Promise<string> {
  // Shaped like a Supabase OAuth 2.1 access token: no app_metadata, carries client_id.
  return new SignJWT({ email: 'ada@example.com', role: 'authenticated', client_id: 'chatgpt' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(USER_ID)
    .setIssuer('http://127.0.0.1:54321/auth/v1')
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(secret);
}

function rpc(method: string, params: Record<string, unknown> = {}, id = 1): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

const mcpHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream'
});

describe('MCP endpoint (disabled)', () => {
  let app: NestFastifyApplication;

  beforeEach(async () => {
    app = await createApp();
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('is not exposed unless MCP_ENABLED', async () => {
    const post = await app.inject({ method: 'POST', url: mcpPath, payload: {} });
    expect(post.statusCode).toBe(404);
    const metadata = await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-protected-resource/v1/mcp'
    });
    expect(metadata.statusCode).toBe(404);
  });
});

describe('MCP endpoint (enabled)', () => {
  let app: NestFastifyApplication;
  let ordering: McpOrderingService;

  beforeAll(() => {
    process.env.MCP_ENABLED = 'true';
    process.env.MCP_PUBLIC_BASE_URL = 'https://api.example.test';
  });

  afterAll(() => {
    Reflect.deleteProperty(process.env, 'MCP_ENABLED');
    Reflect.deleteProperty(process.env, 'MCP_PUBLIC_BASE_URL');
  });

  beforeEach(async () => {
    app = await createApp();
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    ordering = app.get(McpOrderingService);
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves protected resource metadata at the origin root', async () => {
    for (const url of [
      '/.well-known/oauth-protected-resource/v1/mcp',
      '/.well-known/oauth-protected-resource'
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        resource: 'https://api.example.test/v1/mcp',
        authorization_servers: ['http://127.0.0.1:54321/auth/v1'],
        bearer_methods_supported: ['header']
      });
    }
  });

  it('challenges an unauthenticated client towards OAuth discovery', async () => {
    const response = await app.inject({
      method: 'POST',
      url: mcpPath,
      headers: { 'content-type': 'application/json' },
      payload: rpc('initialize')
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="https://api.example.test/.well-known/oauth-protected-resource/v1/mcp"'
    );
  });

  it('flags an invalid token', async () => {
    const response = await app.inject({
      method: 'POST',
      url: mcpPath,
      headers: mcpHeaders('not-a-jwt'),
      payload: rpc('tools/list')
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toContain('error="invalid_token"');
  });

  it('completes the MCP initialize handshake', async () => {
    const response = await app.inject({
      method: 'POST',
      url: mcpPath,
      headers: mcpHeaders(await customerToken()),
      payload: rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      })
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ result: Record<string, unknown> }>();
    expect(body.result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'mealdirect' },
      capabilities: { tools: {} }
    });
    expect(String(body.result.instructions)).toContain('place_order');
  });

  it('lists the ordering tools', async () => {
    const response = await app.inject({
      method: 'POST',
      url: mcpPath,
      headers: mcpHeaders(await customerToken()),
      payload: rpc('tools/list')
    });
    expect(response.statusCode).toBe(200);
    const names = response
      .json<{ result: { tools: { name: string }[] } }>()
      .result.tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'get_my_account',
        'list_delivery_slots',
        'browse_menu',
        'list_delivery_locations',
        'quote_order',
        'place_order',
        'get_payment_link',
        'list_my_orders',
        'get_order',
        'top_up_wallet',
        'report_order_problem'
      ])
    );
  });

  it('runs a tool as the customer in the token', async () => {
    const spy = vi
      .spyOn(ordering, 'getAccount')
      .mockResolvedValue({ name: 'Ada', today: '2026-12-18' });
    const response = await app.inject({
      method: 'POST',
      url: mcpPath,
      headers: mcpHeaders(await customerToken()),
      payload: rpc('tools/call', { name: 'get_my_account', arguments: {} })
    });
    expect(response.statusCode).toBe(200);
    const result = response.json<{ result: { structuredContent: unknown; isError?: boolean } }>()
      .result;
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ name: 'Ada', today: '2026-12-18' });
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ userId: USER_ID });
  });

  it('returns a readable tool error the model can relay', async () => {
    vi.spyOn(ordering, 'getOrder').mockRejectedValue(new McpToolError('Order was not found.'));
    const response = await app.inject({
      method: 'POST',
      url: mcpPath,
      headers: mcpHeaders(await customerToken()),
      payload: rpc('tools/call', {
        name: 'get_order',
        arguments: { orderId: '33333333-3333-4333-8333-333333333333' }
      })
    });
    const result = response.json<{
      result: { isError: boolean; content: { text: string }[] };
    }>().result;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe('Order was not found.');
  });

  it('rejects malformed tool arguments before touching the service', async () => {
    const spy = vi.spyOn(ordering, 'getOrder');
    const response = await app.inject({
      method: 'POST',
      url: mcpPath,
      headers: mcpHeaders(await customerToken()),
      payload: rpc('tools/call', { name: 'get_order', arguments: { orderId: 'nope' } })
    });
    const body = response.json<{ result?: { isError: boolean }; error?: unknown }>();
    expect(body.result?.isError === true || body.error !== undefined).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('has no standalone SSE stream', async () => {
    const response = await app.inject({
      method: 'GET',
      url: mcpPath,
      headers: { authorization: `Bearer ${await customerToken()}` }
    });
    expect(response.statusCode).toBe(405);
  });
});

describe('OAuth consent proxy', () => {
  let app: NestFastifyApplication;

  beforeEach(async () => {
    app = await createApp();
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('requires a signed-in customer', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/oauth/authorizations/abcdefgh1234'
    });
    expect(response.statusCode).toBe(401);
  });

  it('forwards the customer token to Supabase and normalises the details', async () => {
    const token = await customerToken();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          authorization_id: 'abcdefgh1234',
          redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          scope: 'openid email profile',
          client: { id: 'c1', name: 'ChatGPT', uri: 'https://chatgpt.com', logo_uri: '' },
          user: { id: USER_ID, email: 'ada@example.com' }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const response = await app.inject({
      method: 'GET',
      url: '/v1/oauth/authorizations/abcdefgh1234',
      headers: { authorization: `Bearer ${token}` }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: {
        status: 'needs_consent',
        client: { name: 'ChatGPT', logoUri: null },
        scopes: ['openid', 'email', 'profile']
      }
    });
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe('http://127.0.0.1:54321/auth/v1/oauth/authorizations/abcdefgh1234');
    expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${token}`);
  });

  it('approves and returns the redirect back to the AI app', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ redirect_url: 'https://claude.ai/api/mcp/auth_callback?code=x' }),
        {
          status: 200
        }
      )
    );
    const response = await app.inject({
      method: 'POST',
      url: '/v1/oauth/authorizations/abcdefgh1234/consent',
      headers: {
        authorization: `Bearer ${await customerToken()}`,
        'content-type': 'application/json'
      },
      payload: { action: 'approve' }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      data: { redirectUrl: 'https://claude.ai/api/mcp/auth_callback?code=x' }
    });
    expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)).toEqual({ action: 'approve' });
  });

  it('rejects a malformed authorization id without calling Supabase', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const response = await app.inject({
      method: 'GET',
      url: '/v1/oauth/authorizations/..%2F..%2Fadmin',
      headers: { authorization: `Bearer ${await customerToken()}` }
    });
    expect(response.statusCode).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
