import { Module } from '@nestjs/common';
import { LedgerModule } from '../ledger/ledger.module';
import { ShopService } from './shop.service';

@Module({
  imports: [LedgerModule],
  providers: [ShopService],
  exports: [ShopService],
})
export class ShopModule {}
