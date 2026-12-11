import { Module } from '@nestjs/common';
import { ClientsModule } from '../clients/clients.module';
import { StorageModule } from '../storage/storage.module';
import { CardRendererService } from './card-renderer.service';
import { PublicSharesController } from './public-shares.controller';
import { SharesController } from './shares.controller';
import { SharesService } from './shares.service';

@Module({
  imports: [ClientsModule, StorageModule],
  controllers: [SharesController, PublicSharesController],
  providers: [CardRendererService, SharesService],
  exports: [SharesService],
})
export class SharesModule {}
