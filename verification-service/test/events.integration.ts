import { execSync } from 'child_process';
import * as http from 'http';
import * as path from 'path';
import * as zlib from 'zlib';
import { ConfigService } from '@nestjs/config';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import * as amqp from 'amqplib';
import { AppConfig } from '../src/common/config/app.config';
import { FileRiskConfigProvider } from '../src/common/config/risk-config.provider';
import { MetricsService } from '../src/common/metrics/metrics.service';
import { TrackPoint } from '../src/domain/risk/types';
import { ActivityAssessmentService } from '../src/modules/assessments/activity-assessment.service';
import { AssessmentRepository } from '../src/modules/assessments/assessment.repository';
import { TrackClientService } from '../src/modules/assessments/track-client.service';
import { ContractValidatorService } from '../src/modules/events/contract-validator.service';
import {
  dlqNameFor,
  EventConsumerService,
  EVENTS_EXCHANGE,
} from '../src/modules/events/event-consumer.service';
import { VerificationEventsHandler } from '../src/modules/events/events.handler';
import { OutboxRelayService } from '../src/modules/events/outbox-relay.service';
import { OutboxRepository } from '../src/modules/events/outbox.repository';
import { ProcessedEventsRepository } from '../src/modules/events/processed-events.repository';
import { PrismaService } from '../src/prisma/prisma.service';
import { TransactionHelper } from '../src/prisma/transaction.helper';

function buildCurvedHonestTrack(
  points = 120,
  stepS = 10,
  speedMs = 3.2,
  startLat = 12.9716,
  startLng = 77.5946,
): TrackPoint[] {
  const pts: TrackPoint[] = [];
  let lat = startLat;
  let lng = startLng;
  let heading = 0.4;
  for (let i = 0; i < points; i++) {
    if (i > 0) {
      heading += 0.025;
      const noiseM = i % 2 === 0 ? 1.8 : -1.8;
      const stepDist = speedMs * stepS;
      const dx = stepDist * Math.sin(heading) + noiseM * Math.cos(heading);
      const dy = stepDist * Math.cos(heading) - noiseM * Math.sin(heading);
      lat += dy / 111_320;
      lng += dx / (111_320 * Math.cos((lat * Math.PI) / 180));
    }
    pts.push({
      lat: Math.round(lat * 1e6) / 1e6,
      lng: Math.round(lng * 1e6) / 1e6,
      t: i * stepS,
      acc: 6,
    });
  }
  return pts;
}

function buildCheatVehicleTrack(points = 120, stepS = 10, speedMs = 15): TrackPoint[] {
  const pts: TrackPoint[] = [];
  let lat = 12.9716;
  const lng = 77.5946;
  for (let i = 0; i < points; i++) {
    if (i > 0) {
      lat += (speedMs * stepS) / 111_320;
    }
    pts.push({
      lat: Math.round(lat * 1e6) / 1e6,
      lng,
      t: i * stepS,
      acc: 5,
    });
  }
  return pts;
}

