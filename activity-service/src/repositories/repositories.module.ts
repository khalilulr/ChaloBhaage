import { Module } from '@nestjs/common';
import { ACTIVITY_REPOSITORY } from './activity.repository.interface';
import { PrismaActivityRepository } from './prisma-activity.repository';
import { OUTCOME_REPOSITORY } from './outcome.repository.interface';
import { PrismaOutcomeRepository } from './prisma-outcome.repository';
import { OUTBOX_REPOSITORY } from './outbox.repository.interface';
import { PrismaOutboxRepository } from './prisma-outbox.repository';
import { PROCESSED_EVENTS_REPOSITORY } from './processed-events.repository.interface';
import { PrismaProcessedEventsRepository } from './prisma-processed-events.repository';

@Module({
  providers: [
    { provide: ACTIVITY_REPOSITORY, useClass: PrismaActivityRepository },
    { provide: OUTCOME_REPOSITORY, useClass: PrismaOutcomeRepository },
    { provide: OUTBOX_REPOSITORY, useClass: PrismaOutboxRepository },
    { provide: PROCESSED_EVENTS_REPOSITORY, useClass: PrismaProcessedEventsRepository },
    PrismaActivityRepository,
    PrismaOutcomeRepository,
    PrismaOutboxRepository,
    PrismaProcessedEventsRepository,
  ],
  exports: [
    ACTIVITY_REPOSITORY,
    OUTCOME_REPOSITORY,
    OUTBOX_REPOSITORY,
    PROCESSED_EVENTS_REPOSITORY,
    PrismaActivityRepository,
    PrismaOutcomeRepository,
    PrismaOutboxRepository,
    PrismaProcessedEventsRepository,
  ],
})
export class RepositoriesModule {}
