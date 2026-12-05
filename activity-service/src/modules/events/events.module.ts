import { Module } from '@nestjs/common';
import { AppConfigModule } from '../../common/config/app-config.module';
import { RepositoriesModule } from '../../repositories/repositories.module';
import { TracksModule } from '../tracks/tracks.module';
import { ActivityEventsHandler } from './activity-events.handler';
import { ContractValidatorService } from './contract-validator.service';
import { EventConsumerService } from './event-consumer.service';

@Module({
  imports: [AppConfigModule, RepositoriesModule, TracksModule],
  providers: [ContractValidatorService, ActivityEventsHandler, EventConsumerService],
  exports: [ContractValidatorService, ActivityEventsHandler, EventConsumerService],
})
export class EventsModule {}
