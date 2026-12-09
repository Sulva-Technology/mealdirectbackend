import { AdminModule } from './admin/admin.module.js';
import { AnalyticsModule } from './analytics/analytics.module.js';
import { AuthModule } from './auth/auth.module.js';
import { BatchesModule } from './batches/batches.module.js';
import { CampusesModule } from './campuses/campuses.module.js';
import { CatalogModule } from './catalog/catalog.module.js';
import { ChatModule } from './chat/chat.module.js';
import { EscalationsModule } from './escalations/escalations.module.js';
import { FeatureFlagsModule } from './feature-flags/feature-flags.module.js';
import { FleetModule } from './fleet/fleet.module.js';
import { InventoryModule } from './inventory/inventory.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PrintingModule } from './printing/printing.module.js';
import { ProfilesModule } from './profiles/profiles.module.js';
import { PromotionsModule } from './promotions/promotions.module.js';
import { ReferralsModule } from './referrals/referrals.module.js';
import { ReviewsModule } from './reviews/reviews.module.js';
import { RidersModule } from './riders/riders.module.js';
import { SettlementsModule } from './settlements/settlements.module.js';
import { TrackingModule } from './tracking/tracking.module.js';
import { VendorsModule } from './vendors/vendors.module.js';
import { WaitlistModule } from './waitlist/waitlist.module.js';
import { WalletsModule } from './wallets/wallets.module.js';
import { WhatsAppModule } from './whatsapp/whatsapp.module.js';

export const capabilityModules = [
  AuthModule,
  ProfilesModule,
  ReferralsModule,
  CampusesModule,
  VendorsModule,
  CatalogModule,
  InventoryModule,
  OrdersModule,
  PaymentsModule,
  WalletsModule,
  PromotionsModule,
  BatchesModule,
  ChatModule,
  RidersModule,
  FleetModule,
  TrackingModule,
  SettlementsModule,
  ReviewsModule,
  EscalationsModule,
  AdminModule,
  AnalyticsModule,
  FeatureFlagsModule,
  PrintingModule,
  NotificationsModule,
  JobsModule,
  WhatsAppModule,
  WaitlistModule
];
