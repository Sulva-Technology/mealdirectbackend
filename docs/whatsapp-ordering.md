# WhatsApp ordering

Customers can order food, pay, and track orders from WhatsApp. The channel is built on the Meta
WhatsApp Cloud API and is **off by default** (`WHATSAPP_ENABLED=false`): nothing is exposed and no
messages are sent until it is configured.

## How it works

1. **Sign up / link.** An unknown number that messages the bot gets a one-tap link
   (`<APP_URL_CUSTOMER>/#/whatsapp?code=ABCD2345`) plus the code itself (8 characters, valid
   `WHATSAPP_LINK_CODE_TTL_SECONDS`, default 30 minutes; only its SHA-256 hash is stored). A new
   customer opens the link, creates an account and finishes onboarding, and the app links the number
   automatically (the code is kept in local storage across sign-up). An existing customer is linked
   the moment they sign in. The code can still be typed under _Profile → Order on WhatsApp_
   (`POST /v1/whatsapp/link`).
2. **Order.** The linked customer chats: slot → vendor → menu (with soup and quantity) → cart →
   delivery place (room number for hostels) → priced summary → pay.
   Ordering is for today or any day up to 3 days ahead (_Another day_ in the slot list).
3. **Pay.** _Card_ creates a pending order and replies with the Paystack checkout link.
   _Wallet_ (offered only when the balance covers the order) creates the order already paid. When
   it does not, the summary shows a _Top up wallet_ button (preset amounts or a typed amount) that
   sends a Paystack link and returns to the order. _More options_ at the summary adds a promo code,
   switches to door delivery (`pointDelivery`) or cancels.
4. **Track.** _My orders_ lists the latest orders; tapping one shows its status, the rider
   hand-off code while out for delivery, and _Pay now_ (a fresh Paystack link) while unpaid.
   Order updates (accepted, ready, out for delivery, delivered, ...) are also mirrored from the
   customer's in-app notifications to WhatsApp.
5. **Support.** _Report a problem_ picks an order and a category, takes a description (10 to 2000
   characters) and opens an escalation (`EscalationsService.openEscalation`), the same queue the
   app feeds. The bot also shows `WHATSAPP_SUPPORT_EMAIL`.
6. **Account.** _My account_ changes the name and the default delivery spot. Photos, voice notes and
   locations get a polite reply with a Menu button.

Typed commands work at any point: `hi`, `order`, `orders`, `wallet`, `topup`, `account`, `support`,
`help`, `cancel`, `stop`.

The bot adds no business logic of its own. Pricing, fees, the large-order surcharge, inventory
reservation, availability and cutoffs all come from the existing `OrdersService`,
`PaymentsService` and the catalog SQL functions, so a WhatsApp order is identical to an app order.

## Meta setup (one time)

1. Create a Meta Business account and complete business verification.
2. In the Meta developer dashboard create an app, add the **WhatsApp** product, and attach a phone
   number that is not already registered on the WhatsApp app.
3. Create a **permanent** system-user access token with `whatsapp_business_messaging`.
4. Configure the webhook: callback URL `https://<api-host>/v1/whatsapp/webhook`, verify token = your
   `WHATSAPP_VERIFY_TOKEN`, and subscribe to the **messages** field.
5. Set the environment variables below and redeploy.

| Variable                         | Required when enabled | Purpose                                                                        |
| -------------------------------- | --------------------- | ------------------------------------------------------------------------------ |
| `WHATSAPP_ENABLED`               | -                     | Master switch (default `false`).                                               |
| `WHATSAPP_PHONE_NUMBER_ID`       | yes                   | Phone number id from the dashboard. Webhooks for other numbers are ignored.    |
| `WHATSAPP_ACCESS_TOKEN`          | yes                   | Permanent system-user token used to send messages.                             |
| `WHATSAPP_APP_SECRET`            | yes                   | App secret; verifies `X-Hub-Signature-256` on every delivery.                  |
| `WHATSAPP_VERIFY_TOKEN`          | yes                   | Any string you choose; Meta echoes it during the webhook handshake.            |
| `WHATSAPP_API_VERSION`           | no (`v21.0`)          | Graph API version.                                                             |
| `WHATSAPP_ORDER_UPDATE_TEMPLATE` | no                    | Approved utility template for updates after the free window closes (see Cost). |
| `WHATSAPP_TEMPLATE_LANGUAGE`     | no (`en`)             | Language code of that template.                                                |
| `WHATSAPP_LINK_CODE_TTL_SECONDS` | no (`600`)            | Link code lifetime.                                                            |
| `WHATSAPP_SESSION_TTL_SECONDS`   | no (`3600`)           | Idle time before an unfinished chat order is discarded.                        |

