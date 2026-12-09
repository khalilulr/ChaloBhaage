import { execSync } from 'child_process';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as amqp from 'amqplib';
import { AppConfig } from '../src/common/config/app.config';
import { FileRiskConfigProvider } from '../src/common/config/risk-config.provider';
import { generateAssessmentId, generateBlockEventId } from '../src/common/ids/generate-id';
import { ActivityAssessmentService } from '../src/modules/assessments/activity-assessment.service';
import { AssessmentRepository } from '../src/modules/assessments/assessment.repository';
import { TrackClientService } from '../src/modules/assessments/track-client.service';
import { ContractValidatorService } from '../src/modules/events/contract-validator.service';
import {
  EventConsumerService,
  EVENTS_EXCHANGE,
} from '../src/modules/events/event-consumer.service';
import { VerificationEventsHandler } from '../src/modules/events/events.handler';
import { OutboxRelayService } from '../src/modules/events/outbox-relay.service';
import { OutboxRepository } from '../src/modules/events/outbox.repository';
import { ProcessedEventsRepository } from '../src/modules/events/processed-events.repository';
import { SubjectLifecycleService } from '../src/modules/events/subject-lifecycle.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { TransactionHelper } from '../src/prisma/transaction.helper';

async function waitFor<T>(
  check: () => Promise<T | null | false | undefined>,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await check();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for condition`);
}

describe('Step 3 Integration: account.merged and subject.deleted consumers', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let prisma: PrismaService;
  let consumer: EventConsumerService;
  let relay: OutboxRelayService;
  let contracts: ContractValidatorService;
  let amqpConn: amqp.ChannelModel;
  let amqpCh: amqp.Channel;
  const ackMessages: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    const [pg, rmq] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine')
        .withDatabase('verification_db')
        .withUsername('verification')
        .withPassword('verification_pass')
        .start(),
      new RabbitMQContainer('rabbitmq:3.13-management-alpine').start(),
    ]);
    pgContainer = pg;
    rmqContainer = rmq;

    const databaseUrl = pg.getConnectionUri();
    const rabbitmqUrl = rmq.getAmqpUrl();

    execSync('npx prisma migrate deploy', {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'pipe',
    });

    process.env['DATABASE_URL'] = databaseUrl;
    const configService = new ConfigService({
      DATABASE_URL: databaseUrl,
      RABBITMQ_URL: rabbitmqUrl,
      IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
      INTERNAL_API_TOKEN: 'test-internal-token',
      ACTIVITY_SERVICE_URL: 'http://localhost:3002',
      ACTIVITY_SERVICE_TOKEN: 'test-act-token',
      RISK_CONFIG_PATH: path.resolve(__dirname, '../config/risk-config.json'),
      MERGE_BATCH_SIZE: '2',
      OUTBOX_POLL_INTERVAL_MS: '60',
      OUTBOX_BATCH_SIZE: '50',
      RETRY_DELAYS_MS: '50,50,50,50,50',
    });
    const appConfig = new AppConfig(configService);
    const riskConfigProvider = new FileRiskConfigProvider(appConfig);

    prisma = new PrismaService();
    await prisma.$connect();

    const txHelper = new TransactionHelper(prisma);
    contracts = new ContractValidatorService();
    const processedRepo = new ProcessedEventsRepository(prisma, txHelper);
    const outboxRepo = new OutboxRepository(prisma);
    const assessmentRepo = new AssessmentRepository(prisma, outboxRepo);
    const trackClient = new TrackClientService(appConfig);
    const assessmentService = new ActivityAssessmentService(
      appConfig,
      riskConfigProvider,
      assessmentRepo,
      processedRepo,
      outboxRepo,
      trackClient,
      contracts,
      txHelper,
    );
    const lifecycleService = new SubjectLifecycleService(
      prisma,
      txHelper,
      appConfig,
      processedRepo,
      outboxRepo,
      contracts,
    );
    const handler = new VerificationEventsHandler(contracts, assessmentService, lifecycleService);
    consumer = new EventConsumerService(appConfig, handler);
    relay = new OutboxRelayService(txHelper, outboxRepo, appConfig);

    amqpConn = await amqp.connect(rabbitmqUrl);
    amqpCh = await amqpConn.createChannel();
    await amqpCh.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

    const qAck = 'test.capture.merge.ack';
    await amqpCh.assertQueue(qAck, { durable: false });
    await amqpCh.bindQueue(qAck, EVENTS_EXCHANGE, 'account.merge.acked');
    await amqpCh.consume(qAck, (msg) => {
      if (!msg) return;
      ackMessages.push(JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>);
      amqpCh.ack(msg);
    });

    await consumer.connectAndConsume();
    await relay.start();
  }, 180_000);

  afterAll(async () => {
    await relay?.stop();
    await consumer?.onModuleDestroy();
    await amqpCh?.close().catch(() => undefined);
    await amqpConn?.close().catch(() => undefined);
    await prisma?.$disconnect();
    await Promise.all([pgContainer?.stop(), rmqContainer?.stop()]);
  });

  async function seedAssessment(activityId: string, ownerId: string, ownerType: 'guest' | 'user') {
    return prisma.assessment.create({
      data: {
        id: generateAssessmentId(),
        activityId,
        ownerId,
        ownerType,
        activityType: 'run',
        startedAt: new Date('2026-12-01T06:00:00.000Z'),
        endedAt: new Date('2026-12-01T06:25:00.000Z'),
        distanceM: 5000,
        durationS: 1500,
        avgPaceSPerKm: 300,
        riskScore: 0,
        riskLevel: 'low',
        signals: [],
        analysis: {},
        configVersion: 1,
        modelVersion: '2.0.0',
        verdict: 'verified',
        reviewState: 'none',
      },
    });
  }

  it('merges guest assessments and baselines in batches, keeps existing user baseline, publishes ack once, and ignores replay', async () => {
    const guestId = 'g_merge_1';
    const userId = 'u_merge_1';
    const mergeId = 'mg_1';

    // 5 guest assessments (> MERGE_BATCH_SIZE=2)
    for (let i = 1; i <= 5; i++) {
      await seedAssessment(`a_mg_${i}`, guestId, 'guest');
    }
    // User already has 'run' baseline (runsCount: 4); guest has 'run' (runsCount: 2) and 'walk' (runsCount: 1)
    await prisma.userBaseline.createMany({
      data: [
        { userId, type: 'run', runsCount: 4, avgPaceSPerKm: 280 },
        { userId: guestId, type: 'run', runsCount: 2, avgPaceSPerKm: 350 },
        { userId: guestId, type: 'walk', runsCount: 1, avgPaceSPerKm: 600 },
      ],
    });

    const mergeEvent = {
      event_id: 'ev_account_merged_1',
      type: 'account.merged',
      version: 1,
      occurred_at: '2026-12-02T06:00:00.000Z',
      producer: 'identity-service',
      trace_id: 'tr_merge_1',
      payload: { merge_id: mergeId, guest_id: guestId, user_id: userId },
    };

    amqpCh.publish(
      EVENTS_EXCHANGE,
      'account.merged',
      Buffer.from(JSON.stringify(mergeEvent), 'utf8'),
      { persistent: true, contentType: 'application/json' },
    );

    await waitFor(
      async () =>
        ackMessages.filter((m) => (m.payload as Record<string, unknown>)?.merge_id === mergeId)
          .length === 1,
    );

    const guestAssessments = await prisma.assessment.count({ where: { ownerId: guestId } });
    const userAssessments = await prisma.assessment.count({
      where: { ownerId: userId, ownerType: 'user' },
    });
    expect(guestAssessments).toBe(0);
    expect(userAssessments).toBe(5);

    // User's existing 'run' baseline kept; guest's 'walk' baseline moved
    const userRunBaseline = await prisma.userBaseline.findUnique({
      where: { userId_type: { userId, type: 'run' } },
    });
    const userWalkBaseline = await prisma.userBaseline.findUnique({
      where: { userId_type: { userId, type: 'walk' } },
    });
    expect(userRunBaseline?.runsCount).toBe(4);
    expect(userWalkBaseline?.runsCount).toBe(1);
    expect(await prisma.userBaseline.count({ where: { userId: guestId } })).toBe(0);

    // Replay same event_id AND replay with new event_id for same merge_id
    amqpCh.publish(
      EVENTS_EXCHANGE,
      'account.merged',
      Buffer.from(JSON.stringify(mergeEvent), 'utf8'),
      { persistent: true, contentType: 'application/json' },
    );
    amqpCh.publish(
      EVENTS_EXCHANGE,
      'account.merged',
      Buffer.from(
        JSON.stringify({ ...mergeEvent, event_id: 'ev_account_merged_replay_2' }),
        'utf8',
      ),
      { persistent: true, contentType: 'application/json' },
    );

    await waitFor(async () =>
      Boolean(
        await prisma.processedEvent.findUnique({
          where: { eventId: 'ev_account_merged_replay_2' },
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 150));

    const acksForMerge = ackMessages.filter(
      (m) => (m.payload as Record<string, unknown>)?.merge_id === mergeId,
    );
    expect(acksForMerge).toHaveLength(1);
    expect(contracts.validate('account.merge.acked', acksForMerge[0])).toEqual({ valid: true });
    expect(acksForMerge[0].payload).toEqual({ merge_id: mergeId, service: 'verification' });
  });

  it('purges all subject data in batches on subject.deleted and handles repeat delivery safely', async () => {
    const subjectId = 'u_delete_me_1';
    const assessments = [];
    for (let i = 1; i <= 4; i++) {
      assessments.push(await seedAssessment(`a_del_${i}`, subjectId, 'user'));
    }
    await prisma.review.createMany({
      data: assessments.map((a, idx) => ({
        id: `rv_del_${idx}`,
        assessmentId: a.id,
        reviewerId: 'adm_1',
        outcome: 'confirmed_suspicious',
        note: 'Flagged before delete',
      })),
    });
    await prisma.appeal.create({
      data: {
        id: 'ap_del_1',
        activityId: assessments[0].activityId,
        assessmentId: assessments[0].id,
        userId: subjectId,
        reason: 'Appeal before account deletion',
        status: 'open',
      },
    });
    await prisma.userBaseline.createMany({
      data: [
        { userId: subjectId, type: 'run', runsCount: 2 },
        { userId: subjectId, type: 'walk', runsCount: 1 },
        { userId: subjectId, type: 'treadmill', runsCount: 1 },
      ],
    });
    await prisma.suspicionCounter.create({
      data: {
        userId: subjectId,
        confirmedCount: 3,
        blockedUntil: new Date('2027-01-01T00:00:00Z'),
      },
    });
    await prisma.levelsBlockEvent.create({
      data: {
        id: generateBlockEventId(),
        userId: subjectId,
        blocked: true,
        blockedUntil: new Date('2027-01-01T00:00:00Z'),
        reason: 'limit_reached',
      },
    });

    const delEvent = {
      event_id: 'ev_subj_del_1',
      type: 'subject.deleted',
      version: 1,
      occurred_at: '2026-12-03T06:00:00.000Z',
      producer: 'identity-service',
      trace_id: 'tr_del_1',
      payload: { subject_id: subjectId, subject_type: 'user' },
    };

    amqpCh.publish(
      EVENTS_EXCHANGE,
      'subject.deleted',
      Buffer.from(JSON.stringify(delEvent), 'utf8'),
      { persistent: true, contentType: 'application/json' },
    );

    await waitFor(async () =>
      Boolean(await prisma.processedEvent.findUnique({ where: { eventId: 'ev_subj_del_1' } })),
    );

    expect(await prisma.assessment.count({ where: { ownerId: subjectId } })).toBe(0);
    expect(await prisma.appeal.count({ where: { userId: subjectId } })).toBe(0);
    expect(await prisma.userBaseline.count({ where: { userId: subjectId } })).toBe(0);
    expect(await prisma.suspicionCounter.count({ where: { userId: subjectId } })).toBe(0);
    expect(await prisma.levelsBlockEvent.count({ where: { userId: subjectId } })).toBe(0);

    // Repeat delivery with new event_id must be safe and idempotent
    amqpCh.publish(
      EVENTS_EXCHANGE,
      'subject.deleted',
      Buffer.from(JSON.stringify({ ...delEvent, event_id: 'ev_subj_del_2' }), 'utf8'),
      { persistent: true, contentType: 'application/json' },
    );

    await waitFor(async () =>
      Boolean(await prisma.processedEvent.findUnique({ where: { eventId: 'ev_subj_del_2' } })),
    );
  });
});
