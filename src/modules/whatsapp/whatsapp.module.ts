import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';
import { EscalationsModule } from '../escalations/escalations.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { ProfilesModule } from '../profiles/profiles.module.js';
import { WalletsModule } from '../wallets/wallets.module.js';
import { WhatsAppAdminController } from './whatsapp-admin.controller.js';
import { WhatsAppBotService } from './whatsapp-bot.service.js';
import { WhatsAppLinkController } from './whatsapp-link.controller.js';
import { WhatsAppLinkService } from './whatsapp-link.service.js';
import { WhatsAppMessenger } from './whatsapp-messenger.service.js';
import { WhatsAppOrderingReadsRepository } from './whatsapp-ordering-reads.repository.js';
import { WhatsAppWebhookController } from './whatsapp-webhook.controller.js';
import { WhatsAppWebhookService } from './whatsapp-webhook.service.js';
import { WhatsAppClient } from './whatsapp.client.js';
import { WhatsAppRepository } from './whatsapp.repository.js';

@Module({
  imports: [
    AuthModule,
    EscalationsModule,
    OrdersModule,
    PaymentsModule,
    ProfilesModule,
    WalletsModule
  ],
  controllers: [WhatsAppWebhookController, WhatsAppLinkController, WhatsAppAdminController],
  providers: [
    WhatsAppRepository,
    WhatsAppOrderingReadsRepository,
    WhatsAppClient,
    WhatsAppMessenger,
    WhatsAppLinkService,
    WhatsAppBotService,
    WhatsAppWebhookService
  ]
})
export class WhatsAppModule {}
