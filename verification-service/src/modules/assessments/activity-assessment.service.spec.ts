import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { AppConfig } from '../../common/config/app.config';
import { RiskConfigProvider } from '../../common/config/risk-config.provider';
import { RiskConfig } from '../../common/config/risk-config.types';
import { MetricsService } from '../../common/metrics/metrics.service';
import { TrackPoint } from '../../domain/risk/types';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionHelper } from '../../prisma/transaction.helper';
import { ContractValidatorService } from '../events/contract-validator.service';
import { OutboxRepository } from '../events/outbox.repository';
import { ProcessedEventsRepository } from '../events/processed-events.repository';
import {
  ActivityAssessmentService,
  ActivitySubmittedEnvelope,
  NonRetryableEventError,
} from './activity-assessment.service';
import { AssessmentRepository } from './assessment.repository';
import {
  TrackClientService,
  TrackFetchPermanentError,
  TrackFetchRetryableError,
} from './track-client.service';

function buildHonestTrack(points = 120, stepS = 10, speedMs = 3.2): TrackPoint[] {
  const pts: TrackPoint[] = [];
  let lat = 12.9716;
  let lng = 77.5946;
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

describe('ActivityAssessmentService', () => {
  const cfgPath = path.resolve(__dirname, '../../../config/risk-config.json');
  const riskConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as RiskConfig;
  const riskConfigProvider: RiskConfigProvider = { getConfig: () => riskConfig };

  const configService = new ConfigService({
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    RABBITMQ_URL: 'amqp://localhost:5672',
    IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
    INTERNAL_API_TOKEN: 'int-tok',
    ACTIVITY_SERVICE_URL: 'http://localhost:3002',
    ACTIVITY_SERVICE_TOKEN: 'act-tok',
    TRACK_FETCH_MAX_ATTEMPTS: '5',
  });
  const appConfig = new AppConfig(configService);
  const contracts = new ContractValidatorService();

  function createHarness() {
    const processed = new Set<string>();
    const assessments = new Map<string, { activityId: string; verdict: string }>();
    const outbox = new Map<
      string,
      { id: string; topic: string; payload: unknown; requeued: number }
    >();
    const savedCalls: Array<Record<string, unknown>> = [];

    const txClient = {} as Prisma.TransactionClient;
    const txHelper = {
      runInTransaction: jest.fn(async (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
        fn(txClient),
      ),
    } as unknown as TransactionHelper;

    const processedRepo = {
      exists: jest.fn(async (eventId: string) => processed.has(eventId)),
      markProcessed: jest.fn(async (eventId: string) => {
        processed.add(eventId);
      }),
      runOnce: jest.fn(
        async (eventId: string, fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
          if (processed.has(eventId)) return { executed: false };
          processed.add(eventId);
          const result = await fn(txClient);
          return { executed: true, result };
        },
      ),
    } as unknown as ProcessedEventsRepository;

    const outboxRepo = {
      insertIdempotent: jest.fn(async (row: { id: string; topic: string; payload: unknown }) => {
        if (!outbox.has(row.id)) {
          outbox.set(row.id, { ...row, requeued: 0 });
        }
      }),
      requeueById: jest.fn(async (id: string) => {
        const row = outbox.get(id);
        if (row) {
          row.requeued += 1;
          return 1;
        }
        return 0;
      }),
    } as unknown as OutboxRepository;

    const assessmentRepo = {
      findByActivityId: jest.fn(async (activityId: string) => assessments.get(activityId) ?? null),
      loadRiskContext: jest.fn(async () => ({
        baseline: null,
        recentAssessments: [],
        matchingTrackFingerprints: [],
        totalUserActivities: 0,
        fourWeekAvgWeeklyKm: null,
        currentWeekPriorKm: 0,
        sameDayTreadmillDistanceM: 0,
        recent28DaysVerifiedDistancesM: [],
      })),
      saveAssessmentWithBaselineAndOutbox: jest.fn(async (input: Record<string, unknown>) => {
        savedCalls.push(input);
        const result = input.result as { verdict: string };
        assessments.set(String(input.activityId), {
          activityId: String(input.activityId),
          verdict: result.verdict,
        });
        outbox.set(String(input.outboxId), {
          id: String(input.outboxId),
          topic: String(input.outboxTopic),
          payload: input.outboxPayload,
          requeued: 0,
        });
      }),
    } as unknown as AssessmentRepository;

    const trackClient = {
      fetchTrack: jest.fn(),
    } as unknown as TrackClientService;

    const service = new ActivityAssessmentService(
      appConfig,
      riskConfigProvider,
      assessmentRepo,
      processedRepo,
      outboxRepo,
      trackClient,
      contracts,
      txHelper,
      new MetricsService(),
    );

    return {
      service,
      trackClient: trackClient as unknown as { fetchTrack: jest.Mock },
      outbox,
      savedCalls,
      assessments,
      processed,
      prisma: {} as PrismaService,
    };
  }

  function makeEnvelope(
    overrides?: Partial<ActivitySubmittedEnvelope['payload']>,
  ): ActivitySubmittedEnvelope {
    return {
      event_id: 'ev_sub_1',
      type: 'activity.submitted',
      version: 1,
      occurred_at: '2026-12-01T06:30:00.000Z',
      producer: 'activity-service',
      trace_id: 'tr_1',
      payload: {
        activity_id: 'a_1',
        owner_id: 'u_1',
        owner_type: 'user',
        type: 'run',
        source: 'gps',
        started_at: '2026-12-01T06:00:00.000Z',
        ended_at: '2026-12-01T06:19:50.000Z',
        distance_m: 3808,
        reported_distance_m: 3808,
        computed_distance_m: 3808,
        duration_s: 1190,
        steps: 3100,
        avg_pace_s_per_km: 312,
        splits: [310, 312, 315],
        point_count: 120,
        dropped_points: 0,
        device: { model: 'Pixel 8', app_version: '1.0', mock_location: false },
        room_id: null,
        track_available: true,
        ...overrides,
      },
    };
  }

  it('verifies an honest run and writes deterministic verified outbox event + baseline', async () => {
    const h = createHarness();
    h.trackClient.fetchTrack.mockResolvedValue(buildHonestTrack());

    await h.service.processSubmitted(makeEnvelope(), 0);

    expect(h.savedCalls).toHaveLength(1);
    expect(h.savedCalls[0].outboxId).toBe('ev_a_1_verified');
    expect(h.savedCalls[0].outboxTopic).toBe('activity.verified');
    expect(h.savedCalls[0].nextBaseline).toMatchObject({ runs_count: 1 });
    expect(contracts.validate('activity.verified', h.savedCalls[0].outboxPayload)).toEqual({
      valid: true,
    });
  });

  it('flags a mock_location cheat and writes deterministic activity.flagged event', async () => {
    const h = createHarness();
    h.trackClient.fetchTrack.mockResolvedValue(buildHonestTrack());

    await h.service.processSubmitted(
      makeEnvelope({ device: { model: 'Pixel', app_version: '1.0', mock_location: true } }),
      0,
    );

    expect(h.savedCalls).toHaveLength(1);
    expect(h.savedCalls[0].outboxId).toBe('ev_a_1_flagged');
    expect(h.savedCalls[0].outboxTopic).toBe('activity.flagged');
    expect(h.savedCalls[0].nextBaseline).toBeNull();
    expect(contracts.validate('activity.flagged', h.savedCalls[0].outboxPayload)).toEqual({
      valid: true,
    });
  });

  it('rethrows TrackFetchRetryableError while retryCount < maxAttempts, then falls back to ANALYSIS_UNAVAILABLE', async () => {
    const h = createHarness();
    h.trackClient.fetchTrack.mockRejectedValue(new TrackFetchRetryableError('500'));

    await expect(h.service.processSubmitted(makeEnvelope(), 0)).rejects.toThrow(
      TrackFetchRetryableError,
    );
    await expect(h.service.processSubmitted(makeEnvelope(), 4)).rejects.toThrow(
      TrackFetchRetryableError,
    );

    await h.service.processSubmitted(makeEnvelope(), 5);
    expect(h.savedCalls).toHaveLength(1);
    expect(h.savedCalls[0].outboxId).toBe('ev_a_1_flagged');
    const res = h.savedCalls[0].result as { risk_level: string; signals: Array<{ code: string }> };
    expect(res.risk_level).toBe('medium');
    expect(res.signals.map((s) => s.code)).toContain('ANALYSIS_UNAVAILABLE');
  });

  it('falls back immediately on TrackFetchPermanentError and requeues verdict on redelivery', async () => {
    const h = createHarness();
    h.trackClient.fetchTrack.mockRejectedValue(new TrackFetchPermanentError('too large'));

    await h.service.processSubmitted(makeEnvelope(), 0);
    expect(h.savedCalls).toHaveLength(1);
    expect(h.outbox.get('ev_a_1_flagged')?.requeued).toBe(0);

    // Redelivery with same event_id and new event_id requeues without calling trackClient again
    await h.service.processSubmitted(makeEnvelope(), 0);
    await h.service.processSubmitted({ ...makeEnvelope(), event_id: 'ev_sub_2' }, 0);
    expect(h.savedCalls).toHaveLength(1);
    expect(h.trackClient.fetchTrack).toHaveBeenCalledTimes(1);
    expect(h.outbox.get('ev_a_1_flagged')?.requeued).toBe(2);
  });

  it('rejects missing activity_id or invalid timestamps as NonRetryableEventError', async () => {
    const h = createHarness();
    await expect(h.service.processSubmitted(makeEnvelope({ activity_id: '' }), 0)).rejects.toThrow(
      NonRetryableEventError,
    );
    await expect(
      h.service.processSubmitted(
        makeEnvelope({ started_at: 'not-a-date', track_available: false }),
        0,
      ),
    ).rejects.toThrow(NonRetryableEventError);
  });
});
