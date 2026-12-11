import { Global, Module } from '@nestjs/common';
import { AdminAuditRepository } from './admin-audit.repository';
import { AdminRepository } from './admin.repository';
import { AdminSessionRepository } from './admin-session.repository';
import { PrismaOutboxRepository } from './prisma-outbox.repository';
import { PrismaProcessedEventsRepository } from './prisma-processed-events.repository';

@Global()
@Module({
  providers: [
    AdminRepository,
    AdminSessionRepository,
    AdminAuditRepository,
    PrismaOutboxRepository,
    PrismaProcessedEventsRepository,
  ],
  exports: [
    AdminRepository,
    AdminSessionRepository,
    AdminAuditRepository,
    PrismaOutboxRepository,
    PrismaProcessedEventsRepository,
  ],
})
export class RepositoriesModule {}
