# AI assistant ordering (MCP)

Customers can order MealDirect food from the AI assistant they already use (ChatGPT, Claude, and
any other app that supports remote MCP connectors). The API exposes a
[Model Context Protocol](https://modelcontextprotocol.io) server; the customer signs in with their
normal MealDirect account through the Supabase OAuth 2.1 server and approves the connection on
the customer app. The channel is **off by default** (`MCP_ENABLED=false`).

The MCP layer adds no business rules. Availability, cut-offs, pricing, fees, the large-order
surcharge, promos, inventory and payment all go through `OrdersService`, `PaymentsService`,
`WalletsService` and the catalog SQL functions, so an AI order is identical to an app order.

## How it works

1. The customer adds the connector URL `https://<api-host>/v1/mcp` in their AI app.
2. The AI app calls `/v1/mcp`, gets `401` with
   `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/v1/mcp"`,
   reads that document, finds the Supabase authorization server, registers itself (dynamic client
   registration) and starts OAuth with PKCE.
3. Supabase sends the customer to `<APP_URL_CUSTOMER>/oauth/consent?authorization_id=...`. The
   customer signs in (or signs up and finishes onboarding), sees **Connect ChatGPT to
   MealDirect?**, and taps **Allow**. The app calls `GET /v1/oauth/authorizations/:id` and
   `POST /v1/oauth/authorizations/:id/consent`, which forward the customer's own token to Supabase.
4. The AI app receives a Supabase access token and calls MCP tools with it. The API verifies it
   exactly like an app token (`SupabaseJwtService`); the customer is always the token's subject,
   never a tool argument.

## Tools

| Tool                            | What it does                                                        |
| ------------------------------- | ------------------------------------------------------------------- |
| `get_my_account`                | Name, today's date, ordering window, default spot, wallet balance.  |
| `list_delivery_slots`           | Slots open for a date (today up to 3 days ahead).                   |
| `browse_menu`                   | Vendors and dishes for a date and slot; filter by vendor or word.   |
| `list_delivery_locations`       | Hostels and departments on the campus (hostels need a room number). |
| `quote_order`                   | Exact checkout price for card and wallet; returns a `quoteId`.      |
| `place_order`                   | Places the order with a `quoteId`; card returns a Paystack link.    |
| `get_payment_link`              | Fresh Paystack link for an unpaid order.                            |
| `list_my_orders`, `get_order`   | Order list and tracking (hand-off code while out for delivery).     |
| `top_up_wallet`                 | Paystack link to fund the wallet.                                   |
| `report_order_problem`          | Opens an escalation, the same queue the app feeds.                  |
| `set_default_delivery_location` | Saves the usual delivery spot.                                      |

The server's instructions tell the model to show the `quote_order` summary and get an explicit
yes before `place_order`, to ask for hostel room numbers, and never to invent ids.

## Safety

- **No double orders.** `place_order` derives the order idempotency key from the customer, the
  `quoteId` and the cart, so a model that retries after a timeout gets the same order back.
- **Quotes expire** after 30 minutes; the order is re-priced at placement anyway.
- **Large-order surcharge** on card needs `acceptLargeOrderSurcharge: true`, which the model is
  told to set only after the customer agrees.
- **Errors.** Tool failures return a readable message (`isError: true`); 5xx details are logged,
  never sent to the model.
- **Rate limits.** AI platforms share egress IPs, so the global per-IP limiter buckets `/v1/mcp`
  by bearer token, and each customer is capped at `MCP_USER_REQUESTS_PER_MINUTE` (default 60).
- **Audience.** Supabase OAuth tokens carry `aud: authenticated`, the same as app tokens. Any valid
  customer session can call the MCP endpoint, with the same rights it already has in the app.
- **Consent proxy** validates the authorization id format before calling Supabase, and the app
  only redirects to `http(s)` URLs that Supabase returned (Supabase checks them against the
  client's registered redirect URIs).

## Setup (one time)

1. **Supabase → Authentication → OAuth Server:** enable the OAuth 2.1 server, set the
   authorization path to `/oauth/consent` (Site URL must be the customer app, e.g.
   `https://user.mealdirectly.com`), and **allow dynamic client registration** (ChatGPT and Claude
   register themselves).
2. **Recommended:** switch JWT signing to asymmetric keys (Authentication → JWT Keys, RS256 or
   ES256) and set `SUPABASE_JWKS_URL=https://<ref>.supabase.co/auth/v1/.well-known/jwks.json`.
   OpenID ID tokens fail with HS256; access tokens work either way.
3. **API env:** `MCP_ENABLED=true`, `MCP_PUBLIC_BASE_URL=https://<api-host>` and redeploy.
4. **Customer app:** deploy the `mealuser` change (the `/oauth/consent` screen and Profile →
   **Order with ChatGPT or Claude**). Its connector URL is `MEALDIRECT_MCP_URL` in
   `src/utils/aiConnect.ts`; change it if the API host differs.
5. **Test:** `npx @modelcontextprotocol/inspector`, connect to `https://<api-host>/v1/mcp`, sign in,
   call `get_my_account`. Then add the connector in ChatGPT (Settings → Apps & Connectors, developer
   mode) and Claude (Settings → Connectors → Add custom connector).

| Variable                       | Default                  | Purpose                                         |
| ------------------------------ | ------------------------ | ----------------------------------------------- |
| `MCP_ENABLED`                  | `false`                  | Master switch. Off: `/v1/mcp` and metadata 404. |
| `MCP_PUBLIC_BASE_URL`          | required when enabled    | Public API origin used in OAuth metadata.       |
| `MCP_AUTHORIZATION_SERVER_URL` | `<SUPABASE_URL>/auth/v1` | OAuth issuer advertised to AI clients.          |
| `MCP_USER_REQUESTS_PER_MINUTE` | `60`                     | Per-customer cap across all their AI apps.      |

## Endpoints

| Method and path                                      | Auth           | Purpose                                      |
| ---------------------------------------------------- | -------------- | -------------------------------------------- |
| `POST /v1/mcp`                                       | OAuth bearer   | MCP Streamable HTTP (stateless, JSON).       |
| `GET, DELETE /v1/mcp`                                | -              | `405` (no SSE stream, no sessions).          |
| `GET /.well-known/oauth-protected-resource[/v1/mcp]` | public         | RFC 9728 protected resource metadata.        |
| `GET /.well-known/oauth-authorization-server`        | public         | Cached mirror of Supabase's AS metadata.     |
| `GET /v1/oauth/authorizations/:id`                   | signed-in user | Consent screen details (or redirect).        |
| `POST /v1/oauth/authorizations/:id/consent`          | signed-in user | `{ action: approve \| deny }` → redirectUrl. |

## Getting listed

A custom connector works today for any customer who pastes the URL. To appear in ChatGPT's app
directory or Claude's connector directory, submit the server through each platform's review
(they check privacy policy, tool annotations and test credentials). The tools already carry
`readOnlyHint`/`destructiveHint`/`openWorldHint` annotations those reviews ask for.

## Not in scope yet

Rich in-chat UI widgets (ChatGPT Apps SDK components), special-instruction notes, and spoons,
drinks or custom food (the customer app does not send them either).
