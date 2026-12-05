import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';

import { DatabaseService } from '../../database/database.service.js';
import type {
  CustomerContext,
  LocationOption,
  MenuOption,
  RecentOrder,
  SlotOption,
  SoupOption,
  VendorOption,
  VendorPickup
} from './whatsapp.types.js';

export type WhatsAppOrderingReadsContract = {
  findCustomer(userId: string): Promise<CustomerContext | undefined>;
  listOpenSlots(campusId: string, serviceDate: string): Promise<SlotOption[]>;
  listVendors(campusId: string, serviceDate: string, slotId: string): Promise<VendorOption[]>;
  listMenu(
    campusId: string,
    serviceDate: string,
    slotId: string,
    vendorId: string
  ): Promise<MenuOption[]>;
  listSoups(vendorId: string): Promise<SoupOption[]>;
  findVendorPickup(vendorId: string): Promise<VendorPickup>;
  listLocations(campusId: string): Promise<LocationOption[]>;
  findLocation(campusId: string, locationId: string): Promise<LocationOption | undefined>;
  walletBalanceKobo(userId: string): Promise<number>;
  recentOrders(userId: string, limit: number): Promise<RecentOrder[]>;
};

/**
 * Read-only queries the bot needs to walk a customer through an order. Everything that decides
 * whether an order is *allowed* (availability, caps, fees, inventory) stays in the existing
 * orders/catalog functions; these only populate the choices shown in chat.
 */
@Injectable()
export class WhatsAppOrderingReadsRepository implements WhatsAppOrderingReadsContract {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async findCustomer(userId: string): Promise<CustomerContext | undefined> {
    const result = await sql<CustomerContext>`
      select
        p.id::text as "userId",
        (p.account_status = 'active') as "accountActive",
        p.display_name as "displayName",
        p.email::text as "email",
        c.id::text as "campusId",
        c.timezone as "campusTimezone",
        p.default_location_id::text as "defaultLocationId"
      from public.profiles p
      left join public.campuses c on c.id = p.default_campus_id and c.active
      where p.id = ${userId}::uuid
    `.execute(this.database.db);
    return result.rows[0];
  }

  async listOpenSlots(campusId: string, serviceDate: string): Promise<SlotOption[]> {
    // A slot is only offered when at least one vendor can actually serve it (the same
    // availability + cutoff rules the app uses), so the customer never picks a dead end.
    const result = await sql<SlotOption>`
      select
        ds.id::text as "id",
        ds.name as "name",
        to_char(ds.delivery_time, 'HH24:MI') as "deliveryTime"
      from public.delivery_slots ds
      where ds.campus_id = ${campusId}::uuid
        and ds.active
        and exists (
          select 1 from public.available_vendors(${campusId}::uuid, ${serviceDate}::date, ds.id)
        )
      order by ds.delivery_time, ds.display_order
    `.execute(this.database.db);
    return result.rows;
  }

  async listVendors(
    campusId: string,
    serviceDate: string,
    slotId: string
  ): Promise<VendorOption[]> {
    const result = await sql<VendorOption>`
      select
        av.vendor_id::text as "id",
        av.display_name as "name",
        v.description as "description"
      from public.available_vendors(${campusId}::uuid, ${serviceDate}::date, ${slotId}::uuid) av
      join public.vendors v on v.id = av.vendor_id
      order by av.display_name
    `.execute(this.database.db);
    return result.rows;
  }

  async listMenu(
    campusId: string,
    serviceDate: string,
    slotId: string,
    vendorId: string
  ): Promise<MenuOption[]> {
    const result = await sql<MenuOption>`
      select
        m.menu_item_id::text as "id",
        m.name as "name",
        m.price_kobo as "priceKobo",
        m.remaining_quantity as "remainingQuantity",
        mi.requires_soup as "requiresSoup"
      from public.available_menu_items(${campusId}::uuid, ${serviceDate}::date, ${slotId}::uuid) m
      join public.menu_items mi on mi.id = m.menu_item_id
      where m.vendor_id = ${vendorId}::uuid
        and (m.remaining_quantity is null or m.remaining_quantity > 0)
      order by m.name
    `.execute(this.database.db);
    return result.rows;
  }

  async findVendorPickup(vendorId: string): Promise<VendorPickup> {
    const result = await sql<VendorPickup>`
      select
        pickup_enabled as "pickupEnabled",
        pickup_instructions as "pickupInstructions",
        to_char(pickup_opens_at, 'HH24:MI') as "pickupOpensAt",
        to_char(pickup_closes_at, 'HH24:MI') as "pickupClosesAt"
      from public.vendors
      where id = ${vendorId}::uuid
    `.execute(this.database.db);
    return result.rows[0] ?? { pickupEnabled: false, pickupInstructions: null };
  }

  async listSoups(vendorId: string): Promise<SoupOption[]> {
    const result = await sql<SoupOption>`
      select id::text as "id", name as "name"
      from public.vendor_soup_options
      where vendor_id = ${vendorId}::uuid and active
      order by display_order, name
    `.execute(this.database.db);
    return result.rows;
  }

  async listLocations(campusId: string): Promise<LocationOption[]> {
    const result = await sql<LocationOption>`
      select id::text as "id", name as "name", type::text as "type"
      from public.campus_locations
      where campus_id = ${campusId}::uuid and active
      order by display_order, name
    `.execute(this.database.db);
    return result.rows;
  }

  async findLocation(campusId: string, locationId: string): Promise<LocationOption | undefined> {
    const result = await sql<LocationOption>`
      select id::text as "id", name as "name", type::text as "type"
      from public.campus_locations
      where id = ${locationId}::uuid and campus_id = ${campusId}::uuid and active
    `.execute(this.database.db);
    return result.rows[0];
  }

  async walletBalanceKobo(userId: string): Promise<number> {
    const result = await sql<{ balanceKobo: number }>`
      select balance_kobo as "balanceKobo"
      from public.wallets
      where user_id = ${userId}::uuid and status = 'active'
    `.execute(this.database.db);
    return result.rows[0]?.balanceKobo ?? 0;
  }

  async recentOrders(userId: string, limit: number): Promise<RecentOrder[]> {
    const result = await sql<RecentOrder>`
      select
        o.id::text as "id",
        o.order_number as "orderNumber",
        o.order_status::text as "status",
        o.total_kobo as "totalKobo",
        v.display_name as "vendorName",
        o.created_at::text as "createdAt"
      from public.orders o
      join public.vendors v on v.id = o.vendor_id
      where o.customer_id = ${userId}::uuid
      order by o.created_at desc
      limit ${limit}
    `.execute(this.database.db);
    return result.rows;
  }
}
