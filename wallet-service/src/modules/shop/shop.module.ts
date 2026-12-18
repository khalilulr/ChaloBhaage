import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { AdminShopController } from './admin-shop.controller';
import { InternalShopController } from './internal-shop.controller';
import { ShopController } from './shop.controller';
import { ShopService } from './shop.service';

@Module({
  imports: [LedgerModule],
  controllers: [ShopController, AdminShopController, InternalShopController],
  providers: [ShopService],
  exports: [ShopService],
})
export class ShopModule {}
