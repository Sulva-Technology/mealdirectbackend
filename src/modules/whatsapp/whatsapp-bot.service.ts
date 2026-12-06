import { randomUUID } from 'node:crypto';

import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';

import { EnvService } from '../../config/env.service.js';
import type { AuthenticatedActor } from '../auth/actor-context.js';
import type { CreateOrderDto } from '../orders/dto/create-order.dto.js';
import { OrdersService } from '../orders/orders.service.js';
import type { OrderQuote } from '../orders/orders.types.js';
import { PaymentsService } from '../payments/payments.service.js';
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

function homeButtons(): OutboundButton[] {
  return [
    { id: 'order', title: 'Order food' },
    { id: 'orders', title: 'My orders' },
    { id: 'help', title: 'Help' }
  ];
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
    private readonly orders: Pick<OrdersService, 'quoteOrder' | 'createOrder'>,
    @Inject(PaymentsService) private readonly payments: Pick<PaymentsService, 'initializePaystack'>,
    @Inject(EnvService) private readonly env: EnvService
  ) {}

  async handle(message: InboundMessage): Promise<BotOutcome> {
    const contact = await this.repository.upsertContactOnInbound(message.waId, message.profileName);

    if ((await this.repository.countRecentInbound(message.waId, 60)) > INBOUND_BURST_LIMIT) {
      return 'ignored';
    }

    if (message.kind === 'unsupported') {
      await this.say(
        message,
        text('I can only read text and button taps for now. Send "hi" to get started.')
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
    await this.say(
      message,
      text(
        [
          'Welcome to MealDirect! 🍽️',
          '',
          'To order here, link this WhatsApp to your MealDirect account:',
          `1. Open this link and sign in: ${this.env.get('APP_URL_CUSTOMER')}/#/whatsapp`,
          '2. (Or in the app: Profile → Order on WhatsApp)',
          `3. Enter this code: *${code}*`,
          '',
          `The code works for ${String(ttlMinutes)} minutes. Message me again for a fresh one.`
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
      case 'fulfil':
        return run.pickFulfillment(action.arg);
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
    orders: Pick<OrdersService, 'quoteOrder' | 'createOrder'>;
    payments: Pick<PaymentsService, 'initializePaystack'>;
    env: EnvService;
  } {
    return {
      repository: this.repository,
      reads: this.reads,
      orders: this.orders,
      payments: this.payments,
      env: this.env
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
    await this.send(
      buttons(`Hi ${firstName(this.customer)}! 👋 What would you like to do?`, homeButtons())
    );
  }

  async showHelp(): Promise<void> {
    await this.send(
      buttons(
        [
          'Here is what I can do:',
          '• *order* — order food step by step',
          '• *orders* — see your latest orders',
          '• *cancel* — drop the order you are building',
          '• *stop* — turn off order updates here'
        ].join('\n'),
        [
          { id: 'order', title: 'Order food' },
          { id: 'orders', title: 'My orders' }
        ]
      )
    );
  }

  async showOrders(): Promise<void> {
    const recent = await this.deps.reads.recentOrders(this.customer.userId, 3);
    if (recent.length === 0) {
      await this.send(
        buttons("You haven't placed an order yet.", [{ id: 'order', title: 'Order food' }])
      );
      return;
    }
    const lines = recent.map(
      (order) =>
        `*#${order.orderNumber}* · ${order.vendorName}\n${formatNaira(order.totalKobo)} · ${statusLabels[order.status] ?? order.status}`
    );
    await this.send(
      buttons(`Your latest orders:\n\n${lines.join('\n\n')}`, [
        { id: 'order', title: 'Order again' }
      ])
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
        `When should we deliver ${when}?`,
        'Pick a time',
        slots.map((slot) => ({
          id: `slot:${slot.id}`,
          title: slot.name,
          description: `Delivery around ${slot.deliveryTime}`
        }))
      )
    );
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
    // A different vendor may not offer pickup: forget any earlier delivery/pickup choice.
    const { fulfillmentType: _f, pickupInstructions: _p, pickupHours: _h, ...rest } = this.ctx;
    void _f;
    void _p;
    this.session.context = rest;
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
    const { campusId, vendorId } = this.ctx;
    if (campusId === undefined || vendorId === undefined) return this.startOrder();

    // Vendors that offer pickup let the customer choose; everyone else goes straight to delivery.
    const pickup = await this.deps.reads.findVendorPickup(vendorId);
    if (pickup.pickupEnabled) {
      await this.go('choosing_fulfillment', {
        ...(pickup.pickupInstructions === null
          ? {}
          : { pickupInstructions: pickup.pickupInstructions }),
        ...(pickup.pickupOpensAt == null || pickup.pickupClosesAt == null
          ? {}
          : { pickupHours: `${pickup.pickupOpensAt}–${pickup.pickupClosesAt}` })
      });
      return this.renderFulfillment();
    }
    return this.beginDeliveryCheckout();
  }

  private async renderFulfillment(): Promise<void> {
    await this.send(
      buttons(
        `How do you want your order from *${this.ctx.vendorName ?? 'the vendor'}*?${
          this.ctx.pickupHours === undefined ? '' : `\nPickup hours: ${this.ctx.pickupHours}`
        }`,
        [
          { id: 'fulfil:delivery', title: 'Delivery' },
          { id: 'fulfil:pickup', title: 'Pickup (no delivery fee)' },
          { id: 'cancel', title: 'Cancel' }
        ]
      )
    );
  }

  async pickFulfillment(arg: string | undefined): Promise<void> {
    if (!this.expectState('choosing_fulfillment')) return this.rerender();
    if (arg === 'delivery') {
      await this.go('choosing_location', { fulfillmentType: 'delivery', locationPage: 0 });
      return this.beginDeliveryCheckout();
    }
    if (arg === 'pickup') {
      // Pickup needs no place: drop any earlier delivery location/room and price it.
      const {
        locationId: _l,
        locationName: _n,
        locationType: _t,
        roomNumber: _r,
        ...rest
      } = this.ctx;
      void _l;
      void _n;
      void _t;
      void _r;
      this.session.context = rest;
      await this.go('confirming', { fulfillmentType: 'pickup' });
      return this.renderSummary();
    }
    return this.rerender();
  }

  private async beginDeliveryCheckout(): Promise<void> {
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

  private buildOrder(paymentMethod: 'paystack' | 'wallet'): OrderInput | undefined {
    const { campusId, vendorId, serviceDate, slotId, locationId, roomNumber } = this.ctx;
    const pickup = this.ctx.fulfillmentType === 'pickup';
    if (
      campusId === undefined ||
      vendorId === undefined ||
      serviceDate === undefined ||
      slotId === undefined ||
      (!pickup && locationId === undefined) ||
      this.cartLines.length === 0
    ) {
      return undefined;
    }
    return {
      campusId,
      vendorId,
      serviceDate,
      deliverySlotId: slotId,
      paymentMethod,
      // Pickup orders carry no delivery location or room; the backend prices them with no delivery fee.
      ...(pickup
        ? { fulfillmentType: 'pickup' as const }
        : {
            ...(locationId === undefined ? {} : { locationId }),
            ...(roomNumber === undefined ? {} : { roomNumber })
          }),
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

    const pickup = this.ctx.fulfillmentType === 'pickup';
    const place = pickup
      ? `Pickup from ${this.ctx.vendorName ?? 'the vendor'}${this.ctx.pickupInstructions === undefined ? '' : ` — ${this.ctx.pickupInstructions}`}${this.ctx.pickupHours === undefined ? '' : ` (collect ${this.ctx.pickupHours})`}`
      : `${this.ctx.locationName ?? ''}${this.ctx.roomNumber === undefined ? '' : `, room ${this.ctx.roomNumber}`}`;
    const fees = [
      `Food: ${formatNaira(cardQuote.foodSubtotalKobo)}`,
      pickup ? 'Delivery: none (pickup)' : `Delivery: ${formatNaira(cardQuote.deliveryFeeKobo)}`,
      ...(cardQuote.serviceFeeKobo > 0
        ? [`Packaging: ${formatNaira(cardQuote.serviceFeeKobo)}`]
        : []),
      ...(cardQuote.largeOrderSurchargeKobo > 0
        ? [`Large-order card fee: ${formatNaira(cardQuote.largeOrderSurchargeKobo)}`]
        : [])
    ];
    const totals =
      canUseWallet && walletQuote !== undefined && walletQuote.totalKobo !== cardQuote.totalKobo
        ? `*Total: ${formatNaira(cardQuote.totalKobo)}* by card, or *${formatNaira(walletQuote.totalKobo)}* from your wallet`
        : `*Total: ${formatNaira(cardQuote.totalKobo)}*`;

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
          `${pickup ? '🏪' : '📍'} ${place}`,
          `🕒 ${this.ctx.slotName ?? ''}`,
          ...(canUseWallet ? [`💰 Wallet balance: ${formatNaira(balance)}`] : [])
        ].join('\n'),
        [
          { id: 'pay:card', title: 'Pay with card' },
          ...(canUseWallet ? [{ id: 'pay:wallet', title: 'Pay from wallet' }] : []),
          { id: 'cancel', title: 'Cancel' }
        ]
      )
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
              : `\n${order.fulfillmentType === 'pickup' ? 'Pickup' : 'Hand-off'} code: *${created.deliveryHandoff.code}*\n${created.deliveryHandoff.instruction}`,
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
            "Your food is reserved for about 30 minutes. I'll message you here as soon as payment is confirmed.",
            ...(order.fulfillmentType === 'pickup' && created.deliveryHandoff !== null
              ? [
                  '',
                  `Pickup code: *${created.deliveryHandoff.code}*`,
                  created.deliveryHandoff.instruction
                ]
              : [])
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
      case 'choosing_fulfillment':
        return this.renderFulfillment();
      case 'choosing_location':
        return this.renderLocations();
      case 'entering_room':
        await this.send(
          text(`What is your room number in *${this.ctx.locationName ?? 'your hostel'}*?`)
        );
        return;
      case 'confirming':
        return this.renderSummary();
    }
  }
}
