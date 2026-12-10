import { Injectable, OnModuleInit } from '@nestjs/common';
import { AuditLog, ConfigDraft, ConfigVersion, Prisma } from '@prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { generateAuditId } from '../../common/ids/generate-id';
import {
  CONFIG_SECTIONS,
  ConfigSection,
  ConfigSnapshot,
  ValidationResult,
} from '../../domain/config-snapshot.types';
import { validateConfigSection, validateConfigSnapshot } from '../../domain/config-validator';
import { generateDefaultSnapshot } from '../../domain/default-snapshot';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { PrismaService } from '../../prisma/prisma.service';
import { PrismaOutboxRepository } from '../events/outbox.repository';
import { buildConfigPublishedEnvelope } from './config-event.factory';
import { ActorContext, DraftState, PublishConfigInput, RollbackConfigInput } from './config.types';

const CONFIG_VERSION_LOCK_ID = 72839104;

function cloneSnapshot(snapshot: ConfigSnapshot): ConfigSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as ConfigSnapshot;
}

function mergeDraftsOverSnapshot(
  base: ConfigSnapshot,
  drafts: ConfigDraft[],
): Record<string, unknown> {
  const merged: Record<string, unknown> = cloneSnapshot(base) as unknown as Record<string, unknown>;
  for (const draft of drafts) {
    merged[draft.section] = draft.body;
  }
  return merged;
}

