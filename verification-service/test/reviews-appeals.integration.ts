import { execSync } from 'child_process';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as amqp from 'amqplib';
import { AppConfig } from '../src/common/config/app.config';
import { FileRiskConfigProvider } from '../src/common/config/risk-config.provider';
import { ErrorCode } from '../src/common/errors/error-codes';
import { generateAssessmentId } from '../src/common/ids/generate-id';
import { AppealsService } from '../src/modules/appeals/appeals.service';
import { AssessmentRepository } from '../src/modules/assessments/assessment.repository';
import { CountersService } from '../src/modules/counters/counters.service';
import { ContractValidatorService } from '../src/modules/events/contract-validator.service';
import { EVENTS_EXCHANGE } from '../src/modules/events/event-consumer.service';
import { OutboxRelayService } from '../src/modules/events/outbox-relay.service';
import { OutboxRepository } from '../src/modules/events/outbox.repository';
import { BlockExpiryJob } from '../src/modules/jobs/block-expiry.job';
import { ReviewsService } from '../src/modules/reviews/reviews.service';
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
    if (res) {
      return res;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for condition`);
}

describe('Step 2 Integration: reviews, appeals, counter, block, expiry job & concurrency', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let prisma: PrismaService;
  let reviewsService: ReviewsService;
  let appealsService: AppealsService;
  let countersService: CountersService;
  let blockExpiryJob: BlockExpiryJob;
  let relay: OutboxRelayService;
  let contracts: ContractValidatorService;
  let amqpConn: amqp.ChannelModel;
  let amqpCh: amqp.Channel;

  const publishedEvents: Array<{ topic: string; envelope: Record<string, unknown> }> = [];

  beforeAll(async () => {
    const [pg, rmq] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine')
        .withDatabase('verification_db')
        .withUsername('verification')
        .withPassword('verification_pass')
        .withStartupTimeout(120_000)
        .start(),
      new RabbitMQContainer('rabbitmq:3.13-management-alpine').withStartupTimeout(120_000).start(),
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
      APPEAL_WINDOW_DAYS: '14',
      OUTBOX_POLL_INTERVAL_MS: '60',
      OUTBOX_BATCH_SIZE: '50',
    });
    const appConfig = new AppConfig(configService);
    const riskConfigProvider = new FileRiskConfigProvider(appConfig);

    prisma = new PrismaService();
    await prisma.$connect();

    const txHelper = new TransactionHelper(prisma);
    contracts = new ContractValidatorService();
    const outboxRepo = new OutboxRepository(prisma);
    const assessmentRepo = new AssessmentRepository(prisma, outboxRepo);
    countersService = new CountersService(
      prisma,
      txHelper,
      riskConfigProvider,
      outboxRepo,
      contracts,
    );
    reviewsService = new ReviewsService(
      prisma,
      txHelper,
      assessmentRepo,
      countersService,
      outboxRepo,
      contracts,
      riskConfigProvider,
    );
    appealsService = new AppealsService(
      prisma,
      txHelper,
      appConfig,
      assessmentRepo,
      countersService,
      outboxRepo,
      contracts,
      riskConfigProvider,
    );
    blockExpiryJob = new BlockExpiryJob(countersService);
    relay = new OutboxRelayService(txHelper, outboxRepo, appConfig);

    amqpConn = await amqp.connect(rabbitmqUrl);
    amqpCh = await amqpConn.createChannel();
    await amqpCh.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

    const captureQ = 'test.step2.capture';
    await amqpCh.assertQueue(captureQ, { durable: false });
    for (const key of [
      'activity.verified',
      'activity.flagged',
      'activity.rejected',
      'appeal.resolved',
      'user.levels_blocked.changed',
    ]) {
      await amqpCh.bindQueue(captureQ, EVENTS_EXCHANGE, key);
    }

    await amqpCh.consume(captureQ, (msg) => {
      if (!msg) return;
      const envelope = JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>;
      publishedEvents.push({ topic: msg.fields.routingKey, envelope });
      amqpCh.ack(msg);
    });

    await relay.start();
  }, 180_000);

  afterAll(async () => {
    await relay?.stop();
    await amqpCh?.close().catch(() => undefined);
    await amqpConn?.close().catch(() => undefined);
    await prisma?.$disconnect();
    await Promise.all([pgContainer?.stop(), rmqContainer?.stop()]);
  });

  async function seedFlaggedAssessment(params: {
    activityId: string;
    ownerId: string;
    ownerType?: 'user' | 'guest';
    verdict?: 'flagged' | 'verified';
    reviewState?: 'open' | 'none' | 'decided';
    createdAt?: Date;
  }) {
    const verdict = params.verdict ?? 'flagged';
    const reviewState = params.reviewState ?? (verdict === 'flagged' ? 'open' : 'none');
    return prisma.assessment.create({
      data: {
        id: generateAssessmentId(),
        activityId: params.activityId,
        ownerId: params.ownerId,
        ownerType: params.ownerType ?? 'user',
        activityType: 'run',
        startedAt: new Date('2026-12-01T06:00:00.000Z'),
        endedAt: new Date('2026-12-01T06:25:00.000Z'),
        distanceM: 5000,
        durationS: 1500,
        avgPaceSPerKm: 300,
        roomId: null,
        riskScore: verdict === 'flagged' ? 45 : 0,
        riskLevel: verdict === 'flagged' ? 'medium' : 'low',
        signals: [],
        analysis: {},
        trackFingerprint: null,
        configVersion: 1,
        modelVersion: '2.0.0',
        verdict,
        reviewState,
        finalOutcome: null,
        createdAt: params.createdAt ?? new Date(),
      },
    });
  }

  it('reviewer cleared without open appeal updates baseline, sets outcome cleared, and publishes activity.verified with source review', async () => {
    const assessment = await seedFlaggedAssessment({
      activityId: 'a_rev_clear_1',
      ownerId: 'u_rev_clear_1',
    });

    const res = await reviewsService.decide({
      assessmentId: assessment.id,
      reviewerId: 'adm_1',
      outcome: 'cleared',
      note: 'GPS drift in tunnel verified ok',
    });

    expect(res.assessment.reviewState).toBe('decided');
    expect(res.assessment.finalOutcome).toBe('cleared');
    expect(res.publishedEventType).toBe('activity.verified');

    const baseline = await prisma.userBaseline.findUnique({
      where: { userId_type: { userId: 'u_rev_clear_1', type: 'run' } },
    });
    expect(baseline?.runsCount).toBe(1);
    expect(baseline?.avgPaceSPerKm).toBe(300);

    const ev = await waitFor(async () =>
      publishedEvents.find(
        (e) =>
          e.topic === 'activity.verified' &&
          (e.envelope.payload as Record<string, unknown>)?.activity_id === 'a_rev_clear_1',
      ),
    );
    expect(contracts.validate('activity.verified', ev.envelope)).toEqual({ valid: true });
    expect((ev.envelope.payload as Record<string, unknown>).source).toBe('review');
  });

  it('reviewer need_info records review note, keeps review open, emits no events, and allows later decision', async () => {
    const assessment = await seedFlaggedAssessment({
      activityId: 'a_rev_info_1',
      ownerId: 'u_rev_info_1',
    });

    const first = await reviewsService.decide({
      assessmentId: assessment.id,
      reviewerId: 'adm_1',
      outcome: 'need_info',
      note: 'Waiting for treadmill photo proof',
    });
    expect(first.assessment.reviewState).toBe('open');
    expect(first.assessment.finalOutcome).toBeNull();
    expect(first.publishedEventType).toBeNull();

    const second = await reviewsService.decide({
      assessmentId: assessment.id,
      reviewerId: 'adm_2',
      outcome: 'cleared',
      note: 'Photo proof verified as genuine',
    });
    expect(second.assessment.reviewState).toBe('decided');
    expect(second.assessment.finalOutcome).toBe('cleared');

    const reviews = await prisma.review.findMany({
      where: { assessmentId: assessment.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(reviews).toHaveLength(2);
    expect(reviews.map((r) => r.outcome)).toEqual(['need_info', 'cleared']);
  });

  it('reviewer rejects missing/short notes and already decided reviews with ALREADY_DECIDED', async () => {
    const assessment = await seedFlaggedAssessment({
      activityId: 'a_rev_err_1',
      ownerId: 'u_rev_err_1',
    });

    await expect(
      reviewsService.decide({
        assessmentId: assessment.id,
        reviewerId: 'adm_1',
        outcome: 'cleared',
        note: '   ',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NOTE_REQUIRED });

    await expect(
      reviewsService.decide({
        assessmentId: assessment.id,
        reviewerId: 'adm_1',
        outcome: 'cleared',
        note: 'ok',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });

    await reviewsService.decide({
      assessmentId: assessment.id,
      reviewerId: 'adm_1',
      outcome: 'cleared',
      note: 'Valid review note',
    });

    await expect(
      reviewsService.decide({
        assessmentId: assessment.id,
        reviewerId: 'adm_2',
        outcome: 'confirmed_suspicious',
        note: 'Cannot re-decide',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ALREADY_DECIDED });
  });

  it('reviewer cleared with an open appeal resolves appeal as overturned and publishes appeal.resolved overturned instead of activity.verified', async () => {
    const assessment = await seedFlaggedAssessment({
      activityId: 'a_rev_open_appeal_1',
      ownerId: 'u_rev_open_appeal_1',
    });

    const appeal = await appealsService.create({
      activityId: 'a_rev_open_appeal_1',
      actorId: 'u_rev_open_appeal_1',
      actorType: 'user',
      reason: 'My watch had GPS multipath under tall buildings.',
    });

    const res = await reviewsService.decide({
      assessmentId: assessment.id,
      reviewerId: 'adm_1',
      outcome: 'cleared',
      note: 'Cleared while open appeal present',
    });

    expect(res.publishedEventType).toBe('appeal.resolved');
    expect(res.appeal?.status).toBe('overturned');

    const ev = await waitFor(async () =>
      publishedEvents.find(
        (e) =>
          e.topic === 'appeal.resolved' &&
          (e.envelope.payload as Record<string, unknown>)?.appeal_id === appeal.id,
      ),
    );
    expect(contracts.validate('appeal.resolved', ev.envelope)).toEqual({ valid: true });
    expect(ev.envelope.payload).toMatchObject({
      appeal_id: appeal.id,
      activity_id: 'a_rev_open_appeal_1',
      user_id: 'u_rev_open_appeal_1',
      outcome: 'overturned',
    });

    // Must NOT publish activity.verified for this activity
    await new Promise((r) => setTimeout(r, 150));
    expect(
      publishedEvents.some(
        (e) =>
          e.topic === 'activity.verified' &&
          (e.envelope.payload as Record<string, unknown>)?.activity_id === 'a_rev_open_appeal_1',
      ),
    ).toBe(false);
  });

  it('appeal create enforces users only, owner only, flagged only, 14-day window, one per activity, and reason bounds', async () => {
    await seedFlaggedAssessment({
      activityId: 'a_app_verified',
      ownerId: 'u_app_1',
      verdict: 'verified',
      reviewState: 'none',
    });
    await seedFlaggedAssessment({
      activityId: 'a_app_old',
      ownerId: 'u_app_1',
      createdAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000),
    });
    await seedFlaggedAssessment({
      activityId: 'a_app_ok',
      ownerId: 'u_app_1',
    });

    await expect(
      appealsService.create({
        activityId: 'a_app_ok',
        actorId: 'g_1',
        actorType: 'guest',
        reason: 'Valid reason longer than 10 chars',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });

    await expect(
      appealsService.create({
        activityId: 'a_app_ok',
        actorId: 'u_other',
        actorType: 'user',
        reason: 'Valid reason longer than 10 chars',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });

    await expect(
      appealsService.create({
        activityId: 'a_app_verified',
        actorId: 'u_app_1',
        actorType: 'user',
        reason: 'Valid reason longer than 10 chars',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_APPEALABLE });

    await expect(
      appealsService.create({
        activityId: 'a_app_old',
        actorId: 'u_app_1',
        actorType: 'user',
        reason: 'Valid reason longer than 10 chars',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_APPEALABLE });

    await expect(
      appealsService.create({
        activityId: 'a_app_ok',
        actorId: 'u_app_1',
        actorType: 'user',
        reason: 'short',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });

    const created = await appealsService.create({
      activityId: 'a_app_ok',
      actorId: 'u_app_1',
      actorType: 'user',
      reason: 'Legitimate outdoor run with phone in pocket.',
    });
    expect(created.status).toBe('open');

    await expect(
      appealsService.create({
        activityId: 'a_app_ok',
        actorId: 'u_app_1',
        actorType: 'user',
        reason: 'Trying to submit a second appeal.',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.APPEAL_EXISTS });
  });

  it('appeal upheld treats unconfirmed assessment as confirmed_suspicious, increments counter, and publishes appeal.resolved upheld', async () => {
    await seedFlaggedAssessment({
      activityId: 'a_app_upheld_1',
      ownerId: 'u_app_upheld_1',
    });

    const appeal = await appealsService.create({
      activityId: 'a_app_upheld_1',
      actorId: 'u_app_upheld_1',
      actorType: 'user',
      reason: 'Claiming GPS error on a highway segment.',
    });

    const decided = await appealsService.decide({
      appealId: appeal.id,
      actorId: 'adm_sup_1',
      outcome: 'upheld',
      note: 'Speed profile matches vehicle travel',
    });

    expect(decided.appeal.status).toBe('upheld');
    expect(decided.assessment.reviewState).toBe('decided');
    expect(decided.assessment.finalOutcome).toBe('confirmed_suspicious');

    const counter = await countersService.getCounter('u_app_upheld_1');
    expect(counter?.confirmedCount).toBe(1);

    const ev = await waitFor(async () =>
      publishedEvents.find(
        (e) =>
          e.topic === 'appeal.resolved' &&
          (e.envelope.payload as Record<string, unknown>)?.appeal_id === appeal.id,
      ),
    );
    expect(contracts.validate('appeal.resolved', ev.envelope)).toEqual({ valid: true });
    expect((ev.envelope.payload as Record<string, unknown>).outcome).toBe('upheld');
  });

  it('counts 1, 2, 3 with block starting at 3, count 4 restarts clock, and overturn lifts the block', async () => {
    const userId = 'u_block_cycle_1';
    const a1 = await seedFlaggedAssessment({ activityId: 'a_blk_1', ownerId: userId });
    const a2 = await seedFlaggedAssessment({ activityId: 'a_blk_2', ownerId: userId });
    const a3 = await seedFlaggedAssessment({ activityId: 'a_blk_3', ownerId: userId });
    const a4 = await seedFlaggedAssessment({ activityId: 'a_blk_4', ownerId: userId });

    const t1 = new Date('2026-12-01T10:00:00.000Z');
    const t2 = new Date('2026-12-02T10:00:00.000Z');
    const t3 = new Date('2026-12-03T10:00:00.000Z');
    const t4 = new Date('2026-12-05T10:00:00.000Z');

    // Count 1 -> unblocked, no activity event
    await reviewsService.decide({
      assessmentId: a1.id,
      reviewerId: 'adm_1',
      outcome: 'confirmed_suspicious',
      note: 'First confirmed suspicious run',
      now: t1,
    });
    let counter = await countersService.getCounter(userId);
    expect(counter?.confirmedCount).toBe(1);
    expect(counter?.blockedUntil).toBeNull();

    // Count 2 -> unblocked
    await reviewsService.decide({
      assessmentId: a2.id,
      reviewerId: 'adm_1',
      outcome: 'confirmed_suspicious',
      note: 'Second confirmed suspicious run',
      now: t2,
    });
    counter = await countersService.getCounter(userId);
    expect(counter?.confirmedCount).toBe(2);
    expect(counter?.blockedUntil).toBeNull();

    // Count 3 -> blocked for 30 days from t3
    await reviewsService.decide({
      assessmentId: a3.id,
      reviewerId: 'adm_1',
      outcome: 'confirmed_suspicious',
      note: 'Third confirmed suspicious run',
      now: t3,
    });
    counter = await countersService.getCounter(userId);
    const expectedUntil3 = new Date(t3.getTime() + 30 * 24 * 60 * 60 * 1000);
    expect(counter?.confirmedCount).toBe(3);
    expect(counter?.blockedUntil?.toISOString()).toBe(expectedUntil3.toISOString());

    const blockEv3 = await waitFor(async () =>
      publishedEvents.find(
        (e) =>
          e.topic === 'user.levels_blocked.changed' &&
          (e.envelope.payload as Record<string, unknown>)?.user_id === userId &&
          (e.envelope.payload as Record<string, unknown>)?.blocked_until ===
            expectedUntil3.toISOString(),
      ),
    );
    expect(contracts.validate('user.levels_blocked.changed', blockEv3.envelope)).toEqual({
      valid: true,
    });

    // Count 4 -> restarts clock to t4 + 30 days
    await reviewsService.decide({
      assessmentId: a4.id,
      reviewerId: 'adm_1',
      outcome: 'confirmed_suspicious',
      note: 'Fourth confirmation restarts clock',
      now: t4,
    });
    counter = await countersService.getCounter(userId);
    const expectedUntil4 = new Date(t4.getTime() + 30 * 24 * 60 * 60 * 1000);
    expect(counter?.confirmedCount).toBe(4);
    expect(counter?.blockedUntil?.toISOString()).toBe(expectedUntil4.toISOString());

    // Overturning a3 drops 4 -> 3 (still > 2, remains blocked)
    const appeal3 = await appealsService.create({
      activityId: 'a_blk_3',
      actorId: userId,
      actorType: 'user',
      reason: 'Providing calibrated watch data for run 3.',
    });
    await appealsService.decide({
      appealId: appeal3.id,
      actorId: 'adm_sup_1',
      outcome: 'overturned',
      note: 'Calibrated watch data accepted',
    });
    counter = await countersService.getCounter(userId);
    expect(counter?.confirmedCount).toBe(3);
    expect(counter?.blockedUntil).not.toBeNull();

    // Overturning a4 drops 3 -> 2 (<= 2, lifts block + updates baseline!)
    const appeal4 = await appealsService.create({
      activityId: 'a_blk_4',
      actorId: userId,
      actorType: 'user',
      reason: 'Providing calibrated watch data for run 4.',
    });
    await appealsService.decide({
      appealId: appeal4.id,
      actorId: 'adm_sup_1',
      outcome: 'overturned',
      note: 'Run 4 verified genuine',
    });
    counter = await countersService.getCounter(userId);
    expect(counter?.confirmedCount).toBe(2);
    expect(counter?.blockedUntil).toBeNull();

    const baseline = await prisma.userBaseline.findUnique({
      where: { userId_type: { userId, type: 'run' } },
    });
    expect(baseline?.runsCount).toBe(2);

    const unblockEv = await waitFor(async () =>
      publishedEvents.find(
        (e) =>
          e.topic === 'user.levels_blocked.changed' &&
          (e.envelope.payload as Record<string, unknown>)?.user_id === userId &&
          (e.envelope.payload as Record<string, unknown>)?.blocked === false,
      ),
    );
    expect(contracts.validate('user.levels_blocked.changed', unblockEv.envelope)).toEqual({
      valid: true,
    });
    expect((unblockEv.envelope.payload as Record<string, unknown>).blocked_until).toBeNull();

    // Confirmed_suspicious must NOT publish activity.verified or activity.flagged,
    // and MUST publish activity.rejected validated against contracts.
    expect(
      publishedEvents.some(
        (e) =>
          (e.topic === 'activity.verified' || e.topic === 'activity.flagged') &&
          ['a_blk_1', 'a_blk_2'].includes(
            String((e.envelope.payload as Record<string, unknown>)?.activity_id ?? ''),
          ),
      ),
    ).toBe(false);

    const rejectedBlk1 = await waitFor(async () =>
      publishedEvents.find(
        (e) =>
          e.topic === 'activity.rejected' &&
          (e.envelope.payload as Record<string, unknown>)?.activity_id === 'a_blk_1',
      ),
    );
    expect(contracts.validate('activity.rejected', rejectedBlk1.envelope)).toEqual({ valid: true });
    expect((rejectedBlk1.envelope.payload as Record<string, unknown>).source).toBe('review');
  });

  it('daily block expiry job lifts expired blocks and resets confirmed_count to 0', async () => {
    const userId = 'u_expiry_1';
    const pastExpiry = new Date('2026-11-01T00:00:00.000Z');
    await prisma.suspicionCounter.create({
      data: {
        userId,
        confirmedCount: 3,
        lastConfirmedAt: new Date('2026-10-02T00:00:00.000Z'),
        blockedUntil: pastExpiry,
      },
    });

    const lifted = await blockExpiryJob.runOnce(new Date('2026-12-01T00:00:00.000Z'));
    expect(lifted).toBeGreaterThanOrEqual(1);

    const counter = await countersService.getCounter(userId);
    expect(counter?.confirmedCount).toBe(0);
    expect(counter?.blockedUntil).toBeNull();

    const audit = await prisma.levelsBlockEvent.findFirst({
      where: { userId, reason: 'expired' },
    });
    expect(audit?.blocked).toBe(false);

    const ev = await waitFor(async () =>
      publishedEvents.find(
        (e) =>
          e.topic === 'user.levels_blocked.changed' &&
          (e.envelope.payload as Record<string, unknown>)?.user_id === userId &&
          (e.envelope.payload as Record<string, unknown>)?.blocked === false,
      ),
    );
    expect(contracts.validate('user.levels_blocked.changed', ev.envelope)).toEqual({ valid: true });
  });

  it('manual unblock clears blocked_until, resets confirmed_count to 0, and publishes user.levels_blocked.changed', async () => {
    const userId = 'u_manual_unblock_1';
    await prisma.suspicionCounter.create({
      data: {
        userId,
        confirmedCount: 4,
        lastConfirmedAt: new Date('2026-12-01T00:00:00.000Z'),
        blockedUntil: new Date('2026-12-31T00:00:00.000Z'),
      },
    });

    const updated = await countersService.manualUnblock({
      userId,
      actorId: 'adm_super_1',
      note: 'Manual override after support verification',
    });
    expect(updated.confirmedCount).toBe(0);
    expect(updated.blockedUntil).toBeNull();

    const audit = await prisma.levelsBlockEvent.findFirst({
      where: { userId, reason: 'manual_unblock' },
    });
    expect(audit?.actorId).toBe('adm_super_1');
    expect(audit?.blocked).toBe(false);

    const ev = await waitFor(async () =>
      publishedEvents.find(
        (e) =>
          e.topic === 'user.levels_blocked.changed' &&
          (e.envelope.payload as Record<string, unknown>)?.user_id === userId &&
          (e.envelope.payload as Record<string, unknown>)?.blocked === false,
      ),
    );
    expect(contracts.validate('user.levels_blocked.changed', ev.envelope)).toEqual({ valid: true });
  });

  it('two reviewers deciding confirmed_suspicious concurrently for the same user serialize via FOR UPDATE and never corrupt the count', async () => {
    const userId = 'u_concurrent_1';
    const a1 = await seedFlaggedAssessment({ activityId: 'a_conc_1', ownerId: userId });
    const a2 = await seedFlaggedAssessment({ activityId: 'a_conc_2', ownerId: userId });
    const a3 = await seedFlaggedAssessment({ activityId: 'a_conc_3', ownerId: userId });

    // Seed count = 1 first
    await reviewsService.decide({
      assessmentId: a1.id,
      reviewerId: 'adm_seed',
      outcome: 'confirmed_suspicious',
      note: 'Initial strike before race',
    });

    // Two reviewers decide simultaneously for the same user (count 1 -> 2 -> 3)
    const [r2, r3] = await Promise.all([
      reviewsService.decide({
        assessmentId: a2.id,
        reviewerId: 'adm_race_1',
        outcome: 'confirmed_suspicious',
        note: 'Concurrent confirmation one',
      }),
      reviewsService.decide({
        assessmentId: a3.id,
        reviewerId: 'adm_race_2',
        outcome: 'confirmed_suspicious',
        note: 'Concurrent confirmation two',
      }),
    ]);

    expect(r2.assessment.finalOutcome).toBe('confirmed_suspicious');
    expect(r3.assessment.finalOutcome).toBe('confirmed_suspicious');

    const counter = await countersService.getCounter(userId);
    expect(counter?.confirmedCount).toBe(3);
    expect(counter?.blockedUntil).not.toBeNull();

    const blockAudits = await prisma.levelsBlockEvent.findMany({
      where: { userId, reason: 'limit_reached' },
    });
    expect(blockAudits).toHaveLength(1);

    // Concurrent decisions on the SAME assessment: one wins, one gets ALREADY_DECIDED
    const aSame = await seedFlaggedAssessment({ activityId: 'a_conc_same', ownerId: userId });
    const outcomes = await Promise.allSettled([
      reviewsService.decide({
        assessmentId: aSame.id,
        reviewerId: 'adm_same_1',
        outcome: 'confirmed_suspicious',
        note: 'Concurrent same assessment A',
      }),
      reviewsService.decide({
        assessmentId: aSame.id,
        reviewerId: 'adm_same_2',
        outcome: 'confirmed_suspicious',
        note: 'Concurrent same assessment B',
      }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: ErrorCode.ALREADY_DECIDED,
    });

    const finalCounter = await countersService.getCounter(userId);
    expect(finalCounter?.confirmedCount).toBe(4);
  });
});
