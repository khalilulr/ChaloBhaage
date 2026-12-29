import { Module } from '@nestjs/common';
import { GuestExpiryJob } from './guest-expiry.job';
import { SessionCleanupJob } from './session-cleanup.job';
import { DeletionPurgeJob } from './deletion-purge.job';
import { IdempotencyCleanupJob } from './idempotency-cleanup.job';
import { RepositoriesModule } from '../repositories/repositories.module';
import { OutboxModule } from '../outbox/outbox.module';

@Module({
  imports: [RepositoriesModule, OutboxModule],
  providers: [GuestExpiryJob, SessionCleanupJob, DeletionPurgeJob, IdempotencyCleanupJob],
})
export class JobsModule {}
