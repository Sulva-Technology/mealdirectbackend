import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';
import { EscalationsModule } from '../escalations/escalations.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { ProfilesModule } from '../profiles/profiles.module.js';
import { WalletsModule } from '../wallets/wallets.module.js';
import { WhatsAppOrderingReadsRepository } from '../whatsapp/whatsapp-ordering-reads.repository.js';
import { McpConfig } from './mcp-config.service.js';
import { McpController } from './mcp.controller.js';
import { McpOrderingService } from './mcp-ordering.service.js';
import { McpWellKnown } from './mcp-well-known.js';
import { OAuthConsentController } from './oauth-consent.controller.js';
import { OAuthConsentService } from './oauth-consent.service.js';

/** Ordering from AI assistants over the Model Context Protocol. See docs/ai-assistant-ordering.md. */
@Module({
  imports: [
    AuthModule,
    EscalationsModule,
    OrdersModule,
    PaymentsModule,
    ProfilesModule,
    WalletsModule
  ],
  controllers: [McpController, OAuthConsentController],
  providers: [
    McpConfig,
    McpOrderingService,
    McpWellKnown,
    OAuthConsentService,
    // Read-only catalog queries shared with the WhatsApp bot (depends only on DatabaseService).
    WhatsAppOrderingReadsRepository
  ]
})
export class McpModule {}