async function waitFor<T>(
  check: () => Promise<T | null | false | undefined>,
  timeoutMs = 20_000,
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

describe('Step 1 Integration: activity.submitted consumer, track fetch retries, outbox relay', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let rmqContainer: StartedRabbitMQContainer;
  let mockServer: http.Server;
  let mockUrl: string;
  let prisma: PrismaService;
  let outboxRepo: OutboxRepository;
  let consumer: EventConsumerService;
  let relay: OutboxRelayService;
  let contracts: ContractValidatorService;
  let amqpConn: amqp.ChannelModel;
  let amqpCh: amqp.Channel;

  const trackAttemptsByActivity = new Map<string, number>();
  const trackBehaviorByActivity = new Map<string, { failCount: number; track: TrackPoint[] }>();
  const receivedVerified: Array<Record<string, unknown>> = [];
  const receivedFlagged: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      if (req.headers['x-internal-token'] !== 'test-act-token') {
        res.writeHead(401);
        res.end();
        return;
      }
      const match = /^\/internal\/activities\/([^/]+)\/track$/.exec(req.url ?? '');
      if (!match) {
        res.writeHead(404);
        res.end();
        return;
      }
      const activityId = decodeURIComponent(match[1]);
      const attempt = (trackAttemptsByActivity.get(activityId) ?? 0) + 1;
      trackAttemptsByActivity.set(activityId, attempt);

      const rule = trackBehaviorByActivity.get(activityId);
      if (rule && attempt <= rule.failCount) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated failure' }));
        return;
      }

      const track = rule?.track ?? buildCurvedHonestTrack();
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(track), 'utf8'));
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      });
      res.end(gz);
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, '127.0.0.1', () => {
        const addr = mockServer.address();
        if (addr && typeof addr !== 'string') {
          mockUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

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
      ACTIVITY_SERVICE_URL: mockUrl,
      ACTIVITY_SERVICE_TOKEN: 'test-act-token',
      RISK_CONFIG_PATH: path.resolve(__dirname, '../config/risk-config.json'),
      TRACK_FETCH_TIMEOUT_MS: '2000',
      TRACK_FETCH_MAX_ATTEMPTS: '5',
      MAX_TRACK_UNCOMPRESSED_BYTES: '20971520',
      CONSUMER_PREFETCH: '10',
      OUTBOX_POLL_INTERVAL_MS: '80',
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
    outboxRepo = new OutboxRepository(prisma);
    const assessmentRepo = new AssessmentRepository(prisma, outboxRepo);
    const trackClient = new TrackClientService(appConfig);
    const metrics = new MetricsService();

    const assessmentService = new ActivityAssessmentService(
      appConfig,
      riskConfigProvider,
      assessmentRepo,
      processedRepo,
      outboxRepo,
      trackClient,
      contracts,
      txHelper,
      metrics,
    );
    const handler = new VerificationEventsHandler(contracts, assessmentService);
    consumer = new EventConsumerService(appConfig, handler);
    relay = new OutboxRelayService(txHelper, outboxRepo, appConfig);

    amqpConn = await amqp.connect(rabbitmqUrl);
    amqpCh = await amqpConn.createChannel();
    await amqpCh.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

    const qVerified = 'test.capture.verified';
    const qFlagged = 'test.capture.flagged';
    await amqpCh.assertQueue(qVerified, { durable: false });
    await amqpCh.assertQueue(qFlagged, { durable: false });
    await amqpCh.bindQueue(qVerified, EVENTS_EXCHANGE, 'activity.verified');
    await amqpCh.bindQueue(qFlagged, EVENTS_EXCHANGE, 'activity.flagged');

    await amqpCh.consume(qVerified, (msg) => {
      if (!msg) return;
      receivedVerified.push(JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>);
      amqpCh.ack(msg);
    });
    await amqpCh.consume(qFlagged, (msg) => {
      if (!msg) return;
      receivedFlagged.push(JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>);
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
    await new Promise<void>((resolve) => mockServer?.close(() => resolve()));
    await Promise.all([pgContainer?.stop(), rmqContainer?.stop()]);
  });

  function buildSubmittedEnvelope(params: {
    eventId: string;
    activityId: string;
    ownerId: string;
    distanceM: number;
    durationS: number;
    pace: number;
    splits: number[];
    mockLocation?: boolean;
    trackAvailable?: boolean;
    steps?: number | null;
  }): Record<string, unknown> {
    return {
      event_id: params.eventId,
      type: 'activity.submitted',
      version: 1,
      occurred_at: '2026-12-01T06:30:00.000Z',
      producer: 'activity-service',
      trace_id: `tr_${params.eventId}`,
      payload: {
        activity_id: params.activityId,
        owner_id: params.ownerId,
        owner_type: 'user',
        type: 'run',
        source: 'gps',
        started_at: '2026-12-01T06:00:00.000Z',
        ended_at: new Date(
          Date.parse('2026-12-01T06:00:00.000Z') + params.durationS * 1000,
        ).toISOString(),
        distance_m: params.distanceM,
        reported_distance_m: params.distanceM,
        computed_distance_m: params.distanceM,
        duration_s: params.durationS,
        steps: params.steps ?? 2400,
        avg_pace_s_per_km: params.pace,
        splits: params.splits,
        point_count: 120,
        dropped_points: 0,
        device: {
          model: 'Pixel 8',
          app_version: '1.4.0',
          mock_location: Boolean(params.mockLocation),
        },
        room_id: null,
        track_available: params.trackAvailable ?? true,
      },
    };
  }

  function publishSubmitted(envelope: Record<string, unknown>): void {
    amqpCh.publish(
      EVENTS_EXCHANGE,
      'activity.submitted',
      Buffer.from(JSON.stringify(envelope), 'utf8'),
      { persistent: true, contentType: 'application/json' },
    );
  }

  it('verifies an honest run, updates baseline, and publishes contract-valid activity.verified', async () => {
    const activityId = 'a_honest_1';
    const ownerId = 'u_honest_1';
    trackBehaviorByActivity.set(activityId, { failCount: 0, track: buildCurvedHonestTrack() });

    const envelope = buildSubmittedEnvelope({
      eventId: 'ev_sub_honest_1',
      activityId,
      ownerId,
      distanceM: 3808,
      durationS: 1190,
      pace: 312,
      splits: [310, 312, 315],
      steps: 3100,
    });
    publishSubmitted(envelope);

    const published = await waitFor(async () =>
      receivedVerified.find(
        (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
      ),
    );
    expect(published.event_id).toBe(`ev_${activityId}_verified`);
    expect(contracts.validate('activity.verified', published)).toEqual({ valid: true });
    expect((published.payload as Record<string, unknown>).source).toBe('auto');

    const assessment = await prisma.assessment.findUnique({ where: { activityId } });
    expect(assessment).not.toBeNull();
    expect(assessment?.verdict).toBe('verified');
    expect(assessment?.reviewState).toBe('none');

    const baseline = await prisma.userBaseline.findUnique({
      where: { userId_type: { userId: ownerId, type: 'run' } },
    });
    expect(baseline?.runsCount).toBe(1);
    expect(baseline?.avgPaceSPerKm).toBe(312);
  });

  it('flags a cheat run, skips baseline increment, and publishes contract-valid activity.flagged', async () => {
    const activityId = 'a_cheat_1';
    const ownerId = 'u_cheat_1';
    trackBehaviorByActivity.set(activityId, {
      failCount: 0,
      track: buildCheatVehicleTrack(120, 10, 15),
    });

    const envelope = buildSubmittedEnvelope({
      eventId: 'ev_sub_cheat_1',
      activityId,
      ownerId,
      distanceM: 17850,
      durationS: 1190,
      pace: 67,
      splits: [67, 67, 67, 67, 67],
      mockLocation: true,
      steps: 10,
    });
    publishSubmitted(envelope);

    const published = await waitFor(async () =>
      receivedFlagged.find(
        (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
      ),
    );
    expect(published.event_id).toBe(`ev_${activityId}_flagged`);
    expect(contracts.validate('activity.flagged', published)).toEqual({ valid: true });
    expect(published.payload).toMatchObject({
      activity_id: activityId,
      started_at: '2026-12-01T06:00:00.000Z',
      distance_m: 17850,
      duration_s: 1190,
      avg_pace_s_per_km: 67,
      risk_level: 'high',
    });

    const assessment = await prisma.assessment.findUnique({ where: { activityId } });
    expect(assessment?.verdict).toBe('flagged');
    expect(assessment?.reviewState).toBe('open');

    const baseline = await prisma.userBaseline.findUnique({
      where: { userId_type: { userId: ownerId, type: 'run' } },
    });
    expect(baseline).toBeNull();
  });

  it('handles redelivery idempotently and re-publishes the same deterministic verdict', async () => {
    const activityId = 'a_redeliver_1';
    const ownerId = 'u_redeliver_1';
    trackBehaviorByActivity.set(activityId, {
      failCount: 0,
      track: buildCurvedHonestTrack(120, 10, 3.2, 13.05, 77.65),
    });

    const first = buildSubmittedEnvelope({
      eventId: 'ev_sub_redeliver_1',
      activityId,
      ownerId,
      distanceM: 3808,
      durationS: 1190,
      pace: 312,
      splits: [310, 312, 315],
      steps: 3100,
    });
    publishSubmitted(first);

    await waitFor(
      async () =>
        receivedVerified.filter(
          (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
        ).length === 1,
    );

    // Redeliver exact same message AND deliver another event_id for same activity_id
    publishSubmitted(first);
    await waitFor(
      async () =>
        receivedVerified.filter(
          (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
        ).length === 2,
    );

    publishSubmitted({
      ...first,
      event_id: 'ev_sub_redeliver_2',
    });
    await waitFor(
      async () =>
        receivedVerified.filter(
          (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
        ).length === 3,
    );

    const matching = receivedVerified.filter(
      (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
    );
    expect(matching.map((m) => m.event_id)).toEqual([
      `ev_${activityId}_verified`,
      `ev_${activityId}_verified`,
      `ev_${activityId}_verified`,
    ]);

    const assessments = await prisma.assessment.findMany({ where: { activityId } });
    expect(assessments).toHaveLength(1);
    const baseline = await prisma.userBaseline.findUnique({
      where: { userId_type: { userId: ownerId, type: 'run' } },
    });
    expect(baseline?.runsCount).toBe(1);
  });

  it('retries via retry queue when track endpoint fails temporarily then succeeds', async () => {
    const activityId = 'a_retry_ok_1';
    const ownerId = 'u_retry_ok_1';
    trackBehaviorByActivity.set(activityId, {
      failCount: 2,
      track: buildCurvedHonestTrack(120, 10, 3.2, 13.15, 77.75),
    });

    publishSubmitted(
      buildSubmittedEnvelope({
        eventId: 'ev_sub_retry_ok_1',
        activityId,
        ownerId,
        distanceM: 3808,
        durationS: 1190,
        pace: 312,
        splits: [310, 312, 315],
        steps: 3100,
      }),
    );

    const published = await waitFor(async () =>
      receivedVerified.find(
        (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
      ),
    );
    expect(published.event_id).toBe(`ev_${activityId}_verified`);
    expect(trackAttemptsByActivity.get(activityId)).toBe(3);

    const assessment = await prisma.assessment.findUnique({ where: { activityId } });
    expect(assessment?.verdict).toBe('verified');
  });

  it('falls back to ANALYSIS_UNAVAILABLE flagged medium after 5 failed retries', async () => {
    const activityId = 'a_perm_fail_1';
    const ownerId = 'u_perm_fail_1';
    trackBehaviorByActivity.set(activityId, {
      failCount: 99,
      track: buildCurvedHonestTrack(120, 10, 3.2, 13.25, 77.85),
    });

    publishSubmitted(
      buildSubmittedEnvelope({
        eventId: 'ev_sub_perm_fail_1',
        activityId,
        ownerId,
        distanceM: 3808,
        durationS: 1190,
        pace: 312,
        splits: [310, 312, 315],
        steps: 3100,
      }),
    );

    const published = await waitFor(async () =>
      receivedFlagged.find(
        (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
      ),
    );
    expect(published.event_id).toBe(`ev_${activityId}_flagged`);
    expect((published.payload as Record<string, unknown>).risk_level).toBe('medium');
    expect(contracts.validate('activity.flagged', published)).toEqual({ valid: true });
    expect(trackAttemptsByActivity.get(activityId)).toBe(6); // initial + 5 retries

    const assessment = await prisma.assessment.findUnique({ where: { activityId } });
    expect(assessment?.verdict).toBe('flagged');
    expect(assessment?.riskLevel).toBe('medium');
    expect(assessment?.reviewState).toBe('open');
    const signals = assessment?.signals as Array<{ code: string }>;
    expect(signals.map((s) => s.code)).toContain('ANALYSIS_UNAVAILABLE');
  });

  it('dead-letters invalid contract activity.submitted messages', async () => {
    const beforeDlq = consumer.getDeadLetterCount('activity.submitted');
    amqpCh.publish(
      EVENTS_EXCHANGE,
      'activity.submitted',
      Buffer.from(JSON.stringify({ event_id: 'ev_bad', type: 'activity.submitted' }), 'utf8'),
      { persistent: true, contentType: 'application/json' },
    );

    await waitFor(async () => consumer.getDeadLetterCount('activity.submitted') === beforeDlq + 1);

    const dlqMsg = await amqpCh.get(dlqNameFor('activity.submitted'), { noAck: true });
    expect(dlqMsg).not.toBe(false);
  });

  it('leaves no assessment, baseline, or outbox event when DB fails after analysis', async () => {
    const activityId = 'a_db_fail_1';
    const ownerId = 'u_db_fail_1';
    const eventId = 'ev_sub_db_fail_1';
    trackBehaviorByActivity.set(activityId, {
      failCount: 0,
      track: buildCurvedHonestTrack(120, 10, 3.2, 13.35, 77.95),
    });

    const beforeDlq = consumer.getDeadLetterCount('activity.submitted');
    const insertSpy = jest
      .spyOn(outboxRepo, 'insertIdempotent')
      .mockRejectedValue(new Error('simulated db failure'));

    try {
      publishSubmitted(
        buildSubmittedEnvelope({
          eventId,
          activityId,
          ownerId,
          distanceM: 3808,
          durationS: 1190,
          pace: 312,
          splits: [310, 312, 315],
          steps: 3100,
        }),
      );

      await waitFor(
        async () => consumer.getDeadLetterCount('activity.submitted') === beforeDlq + 1,
      );
      await amqpCh.get(dlqNameFor('activity.submitted'), { noAck: true });
    } finally {
      insertSpy.mockRestore();
    }

    expect(await prisma.assessment.findUnique({ where: { activityId } })).toBeNull();
    expect(
      await prisma.userBaseline.findUnique({
        where: { userId_type: { userId: ownerId, type: 'run' } },
      }),
    ).toBeNull();
    expect(
      await prisma.outbox.findUnique({ where: { id: `ev_${activityId}_verified` } }),
    ).toBeNull();
    expect(await prisma.processedEvent.findUnique({ where: { eventId } })).toBeNull();
    expect(
      receivedVerified.some(
        (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
      ),
    ).toBe(false);
    expect(
      receivedFlagged.some(
        (m) => (m.payload as Record<string, unknown>)?.activity_id === activityId,
      ),
    ).toBe(false);
  });
});
