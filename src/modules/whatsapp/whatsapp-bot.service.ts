import { randomUUID } from 'node:crypto';

import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';

import { EnvService } from '../../config/env.service.js';
import type { AuthenticatedActor } from '../auth/actor-context.js';
import type { CreateOrderDto } from '../orders/dto/create-order.dto.js';
import { OrdersService } from '../orders/orders.service.js';
import type { OrderQuote } from '../orders/orders.types.js';
import { EscalationsService } from '../escalations/escalations.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { ProfilesService } from '../profiles/profiles.service.js';
import { WalletsService } from '../wallets/wallets.service.js';
import { WhatsAppLinkService } from './whatsapp-link.service.js';
import { WhatsAppMessenger } from './whatsapp-messenger.service.js';
import { buttons, formatNaira, list, text } from './whatsapp-messages.js';
import { WhatsAppOrderingReadsRepository } from './whatsapp-ordering-reads.repository.js';
import type { WhatsAppOrderingReadsContract } from './whatsapp-ordering-reads.repository.js';
import { WhatsAppRepository } from './whatsapp.repository.js';
import type { WhatsAppRepositoryContract } from './whatsapp.repository.js';
import type {
  CartLine,
  ConversationSession,
  ConversationState,
  CustomerContext,
  InboundMessage,
  OutboundButton,
  OutboundMessage,
  SessionContext
} from './whatsapp.types.js';

const PAGE_SIZE = 9; // 10 list rows max: 9 choices + one "More" row.
const MAX_QUANTITY = 20;
const MAX_ROOM_LENGTH = 32;
const INBOUND_BURST_LIMIT = 30; // messages per minute per number before we go quiet.
const MAX_DAYS_AHEAD = 3; // "another day" offers today plus this many days.
const MAX_NAME_LENGTH = 100;
const MIN_ISSUE_LENGTH = 10; // the escalation API rejects shorter descriptions.
const MAX_ISSUE_LENGTH = 2000;
const TOPUP_PRESETS_KOBO = [100_000, 200_000, 500_000, 1_000_000];

const supportCategories: { key: string; label: string; description: string }[] = [
  { key: 'late', label: 'Order is late', description: 'It has taken too long' },
  { key: 'missing', label: 'Missing or wrong item', description: 'Something is not right' },
  { key: 'quality', label: 'Food quality', description: 'Cold, spoiled or not as described' },
  { key: 'payment', label: 'Payment or refund', description: 'Charged wrongly or need a refund' },
  { key: 'rider', label: 'Rider issue', description: 'Problem with the delivery' },
  { key: 'other', label: 'Something else', description: 'Anything else about this order' }
];

export type BotOutcome = 'ok' | 'ignored';

// Plain-object view of the order DTO (spreading the class type trips lint and would drop its
// prototype; the DTO is only a shape here, never validated again).
type OrderInput = Pick<CreateOrderDto, keyof CreateOrderDto>;

// Parsed intent of one inbound message: a verb (and optional argument) taken from a tapped
// button/row id, a recognised typed command, or raw free text.
type Action = { verb: string; arg?: string } | { verb: 'text'; value: string };

const commandAliases: Record<string, string> = {
  hi: 'home',
  hello: 'home',
  hey: 'home',
  start: 'home',
  home: 'home',
  menu: 'order',
  order: 'order',
  'order food': 'order',
  food: 'order',
  help: 'help',
  '?': 'help',
  orders: 'orders',
  'my orders': 'orders',
  track: 'orders',
  status: 'orders',
  wallet: 'wallet',
  balance: 'wallet',
  'my wallet': 'wallet',
  topup: 'topup',
  'top up': 'topup',
  'top-up': 'topup',
  fund: 'topup',
  'fund wallet': 'topup',
  account: 'account',
  'my account': 'account',
  profile: 'account',
  support: 'support',
  report: 'support',
  complaint: 'support',
  'report a problem': 'support',
  cancel: 'cancel',
  reset: 'cancel',
  clear: 'cancel',
  'start over': 'cancel'
};

export function parseAction(message: InboundMessage): Action {
  if ((message.kind === 'button' || message.kind === 'list') && message.replyId !== null) {
    const separator = message.replyId.indexOf(':');
    return separator === -1
      ? { verb: message.replyId }
      : { verb: message.replyId.slice(0, separator), arg: message.replyId.slice(separator + 1) };
  }

  const value = (message.text ?? '').trim();
  const alias = commandAliases[value.toLowerCase().replace(/[.!]+$/, '')];
  return alias === undefined ? { verb: 'text', value } : { verb: alias };
}

export function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
}

/**
 * Reads an amount the customer typed ("3000", "₦3,000", "2.5k", "1500 naira") as whole kobo.
 * Returns undefined for anything that is not a plain positive amount.
 */
export function parseNairaAmount(input: string): number | undefined {
  const cleaned = input
    .toLowerCase()
    .replace(/[₦,\s]/g, '')
    .replace(/(naira|ngn)$/, '');
  const match = /^(\d+(?:\.\d{1,2})?)(k?)$/.exec(cleaned);
  if (match?.[1] === undefined) return undefined;
  const naira = Number(match[1]) * (match[2] === 'k' ? 1000 : 1);
  const kobo = Math.round(naira * 100);
  return Number.isSafeInteger(kobo) && kobo > 0 ? kobo : undefined;
}

/** "2026-12-09" as "Wed 9 Dec" (the date is already the campus-local calendar day). */
export function describeServiceDate(date: string): string {
  return new Intl.DateTimeFormat('en-NG', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short'
  }).format(new Date(`${date}T12:00:00Z`));
}

const statusLabels: Record<string, string> = {
  pending_payment: 'Awaiting payment',
  paid: 'Paid, waiting for the vendor',
  ready: 'Ready for pickup',
  out_for_delivery: 'On the way',
  delivered: 'Delivered',
  administratively_completed: 'Completed',
  cancelled: 'Cancelled',
  expired: 'Expired (unpaid)',
  refunded: 'Refunded'
};

export function describeCart(cart: readonly CartLine[]): string {
  const lines = cart.map(
    (line) =>
      `• ${String(line.quantity)} × ${line.name}${line.soupName === undefined ? '' : ` (${line.soupName})`} — ${formatNaira(line.unitPriceKobo * line.quantity)}`
  );
  const subtotal = cart.reduce((sum, line) => sum + line.unitPriceKobo * line.quantity, 0);
  return `${lines.join('\n')}\n\nFood subtotal: ${formatNaira(subtotal)}`;
}

function firstName(customer: CustomerContext): string {
  const first = customer.displayName?.trim().split(/\s+/)[0];
  return first === undefined || first.length === 0 ? 'there' : first;
}

function homeMenu(customer: CustomerContext): OutboundMessage {
  return list(`Hi ${firstName(customer)}! 👋 What would you like to do?`, 'Open menu', [
    { id: 'order', title: 'Order food', description: 'Pick a vendor and your meal' },
    { id: 'orders', title: 'My orders', description: 'Track or pay for an order' },
    { id: 'wallet', title: 'Wallet', description: 'Balance and top-up' },
    { id: 'account', title: 'My account', description: 'Your name and delivery spot' },
    { id: 'support', title: 'Report a problem', description: 'Tell our team about an order' },
    { id: 'help', title: 'Help', description: 'What I can do' }
  ]);
}

@Injectable()
export class WhatsAppBotService {
  private readonly logger = new Logger(WhatsAppBotService.name);

