import { execSync } from 'child_process';
import * as path from 'path';
import { ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ScheduleModule } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as amqp from 'amqplib';
import request from 'supertest';
import appConfig from '../src/common/config/app.config';
import { AppException } from '../src/common/errors/app.exception';
import { ErrorCode } from '../src/common/errors/error-codes';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import {
  APPLE_VERIFIER,
  GOOGLE_VERIFIER,
} from '../src/domain/providers/provider-verifier.interface';
import { EventsModule } from '../src/events/events.module';
import { EventConsumerService } from '../src/events/event-consumer.service';
import { GuestExpiryJob } from '../src/jobs/guest-expiry.job';
import { DeletionPurgeJob } from '../src/jobs/deletion-purge.job';
import { JobsModule } from '../src/jobs/jobs.module';
import { AuthModule } from '../src/modules/auth/auth.module';
import { GuestsModule } from '../src/modules/guests/guests.module';
import { JwksModule } from '../src/modules/jwks/jwks.module';
import { MeModule } from '../src/modules/me/me.module';
import { OutboxRelayService } from '../src/outbox/outbox-relay.service';
import { OutboxModule } from '../src/outbox/outbox.module';
import { OutboxService } from '../src/outbox/outbox.service';
import { CHALOBHAAGE_EXCHANGE } from '../src/outbox/rabbitmq.service';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { RepositoriesModule } from '../src/repositories/repositories.module';
import { mockAppleVerifier, mockGoogleVerifier } from './helpers/test-setup';

