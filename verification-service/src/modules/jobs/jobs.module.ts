import { Module } from '@nestjs/common';
import { CountersModule } from '../counters/counters.module';
import { BlockExpiryJob } from './block-expiry.job';

@Module({
  imports: [CountersModule],
  providers: [BlockExpiryJob],
  exports: [BlockExpiryJob],
})
export class JobsModule {}