  constructor(
    @Inject(WhatsAppRepository) private readonly repository: WhatsAppRepositoryContract,
    @Inject(WhatsAppOrderingReadsRepository) private readonly reads: WhatsAppOrderingReadsContract,
    @Inject(WhatsAppLinkService) private readonly links: WhatsAppLinkService,
    @Inject(WhatsAppMessenger) private readonly messenger: WhatsAppMessenger,
    @Inject(OrdersService)
    private readonly orders: Pick<OrdersService, 'quoteOrder' | 'createOrder' | 'getCustomerOrder'>,
    @Inject(PaymentsService) private readonly payments: Pick<PaymentsService, 'initializePaystack'>,
    @Inject(EnvService) private readonly env: EnvService,
    @Inject(WalletsService)
    private readonly wallets: Pick<WalletsService, 'getWallet' | 'initializeTopup'>,
    @Inject(EscalationsService)
    private readonly escalations: Pick<EscalationsService, 'openEscalation'>,
    @Inject(ProfilesService)
    private readonly profiles: Pick<ProfilesService, 'updateProfile' | 'setDefaultLocation'>
  ) {}

  async handle(message: InboundMessage): Promise<BotOutcome> {
    const contact = await this.repository.upsertContactOnInbound(message.waId, message.profileName);

    if ((await this.repository.countRecentInbound(message.waId, 60)) > INBOUND_BURST_LIMIT) {
      return 'ignored';
    }

    if (message.kind === 'unsupported') {
      await this.say(
        message,
        buttons(
          'I can only read typed messages and button taps for now (no photos, voice notes or locations). Tap below to continue.',
          [{ id: 'home', title: 'Menu' }]
        )
      );
      return 'ok';
    }

    if (message.kind === 'text' && /^(stop|unsubscribe)$/i.test((message.text ?? '').trim())) {
      await this.repository.markOptedOut(message.waId);
      await this.say(
        message,
        text(
          "Okay, you won't get order updates here any more. Message us any time to switch them back on."
        )
      );
      return 'ok';
    }

    if (contact.userId === null) {
      await this.promptLink(message);
      return 'ok';
    }

    const customer = await this.reads.findCustomer(contact.userId);
    if (!customer?.accountActive) {
      await this.say(
        message,
        text('Your MealDirect account is not active. Please contact support in the app.')
      );
      return 'ok';
    }

    try {
      await this.handleLinked(message, customer);
    } catch (error) {
      this.logger.error(`WhatsApp flow error: ${describeError(error)}`);
      await this.say(message, text(this.userFacingError(error)));
    }
    return 'ok';
  }

  // ---- Unlinked ---------------------------------------------------------------------------

  private async promptLink(message: InboundMessage): Promise<void> {
    const { code, ttlMinutes } = await this.links.issueCode(message.waId);
    // The code rides in the link, so a customer who has to create an account first still ends
    // up linked the moment they finish signing up.
    const url = `${this.env.get('APP_URL_CUSTOMER')}/#/whatsapp?code=${code.replace(/[^A-Za-z0-9]/g, '')}`;
    await this.say(
      message,
      text(
        [
          'Welcome to MealDirect! 🍽️',
          '',
          'To order here, connect this WhatsApp to your MealDirect account. New? You can create one in about a minute:',
          `👉 ${url}`,
          '',
          `The link already has your code in it and works for ${String(ttlMinutes)} minutes.`,
          `Prefer to type it? In the app go to Profile → Order on WhatsApp and enter *${code}*.`,
          '',
          'Message me again any time for a fresh link.'
        ].join('\n')
      )
    );
  }

  // ---- Linked: dispatch -------------------------------------------------------------------

  private async handleLinked(message: InboundMessage, customer: CustomerContext): Promise<void> {
    const session: ConversationSession = (await this.repository.getSession(message.waId)) ?? {
      waId: message.waId,
      state: 'idle',
      context: {}
    };
    const action = parseAction(message);
    const run = new FlowRun(this, message, session, customer);

    switch (action.verb) {
      case 'home':
        return run.showHome();
      case 'help':
        return run.showHelp();
      case 'orders':
        return run.showOrders();
      case 'view':
        return run.viewOrder(action.arg);
      case 'payorder':
        return run.payExistingOrder(action.arg);
      case 'wallet':
        return run.showWallet();
      case 'topup':
        return run.startTopup(action.arg);
      case 'resume':
        return run.rerender();
      case 'support':
        return run.startSupport(action.arg);
      case 'cat':
        return run.pickSupportCategory(action.arg);
      case 'account':
        return run.accountAction(action.arg);
      case 'dloc':
        return run.pickDefaultLocation(action.arg);
      case 'opts':
        return run.showOptions(action.arg);
      case 'promo':
        return run.promoAction(action.arg);
      case 'door':
        return run.doorAction(action.arg);
      case 'day':
        return run.pickDay(action.arg);
      case 'cancel':
        return run.cancel();
      case 'order':
        return run.startOrder();
      case 'slot':
        return run.pickSlot(action.arg);
      case 'vendor':
        return run.pickVendor(action.arg);
      case 'menu':
        return run.menuPage(action.arg);
      case 'item':
        return run.pickItem(action.arg);
      case 'soup':
        return run.pickSoup(action.arg);
      case 'qty':
        return run.pickQuantity(action.arg);
      case 'cart':
        return run.cartAction(action.arg);
      case 'loc':
        return run.pickLocation(action.arg);
      case 'pay':
        return run.pay(action.arg);
      case 'text':
        return run.freeText('value' in action ? action.value : '');
      default:
        return run.rerender();
    }
  }

  // ---- Shared plumbing used by FlowRun ----------------------------------------------------

  /** @internal */
  async say(message: InboundMessage, outbound: OutboundMessage): Promise<void> {
    await this.messenger.reply(message.waId, outbound);
  }

  /** @internal */
  async save(session: ConversationSession): Promise<void> {
    await this.repository.saveSession(session, this.env.get('WHATSAPP_SESSION_TTL_SECONDS'));
  }

  /** @internal */
  get deps(): {
    repository: WhatsAppRepositoryContract;
    reads: WhatsAppOrderingReadsContract;
    orders: Pick<OrdersService, 'quoteOrder' | 'createOrder' | 'getCustomerOrder'>;
    payments: Pick<PaymentsService, 'initializePaystack'>;
    env: EnvService;
    wallets: Pick<WalletsService, 'getWallet' | 'initializeTopup'>;
    escalations: Pick<EscalationsService, 'openEscalation'>;
    profiles: Pick<ProfilesService, 'updateProfile' | 'setDefaultLocation'>;
  } {
    return {
      repository: this.repository,
      reads: this.reads,
      orders: this.orders,
      payments: this.payments,
      env: this.env,
      wallets: this.wallets,
      escalations: this.escalations,
      profiles: this.profiles
    };
  }