async function waitFor<T>(
  fn: () => Promise<T | null | false | undefined>,
  label: string,
  timeoutMs = 25_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Identity Service Integration (Testcontainers Postgres + RabbitMQ)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let outboxService: OutboxService;
  let relayService: OutboxRelayService;
  let consumerService: EventConsumerService;
  let guestExpiryJob: GuestExpiryJob;
  let deletionPurgeJob: DeletionPurgeJob;
  let rmqUrl: string;
  let prevDbUrl: string | undefined;
  let prevRmqUrl: string | undefined;

  beforeAll(async () => {
    prevDbUrl = process.env.DATABASE_URL;
    prevRmqUrl = process.env.RABBITMQ_URL;

    [pgContainer, rmqContainer] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine')
        .withDatabase('identity_db')
        .withUsername('identity')
        .withPassword('identity_pass')
        .withStartupTimeout(120_000)
        .start(),
      new RabbitMQContainer('rabbitmq:3.13-management-alpine')
        .withStartupTimeout(120_000)
        .start(),
    ]);

    const dbUrl = pgContainer.getConnectionUri();
    rmqUrl = rmqContainer.getAmqpUrl();
    process.env.DATABASE_URL = dbUrl;
    process.env.RABBITMQ_URL = rmqUrl;

    execSync('npx prisma migrate deploy', {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [appConfig] }),
        ScheduleModule.forRoot(),
        PrismaModule,
        RepositoriesModule,
        OutboxModule,
        GuestsModule,
        AuthModule,
        MeModule,
        JwksModule,
        EventsModule,
        JobsModule,
      ],
    })
      .overrideProvider(GOOGLE_VERIFIER)
      .useValue(mockGoogleVerifier)
      .overrideProvider(APPLE_VERIFIER)
      .useValue(mockAppleVerifier)
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
        exceptionFactory: (errors) =>
          new AppException(ErrorCode.VALIDATION_FAILED, 'Validation failed', {
            fields: errors.map((e) => ({ field: e.property, constraints: e.constraints ?? {} })),
          }),
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    app.setGlobalPrefix('v1', {
      exclude: ['health/live', 'health/ready', '.well-known/jwks.json'],
    });
    await app.init();

    prisma = app.get(PrismaService);
    outboxService = app.get(OutboxService);
    relayService = app.get(OutboxRelayService);
    consumerService = app.get(EventConsumerService);
    guestExpiryJob = app.get(GuestExpiryJob);
    deletionPurgeJob = app.get(DeletionPurgeJob);
  }, 120_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    await Promise.all([
      pgContainer ? pgContainer.stop() : Promise.resolve(),
      rmqContainer ? rmqContainer.stop() : Promise.resolve(),
    ]);
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevRmqUrl === undefined) delete process.env.RABBITMQ_URL;
    else process.env.RABBITMQ_URL = prevRmqUrl;
  });

  it('rolls back transactional outbox when transaction fails after writing outbox row', async () => {
    const guestId = `g_rollback_${Date.now()}`;
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.guest.create({
          data: {
            id: guestId,
            deviceId: `dev-${guestId}`,
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        });
        await outboxService.writeEvent(tx, {
          topic: 'subject.deleted',
          payload: { subject_id: guestId, subject_type: 'guest' },
        });
        throw new Error('simulated failure after outbox write');
      }),
    ).rejects.toThrow(/simulated failure/);

    const guestRow = await prisma.guest.findUnique({ where: { id: guestId } });
    expect(guestRow).toBeNull();
    const outboxRows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM outbox WHERE payload::text LIKE '%${guestId}%'`,
    );
    expect(outboxRows.length).toBe(0);
  });

  it('handles two simultaneous signups with same email (exactly one succeeds, one 409 EMAIL_TAKEN)', async () => {
    const email = `race_${Date.now()}@example.com`;
    const body = {
      provider: 'email',
      email,
      password: 'Password123!',
      display_name: 'Race Runner',
    };

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer()).post('/v1/auth/signup').send(body),
      request(app.getHttpServer()).post('/v1/auth/signup').send(body),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    const conflict = r1.status === 409 ? r1 : r2;
    expect(conflict.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('honors repeated Idempotency-Key and rejects changed payload with 409 IDEMPOTENCY_CONFLICT', async () => {
    const key = `idem-integ-${Date.now()}`;
    const payload = { device_id: `idem-dev-${Date.now()}` };

    const first = await request(app.getHttpServer())
      .post('/v1/guests')
      .set('Idempotency-Key', key)
      .send(payload)
      .expect(201);

    const replay = await request(app.getHttpServer())
      .post('/v1/guests')
      .set('Idempotency-Key', key)
      .send(payload)
      .expect(201);

    expect(replay.body.data.guest_id).toBe(first.body.data.guest_id);

    const conflict = await request(app.getHttpServer())
      .post('/v1/guests')
      .set('Idempotency-Key', key)
      .send({ device_id: `different-${Date.now()}` })
      .expect(409);

    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('deduplicates duplicate premium.changed and account.merge.acked events', async () => {
    const signup = await request(app.getHttpServer())
      .post('/v1/auth/signup')
      .send({
        provider: 'email',
        email: `events_dup_${Date.now()}@example.com`,
        password: 'Password123!',
        display_name: 'Event User',
      })
      .expect(201);
    const userId = signup.body.data.user_id as string;

    const premEventId = `ev_prem_${Date.now()}`;
    const premEvent = {
      event_id: premEventId,
      type: 'premium.changed',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'subscription-service',
      payload: { user_id: userId, premium: true },
    };

    await consumerService.handlePremiumChanged(premEvent);
    await consumerService.handlePremiumChanged({
      ...premEvent,
      payload: { user_id: userId, premium: false }, // duplicate event_id ignored
    });

    const updatedUser = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(updatedUser.premium).toBe(true);

    const mergeId = `mr_dup_${Date.now()}`;
    await prisma.mergeRequest.create({
      data: {
        id: mergeId,
        guestId: `g_dup_${Date.now()}`,
        userId,
        pendingServices: ['activity', 'wallet'],
        state: 'pending',
      },
    });

    const ackEventId = `ev_ack_${Date.now()}`;
    const ackEvent = {
      event_id: ackEventId,
      type: 'account.merge.acked',
      version: 1,
      occurred_at: new Date().toISOString(),
      producer: 'activity-service',
      payload: { merge_id: mergeId, service: 'activity' },
    };

    await consumerService.handleAccountMergeAcked(ackEvent);
    await consumerService.handleAccountMergeAcked({
      ...ackEvent,
      payload: { merge_id: mergeId, service: 'wallet' }, // duplicate event_id ignored
    });

    const mr = await prisma.mergeRequest.findUniqueOrThrow({ where: { id: mergeId } });
    expect(mr.pendingServices).toEqual(['wallet']);
  });

  it('revokes entire session family on refresh-token reuse', async () => {
    const signup = await request(app.getHttpServer())
      .post('/v1/auth/signup')
      .send({
        provider: 'email',
        email: `rt_reuse_${Date.now()}@example.com`,
        password: 'Password123!',
        display_name: 'Reuse Tester',
      })
      .expect(201);

    const rt1 = signup.body.data.refresh_token as string;
    const rotated = await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refresh_token: rt1 })
      .expect(200);
    const rt2 = rotated.body.data.refresh_token as string;

    const reuse = await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refresh_token: rt1 })
      .expect(401);
    expect(reuse.body.error.code).toBe('REFRESH_TOKEN_REUSED');

    await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refresh_token: rt2 })
      .expect(401);
  });

  it('expires overdue guests in GuestExpiryJob and emits one subject.deleted outbox event per guest', async () => {
    const g1 = `g_exp1_${Date.now()}`;
    const g2 = `g_exp2_${Date.now()}`;
    const past = new Date(Date.now() - 3_600_000);

    await prisma.guest.createMany({
      data: [
        { id: g1, deviceId: `dev-${g1}`, expiresAt: past, status: 'active' },
        { id: g2, deviceId: `dev-${g2}`, expiresAt: past, status: 'active' },
      ],
    });

    await guestExpiryJob.handleGuestExpiry();
    await guestExpiryJob.handleGuestExpiry(); // second run emits nothing more

    const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM outbox WHERE topic = 'subject.deleted' AND (payload::text LIKE '%${g1}%' OR payload::text LIKE '%${g2}%')`,
    );
    expect(rows.length).toBe(2);
  });

  it('hard-deletes overdue scheduled users in DeletionPurgeJob, revokes sessions, and emits subject.deleted', async () => {
    const email = `purge_user_${Date.now()}@example.com`;
    const signup = await request(app.getHttpServer())
      .post('/v1/auth/signup')
      .send({
        provider: 'email',
        email,
        password: 'Password123!',
        display_name: 'Purge Runner',
      })
      .expect(201);
    const userId = signup.body.data.user_id as string;
    const refreshToken = signup.body.data.refresh_token as string;

    await request(app.getHttpServer())
      .delete('/v1/me')
      .set('Authorization', `Bearer ${signup.body.data.access_token}`)
      .expect(202);

    // Move scheduled date into the past (simulating 7-day grace elapsed)
    await prisma.user.update({
      where: { id: userId },
      data: { deletionScheduledFor: new Date(Date.now() - 60_000) },
    });

    await deletionPurgeJob.handleDeletionPurge();

    const purged = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(purged.displayName).toBe('Deleted user');
    expect(purged.email).toBeNull();
    expect(purged.deletedAt).not.toBeNull();

    await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refresh_token: refreshToken })
      .expect(401);

    const outboxRows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM outbox WHERE topic = 'subject.deleted' AND payload::text LIKE '%${userId}%'`,
    );
    expect(outboxRows.length).toBe(1);
  });

  it('survives RabbitMQ broker restart: relay delivers outbox and consumer re-subscribes and processes account.merge.acked', async () => {
    const mergeId = `mr_restart_${Date.now()}`;
    await prisma.mergeRequest.create({
      data: {
        id: mergeId,
        guestId: `g_restart_${Date.now()}`,
        userId: `u_restart_${Date.now()}`,
        pendingServices: ['activity'],
        state: 'pending',
      },
    });

    // Restart RabbitMQ broker inside the container so all connections drop while preserving the Testcontainers port mapping
    execSync(`docker exec ${rmqContainer.getId()} rabbitmqctl stop_app`, { stdio: 'pipe' });
    execSync(`docker exec ${rmqContainer.getId()} rabbitmqctl start_app`, { stdio: 'pipe' });

    // Wait for RabbitMQ to come back and service consumer/relay to reconnect
    const outboxEventId = `ev_relay_restart_${Date.now()}`;
    await prisma.$transaction(async (tx) => {
      await outboxService.writeEvent(tx, {
        topic: 'account.created',
        payload: { user_id: `u_relay_${Date.now()}`, provider: 'email' },
      });
    });

    // Verify unpublished rows get relayed after broker restart
    await waitFor(
      async () => {
        await relayService.handleRelay();
        const pending = await prisma.outbox.count({ where: { publishedAt: null } });
        return pending === 0;
      },
      'outbox drained after RabbitMQ restart',
      30_000,
    );

    // Publish account.merge.acked via external publisher and verify re-subscribed consumer updates merge_requests -> complete
    await waitFor(
      async () => {
        const conn = await amqp.connect(rmqUrl);
        try {
          const ch = await conn.createChannel();
          await ch.assertExchange(CHALOBHAAGE_EXCHANGE, 'topic', { durable: true });
          const msg = {
            event_id: `ev_ack_restart_${outboxEventId}`,
            type: 'account.merge.acked',
            version: 1,
            occurred_at: new Date().toISOString(),
            producer: 'activity-service',
            payload: { merge_id: mergeId, service: 'activity' },
          };
          ch.publish(
            CHALOBHAAGE_EXCHANGE,
            'account.merge.acked',
            Buffer.from(JSON.stringify(msg)),
            { persistent: true },
          );
          await ch.close();
        } finally {
          await conn.close();
        }

        const mr = await prisma.mergeRequest.findUnique({ where: { id: mergeId } });
        return mr?.state === 'complete' ? mr : false;
      },
      'reconnected consumer processing account.merge.acked',
      35_000,
    );
  }, 60_000);
});
