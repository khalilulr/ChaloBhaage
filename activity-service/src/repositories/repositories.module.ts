import { Module } from '@nestjs/common';
import { ACTIVITY_REPOSITORY } from './activity.repository.interface';
import { PrismaActivityRepository } from './prisma-activity.repository';
import { OUTCOME_REPOSITORY } from './outcome.repository.interface';
import { PrismaOutcomeRepository } from './prisma-outcome.repository';
import { OUTBOX_REPOSITORY } from './outbox.repository.interface';
import { PrismaOutboxRepository } from './prisma-outbox.repository';
import { PROCESSED_EVENTS_REPOSITORY } from './processed-events.repository.interface';
import { PrismaProcessedEventsRepository } from './prisma-processed-events.repository';
import { OBJECT_CLEANUP_REPOSITORY } from './object-cleanup.repository.interface';
import { PrismaObjectCleanupRepository } from './prisma-object-cleanup.repository';

@Module({
  providers: [
    { provide: ACTIVITY_REPOSITORY, useClass: PrismaActivityRepository },
    { provide: OUTCOME_REPOSITORY, useClass: PrismaOutcomeRepository },
    { provide: OUTBOX_REPOSITORY, useClass: PrismaOutboxRepository },
    { provide: PROCESSED_EVENTS_REPOSITORY, useClass: PrismaProcessedEventsRepository },
    { provide: OBJECT_CLEANUP_REPOSITORY, useClass: PrismaObjectCleanupRepository },
    PrismaActivityRepository,
    PrismaOutcomeRepository,
    PrismaOutboxRepository,
    PrismaProcessedEventsRepository,
    PrismaObjectCleanupRepository,
  ],
  exports: [
    ACTIVITY_REPOSITORY,
    OUTCOME_REPOSITORY,
    OUTBOX_REPOSITORY,
    PROCESSED_EVENTS_REPOSITORY,
    OBJECT_CLEANUP_REPOSITORY,
    PrismaActivityRepository,
    PrismaOutcomeRepository,
    PrismaOutboxRepository,
    PrismaProcessedEventsRepository,
    PrismaObjectCleanupRepository,
  ],
})
export class RepositoriesModule {}
