import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

const environmentSchema = z.enum(['development', 'test', 'staging', 'production']);

const booleanFromString = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value === 'true');

const optionalSecret = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().min(1).optional()
);

const csvList = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0)
  )
  .pipe(z.array(z.url()));

const defaultCorsOrigins = [
  'https://user.mealdirectly.com',
  'https://vendor.mealdirectly.com',
  'https://rider.mealdirectly.com',
  'https://admin.mealdirectly.com',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://localhost:3003',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:3002',
  'http://127.0.0.1:3003'
].join(',');

const envSchema = z
  .object({
    NODE_ENV: environmentSchema.default('development'),
    APP_NAME: z.string().min(1).default('Meal Direct API'),
    HOST: z.string().min(1).default('0.0.0.0'),
    PORT: z.coerce.number().int().min(0).max(65535).default(4000),
    API_PREFIX: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-/]*$/)
      .default('v1'),
    DATABASE_URL: z.url(),
    DATABASE_SSL: booleanFromString.default(false),
    DATABASE_SSL_REJECT_UNAUTHORIZED: booleanFromString.default(true),
    // PEM CA bundle ("\n" escapes allowed) for verifying the database server cert
    // when it is not signed by a CA in Node's trust store (e.g. Supabase pooler).
    DATABASE_SSL_CA: z.string().min(1).optional(),
    DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
    SUPABASE_URL: z.url(),
    SUPABASE_JWT_ISSUER: z.url(),
    SUPABASE_JWT_AUDIENCE: z.string().min(1).default('authenticated'),
    SUPABASE_ANON_KEY: z.string().min(1),
    SUPABASE_SERVICE_ROLE_KEY: optionalSecret,
    SUPABASE_JWT_SECRET: optionalSecret,
    SUPABASE_JWKS_URL: z.url().optional(),
    // TTL (seconds) for signed read URLs minted over private Storage buckets.
    // 1h balances leak-window against client/CDN cache reuse within a session.
    MEDIA_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().positive().max(604_800).default(3600),
    CORS_ALLOWED_ORIGINS: csvList.default(defaultCorsOrigins.split(',')),
    // Public base URLs of each role's web app. Used to build Supabase auth
    // emailRedirectTo / redirectTo links so confirmation and reset emails land
    // on the correct front-end. Must be allow-listed in supabase auth settings.
    APP_URL_CUSTOMER: z.url().default('https://user.mealdirectly.com'),
    APP_URL_VENDOR: z.url().default('https://vendor.mealdirectly.com'),
    APP_URL_RIDER: z.url().default('https://rider.mealdirectly.com'),
    APP_URL_ADMIN: z.url().default('https://admin.mealdirectly.com'),
    // Fleet partner managers' dashboard. Ships inside the admin web app until it has its own.
    APP_URL_FLEET: z.url().default('https://admin.mealdirectly.com'),
    // Average rider speed for delivery ETAs (straight-line distance x detour / speed).
    // 15 km/h fits bicycles and scooters on campus paths; tune per campus experience.
    RIDER_AVERAGE_SPEED_KMH: z.coerce.number().positive().max(80).default(15),
    LOG_LEVEL: z.enum(['silent', 'debug', 'info', 'warn', 'error']).default('info'),
    BODY_LIMIT_BYTES: z.coerce.number().int().positive().max(10_485_760).default(1_048_576),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    // Stricter limiter for unauthenticated credential endpoints (login/signup/
    // password-reset/refresh). Applied per client IP on top of the global limit
    // to slow password guessing and account-enumeration probing.
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
    AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    // Serves Swagger UI + openapi.json at /docs. Left on by default for
    // dev/staging; set false in production so the API surface isn't publicly mapped.
    ENABLE_API_DOCS: booleanFromString.default(true),
    // Transitional: honor user_metadata.meal_direct_role for self-service roles
    // (customer/vendor/rider) when app_metadata has none. user_metadata is
    // user-editable, so this lets a user self-assign vendor/rider. Keep true ONLY
    // until every user's role is backfilled into app_metadata, then leave false.
    AUTH_ALLOW_USER_METADATA_ROLE_FALLBACK: booleanFromString.default(false),
    REQUEST_ID_HEADER: z.string().min(1).default('x-request-id'),
    TRACE_ID_HEADER: z.string().min(1).default('x-trace-id'),
    RELEASE_VERSION: z.string().min(1).default('local'),
    COMMIT_SHA: z.string().min(1).default('unknown'),
    WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(2000),
    WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(10),
    WORKER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
    RESERVATION_TTL_SECONDS: z.coerce.number().int().positive().default(900),
    DELIVERY_FEE_KOBO: z.coerce.number().int().nonnegative().default(15_000),
    // Flat per-order takeaway/packaging fee (₦200) used when a vendor has no per-vendor
    // override (vendors.service_fee_kobo). Surfaced as serviceFeeKobo on the order quote
    // and order total. Override per environment via SERVICE_FEE_KOBO.
    SERVICE_FEE_KOBO: z.coerce.number().int().nonnegative().default(20_000),
    // Standard order total threshold in kobo (₦2490). Orders whose total exceeds this are
    // allowed only when the customer opts into the large-order surcharge; the surcharge
    // applies to any total above this line. Override via MAX_ORDER_TOTAL_KOBO.
    MAX_ORDER_TOTAL_KOBO: z.coerce.number().int().positive().default(249_000),
    // Large-order surcharge applied to totals above MAX_ORDER_TOTAL_KOBO: a percentage
    // (basis points; 150 = 1.5%) of the pre-surcharge total plus a flat kobo amount (₦100).
    // Mirrors Paystack's own fee tier. Override per environment.
    LARGE_ORDER_SURCHARGE_BPS: z.coerce.number().int().min(0).max(10_000).default(150),
    LARGE_ORDER_SURCHARGE_FLAT_KOBO: z.coerce.number().int().nonnegative().default(10_000),
    PAYSTACK_BASE_URL: z.url().default('https://api.paystack.co'),
    PAYSTACK_SECRET_KEY: optionalSecret,
    PAYSTACK_WEBHOOK_INBOX_MODE: z.enum(['database', 'memory']).default('database'),
    INTERNAL_OPERATIONS_TOKEN: optionalSecret,
    SENTRY_DSN: optionalSecret,
    SENTRY_ENVIRONMENT: z.string().min(1).optional(),
    SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
    RESEND_API_KEY: optionalSecret,
    EMAIL_FROM: z.string().min(1).default('Meal Direct <no-reply@mealdirectly.com>'),
    // Email transport selector. 'resend' (default) keeps the Resend API path.
    // 'smtp' routes all outbound email through an SMTP host (e.g. Gmail SMTP).
    // Resend code is retained; switch between them with MAIL_TRANSPORT.
    MAIL_TRANSPORT: z.enum(['resend', 'smtp']).default('resend'),
    // SMTP host (e.g. smtp.gmail.com). Required when MAIL_TRANSPORT=smtp.
    SMTP_HOST: optionalSecret,
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    // Set 'true' for port 465 / implicit TLS; absent or 'false' uses STARTTLS (port 587).
    SMTP_SECURE: booleanFromString.default(false),
    SMTP_USER: optionalSecret,
    SMTP_PASS: optionalSecret,
    // Overrides EMAIL_FROM for SMTP deliveries. Defaults to EMAIL_FROM.
    SMTP_FROM: optionalSecret,
    FCM_PROJECT_ID: optionalSecret,
    FCM_CLIENT_EMAIL: optionalSecret,
    FCM_PRIVATE_KEY: optionalSecret,
    PAYOUTS_ENABLED: booleanFromString.default(false),
    // Gates the Paystack dedicated-virtual-account path. DVA is not yet enabled on the
    // MealDirect Paystack account; until support approves it this stays false, wallets
    // exist with no account number, and top-ups are funded through a checkout link.
    WALLET_DVA_ENABLED: booleanFromString.default(false),
    // Paystack DVA provider for live traffic. 'test-bank' is the only provider that
    // works in Paystack test mode.
    WALLET_DVA_PROVIDER: z.string().min(1).default('test-bank'),
    // Card/checkout top-ups: add Paystack's processing fee on top so the wallet is credited
    // the full amount the customer chose. Set false to absorb the fee instead.
    WALLET_TOPUP_PASS_FEES: booleanFromString.default(true),
    // MealDirect fee on bank transfers into a customer's dedicated account: basis points
    // (100 = 1%) capped at WALLET_DVA_DEPOSIT_FEE_CAP_KOBO (₦300), deducted from the amount
    // received — mirroring Paystack's DVA charge. Card top-ups are not charged this.
    // BPS 0 disables it; CAP 0 removes the cap.
    WALLET_DVA_DEPOSIT_FEE_BPS: z.coerce.number().int().min(0).max(10_000).default(100),
    WALLET_DVA_DEPOSIT_FEE_CAP_KOBO: z.coerce.number().int().min(0).default(30_000),
    // How often the API re-checks Paystack for dedicated-account transfers whose webhook was
    // missed and credits them (DvaTopupSweepService). 0 disables the inline sweep.
    WALLET_DVA_SWEEP_INTERVAL_MS: z.coerce.number().int().min(0).default(600_000),
    // WhatsApp ordering (Meta WhatsApp Cloud API). Off by default: the webhook and bot only
    // run when WHATSAPP_ENABLED=true AND the four credentials below are set.
    WHATSAPP_ENABLED: booleanFromString.default(false),
    WHATSAPP_PHONE_NUMBER_ID: optionalSecret,
    WHATSAPP_ACCESS_TOKEN: optionalSecret,
    // Meta App Secret: signs every webhook delivery (X-Hub-Signature-256).
    WHATSAPP_APP_SECRET: optionalSecret,
    // Any string you choose; Meta echoes it on the one-time webhook subscription handshake.
    WHATSAPP_VERIFY_TOKEN: optionalSecret,
    WHATSAPP_GRAPH_BASE_URL: z.url().default('https://graph.facebook.com'),
    WHATSAPP_API_VERSION: z
      .string()
      .regex(/^v\d+\.\d+$/)
      .default('v21.0'),
    // Approved utility template used for order updates ONLY when the user's free 24h window
    // has closed. Unset (default) means no paid template is ever sent: updates outside the
    // window are skipped, so the channel stays free. Template body takes one text variable.
    WHATSAPP_ORDER_UPDATE_TEMPLATE: optionalSecret,
    WHATSAPP_TEMPLATE_LANGUAGE: z.string().min(2).default('en'),
    // How long a link code the bot sends stays valid.
    WHATSAPP_LINK_CODE_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(1800),
    // Idle time after which an unfinished chat order (cart, step) is discarded.
    WHATSAPP_SESSION_TTL_SECONDS: z.coerce.number().int().min(300).max(86_400).default(3600),
    // Where customers are pointed for questions the bot cannot answer.
    WHATSAPP_SUPPORT_EMAIL: z.email().default('support@mealdirect.com'),
    // AI assistant ordering (Model Context Protocol). Off by default. When on, ChatGPT, Claude and
    // other MCP clients can connect to <MCP_PUBLIC_BASE_URL>/<API_PREFIX>/mcp and order for a
    // customer who signs in through the Supabase OAuth 2.1 server (see docs/ai-assistant-ordering.md).
    MCP_ENABLED: booleanFromString.default(false),
    // Public origin of this API as AI clients reach it (no trailing slash), e.g.
    // https://api.mealdirectly.com. Used to build the resource URL in OAuth metadata.
    MCP_PUBLIC_BASE_URL: z.url().optional(),
    // OAuth authorization server (issuer) for MCP clients. Defaults to <SUPABASE_URL>/auth/v1.
    MCP_AUTHORIZATION_SERVER_URL: z.url().optional(),
    // Tool calls one customer may make per minute across all their AI clients.
    MCP_USER_REQUESTS_PER_MINUTE: z.coerce.number().int().min(10).max(1000).default(60)
  })
  .superRefine((env, context) => {
    if ((env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') && !env.DATABASE_SSL) {
      context.addIssue({
        code: 'custom',
        path: ['DATABASE_SSL'],
        message: 'DATABASE_SSL must be true outside development and test'
      });
    }
    if (
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') &&
      !env.INTERNAL_OPERATIONS_TOKEN
    ) {
      context.addIssue({
        code: 'custom',
        path: ['INTERNAL_OPERATIONS_TOKEN'],
        message: 'INTERNAL_OPERATIONS_TOKEN must be configured outside development and test'
      });
    }
    if (
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') &&
      !env.SUPABASE_JWT_SECRET &&
      !env.SUPABASE_JWKS_URL
    ) {
      context.addIssue({
        code: 'custom',
        path: ['SUPABASE_JWT_SECRET'],
        message:
          'SUPABASE_JWT_SECRET or SUPABASE_JWKS_URL must be configured outside development and test'
      });
    }
    if (
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') &&
      !env.SUPABASE_SERVICE_ROLE_KEY
    ) {
      context.addIssue({
        code: 'custom',
        path: ['SUPABASE_SERVICE_ROLE_KEY'],
        message:
          'SUPABASE_SERVICE_ROLE_KEY must be configured outside development and test (required to set app_metadata)'
      });
    }
    if (
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') &&
      env.PAYSTACK_WEBHOOK_INBOX_MODE !== 'database'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['PAYSTACK_WEBHOOK_INBOX_MODE'],
        message: 'PAYSTACK_WEBHOOK_INBOX_MODE must be database outside development and test'
      });
    }
    if (env.NODE_ENV === 'production' && env.PAYSTACK_BASE_URL !== 'https://api.paystack.co') {
      context.addIssue({
        code: 'custom',
        path: ['PAYSTACK_BASE_URL'],
        message: 'PAYSTACK_BASE_URL must be https://api.paystack.co in production'
      });
    }
    if (
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') &&
      !env.RESEND_API_KEY &&
      env.MAIL_TRANSPORT !== 'smtp'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['RESEND_API_KEY'],
        message:
          'RESEND_API_KEY must be configured outside development and test (or set MAIL_TRANSPORT=smtp)'
      });
    }
    if (
      (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') &&
      env.MAIL_TRANSPORT === 'smtp' &&
      !env.SMTP_HOST
    ) {
      context.addIssue({
        code: 'custom',
        path: ['SMTP_HOST'],
        message:
          'SMTP_HOST must be configured outside development and test when MAIL_TRANSPORT=smtp'
      });
    }
    if (env.WHATSAPP_ENABLED) {
      for (const key of [
        'WHATSAPP_PHONE_NUMBER_ID',
        'WHATSAPP_ACCESS_TOKEN',
        'WHATSAPP_APP_SECRET',
        'WHATSAPP_VERIFY_TOKEN'
      ] as const) {
        if (env[key] === undefined) {
          context.addIssue({
            code: 'custom',
            path: [key],
            message: `${key} must be configured when WHATSAPP_ENABLED=true`
          });
        }
      }
    }
    if (env.MCP_ENABLED && env.MCP_PUBLIC_BASE_URL === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['MCP_PUBLIC_BASE_URL'],
        message: 'MCP_PUBLIC_BASE_URL must be configured when MCP_ENABLED=true'
      });
    }
    // FCM credentials are optional: when any are absent, createPushSender falls
    // back to a no-op sender so the app boots with push notifications disabled
    // rather than failing environment validation.
  });

export type AppEnvironment = z.infer<typeof envSchema>;

export class EnvironmentValidationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid environment configuration: ${issues.join('; ')}`);
    this.name = 'EnvironmentValidationError';
  }
}

export function loadEnvironmentFiles(nodeEnv = process.env.NODE_ENV ?? 'development'): void {
  loadDotenv({ path: '.env', override: false });
  loadDotenv({ path: `.env.${nodeEnv}`, override: false });
}

export function parseEnvironment(raw: NodeJS.ProcessEnv = process.env): AppEnvironment {
  const result = envSchema.safeParse(raw);

  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.join('.') || 'environment';
      return `${path}: ${issue.message}`;
    });
    throw new EnvironmentValidationError(issues);
  }

  return result.data;
}
