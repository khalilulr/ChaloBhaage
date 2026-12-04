import { Module } from '@nestjs/common';
import { EventConsumerService } from './event-consumer.service';
import { RepositoriesModule } from '../repositories/repositories.module';

@Module({
  imports: [RepositoriesModule],
  providers: [EventConsumerService],
  exports: [EventConsumerService],
})
export class EventsModule {}
