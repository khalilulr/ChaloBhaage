import { Module } from '@nestjs/common';
import { HoldsModule } from '../holds/holds.module';
import { WalletJobsService } from './wallet-jobs.service';

@Module({
  imports: [HoldsModule],
  providers: [WalletJobsService],
  exports: [WalletJobsService],
})
export class JobsModule {}
