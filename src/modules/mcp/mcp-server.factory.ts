import { Logger } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { AuthenticatedActor } from '../auth/actor-context.js';
import {
  McpToolError,
  supportCategories,
  userFacingMessage,
  type McpOrderingService,
  type SupportCategory
} from './mcp-ordering.service.js';

export const MCP_SERVER_NAME = 'mealdirect';
export const MCP_SERVER_VERSION = '1.0.0';

export const MCP_INSTRUCTIONS = [
  'MealDirect delivers food from campus vendors to students and staff in Nigeria. You are ordering for the signed-in customer. Prices are in Naira (₦).',
  'Typical flow: get_my_account (date, wallet, default delivery spot) -> list_delivery_slots -> browse_menu -> list_delivery_locations -> quote_order -> show the customer the summary and get an explicit yes plus card or wallet -> place_order -> share the paymentUrl for card orders.',
  'Rules: one order is from one vendor. Never call place_order without the customer confirming the exact items, delivery place, time and total from quote_order. Hostel deliveries need a room number: ask, never guess. Never invent ids: use ids returned by the tools.',
  'Payment links are Paystack pages: show them as clickable links. Wallet orders are paid instantly. For order problems use report_order_problem.'
].join('\n');

const uuid = z.uuid();
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
  .describe('Delivery date, YYYY-MM-DD (campus local date).');

const orderShape = {
  date: isoDate,
  slotId: uuid.describe('slotId from list_delivery_slots.'),
  vendorId: uuid.describe('vendorId from browse_menu. One vendor per order.'),
  locationId: uuid.describe('locationId from list_delivery_locations.'),
  roomNumber: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .optional()
    .describe('Room number. Required when the location is a hostel.'),
  doorDelivery: z
    .boolean()
    .optional()
    .describe('true to deliver to the door instead of the usual pickup point (may cost more).'),
  promoCode: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe('Promo code, if the customer has one.'),
  items: z
    .array(
      z.object({
        menuItemId: uuid.describe('menuItemId from browse_menu.'),
        quantity: z.number().int().min(1).max(50),
        soupOptionId: uuid
          .optional()
          .describe('Required when the item requiresSoup: a soupOptionId from the same vendor.')
      })
    )
    .min(1)
    .max(30)
};

function ok(data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data
  };
}

