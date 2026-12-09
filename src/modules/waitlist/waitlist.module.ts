import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module.js';
import { WaitlistAdminController } from './waitlist.admin.controller.js';
import { WaitlistController } from './waitlist.controller.js';
import { WaitlistRepository } from './waitlist.repository.js';
import { WaitlistService } from './waitlist.service.js';

@Module({
  imports: [AuthModule],
  controllers: [WaitlistController, WaitlistAdminController],
  providers: [WaitlistRepository, WaitlistService]
})
export class WaitlistModule {}
