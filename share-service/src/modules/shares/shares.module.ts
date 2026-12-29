import { Module } from '@nestjs/common';
import { ClientsModule } from '../clients/clients.module';
import { ShareExpiryJob } from '../jobs/share-expiry.job';
import { StorageModule } from '../storage/storage.module';
import { CardRendererService } from './card-renderer.service';
import { PublicSharesController } from './public-shares.controller';
import { ShareRateLimitService } from './rate-limit.service';
import { ShareCardsController } from './share-cards.controller';
import { ShareConfigService } from './share-config.service';
import { SharesController } from './shares.controller';
import { SharesService } from './shares.service';

@Module({
  imports: [ClientsModule, StorageModule],
  controllers: [SharesController, ShareCardsController, PublicSharesController],
  providers: [
    CardRendererService,
    ShareConfigService,
    ShareRateLimitService,
    SharesService,
    ShareExpiryJob,
  ],
  exports: [SharesService, ShareConfigService, ShareExpiryJob],
})
export class SharesModule {}