Startup fails with a clear message if `WHATSAPP_ENABLED=true` and any required value is missing.

## Cost model

Replies to a message the customer sent are free inside Meta's 24-hour customer-service window, and
the whole ordering conversation lives inside it. Order-status pushes are sent as plain text **only
inside that window**. Outside it, a push is sent only if `WHATSAPP_ORDER_UPDATE_TEMPLATE` is set
(a paid utility message); otherwise it is skipped, so the default configuration never incurs
per-message charges. The customer still gets the in-app and push notification either way.
Verify current Meta pricing before launch; it changes.

The template body must take exactly one text variable (the update text). Create and get it approved
in Meta Business Manager before setting the variable.

## Security

- **Webhook authenticity** is decided by HMAC-SHA256 over the _exact raw request bytes_
  (`X-Hub-Signature-256`, constant-time compare) before the body is parsed or trusted.
- **Idempotency.** Every inbound message id is stored (`whatsapp_inbound_messages`); redeliveries are
  skipped. Order creation uses `wa-<nonce>-<method>` as its idempotency key, so a double-tapped
  _Pay_ cannot create two orders. Order-status sends are idempotent per notification.
- **Always 2xx after authentication.** A failure inside one message is recorded on that message and
  never turned into a non-2xx that would make Meta redeliver the whole batch.
- **Linking** needs a signed-in customer and a live single-use code. Unknown, expired and reused
  codes return the same error. A number belongs to one customer and a customer to one number.
- **Abuse guard.** More than 30 messages per minute from one number is ignored.
- **Privacy.** Message text is never stored or logged; only ids, types and outcomes are. Admin
  views mask numbers to the first three and last three digits.
- All WhatsApp tables have RLS enabled and no `anon`/`authenticated` grants (service-role only).

## Endpoints

| Method and path                     | Auth         | Purpose                                  |
| ----------------------------------- | ------------ | ---------------------------------------- |
| `GET /v1/whatsapp/webhook`          | verify token | Meta subscription handshake.             |
| `POST /v1/whatsapp/webhook`         | signature    | Inbound messages and delivery statuses.  |
| `GET /v1/whatsapp/link`             | customer     | Link status (`linked`, masked number).   |
| `POST /v1/whatsapp/link` `{ code }` | customer     | Link the number that received the code.  |
| `DELETE /v1/whatsapp/link`          | customer     | Unlink.                                  |
| `GET /v1/admin/whatsapp/overview`   | super admin  | Counts, 24h traffic and recent failures. |

## Frontend work required

The customer app screen is built (`mealuser`: `src/components/WhatsAppView.tsx`, route `#/whatsapp`,
entry on the Profile page). The admin app can still render `GET /v1/admin/whatsapp/overview`.

## Operations

- **Health:** `/v1/admin/whatsapp/overview` shows failed inbound/outbound counts. Delivery status
  webhooks update each outbound message (`sent`, `delivered`, `read`, `failed` + Meta error code).
- **Rate limit:** the API's global per-IP limit (`RATE_LIMIT_MAX`, default 120/min) also covers the
  webhook. Meta delivers from shared addresses, so raise it if a busy campus approaches that.
- **Throughput:** each inbound message is handled inline (a few queries and one send). If volume
  grows, move handling behind the outbox worker; the contracts (`WhatsAppBotService.handle`) are
  already isolated for that.
- **Rollback:** set `WHATSAPP_ENABLED=false`. The webhook then returns 404 and no updates are sent;
  data is retained.

## Not in scope yet

Order customisation beyond soup and quantity (spoons, drinks, custom food; the customer app does not
send them either), special-instruction notes, changing campus from the chat, a WhatsApp message when
a wallet top-up lands, and a conversation inbox for support staff.

## Reaching customers outside the 24-hour window

Wallet top-ups, "your payment failed" and order updates sent after the customer has been quiet for
24 hours need an approved **utility template** (see Cost model). Create one in Meta Business
Manager (one text variable), wait for approval, then set `WHATSAPP_ORDER_UPDATE_TEMPLATE`. Meta
also needs a payment method on the WhatsApp Business Account before it will deliver templates.
