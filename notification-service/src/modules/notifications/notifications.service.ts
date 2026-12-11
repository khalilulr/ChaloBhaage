import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  generateDeviceTokenId,
  generateEventId,
  generateNotificationId,
} from '../../common/ids/generate-id';
import { MappedNotification } from '../../domain';
import { PrismaService } from '../../prisma/prisma.service';
import { maskDeviceToken } from '../push/log-push.provider';
import { PushPlatform } from '../push/push-provider.interface';

export interface RegisterDeviceResult {
  id: string;
  subject_id: string;
  platform: PushPlatform;
  token: string;
  disabled_at: Date | null;
}

export interface AdminTestResult {
  notification_id: string;
  subject_id: string;
  kind: 'admin_test';
  state: 'queued';
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async enqueueNotificationInTx(
    tx: Prisma.TransactionClient,
    mapped: MappedNotification,
  ): Promise<{ enqueued: boolean }> {
    const id = generateNotificationId();
    const inserted = await tx.$executeRaw`
      INSERT INTO "notifications" (
        "id",
        "subject_id",
        "kind",
        "event_id",
        "payload",
        "state",
        "attempts",
        "next_attempt_at"
      )
      VALUES (
        ${id},
        ${mapped.subject_id},
        ${mapped.kind},
        ${mapped.event_id},
        ${JSON.stringify(mapped.payload)}::jsonb,
        'queued',
        0,
        now()
      )
      ON CONFLICT ("subject_id", "kind", "event_id") DO NOTHING
    `;
    return { enqueued: Number(inserted) === 1 };
  }

  async enqueueNotification(mapped: MappedNotification): Promise<{ enqueued: boolean }> {
    const id = generateNotificationId();
    const inserted = await this.prisma.$executeRaw`
      INSERT INTO "notifications" (
        "id",
        "subject_id",
        "kind",
        "event_id",
        "payload",
        "state",
        "attempts",
        "next_attempt_at"
      )
      VALUES (
        ${id},
        ${mapped.subject_id},
        ${mapped.kind},
        ${mapped.event_id},
        ${JSON.stringify(mapped.payload)}::jsonb,
        'queued',
        0,
        now()
      )
      ON CONFLICT ("subject_id", "kind", "event_id") DO NOTHING
    `;
    return { enqueued: Number(inserted) === 1 };
  }

  async registerDeviceToken(
    subjectId: string,
    platform: PushPlatform,
    token: string,
  ): Promise<RegisterDeviceResult> {
    const id = generateDeviceTokenId();
    const rows = await this.prisma.$queryRaw<RegisterDeviceResult[]>`
      INSERT INTO "device_tokens" ("id", "subject_id", "platform", "token", "disabled_at", "created_at", "updated_at")
      VALUES (${id}, ${subjectId}, ${platform}, ${token}, NULL, now(), now())
      ON CONFLICT ("token") DO UPDATE
      SET "subject_id" = EXCLUDED."subject_id",
          "platform" = EXCLUDED."platform",
          "disabled_at" = NULL,
          "updated_at" = now()
      RETURNING "id", "subject_id", "platform", "token", "disabled_at"
    `;
    const saved = rows[0]!;
    this.logger.log({
      device_token_id: saved.id,
      subject_id: saved.subject_id,
      platform: saved.platform,
      token_suffix: maskDeviceToken(saved.token),
    });
    return saved;
  }

  async enqueueAdminTest(input: {
    subject_id: string;
    title: string;
    body: string;
    admin_id: string;
  }): Promise<AdminTestResult> {
    const id = generateNotificationId();
    const eventId = generateEventId();
    const payload = {
      title: input.title,
      body: input.body,
      data: {
        kind: 'admin_test',
        admin_id: input.admin_id,
      },
    };
    await this.prisma.notification.create({
      data: {
        id,
        subject_id: input.subject_id,
        kind: 'admin_test',
        event_id: eventId,
        payload,
        state: 'queued',
        attempts: 0,
        next_attempt_at: new Date(),
      },
    });
    return {
      notification_id: id,
      subject_id: input.subject_id,
      kind: 'admin_test',
      state: 'queued',
    };
  }

  async removeDeviceToken(subjectId: string, token: string): Promise<{ deleted: boolean }> {
    const res = await this.prisma.deviceToken.deleteMany({
      where: { subject_id: subjectId, token },
    });
    return { deleted: res.count > 0 };
  }

  async getPrefs(subjectId: string): Promise<{ subject_id: string; push_enabled: boolean }> {
    const pref = await this.prisma.notificationPref.findUnique({
      where: { subject_id: subjectId },
    });
    return {
      subject_id: subjectId,
      push_enabled: pref ? pref.push_enabled : true,
    };
  }

  async setPrefs(
    subjectId: string,
    pushEnabled: boolean,
  ): Promise<{ subject_id: string; push_enabled: boolean }> {
    const updated = await this.prisma.notificationPref.upsert({
      where: { subject_id: subjectId },
      create: { subject_id: subjectId, push_enabled: pushEnabled, updated_at: new Date() },
      update: { push_enabled: pushEnabled, updated_at: new Date() },
    });
    return {
      subject_id: updated.subject_id,
      push_enabled: updated.push_enabled,
    };
  }
}