  /** Maps any thrown error to a message that is safe and useful to show in chat. */
  userFacingError(error: unknown): string {
    if (error instanceof HttpException) {
      const status = error.getStatus();
      const body = error.getResponse();
      const record =
        typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
      if (status === 402) {
        const details = record.details as { shortfallKobo?: unknown } | undefined;
        const shortfall =
          typeof details?.shortfallKobo === 'number'
            ? ` You are short by ${formatNaira(details.shortfallKobo)}.`
            : '';
        return `Your wallet balance is not enough for this order.${shortfall} Choose card instead, or top up in the app.`;
      }
      if (status >= 400 && status < 500 && typeof record.message === 'string') {
        return record.message;
      }
    }
    return 'Something went wrong on our side. Please try again in a moment, or use the app.';
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/**
 * One inbound message being processed. Holds the mutable session so each step reads like the
 * conversation: validate the tap against the current state, change state, render the next
 * prompt, persist. A tap that doesn't fit the current state (an old message, a double tap)
 * never errors: the user is simply shown where they actually are.
 */
class FlowRun {
  private readonly cartLines: CartLine[];

  constructor(
    private readonly bot: WhatsAppBotService,
    private readonly message: InboundMessage,
    private readonly session: ConversationSession,
    private readonly customer: CustomerContext
  ) {
    this.cartLines = session.context.cart ?? [];
  }

  private get ctx(): SessionContext {
    return this.session.context;
  }

  private get deps(): WhatsAppBotService['deps'] {
    return this.bot.deps;
  }

  private async send(outbound: OutboundMessage): Promise<void> {
    await this.bot.say(this.message, outbound);
  }

  private async go(state: ConversationState, patch: Partial<SessionContext> = {}): Promise<void> {
    this.session.state = state;
    this.session.context = { ...this.session.context, ...patch };
    await this.bot.save(this.session);
  }

  private actor(): AuthenticatedActor {
    return {
      userId: this.customer.userId,
      role: 'customer',
      ...(this.customer.email === null ? {} : { email: this.customer.email }),
      ...(this.customer.campusId === null ? {} : { campusId: this.customer.campusId })
    };
  }

  private expectState(...states: ConversationState[]): boolean {
    return states.includes(this.session.state);
  }

  // ---- Simple screens ---------------------------------------------------------------------

  async showHome(): Promise<void> {
    await this.deps.repository.clearSession(this.message.waId);
    await this.send(homeMenu(this.customer));
  }

  async showHelp(): Promise<void> {
    await this.send(
      buttons(
        [
          'Here is what I can do. Type a word or tap a button:',
          '• *order* — order food step by step',
          '• *orders* — track an order, or pay one that is waiting',
          '• *wallet* — see your balance and top up',
          '• *account* — change your name or delivery spot',
          '• *support* — report a problem with an order',
          '• *cancel* — drop the order you are building',
          '• *stop* — turn off order updates here',
          '',
          `Anything else: ${this.deps.env.get('WHATSAPP_SUPPORT_EMAIL')}`
        ].join('\n'),
        [
          { id: 'order', title: 'Order food' },
          { id: 'orders', title: 'My orders' },
          { id: 'support', title: 'Report a problem' }
        ]
      )
    );
  }

  async showOrders(): Promise<void> {
    const recent = await this.deps.reads.recentOrders(this.customer.userId, 5);
    if (recent.length === 0) {
      await this.send(
        buttons("You haven't placed an order yet.", [{ id: 'order', title: 'Order food' }])
      );
      return;
    }
    await this.send(
      list(
        'Your latest orders. Tap one to track it, pay for it or report a problem:',
        'Choose order',
        [
          ...recent.map((order) => ({
            id: `view:${order.id}`,
            title: `#${order.orderNumber} · ${order.vendorName}`,
            description: `${statusLabels[order.status] ?? order.status} · ${formatNaira(order.totalKobo)}`
          })),
          { id: 'order', title: 'Order food', description: 'Start a new order' }
        ]
      )
    );
  }

  async viewOrder(orderId: string | undefined): Promise<void> {
    if (orderId === undefined) return this.showOrders();
    const order = await this.deps.orders.getCustomerOrder(this.actor(), orderId);
    const place = `${order.locationName}${order.roomNumber === null ? '' : `, room ${order.roomNumber}`}`;
    const items = order.items.map(
      (item) =>
        `• ${String(item.quantity)} × ${item.itemName}${item.soupName === null ? '' : ` (${item.soupName})`}`
    );
    const lines = [
      `*Order #${order.orderNumber}* · ${order.vendorDisplayName}`,
      `Status: *${statusLabels[order.orderStatus] ?? order.orderStatus}*`,
      '',
      ...items,
      '',
      `Total: ${formatNaira(order.totalKobo)}`,
      `📍 ${place}`,
      `🕒 ${order.deliverySlotName}`
    ];
    const code = order.deliveryCode ?? order.deliveryHandoff?.code ?? null;
    if (order.orderStatus === 'out_for_delivery' && code !== null) {
      lines.push('', `Give the rider this code on arrival: *${code}*`);
    }
    if (order.orderStatus === 'pending_payment') {
      lines.push('', 'This order is not paid yet. Your food is only held for a short time.');
    }

    const actions: OutboundButton[] =
      order.orderStatus === 'pending_payment'
        ? [
            { id: `payorder:${order.id}`, title: 'Pay now' },
            { id: 'orders', title: 'My orders' }
          ]
        : order.orderStatus === 'expired' || order.orderStatus === 'cancelled'
          ? [
              { id: 'order', title: 'Order again' },
              { id: 'orders', title: 'My orders' }
            ]
          : [
              { id: `support:${order.id}`, title: 'Report a problem' },
              { id: 'orders', title: 'My orders' },
              { id: 'order', title: 'Order again' }
            ];
    await this.send(buttons(lines.join('\n'), actions));
  }

  /** "Pay again": a fresh Paystack link for an order that is still waiting for payment. */
  async payExistingOrder(orderId: string | undefined): Promise<void> {
    if (orderId === undefined) return this.showOrders();
    const checkout = await this.deps.payments.initializePaystack(this.actor(), orderId);
    await this.send(
      text(
        [
          '💳 Here is your payment link:',
          checkout.authorizationUrl,
          '',
          "I'll message you here as soon as payment is confirmed."
        ].join('\n')
      )
    );
  }

  async cancel(): Promise<void> {
    await this.deps.repository.clearSession(this.message.waId);
    await this.send(
      buttons('Okay, I dropped that order. Anything else?', [
        { id: 'order', title: 'Start again' },
        { id: 'orders', title: 'My orders' }
      ])
    );
  }

  async freeText(value: string): Promise<void> {
    if (this.session.state === 'entering_room') return this.enterRoom(value);
    if (this.session.state === 'choosing_quantity') return this.typedQuantity(value);
    if (this.session.state === 'entering_topup') return this.typedTopup(value);
    if (this.session.state === 'entering_promo') return this.typedPromo(value);
    if (this.session.state === 'describing_issue') return this.typedIssue(value);
    if (this.session.state === 'entering_name') return this.typedName(value);
    if (this.session.state === 'idle') return this.showHome();
    await this.send(
      text("I didn't catch that. Please tap one of the options, or type *cancel* to start over.")
    );
    return this.rerender();
  }

  // ---- Order: slot → vendor → menu --------------------------------------------------------

  async startOrder(): Promise<void> {
    const { campusId, campusTimezone } = this.customer;
    if (campusId === null || campusTimezone === null) {
      await this.send(
        text('Please choose your campus in the MealDirect app first, then message me again.')
      );
      return;
    }

    const now = new Date();
    const today = localDate(now, campusTimezone);
    const tomorrow = localDate(new Date(now.getTime() + 86_400_000), campusTimezone);

    let serviceDate = today;
    let slots = await this.deps.reads.listOpenSlots(campusId, today);
    if (slots.length === 0) {
      serviceDate = tomorrow;
      slots = await this.deps.reads.listOpenSlots(campusId, tomorrow);
    }
    if (slots.length === 0) {
      await this.deps.repository.clearSession(this.message.waId);
      await this.send(
        text('No vendors are taking orders right now. Please check back a little later. 🙏')
      );
      return;
    }

    this.session.context = {};
    await this.go('choosing_slot', { campusId, serviceDate, cart: [], nonce: randomUUID() });
    if (slots.length === 1 && slots[0] !== undefined) {
      return this.chooseSlot(slots[0].id, slots[0].name);
    }
    await this.renderSlots();
  }

  private async renderSlots(): Promise<void> {
    const { campusId, serviceDate } = this.ctx;
    if (campusId === undefined || serviceDate === undefined) return this.startOrder();
    const slots = await this.deps.reads.listOpenSlots(campusId, serviceDate);
    if (slots.length === 0) return this.startOrder();
    const when =
      serviceDate === localDate(new Date(), this.customer.campusTimezone ?? 'Africa/Lagos')
        ? 'today'
        : 'tomorrow';
    await this.send(
      list(
        `When should we deliver ${when === 'today' || when === 'tomorrow' ? when : `on ${describeServiceDate(serviceDate)}`}?`,
        'Pick a time',
        [
          ...slots.slice(0, 9).map((slot) => ({
            id: `slot:${slot.id}`,
            title: slot.name,
            description: `Delivery around ${slot.deliveryTime}`
          })),
          { id: 'day:pick', title: '📅 Another day', description: 'Order for a later date' }
        ]
      )
    );
  }

  async pickDay(arg: string | undefined): Promise<void> {
    if (!this.expectState('choosing_slot') || arg === undefined) return this.rerender();
    const { campusId } = this.ctx;
    const timeZone = this.customer.campusTimezone;
    if (campusId === undefined || timeZone === null) return this.startOrder();

    const now = Date.now();
    const days = Array.from({ length: MAX_DAYS_AHEAD + 1 }, (_, offset) =>
      localDate(new Date(now + offset * 86_400_000), timeZone)
    );

    if (arg === 'pick') {
      const rows: { id: string; title: string; description: string }[] = [];
      for (const day of days) {
        const open = await this.deps.reads.listOpenSlots(campusId, day);
        if (open.length > 0) {
          rows.push({
            id: `day:${day}`,
            title: describeServiceDate(day),
            description: `${String(open.length)} delivery time${open.length === 1 ? '' : 's'} open`
          });
        }
      }
      if (rows.length === 0) {
        await this.send(text('No vendors are taking orders on any upcoming day yet.'));
        return this.renderSlots();
      }
      await this.send(list('Which day should we deliver?', 'Choose day', rows));
      return;
    }

    if (!days.includes(arg)) return this.renderSlots();
    if ((await this.deps.reads.listOpenSlots(campusId, arg)).length === 0) {
      await this.send(text('Nothing is open on that day any more. Please pick another.'));
      return this.renderSlots();
    }
    await this.go('choosing_slot', { serviceDate: arg });
    return this.renderSlots();
  }

  async pickSlot(slotId: string | undefined): Promise<void> {
    if (!this.expectState('choosing_slot') || slotId === undefined) return this.rerender();
    const { campusId, serviceDate } = this.ctx;
    if (campusId === undefined || serviceDate === undefined) return this.startOrder();
    const slot = (await this.deps.reads.listOpenSlots(campusId, serviceDate)).find(
      (candidate) => candidate.id === slotId
    );
    if (slot === undefined) {
      await this.send(text('That delivery time just closed. Here are the ones still open:'));
      return this.renderSlots();
    }
    return this.chooseSlot(slot.id, slot.name);
  }

  private async chooseSlot(slotId: string, slotName: string): Promise<void> {
    const { campusId, serviceDate } = this.ctx;
    if (campusId === undefined || serviceDate === undefined) return this.startOrder();
    const vendors = await this.deps.reads.listVendors(campusId, serviceDate, slotId);
    if (vendors.length === 0) {
      await this.send(text('No vendors are available for that time. Please pick another.'));
      await this.go('choosing_slot');
      return this.renderSlots();
    }
    await this.go('choosing_vendor', { slotId, slotName });
    if (vendors.length === 1 && vendors[0] !== undefined) {
      return this.chooseVendor(vendors[0].id, vendors[0].name);
    }
    await this.renderVendors();
  }

  private async renderVendors(): Promise<void> {
    const { campusId, serviceDate, slotId, slotName } = this.ctx;
    if (campusId === undefined || serviceDate === undefined || slotId === undefined)
      return this.startOrder();
    const vendors = await this.deps.reads.listVendors(campusId, serviceDate, slotId);
    await this.send(
      list(
        `Who would you like to order from for the *${slotName ?? 'selected'}* delivery?`,
        'Choose vendor',
        vendors.slice(0, 10).map((vendor) => ({
          id: `vendor:${vendor.id}`,
          title: vendor.name,
          ...(vendor.description === null ? {} : { description: vendor.description })
        }))
      )
    );
  }

  async pickVendor(vendorId: string | undefined): Promise<void> {
    if (!this.expectState('choosing_vendor') || vendorId === undefined) return this.rerender();
    const { campusId, serviceDate, slotId } = this.ctx;
    if (campusId === undefined || serviceDate === undefined || slotId === undefined)
      return this.startOrder();
    const vendor = (await this.deps.reads.listVendors(campusId, serviceDate, slotId)).find(
      (candidate) => candidate.id === vendorId
    );
    if (vendor === undefined) {
      await this.send(text('That vendor is no longer available for this time.'));
      return this.renderVendors();
    }
    return this.chooseVendor(vendor.id, vendor.name);
  }

  private async chooseVendor(vendorId: string, vendorName: string): Promise<void> {
    await this.go('browsing_menu', { vendorId, vendorName, menuPage: 0, cart: [] });
    await this.renderMenu();
  }

  private async renderMenu(): Promise<void> {
    const { campusId, serviceDate, slotId, vendorId, vendorName } = this.ctx;
    if (
      campusId === undefined ||
      serviceDate === undefined ||
      slotId === undefined ||
      vendorId === undefined
    ) {
      return this.startOrder();
    }
    const menu = await this.deps.reads.listMenu(campusId, serviceDate, slotId, vendorId);
    if (menu.length === 0) {
      await this.send(
        text(`${vendorName ?? 'This vendor'} has nothing left for this time. Let me take you back.`)
      );
      await this.go('choosing_vendor');
      return this.renderVendors();
    }

    const pages = Math.ceil(menu.length / PAGE_SIZE);
    const page = Math.min(this.ctx.menuPage ?? 0, pages - 1);
    const slice = menu.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    const rows = slice.map((item) => ({
      id: `item:${item.id}`,
      title: item.name,
      description: `${formatNaira(item.priceKobo)}${
        item.remainingQuantity !== null && item.remainingQuantity <= 5
          ? ` · only ${String(item.remainingQuantity)} left`
          : ''
      }`
    }));
    if (pages > 1) {
      rows.push({
        id: 'menu:more',
        title: page + 1 < pages ? 'More items ➡️' : '⬅️ Back to start',
        description: `Page ${String(page + 1)} of ${String(pages)}`
      });
    }
    const hasCart = this.cartLines.length > 0;
    await this.send(
      list(
        `*${vendorName ?? 'Menu'}*${hasCart ? '\nTap an item to add it to your order.' : '\nWhat would you like?'}`,
        'View menu',
        rows
      )
    );
  }

  async menuPage(arg: string | undefined): Promise<void> {
    if (!this.expectState('browsing_menu') || arg !== 'more') return this.rerender();
    const { campusId, serviceDate, slotId, vendorId } = this.ctx;
    if (
      campusId === undefined ||
      serviceDate === undefined ||
      slotId === undefined ||
      vendorId === undefined
    ) {
      return this.startOrder();
    }
    const menu = await this.deps.reads.listMenu(campusId, serviceDate, slotId, vendorId);
    const pages = Math.max(1, Math.ceil(menu.length / PAGE_SIZE));
    const next = ((this.ctx.menuPage ?? 0) + 1) % pages;
    await this.go('browsing_menu', { menuPage: next });
    await this.renderMenu();
  }

  async pickItem(itemId: string | undefined): Promise<void> {
    if (!this.expectState('browsing_menu', 'cart') || itemId === undefined) return this.rerender();
    const { campusId, serviceDate, slotId, vendorId } = this.ctx;
    if (
      campusId === undefined ||
      serviceDate === undefined ||
      slotId === undefined ||
      vendorId === undefined
    ) {
      return this.startOrder();
    }
    const item = (await this.deps.reads.listMenu(campusId, serviceDate, slotId, vendorId)).find(
      (candidate) => candidate.id === itemId
    );
    if (item === undefined) {
      await this.send(text('Sorry, that item just ran out.'));
      return this.renderMenu();
    }

    const pending = {
      menuItemId: item.id,
      name: item.name,
      unitPriceKobo: item.priceKobo,
      requiresSoup: item.requiresSoup
    };
    if (item.requiresSoup) {
      const soups = await this.deps.reads.listSoups(vendorId);
      if (soups.length === 0) {
        await this.send(
          text(`Sorry, ${item.name} can't be ordered right now (no soup available).`)
        );
        return this.renderMenu();
      }
      await this.go('choosing_soup', { pending });
      return this.renderSoups();
    }
    await this.go('choosing_quantity', { pending });
    await this.renderQuantity();
  }

  private async renderSoups(): Promise<void> {
    const { vendorId, pending } = this.ctx;
    if (vendorId === undefined || pending === undefined) return this.renderMenu();
    const soups = await this.deps.reads.listSoups(vendorId);
    await this.send(
      list(
        `Which soup would you like with your *${pending.name}*?`,
        'Choose soup',
        soups.slice(0, 10).map((soup) => ({
          id: `soup:${soup.id}`,
          title: soup.name
        }))
      )
    );
  }

  async pickSoup(soupId: string | undefined): Promise<void> {
    if (!this.expectState('choosing_soup') || soupId === undefined) return this.rerender();
    const { vendorId, pending } = this.ctx;
    if (vendorId === undefined || pending === undefined) return this.renderMenu();
    const soup = (await this.deps.reads.listSoups(vendorId)).find(
      (candidate) => candidate.id === soupId
    );
    if (soup === undefined) {
      await this.send(text("That soup isn't available any more."));
      return this.renderSoups();
    }
    await this.go('choosing_quantity', {
      pending: { ...pending, soupOptionId: soup.id, soupName: soup.name }
    });
    await this.renderQuantity();
  }

  private async renderQuantity(): Promise<void> {
    const pending = this.ctx.pending;
    if (pending === undefined) return this.renderMenu();
    await this.send(
      buttons(
        `How many *${pending.name}* (${formatNaira(pending.unitPriceKobo)} each)? Tap a number, or type one (up to ${String(MAX_QUANTITY)}).`,
        [
          { id: 'qty:1', title: '1' },
          { id: 'qty:2', title: '2' },
          { id: 'qty:3', title: '3' }
        ]
      )
    );
  }

  async pickQuantity(arg: string | undefined): Promise<void> {
    if (!this.expectState('choosing_quantity')) return this.rerender();
    return this.addPending(Number(arg));
  }

  private async typedQuantity(value: string): Promise<void> {
    if (!/^\d{1,2}$/.test(value.trim())) {
      await this.send(text(`Please send a number between 1 and ${String(MAX_QUANTITY)}.`));
      return;
    }
    return this.addPending(Number(value.trim()));
  }

  private async addPending(quantity: number): Promise<void> {
    const pending = this.ctx.pending;
    if (pending === undefined) return this.renderMenu();
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      await this.send(text(`Please choose a quantity between 1 and ${String(MAX_QUANTITY)}.`));
      return;
    }

    const cart = [...this.cartLines];
    const existing = cart.find(
      (line) => line.menuItemId === pending.menuItemId && line.soupOptionId === pending.soupOptionId
    );
    if (existing === undefined) {
      cart.push({
        menuItemId: pending.menuItemId,
        name: pending.name,
        unitPriceKobo: pending.unitPriceKobo,
        quantity,
        ...(pending.soupOptionId === undefined ? {} : { soupOptionId: pending.soupOptionId }),
        ...(pending.soupName === undefined ? {} : { soupName: pending.soupName })
      });
    } else {
      existing.quantity = Math.min(MAX_QUANTITY, existing.quantity + quantity);
    }

    const { pending: _consumed, ...rest } = this.ctx;
    void _consumed;
    this.session.context = rest;
    await this.go('cart', { cart });
    this.cartLines.splice(0, this.cartLines.length, ...cart);
    await this.renderCart(`Added ${String(quantity)} × ${pending.name} ✅`);
  }

  // ---- Cart → delivery place --------------------------------------------------------------

  private async renderCart(prefix?: string): Promise<void> {
    if (this.cartLines.length === 0) return this.renderMenu();
    await this.send(
      buttons(
        `${prefix === undefined ? '' : `${prefix}\n\n`}Your order from *${this.ctx.vendorName ?? 'the vendor'}*:\n\n${describeCart(this.cartLines)}`,
        [
          { id: 'cart:checkout', title: 'Checkout' },
          { id: 'cart:add', title: 'Add more' },
          { id: 'cart:clear', title: 'Clear order' }
        ]
      )
    );
  }

  async cartAction(arg: string | undefined): Promise<void> {
    if (!this.expectState('cart')) return this.rerender();
    if (arg === 'add') {
      await this.go('browsing_menu', { menuPage: 0 });
      return this.renderMenu();
    }
    if (arg === 'clear') {
      await this.go('browsing_menu', { cart: [], menuPage: 0 });
      this.cartLines.length = 0;
      await this.send(text('Order cleared. Let’s start fresh.'));
      return this.renderMenu();
    }
    if (arg === 'checkout') return this.beginCheckout();
    return this.rerender();
  }

  private async beginCheckout(): Promise<void> {
    const campusId = this.ctx.campusId;
    if (campusId === undefined) return this.startOrder();

    const preferred = this.customer.defaultLocationId;
    if (preferred !== null && this.ctx.locationId === undefined) {
      const location = await this.deps.reads.findLocation(campusId, preferred);
      if (location !== undefined) {
        await this.go('choosing_location', { locationPage: 0 });
        await this.send(
          buttons(`Deliver to *${location.name}*?`, [
            { id: `loc:${location.id}`, title: 'Yes, deliver there' },
            { id: 'loc:pick', title: 'Somewhere else' }
          ])
        );
        return;
      }
    }
    await this.go('choosing_location', { locationPage: 0 });
    await this.renderLocations();
  }

  private async renderLocations(): Promise<void> {
    const campusId = this.ctx.campusId;
    if (campusId === undefined) return this.startOrder();
    const locations = await this.deps.reads.listLocations(campusId);
    if (locations.length === 0) {
      await this.send(
        text('No delivery locations are set up for your campus yet. Please use the app.')
      );
      return;
    }
    const pages = Math.ceil(locations.length / PAGE_SIZE);
    const page = Math.min(this.ctx.locationPage ?? 0, pages - 1);
    const rows = locations.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((location) => ({
      id: `loc:${location.id}`,
      title: location.name,
      description: location.type === 'hostel' ? 'Hostel' : 'Department'
    }));
    if (pages > 1) {
      rows.push({
        id: 'loc:more',
        title: 'More places ➡️',
        description: `Page ${String(page + 1)} of ${String(pages)}`
      });
    }
    await this.send(list('Where should we deliver?', 'Choose place', rows));
  }

  async pickLocation(arg: string | undefined): Promise<void> {
    if (!this.expectState('choosing_location') || arg === undefined) return this.rerender();
    const campusId = this.ctx.campusId;
    if (campusId === undefined) return this.startOrder();

    if (arg === 'pick') {
      await this.go('choosing_location', { locationPage: 0 });
      return this.renderLocations();
    }
    if (arg === 'more') {
      const total = (await this.deps.reads.listLocations(campusId)).length;
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      await this.go('choosing_location', {
        locationPage: ((this.ctx.locationPage ?? 0) + 1) % pages
      });
      return this.renderLocations();
    }

    const location = await this.deps.reads.findLocation(campusId, arg);
    if (location === undefined) {
      await this.send(text("I couldn't find that place. Please pick from the list."));
      return this.renderLocations();
    }
    const { roomNumber: _stale, ...rest } = this.ctx;
    void _stale;
    this.session.context = rest;
    await this.go(location.type === 'hostel' ? 'entering_room' : 'confirming', {
      locationId: location.id,
      locationName: location.name,
      locationType: location.type
    });
    if (location.type === 'hostel') {
      await this.send(text(`What is your room number in *${location.name}*?`));
      return;
    }
    return this.renderSummary();
  }

  private async enterRoom(value: string): Promise<void> {
    const room = value.trim();
    if (room.length === 0 || room.length > MAX_ROOM_LENGTH) {
      await this.send(
        text(`Please send your room number (up to ${String(MAX_ROOM_LENGTH)} characters).`)
      );
      return;
    }
    await this.go('confirming', { roomNumber: room });
    return this.renderSummary();
  }

  // ---- Summary → payment ------------------------------------------------------------------

  private buildOrder(
    paymentMethod: 'paystack' | 'wallet',
    promoCode: string | undefined = this.ctx.promoCode
  ): OrderInput | undefined {
    const { campusId, vendorId, serviceDate, slotId, locationId, roomNumber, pointDelivery } =
      this.ctx;
    if (
      campusId === undefined ||
      vendorId === undefined ||
      serviceDate === undefined ||
      slotId === undefined ||
      locationId === undefined ||
      this.cartLines.length === 0
    ) {
      return undefined;
    }
    return {
      campusId,
      vendorId,
      serviceDate,
      deliverySlotId: slotId,
      locationId,
      paymentMethod,
      ...(roomNumber === undefined ? {} : { roomNumber }),
      ...(promoCode === undefined ? {} : { promotionCode: promoCode }),
      ...(pointDelivery === true ? { pointDelivery: true } : {}),
      items: this.cartLines.map((line) => ({
        menuItemId: line.menuItemId,
        quantity: line.quantity,
        ...(line.soupOptionId === undefined ? {} : { soupOptionId: line.soupOptionId })
      }))
    };
  }

  private async renderSummary(): Promise<void> {
    const cardOrder = this.buildOrder('paystack');
    if (cardOrder === undefined) return this.startOrder();

    let cardQuote: OrderQuote;
    try {
      cardQuote = await this.deps.orders.quoteOrder(this.actor(), cardOrder);
    } catch (error) {
      // A rejected promo code must not trap the customer at the summary.
      if (this.ctx.promoCode !== undefined) {
        this.dropContext('promoCode');
        await this.send(text(`${this.bot.userFacingError(error)} I removed the promo code.`));
        await this.go('confirming');
        return this.renderSummary();
      }
      await this.send(text(this.bot.userFacingError(error)));
      await this.go('cart');
      return this.renderCart();
    }

    const balance = await this.deps.reads.walletBalanceKobo(this.customer.userId);
    let walletQuote: OrderQuote | undefined;
    const walletOrder = this.buildOrder('wallet');
    if (balance > 0 && walletOrder !== undefined) {
      try {
        walletQuote = await this.deps.orders.quoteOrder(this.actor(), walletOrder);
      } catch {
        walletQuote = undefined;
      }
    }
    const canUseWallet = walletQuote !== undefined && balance >= walletQuote.totalKobo;

    const place = `${this.ctx.locationName ?? ''}${this.ctx.roomNumber === undefined ? '' : `, room ${this.ctx.roomNumber}`}`;
    const fees = [
      `Food: ${formatNaira(cardQuote.foodSubtotalKobo)}`,
      `Delivery: ${formatNaira(cardQuote.deliveryFeeKobo)}${this.ctx.pointDelivery === true ? ' (to your door)' : ''}`,
      ...(cardQuote.serviceFeeKobo > 0
        ? [`Packaging: ${formatNaira(cardQuote.serviceFeeKobo)}`]
        : []),
      ...(cardQuote.discountKobo > 0
        ? [`Promo ${this.ctx.promoCode ?? ''}: -${formatNaira(cardQuote.discountKobo)}`]
        : []),
      ...(cardQuote.largeOrderSurchargeKobo > 0
        ? [`Large-order card fee: ${formatNaira(cardQuote.largeOrderSurchargeKobo)}`]
        : [])
    ];
    const totals =
      canUseWallet && walletQuote !== undefined && walletQuote.totalKobo !== cardQuote.totalKobo
        ? `*Total: ${formatNaira(cardQuote.totalKobo)}* by card, or *${formatNaira(walletQuote.totalKobo)}* from your wallet`
        : `*Total: ${formatNaira(cardQuote.totalKobo)}*`;
    const walletLine = canUseWallet
      ? `💰 Wallet balance: ${formatNaira(balance)}`
      : `💰 Wallet balance: ${formatNaira(balance)} (not enough for this order)`;

    await this.send(
      buttons(
        [
          `Almost done! Here's your order from *${this.ctx.vendorName ?? ''}*:`,
          '',
          describeCart(this.cartLines),
          '',
          fees.join('\n'),
          totals,
          '',
          `📍 ${place}`,
          `🕒 ${this.ctx.slotName ?? ''}`,
          walletLine
        ].join('\n'),
        [
          { id: 'pay:card', title: 'Pay with card' },
          canUseWallet
            ? { id: 'pay:wallet', title: 'Pay from wallet' }
            : { id: 'topup', title: 'Top up wallet' },
          { id: 'opts', title: 'More options' }
        ]
      )
    );
  }

  /** Drops one optional context key (the context is rebuilt without it). */
  private dropContext(key: keyof SessionContext): void {
    const rest: Record<string, unknown> = { ...this.session.context };
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- key is a typed SessionContext field
    delete rest[key];
    this.session.context = rest;
  }

  // ---- Summary extras: promo code and door delivery ---------------------------------------

  async showOptions(arg: string | undefined): Promise<void> {
    void arg;
    if (!this.expectState('confirming')) return this.rerender();
    await this.send(
      list('What would you like to change?', 'Choose', [
        this.ctx.promoCode === undefined
          ? { id: 'promo:add', title: 'Add promo code', description: 'Have a discount code?' }
          : {
              id: 'promo:remove',
              title: 'Remove promo code',
              description: `Currently using ${this.ctx.promoCode}`
            },
        this.ctx.pointDelivery === true
          ? { id: 'door:off', title: 'Use the pickup point', description: 'No door-delivery fee' }
          : {
              id: 'door:on',
              title: 'Deliver to my door',
              description: 'Adds the door-delivery fee'
            },
        { id: 'resume', title: 'Back to my order', description: 'Return to the summary' },
        { id: 'cancel', title: 'Cancel order', description: 'Drop this order' }
      ])
    );
  }

  async promoAction(arg: string | undefined): Promise<void> {
    if (!this.expectState('confirming')) return this.rerender();
    if (arg === 'add') {
      await this.go('entering_promo');
      await this.send(text('Type your promo code. (Send *cancel* to start over.)'));
      return;
    }
    if (arg === 'remove') {
      this.dropContext('promoCode');
      await this.go('confirming');
      return this.renderSummary();
    }
    return this.rerender();
  }

  private async typedPromo(value: string): Promise<void> {
    const code = value.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,32}$/.test(code)) {
      await this.send(text('That does not look like a promo code. Please type it again.'));
      return;
    }
    const order = this.buildOrder('paystack', code);
    if (order === undefined) return this.startOrder();
    let quote: OrderQuote;
    try {
      quote = await this.deps.orders.quoteOrder(this.actor(), order);
    } catch (error) {
      await this.send(text(this.bot.userFacingError(error)));
      await this.go('confirming');
      return this.renderSummary();
    }
    if (quote.discountKobo <= 0) {
      await this.send(text(`Code *${code}* does not give a discount on this order.`));
      await this.go('confirming');
      return this.renderSummary();
    }
    await this.go('confirming', { promoCode: code });
    await this.send(
      text(`🎉 Code *${code}* applied: you save ${formatNaira(quote.discountKobo)}.`)
    );
    return this.renderSummary();
  }

  async doorAction(arg: string | undefined): Promise<void> {
    if (!this.expectState('confirming') || (arg !== 'on' && arg !== 'off')) return this.rerender();
    await this.go('confirming', { pointDelivery: arg === 'on' });
    return this.renderSummary();
  }

  // ---- Wallet -----------------------------------------------------------------------------

  async showWallet(): Promise<void> {
    const wallet = await this.deps.wallets.getWallet(this.actor());
    await this.send(
      buttons(
        [
          `💰 *Wallet balance: ${formatNaira(wallet.balanceKobo)}*`,
          '',
          `Top up from ${formatNaira(wallet.minTopupKobo)}. Paying from your wallet is instant.`
        ].join('\n'),
        [
          { id: 'topup', title: 'Top up wallet' },
          { id: 'order', title: 'Order food' },
          { id: 'home', title: 'Menu' }
        ]
      )
    );
  }

  async startTopup(arg: string | undefined): Promise<void> {
    if (arg !== undefined && /^\d+$/.test(arg)) return this.createTopup(Number(arg));
    if (arg === 'other') {
      await this.beginTopupTyping();
      return;
    }
    await this.send(
      list('How much would you like to add to your wallet?', 'Choose amount', [
        ...TOPUP_PRESETS_KOBO.map((kobo) => ({
          id: `topup:${String(kobo)}`,
          title: formatNaira(kobo)
        })),
        { id: 'topup:other', title: 'Another amount', description: 'Type your own amount' }
      ])
    );
  }

  private async beginTopupTyping(): Promise<void> {
    const resumeTo = this.session.state === 'confirming' ? 'confirming' : undefined;
    await this.go('entering_topup', resumeTo === undefined ? {} : { topupReturn: resumeTo });
    await this.send(text('How much do you want to add? Type an amount, for example *3000*.'));
  }

  private async typedTopup(value: string): Promise<void> {
    const kobo = parseNairaAmount(value);
    if (kobo === undefined) {
      await this.send(text('Please type just the amount in naira, for example *3000*.'));
      return;
    }
    return this.createTopup(kobo);
  }

  private async createTopup(amountKobo: number): Promise<void> {
    const returnTo =
      this.ctx.topupReturn ?? (this.session.state === 'confirming' ? 'confirming' : undefined);
    const checkout = await this.deps.wallets.initializeTopup(this.actor(), amountKobo);
    if (returnTo === 'confirming') {
      this.dropContext('topupReturn');
      await this.go('confirming');
    } else {
      await this.deps.repository.clearSession(this.message.waId);
    }
    await this.send(
      buttons(
        [
          `💳 Add ${formatNaira(checkout.amountKobo)} to your wallet:`,
          checkout.authorizationUrl,
          '',
          checkout.feeKobo > 0
            ? `You will pay ${formatNaira(checkout.chargeKobo)} (includes a ${formatNaira(checkout.feeKobo)} card fee).`
            : '',
          "Once it's paid, tap below."
        ]
          .filter((line, index, all) => line.length > 0 || index < all.length - 1)
          .join('\n'),
        returnTo === 'confirming'
          ? [
              { id: 'resume', title: 'Back to my order' },
              { id: 'wallet', title: 'Wallet balance' }
            ]
          : [
              { id: 'wallet', title: 'Wallet balance' },
              { id: 'order', title: 'Order food' }
            ]
      )
    );
  }

  // ---- Support ----------------------------------------------------------------------------

  async startSupport(orderId: string | undefined): Promise<void> {
    if (orderId === undefined) {
      const recent = await this.deps.reads.recentOrders(this.customer.userId, 5);
      if (recent.length === 0) {
        await this.send(
          buttons(
            `You have no orders to report yet. For anything else, email ${this.deps.env.get('WHATSAPP_SUPPORT_EMAIL')}.`,
            [{ id: 'order', title: 'Order food' }]
          )
        );
        return;
      }
      await this.send(
        list(
          'Which order is this about?',
          'Choose order',
          recent.map((order) => ({
            id: `support:${order.id}`,
            title: `#${order.orderNumber} · ${order.vendorName}`,
            description: `${statusLabels[order.status] ?? order.status} · ${formatNaira(order.totalKobo)}`
          }))
        )
      );
      return;
    }
    const order = await this.deps.orders.getCustomerOrder(this.actor(), orderId);
    this.session.context = {};
    await this.go('choosing_support_category', {
      supportOrderId: order.id,
      supportOrderNumber: order.orderNumber
    });
    return this.renderSupportCategories();
  }

  private async renderSupportCategories(): Promise<void> {
    await this.send(
      list(
        `What went wrong with order #${this.ctx.supportOrderNumber ?? ''}?`,
        'Choose problem',
        supportCategories.map((category) => ({
          id: `cat:${category.key}`,
          title: category.label,
          description: category.description
        }))
      )
    );
  }

  async pickSupportCategory(key: string | undefined): Promise<void> {
    if (!this.expectState('choosing_support_category')) return this.rerender();
    const category = supportCategories.find((entry) => entry.key === key);
    if (category === undefined) return this.rerender();
    await this.go('describing_issue', { supportCategory: category.label });
    await this.send(
      text(
        `Tell me what happened in a sentence or two (at least ${String(MIN_ISSUE_LENGTH)} characters). Our team will review it.`
      )
    );
  }

  private async typedIssue(value: string): Promise<void> {
    const description = value.trim();
    const { supportOrderId, supportOrderNumber, supportCategory } = this.ctx;
    if (supportOrderId === undefined || supportCategory === undefined) return this.showHome();
    if (description.length < MIN_ISSUE_LENGTH) {
      await this.send(
        text(`Please add a little more detail (at least ${String(MIN_ISSUE_LENGTH)} characters).`)
      );
      return;
    }
    if (description.length > MAX_ISSUE_LENGTH) {
      await this.send(
        text(`That is a bit long. Please keep it under ${String(MAX_ISSUE_LENGTH)} characters.`)
      );
      return;
    }
    await this.deps.escalations.openEscalation(this.actor(), supportOrderId, {
      category: supportCategory,
      description
    });
    await this.deps.repository.clearSession(this.message.waId);
    await this.send(
      buttons(
        `✅ Thanks. I passed your report on order #${supportOrderNumber ?? ''} to our team. They will follow up. You can also email ${this.deps.env.get('WHATSAPP_SUPPORT_EMAIL')}.`,
        [
          { id: 'orders', title: 'My orders' },
          { id: 'home', title: 'Menu' }
        ]
      )
    );
  }

  // ---- Account: name and default delivery spot --------------------------------------------

  async accountAction(arg: string | undefined): Promise<void> {
    if (arg === 'name') {
      await this.go('entering_name');
      await this.send(text('What name should we use for you? Type your first and last name.'));
      return;
    }
    if (arg === 'spot') {
      if (this.customer.campusId === null) {
        await this.send(text('Please pick your campus in the app first.'));
        return;
      }
      await this.go('choosing_default_location', { accountLocationPage: 0 });
      return this.renderDefaultLocations();
    }
    let spot = 'not set';
    if (this.customer.campusId !== null && this.customer.defaultLocationId !== null) {
      const location = await this.deps.reads.findLocation(
        this.customer.campusId,
        this.customer.defaultLocationId
      );
      if (location !== undefined) spot = location.name;
    }
    await this.send(
      buttons(
        [
          '👤 *Your account*',
          `Name: ${this.customer.displayName ?? 'not set'}`,
          `Delivery spot: ${spot}`
        ].join('\n'),
        [
          { id: 'account:name', title: 'Change name' },
          { id: 'account:spot', title: 'Change delivery spot' },
          { id: 'home', title: 'Menu' }
        ]
      )
    );
  }

  private async typedName(value: string): Promise<void> {
    const name = value.trim().replace(/\s+/g, ' ');
    if (name.length === 0 || name.length > MAX_NAME_LENGTH) {
      await this.send(text(`Please type your name (up to ${String(MAX_NAME_LENGTH)} characters).`));
      return;
    }
    const [first, ...rest] = name.split(' ');
    await this.deps.profiles.updateProfile(this.actor(), {
      ...(first === undefined ? {} : { firstName: first }),
      lastName: rest.length === 0 ? null : rest.join(' '),
      displayName: name
    });
    await this.deps.repository.clearSession(this.message.waId);
    await this.send(
      buttons(`✅ Done. I'll call you *${name}* from now on.`, [
        { id: 'order', title: 'Order food' },
        { id: 'home', title: 'Menu' }
      ])
    );
  }

  private async renderDefaultLocations(): Promise<void> {
    const campusId = this.customer.campusId;
    if (campusId === null) return this.showHome();
    const locations = await this.deps.reads.listLocations(campusId);
    if (locations.length === 0) {
      await this.send(text('No delivery locations are set up for your campus yet.'));
      return;
    }
    const pages = Math.ceil(locations.length / PAGE_SIZE);
    const page = Math.min(this.ctx.accountLocationPage ?? 0, pages - 1);
    const rows = locations.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((location) => ({
      id: `dloc:${location.id}`,
      title: location.name,
      description: location.type === 'hostel' ? 'Hostel' : 'Department'
    }));
    if (pages > 1) {
      rows.push({
        id: 'dloc:more',
        title: 'More places ➡️',
        description: `Page ${String(page + 1)} of ${String(pages)}`
      });
    }
    await this.send(list('Where should we deliver by default?', 'Choose place', rows));
  }

  async pickDefaultLocation(arg: string | undefined): Promise<void> {
    if (!this.expectState('choosing_default_location') || arg === undefined) return this.rerender();
    const campusId = this.customer.campusId;
    if (campusId === null) return this.showHome();
    if (arg === 'more') {
      const total = (await this.deps.reads.listLocations(campusId)).length;
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      await this.go('choosing_default_location', {
        accountLocationPage: ((this.ctx.accountLocationPage ?? 0) + 1) % pages
      });
      return this.renderDefaultLocations();
    }
    const location = await this.deps.reads.findLocation(campusId, arg);
    if (location === undefined) {
      await this.send(text("I couldn't find that place. Please pick from the list."));
      return this.renderDefaultLocations();
    }
    await this.deps.profiles.setDefaultLocation(this.actor(), {
      campusId,
      locationId: location.id
    });
    await this.deps.repository.clearSession(this.message.waId);
    await this.send(
      buttons(`✅ Your delivery spot is now *${location.name}*.`, [
        { id: 'order', title: 'Order food' },
        { id: 'home', title: 'Menu' }
      ])
    );
  }

  async pay(arg: string | undefined): Promise<void> {
    if (!this.expectState('confirming') || (arg !== 'card' && arg !== 'wallet'))
      return this.rerender();
    const method = arg === 'card' ? 'paystack' : 'wallet';
    const order = this.buildOrder(method);
    const nonce = this.ctx.nonce;
    if (order === undefined || nonce === undefined) return this.startOrder();

    const actor = this.actor();
    // Re-quote at the moment of payment: prices/availability may have moved since the summary.
    const quote = await this.deps.orders.quoteOrder(actor, order);
    const idempotencyKey = `wa-${nonce}-${method}`;
    const created = await this.deps.orders.createOrder(
      actor,
      {
        ...order,
        // Tapping "Pay with card" on a summary that listed the large-order fee is the consent.
        ...(method === 'paystack' && quote.exceedsStandardCap
          ? { acceptLargeOrderSurcharge: true }
          : {})
      },
      idempotencyKey
    );

    // The order exists now: drop the cart before anything else can fail, so a stray re-tap
    // can't build a second one.
    await this.deps.repository.clearSession(this.message.waId);

    if (method === 'wallet') {
      await this.send(
        buttons(
          [
            '✅ *Order placed and paid from your wallet.*',
            created.deliveryHandoff === null
              ? ''
              : `\nHand-off code: *${created.deliveryHandoff.code}*\n${created.deliveryHandoff.instruction}`,
            "\nI'll message you here as your order moves along."
          ].join(''),
          [
            { id: 'orders', title: 'My orders' },
            { id: 'order', title: 'Order more' }
          ]
        )
      );
      return;
    }

    try {
      const checkout = await this.deps.payments.initializePaystack(this.actor(), created.orderId);
      await this.send(
        text(
          [
            `🧾 *Order created.* Total ${formatNaira(quote.totalKobo)}.`,
            '',
            'Pay securely with your card or bank here:',
            checkout.authorizationUrl,
            '',
            "Your food is reserved for about 30 minutes. I'll message you here as soon as payment is confirmed."
          ].join('\n')
        )
      );
    } catch (error) {
      await this.send(
        text(
          `Your order was created, but I couldn't open the payment page (${this.bot.userFacingError(error)}) You can finish paying from the Orders page in the MealDirect app.`
        )
      );
    }
  }

  // ---- Re-render the current step ---------------------------------------------------------

  async rerender(): Promise<void> {
    switch (this.session.state) {
      case 'idle':
        return this.showHome();
      case 'choosing_slot':
        return this.renderSlots();
      case 'choosing_vendor':
        return this.renderVendors();
      case 'browsing_menu':
        return this.renderMenu();
      case 'choosing_soup':
        return this.renderSoups();
      case 'choosing_quantity':
        return this.renderQuantity();
      case 'cart':
        return this.renderCart();
      case 'choosing_location':
        return this.renderLocations();
      case 'entering_room':
        await this.send(
          text(`What is your room number in *${this.ctx.locationName ?? 'your hostel'}*?`)
        );
        return;
      case 'confirming':
        return this.renderSummary();
      case 'entering_topup':
        await this.send(text('How much do you want to add? Type an amount, for example *3000*.'));
        return;
      case 'entering_promo':
        await this.send(text('Type your promo code. (Send *cancel* to start over.)'));
        return;
      case 'choosing_support_category':
        return this.renderSupportCategories();
      case 'describing_issue':
        await this.send(
          text(
            `Tell me what happened in a sentence or two (at least ${String(MIN_ISSUE_LENGTH)} characters).`
          )
        );
        return;
      case 'entering_name':
        await this.send(text('What name should we use for you? Type your first and last name.'));
        return;
      case 'choosing_default_location':
        return this.renderDefaultLocations();
    }
  }
}
