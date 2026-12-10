import { Module } from '@nestjs/common';
import { AdminWalletController } from './admin-wallet.controller';
import { InternalWalletController } from './internal-wallet.controller';
import { LedgerService } from './ledger.service';
import { WalletQueryService } from './wallet-query.service';
import { WalletController } from './wallet.controller';

@Module({
  controllers: [WalletController, InternalWalletController, AdminWalletController],
  providers: [LedgerService, WalletQueryService],
  exports: [LedgerService, WalletQueryService],
})
export class LedgerModule {}