function failed(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

const logger = new Logger('McpTools');

async function run(
  tool: string,
  work: () => Promise<Record<string, unknown>>
): Promise<CallToolResult> {
  try {
    return ok(await work());
  } catch (error) {
    if (!(error instanceof McpToolError)) {
      const status = (error as { getStatus?: () => number }).getStatus?.();
      if (status === undefined || status >= 500) {
        logger.error(
          `MCP tool ${tool} failed: ${error instanceof Error ? error.message : 'unknown error'}`
        );
      }
    }
    return failed(userFacingMessage(error));
  }
}

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

/**
 * One MCP server per request (stateless transport), bound to the authenticated customer. The
 * actor comes from the verified OAuth access token, never from tool arguments.
 */
export function createMealDirectMcpServer(
  ordering: McpOrderingService,
  actor: AuthenticatedActor
): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION, title: 'MealDirect' },
    { instructions: MCP_INSTRUCTIONS, capabilities: { tools: {} } }
  );

  server.registerTool(
    'get_my_account',
    {
      title: 'My MealDirect account',
      description:
        "The customer's name, today's date and ordering window, default delivery spot and wallet balance. Call this first.",
      annotations: readOnly
    },
    () => run('get_my_account', () => ordering.getAccount(actor))
  );

  server.registerTool(
    'list_delivery_slots',
    {
      title: 'Delivery times',
      description:
        'Delivery slots (e.g. lunch, dinner) open for ordering on a date. Defaults to today.',
      inputSchema: { date: isoDate.optional() },
      annotations: readOnly
    },
    ({ date }) => run('list_delivery_slots', () => ordering.listDeliverySlots(actor, date))
  );

  server.registerTool(
    'browse_menu',
    {
      title: 'Browse vendors and menus',
      description:
        'Vendors taking orders for a date and slot, with their available dishes, prices, stock and soup options. Filter by vendorId or a search word (e.g. "jollof").',
      inputSchema: {
        date: isoDate,
        slotId: uuid.describe('slotId from list_delivery_slots.'),
        vendorId: uuid.optional(),
        search: z.string().trim().max(60).optional()
      },
      annotations: readOnly
    },
    (input) => run('browse_menu', () => ordering.browseMenu(actor, input))
  );

  server.registerTool(
    'list_delivery_locations',
    {
      title: 'Delivery locations',
      description:
        'Hostels and departments on the customer campus where food can be delivered, with the default spot.',
      annotations: readOnly
    },
    () => run('list_delivery_locations', () => ordering.listDeliveryLocations(actor))
  );

  server.registerTool(
    'quote_order',
    {
      title: 'Price an order',
      description:
        'Prices a cart exactly as checkout would (food, delivery, packaging, discounts, surcharge) for card and wallet, and returns a quoteId needed by place_order. Does not order anything.',
      inputSchema: orderShape,
      annotations: readOnly
    },
    (input) => run('quote_order', () => ordering.quoteOrder(actor, input))
  );

  server.registerTool(
    'place_order',
    {
      title: 'Place order',
      description:
        'Places the order. ONLY call after the customer has seen the quote_order summary and clearly confirmed. card returns a Paystack paymentUrl to share; wallet pays immediately from the balance. Retrying with the same quoteId and cart never creates a duplicate.',
      inputSchema: {
        ...orderShape,
        quoteId: z.string().min(10).max(64).describe('quoteId from quote_order.'),
        paymentMethod: z.enum(['card', 'wallet']),
        acceptLargeOrderSurcharge: z
          .boolean()
          .optional()
          .describe('Set true only after the customer accepts the large-order surcharge.')
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    (input) => run('place_order', () => ordering.placeOrder(actor, input))
  );

  server.registerTool(
    'get_payment_link',
    {
      title: 'Payment link',
      description: 'A fresh Paystack link for an unpaid (pending_payment) order.',
      inputSchema: { orderId: uuid },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    ({ orderId }) => run('get_payment_link', () => ordering.getPaymentLink(actor, orderId))
  );

  server.registerTool(
    'list_my_orders',
    {
      title: 'My orders',
      description: "The customer's recent orders with status and total, newest first.",
      inputSchema: {
        view: z.enum(['active', 'archived']).optional(),
        limit: z.number().int().min(1).max(30).optional()
      },
      annotations: readOnly
    },
    (input) => run('list_my_orders', () => ordering.listOrders(actor, input))
  );

  server.registerTool(
    'get_order',
    {
      title: 'Track an order',
      description:
        'Full status of one order: items, fees, payment, and the rider hand-off code while it is out for delivery.',
      inputSchema: { orderId: uuid },
      annotations: readOnly
    },
    ({ orderId }) => run('get_order', () => ordering.getOrder(actor, orderId))
  );

  server.registerTool(
    'top_up_wallet',
    {
      title: 'Top up wallet',
      description: 'Creates a Paystack link that adds money to the MealDirect wallet.',
      inputSchema: {
        amountNaira: z.number().positive().max(1_000_000).describe('Amount in Naira, e.g. 5000.')
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    ({ amountNaira }) => run('top_up_wallet', () => ordering.topUpWallet(actor, amountNaira))
  );

  server.registerTool(
    'report_order_problem',
    {
      title: 'Report a problem',
      description: `Opens a support ticket about an order. Categories: ${Object.entries(
        supportCategories
      )
        .map(([key, label]) => `${key} (${label})`)
        .join(', ')}.`,
      inputSchema: {
        orderId: uuid,
        category: z.enum(Object.keys(supportCategories) as [SupportCategory, ...SupportCategory[]]),
        description: z.string().trim().min(10).max(2000).describe("The customer's own words.")
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    (input) => run('report_order_problem', () => ordering.reportProblem(actor, input))
  );

  server.registerTool(
    'set_default_delivery_location',
    {
      title: 'Set default delivery spot',
      description: "Saves the customer's usual delivery location for next time.",
      inputSchema: { locationId: uuid },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    ({ locationId }) =>
      run('set_default_delivery_location', () => ordering.setDefaultLocation(actor, locationId))
  );

  return server;
}
