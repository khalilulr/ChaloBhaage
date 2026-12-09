import { Module } from '@nestjs/common';
import { EventsSharedModule } from '../events/events-shared.module';
import { CountersService } from './counters.service';

@Module({
  imports: [EventsSharedModule],
  providers: [CountersService],
  exports: [CountersService],
})
export class CountersModule {}