@Injectable()
export class ConfigLifecycleService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txHelper: TransactionHelper,
    private readonly outboxRepo: PrismaOutboxRepository,
  ) {}

  async onModuleInit(): Promise<void> {
    if (
      process.env['SKIP_DB_CONNECT'] === 'true' ||
      process.env['DISABLE_CONFIG_SEED'] === 'true'
    ) {
      return;
    }
    await this.seedIfEmpty();
  }

  /**
   * Seeds version 1 from the generated default snapshot if no version exists.
   * Safe and idempotent under concurrent startup via transaction advisory lock.
   */
  async seedIfEmpty(now = new Date()): Promise<ConfigVersion | null> {
    return this.txHelper.runInTransaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CONFIG_VERSION_LOCK_ID})`;

      const existingCount = await tx.configVersion.count();
      if (existingCount > 0) {
        return null;
      }

      const snapshot = generateDefaultSnapshot();
      const validation = validateConfigSnapshot(snapshot);
      if (!validation.valid) {
        throw AppException.validationFailed(
          'Default config snapshot failed validation.',
          validation.errors,
        );
      }

      const created = await tx.configVersion.create({
        data: {
          version: 1,
          published_by: 'system',
          summary: 'Initial default configuration',
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
          effective_at: now,
          announced_at: now,
          created_at: now,
        },
      });

      await tx.auditLog.create({
        data: {
          id: generateAuditId(),
          actor_id: 'system',
          actor_role: 'system',
          action: 'config.seed',
          target: 'version:1',
          before: Prisma.DbNull,
          after: {
            version: 1,
            summary: created.summary,
            effective_at: now.toISOString(),
            snapshot,
          } as unknown as Prisma.InputJsonValue,
          at: now,
        },
      });

      const { eventId, envelope } = buildConfigPublishedEnvelope(1, now, now);
      await this.outboxRepo.insert(
        {
          id: eventId,
          event_type: 'config.published',
          routing_key: 'config.published',
          payload: envelope,
        },
        tx,
      );

      return created;
    });
  }

  /**
   * Replaces a single draft section after validating that section's structure and rules.
   */
  async upsertDraftSection(
    sectionRaw: string,
    body: unknown,
    actor: ActorContext,
    now = new Date(),
  ): Promise<ConfigDraft> {
    if (!CONFIG_SECTIONS.includes(sectionRaw as ConfigSection)) {
      throw AppException.validationFailed('Invalid config section.', [
        {
          field: 'section',
          rule: 'invalid_section',
          message: `section must be one of: ${CONFIG_SECTIONS.join(', ')}.`,
        },
      ]);
    }
    const section = sectionRaw as ConfigSection;

    const validation = validateConfigSection(section, body);
    if (!validation.valid) {
      throw AppException.validationFailed('Draft section validation failed.', validation.errors);
    }

    return this.txHelper.runInTransaction(async (tx) => {
      const existing = await tx.configDraft.findUnique({ where: { section } });

      const saved = await tx.configDraft.upsert({
        where: { section },
        create: {
          section,
          body: body as Prisma.InputJsonValue,
          updated_by: actor.id,
          updated_at: now,
        },
        update: {
          body: body as Prisma.InputJsonValue,
          updated_by: actor.id,
          updated_at: now,
        },
      });

      await tx.auditLog.create({
        data: {
          id: generateAuditId(),
          actor_id: actor.id,
          actor_role: actor.role,
          action: 'draft.update',
          target: section,
          before: existing ? (existing.body as Prisma.InputJsonValue) : Prisma.DbNull,
          after: body as Prisma.InputJsonValue,
          at: now,
        },
      });

      return saved;
    });
  }

  async getDraftState(): Promise<DraftState> {
    const [latest, drafts] = await Promise.all([
      this.prisma.configVersion.findFirst({ orderBy: { version: 'desc' } }),
      this.prisma.configDraft.findMany({ orderBy: { section: 'asc' } }),
    ]);

    const baseSnapshot = latest
      ? (latest.snapshot as unknown as ConfigSnapshot)
      : generateDefaultSnapshot();
    const merged = mergeDraftsOverSnapshot(baseSnapshot, drafts) as unknown as ConfigSnapshot;

    const draftMap: Partial<Record<ConfigSection, unknown>> = {};
    const pendingSections: ConfigSection[] = [];
    for (const d of drafts) {
      const sec = d.section as ConfigSection;
      draftMap[sec] = d.body;
      pendingSections.push(sec);
    }

    return {
      base_version: latest?.version ?? null,
      pending_sections: pendingSections,
      drafts: draftMap,
      merged_snapshot: merged,
    };
  }

  async validatePendingSnapshot(): Promise<ValidationResult> {
    const state = await this.getDraftState();
    return validateConfigSnapshot(state.merged_snapshot);
  }

  /**
   * Merges pending drafts over the latest snapshot, validates the complete snapshot,
   * and publishes the next sequential version under an advisory transaction lock.
   */
  async publish(
    input: PublishConfigInput,
    actor: ActorContext,
    traceId?: string,
    now = new Date(),
  ): Promise<ConfigVersion> {
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    if (summary.length < 5 || summary.length > 200) {
      throw AppException.validationFailed('Publish summary must be between 5 and 200 characters.', [
        {
          field: 'summary',
          rule: 'length',
          message: 'summary must be between 5 and 200 characters.',
        },
      ]);
    }

    let effectiveAt = now;
    if (input.effective_at !== undefined && input.effective_at !== null) {
      effectiveAt =
        input.effective_at instanceof Date ? input.effective_at : new Date(input.effective_at);
      if (Number.isNaN(effectiveAt.getTime())) {
        throw AppException.validationFailed('Invalid effective_at timestamp.', [
          {
            field: 'effective_at',
            rule: 'date_time',
            message: 'effective_at must be a valid ISO-8601 date-time.',
          },
        ]);
      }
    }

    return this.txHelper.runInTransaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CONFIG_VERSION_LOCK_ID})`;

      const latest = await tx.configVersion.findFirst({ orderBy: { version: 'desc' } });
      const drafts = await tx.configDraft.findMany({ orderBy: { section: 'asc' } });

      const baseSnapshot = latest
        ? (latest.snapshot as unknown as ConfigSnapshot)
        : generateDefaultSnapshot();
      const merged = mergeDraftsOverSnapshot(baseSnapshot, drafts);

      const validation = validateConfigSnapshot(merged);
      if (!validation.valid) {
        throw AppException.validationFailed(
          'Config snapshot validation failed.',
          validation.errors,
        );
      }

      const nextVersion = (latest?.version ?? 0) + 1;
      const isImmediate = effectiveAt.getTime() <= now.getTime();
      const announcedAt = isImmediate ? now : null;

      const created = await tx.configVersion.create({
        data: {
          version: nextVersion,
          published_by: actor.id,
          summary,
          snapshot: merged as Prisma.InputJsonValue,
          effective_at: effectiveAt,
          announced_at: announcedAt,
          created_at: now,
        },
      });

      if (drafts.length > 0) {
        await tx.configDraft.deleteMany();
      }

      await tx.auditLog.create({
        data: {
          id: generateAuditId(),
          actor_id: actor.id,
          actor_role: actor.role,
          action: 'config.publish',
          target: `version:${nextVersion}`,
          before: latest
            ? ({
                version: latest.version,
                snapshot: latest.snapshot,
              } as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
          after: {
            version: nextVersion,
            summary,
            effective_at: effectiveAt.toISOString(),
            snapshot: merged,
          } as unknown as Prisma.InputJsonValue,
          at: now,
        },
      });

      if (isImmediate) {
        const { eventId, envelope } = buildConfigPublishedEnvelope(
          nextVersion,
          effectiveAt,
          now,
          traceId,
        );
        await this.outboxRepo.insert(
          {
            id: eventId,
            event_type: 'config.published',
            routing_key: 'config.published',
            payload: envelope,
          },
          tx,
        );
      }

      return created;
    });
  }

  /**
   * Publishes a previous version's snapshot as a new sequential version immediately.
   */
  async rollback(
    input: RollbackConfigInput,
    actor: ActorContext,
    traceId?: string,
    now = new Date(),
  ): Promise<ConfigVersion> {
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    if (summary.length < 5 || summary.length > 200) {
      throw AppException.validationFailed(
        'Rollback summary must be between 5 and 200 characters.',
        [
          {
            field: 'summary',
            rule: 'length',
            message: 'summary must be between 5 and 200 characters.',
          },
        ],
      );
    }

    if (!Number.isInteger(input.version) || input.version < 1) {
      throw AppException.validationFailed('Target version must be a positive integer.', [
        { field: 'version', rule: 'positive_integer', message: 'version must be an integer >= 1.' },
      ]);
    }

    return this.txHelper.runInTransaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CONFIG_VERSION_LOCK_ID})`;

      const target = await tx.configVersion.findUnique({ where: { version: input.version } });
      if (!target) {
        throw AppException.notFound(`Config version ${input.version}`);
      }

      const latest = await tx.configVersion.findFirst({ orderBy: { version: 'desc' } });
      const nextVersion = (latest?.version ?? 0) + 1;

      const created = await tx.configVersion.create({
        data: {
          version: nextVersion,
          published_by: actor.id,
          summary,
          snapshot: target.snapshot as Prisma.InputJsonValue,
          effective_at: now,
          announced_at: now,
          created_at: now,
        },
      });

      await tx.auditLog.create({
        data: {
          id: generateAuditId(),
          actor_id: actor.id,
          actor_role: actor.role,
          action: 'config.rollback',
          target: `version:${nextVersion}`,
          before: latest
            ? ({
                version: latest.version,
                snapshot: latest.snapshot,
              } as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
          after: {
            version: nextVersion,
            rolled_back_to: target.version,
            summary,
            effective_at: now.toISOString(),
            snapshot: target.snapshot,
          } as unknown as Prisma.InputJsonValue,
          at: now,
        },
      });

      const { eventId, envelope } = buildConfigPublishedEnvelope(nextVersion, now, now, traceId);
      await this.outboxRepo.insert(
        {
          id: eventId,
          event_type: 'config.published',
          routing_key: 'config.published',
          payload: envelope,
        },
        tx,
      );

      return created;
    });
  }

  async getActiveVersion(now = new Date()): Promise<ConfigVersion | null> {
    return this.prisma.configVersion.findFirst({
      where: {
        effective_at: { lte: now },
      },
      orderBy: [{ version: 'desc' }],
    });
  }

  async getEffectiveVersion(version: number, now = new Date()): Promise<ConfigVersion | null> {
    return this.prisma.configVersion.findFirst({
      where: {
        version,
        effective_at: { lte: now },
      },
    });
  }

  async getVersion(version: number): Promise<ConfigVersion | null> {
    return this.prisma.configVersion.findUnique({ where: { version } });
  }

  async listVersions(): Promise<ConfigVersion[]> {
    return this.prisma.configVersion.findMany({ orderBy: { version: 'desc' } });
  }

  async listAuditLogs(limit = 100): Promise<AuditLog[]> {
    return this.prisma.auditLog.findMany({
      orderBy: [{ at: 'desc' }, { id: 'desc' }],
      take: limit,
    });
  }

  async listAuditLogsPaginated(
    limit: number,
    offset: number,
  ): Promise<{ items: AuditLog[]; total: number; limit: number; offset: number }> {
    const [items, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        orderBy: [{ at: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: offset,
      }),
      this.prisma.auditLog.count(),
    ]);
    return { items, total, limit, offset };
  }
}
