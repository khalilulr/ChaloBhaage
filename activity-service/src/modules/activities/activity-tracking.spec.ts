import { HttpStatus, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { configureApp } from '../../app.setup';
import { AppConfig } from '../../common/config/app.config';
import { ErrorCode } from '../../common/errors/error-codes';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AppLogger } from '../../common/logger/logger.factory';
import { TransactionHelper } from '../../prisma/transaction.helper';
import {
  ActivityRepository,
  ActivityWithDetails,
} from '../../repositories/activity.repository.interface';
import { ObjectCleanupRepository } from '../../repositories/object-cleanup.repository.interface';
import { TrackStorage } from '../tracks/track-storage.interface';
import { ActivitiesController } from './activities.controller';
import { ActivityConfigService, DEFAULT_ACTIVITY_TRACKING_CONFIG } from './activity-config.service';
import { ActivityPersistenceService } from './activity-persistence.service';
import { ActivityQueryService } from './activity-query.service';
import { ActivityUploadService } from './activity-upload.service';
import { CoinEstimator } from './coin-estimator';

function makeActivity(overrides: Partial<ActivityWithDetails> = {}): ActivityWithDetails {
  const baseDate = new Date('2026-12-20T06:00:00.000Z');
  return {
    id: 'a_test_1',
    owner_id: 'u_alice',
    owner_type: 'user',
    client_run_id: 'run-test-0001',
    payload_hash: 'a'.repeat(64),
    activity_type: 'run',
    status: 'verified',
    last_event_at: null,
    started_at: baseDate,
    ended_at: new Date(baseDate.getTime() + 1500_000),
    duration_s: 1500,
    distance_m: 5000,
    reported_distance_m: 5000,
    elevation_gain_m: 20,
    avg_pace_s_per_km: 300,
    route_polyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
    track_ref: 'tracks/2026/12/a_test_1.json.gz',
    point_count: 3,
    dropped_points: 0,
    steps: 4500,
    source: 'gps',
    room_id: null,
    estimated_coins: 40,
    device_model: 'Pixel 8',
    app_version: '1.0.0',
    mock_location: false,
    title: 'Morning Tempo',
    note: 'Felt great',
    created_at: baseDate,
    updated_at: baseDate,
    deleted_at: null,
    splits: [
      { id: 1, activity_id: 'a_test_1', km_index: 1, split_s: 310 },
      { id: 2, activity_id: 'a_test_1', km_index: 2, split_s: 290 },
    ],
    outcome: {
      activity_id: 'a_test_1',
      coins_awarded: 40,
      level_cleared: true,
      new_level: 3,
      updated_at: baseDate,
    },
    ...overrides,
  };
}

describe('Activity tracking config, treadmill rules, detail, PATCH, and DELETE', () => {
  const userSubject = { sub: 'u_alice', sub_type: 'user' as const, premium: false };
  const guestSubject = { sub: 'g_guest', sub_type: 'guest' as const, premium: false };

  const baseAppConfig = {
    internalApiToken: 'secret',
    signedUrlTtlS: 300,
    maxActivityAgeDays: 14,
    futureSkewS: 300,
    maxDistanceM: 250_000,
    maxDurationS: 86_400,
    maxTrackPoints: 20_000,
    maxUncompressedBytes: 20_971_520,
    maxPendingPerOwner: 10,
  } as unknown as AppConfig;

  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as AppLogger;

  const coinEstimator: CoinEstimator = {
    estimate: jest.fn(({ distance_m }) => Math.round(((distance_m ?? 0) / 1000) * 4)),
  };

  function makeHarness(overrides?: {
    activity?: ActivityWithDetails | null;
    sumTreadmillCoins?: number;
    existingByClientRunId?: ActivityWithDetails | null;
  }) {
    const store = new Map<string, ActivityWithDetails>();
    if (overrides?.activity) {
      store.set(overrides.activity.id, overrides.activity);
    }

    const repo: jest.Mocked<ActivityRepository> = {
      create: jest.fn(),
      findById: jest.fn(async (id: string, includeDeleted?: boolean) => {
        const a = store.get(id) ?? null;
        if (!a) return null;
        if (!includeDeleted && a.deleted_at) return null;
        return a;
      }),
      findByClientRunId: jest.fn(
        async (_clientRunId: string) => overrides?.existingByClientRunId ?? null,
      ),
      countPendingByOwner: jest.fn(async (_ownerId: string) => 0),
      listByOwner: jest.fn(),
      getSummaryByOwner: jest.fn(),
      softDelete: jest.fn(async (id: string, _ownerId: string) => {
        const a = store.get(id);
        if (!a) return false;
        a.deleted_at = new Date();
        return true;
      }),
      updateMetadata: jest.fn(async (id: string, ownerId: string, data) => {
        const a = store.get(id);
        if (!a || a.owner_id !== ownerId || a.deleted_at) return null;
        a.title = data.title;
        a.note = data.note;
        return { ...a };
      }),
      sumTreadmillCoinsForDay: jest.fn(async () => overrides?.sumTreadmillCoins ?? 0),
      applyStatusEvent: jest.fn(),
      repointOwner: jest.fn(),
      deleteByOwner: jest.fn(),
      findPendingOlderThan: jest.fn(),
      findTrackRetentionCandidates: jest.fn(),
    };

    const cleanupRepo = { enqueue: jest.fn() } as unknown as ObjectCleanupRepository;
    const trackStorage = {
      signedGetUrl: jest.fn(async () => 'https://minio.local/signed'),
      delete: jest.fn(async () => undefined),
    } as unknown as TrackStorage;
    const txHelper = {
      runInTransaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    } as unknown as TransactionHelper;

    const persistence = {
      saveNewActivity: jest.fn(async (input) => ({
        status: 'created' as const,
        activity: makeActivity({
          id: 'a_new_1',
          activity_type: input.activity_type,
          client_run_id: input.client_run_id,
          distance_m: input.distance_m ?? input.reported_distance_m ?? 0,
          duration_s: input.duration_s,
          source: input.source,
          status: 'pending',
          estimated_coins: 12,
          outcome: null,
        }),
      })),
    } as unknown as ActivityPersistenceService;

    const configSvc = new ActivityConfigService();
    const query = new ActivityQueryService(
      repo,
      cleanupRepo,
      trackStorage,
      txHelper,
      baseAppConfig,
      configSvc,
    );
    const upload = new ActivityUploadService(
      baseAppConfig,
      repo,
      persistence,
      coinEstimator,
      logger,
      configSvc,
    );

    return { repo, query, upload, persistence, trackStorage };
  }

  it('returns default server-driven activity tracking config', async () => {
    const { query } = makeHarness();
    const cfg = await query.getConfig();
    expect(cfg.walk).toEqual(DEFAULT_ACTIVITY_TRACKING_CONFIG.walk);
    expect(cfg.treadmill).toMatchObject({
      min_pace_s_per_km: 90,
      max_pace_s_per_km: 1800,
      counts_for_levels: false,
      counts_for_rank: false,
      counts_for_streak: false,
    });
    expect(cfg.countdown_s).toBe(3);
    expect(cfg.unlock_hold_ms).toBe(1500);
  });

  it('rejects treadmill submissions with PACE_OUT_OF_RANGE, DISTANCE_TOO_LONG, DURATION_TOO_LONG, and DAILY_CAP_REACHED', async () => {
    const now = new Date();
    const started = new Date(now.getTime() - 1800_000).toISOString();
    const ended = now.toISOString();

    const { upload } = makeHarness({ sumTreadmillCoins: 0 });
    // Too fast: 5km in 300s = 60 s/km (< 90)
    await expect(
      upload.submit({
        rawBody: {
          client_run_id: 'tm-fast-0001',
          type: 'treadmill',
          distance_source: 'sensor',
          started_at: started,
          ended_at: ended,
          duration_s: 300,
          distance_m: 5000,
          steps: 4000,
        },
        idempotencyKeyHeader: 'tm-fast-0001',
        subject: userSubject,
        meta: { compressedBytes: 0, uncompressedBytes: 100 },
        traceIdHeader: undefined,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.PACE_OUT_OF_RANGE });

    // Too long distance: 30km (> 25km)
    await expect(
      upload.submit({
        rawBody: {
          client_run_id: 'tm-dist-0001',
          activity_type: 'treadmill',
          source: 'sensor',
          started_at: new Date(now.getTime() - 10_000_000).toISOString(),
          ended_at: ended,
          duration_s: 9000,
          distance_m: 30_000,
        },
        idempotencyKeyHeader: 'tm-dist-0001',
        subject: userSubject,
        meta: { compressedBytes: 0, uncompressedBytes: 100 },
        traceIdHeader: undefined,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.DISTANCE_TOO_LONG });

    // Too long duration: 15000s (> 14400s)
    await expect(
      upload.submit({
        rawBody: {
          client_run_id: 'tm-dur-00001',
          activity_type: 'treadmill',
          source: 'console',
          started_at: new Date(now.getTime() - 16_000_000).toISOString(),
          ended_at: ended,
          duration_s: 15_000,
          distance_m: 10_000,
        },
        idempotencyKeyHeader: 'tm-dur-00001',
        subject: userSubject,
        meta: { compressedBytes: 0, uncompressedBytes: 100 },
        traceIdHeader: undefined,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.DURATION_TOO_LONG });

    // Daily cap reached
    const capped = makeHarness({ sumTreadmillCoins: 100 });
    await expect(
      capped.upload.submit({
        rawBody: {
          client_run_id: 'tm-cap-00001',
          activity_type: 'treadmill',
          source: 'sensor',
          started_at: started,
          ended_at: ended,
          duration_s: 1200,
          distance_m: 3000,
        },
        idempotencyKeyHeader: 'tm-cap-00001',
        subject: userSubject,
        meta: { compressedBytes: 0, uncompressedBytes: 100 },
        traceIdHeader: undefined,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.DAILY_CAP_REACHED });
  });

  it('accepts valid treadmill submission using type/distance_source aliases and exposes counts_for_* flags', async () => {
    const now = new Date();
    const { upload } = makeHarness({ sumTreadmillCoins: 10 });
    const res = await upload.submit({
      rawBody: {
        client_run_id: 'tm-valid-001',
        type: 'treadmill',
        distance_source: 'sensor',
        started_at: new Date(now.getTime() - 1300_000).toISOString(),
        ended_at: now.toISOString(),
        duration_s: 1200,
        distance_m: 3000,
        steps: 3800,
      },
      idempotencyKeyHeader: 'tm-valid-001',
      subject: userSubject,
      meta: { compressedBytes: 0, uncompressedBytes: 100 },
      traceIdHeader: undefined,
    });
    expect(res.httpStatus).toBe(HttpStatus.ACCEPTED);
    expect(res.data).toMatchObject({
      counts_for_levels: false,
      counts_for_rank: false,
      counts_for_streak: false,
    });
  });

  it('returns enriched detail per status with can_share only when verified and blocks PATCH on rejected', async () => {
    const verified = makeHarness({ activity: makeActivity({ status: 'verified' }) });
    const vDetail = await verified.query.getById('a_test_1', userSubject);
    expect(vDetail).toMatchObject({
      status: 'verified',
      title: 'Morning Tempo',
      note: 'Felt great',
      best_km_pace: 290,
      coins: { amount: 40, status: 'released' },
      level_cleared: { level_order: 3, next_level_order: 4, bonus_coins: 0 },
      can_share: true,
      share_disabled_reason: null,
      can_appeal: false,
      can_delete: true,
      can_edit: true,
    });
    expect((vDetail as { splits: Array<{ relative_pct?: number }> }).splits[1].relative_pct).toBe(
      100,
    );
    expect(
      (vDetail as { route_preview: { points: unknown[] } }).route_preview.points.length,
    ).toBeGreaterThanOrEqual(2);

    const review = makeHarness({
      activity: makeActivity({ status: 'needs_review', outcome: null }),
    });
    const rDetail = await review.query.getById('a_test_1', userSubject);
    expect(rDetail).toMatchObject({
      status: 'needs_review',
      can_share: false,
      share_disabled_reason: 'pending_review',
      can_appeal: true,
      coins: { amount: 40, status: 'held' },
    });

    const rejected = makeHarness({ activity: makeActivity({ status: 'rejected', outcome: null }) });
    const rejDetail = await rejected.query.getById('a_test_1', userSubject);
    expect(rejDetail).toMatchObject({
      status: 'rejected',
      can_share: false,
      share_disabled_reason: 'rejected',
      can_edit: false,
    });
    await expect(
      rejected.query.updateMetadata('a_test_1', userSubject, { title: 'Nope' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });

    await expect(
      verified.query.updateMetadata('a_test_1', guestSubject, { title: 'Guest' }),
    ).rejects.toMatchObject({ code: ErrorCode.ACCOUNT_REQUIRED });

    await expect(
      verified.query.updateMetadata('a_test_1', userSubject, { title: '   ' }),
    ).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED });

    const patched = await verified.query.updateMetadata('a_test_1', userSubject, {
      title: '  Evening Tempo  ',
      note: '  Strong finish  ',
    });
    expect(patched).toMatchObject({ title: 'Evening Tempo', note: 'Strong finish' });

    await verified.query.softDelete('a_test_1', userSubject);
    // Idempotent second delete
    await verified.query.softDelete('a_test_1', userSubject);
    expect(verified.trackStorage.delete).toHaveBeenCalledTimes(1);
  });

  it('emits activity.deleted outbox event on softDelete for both pending and verified activities', async () => {
    for (const status of ['pending', 'verified'] as const) {
      const executeRaw = jest.fn(async () => 1);
      const act = makeActivity({ id: `a_del_${status}`, status });
      const { query } = makeHarness({ activity: act });
      (query as unknown as { txHelper: TransactionHelper }).txHelper = {
        runInTransaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({ $executeRaw: executeRaw }),
        ),
      } as unknown as TransactionHelper;

      await query.softDelete(act.id, userSubject);
      expect(executeRaw).toHaveBeenCalledTimes(1);
      // Repeat delete is a safe no-op and emits nothing again
      await query.softDelete(act.id, userSubject);
      expect(executeRaw).toHaveBeenCalledTimes(1);
    }
  });

  it('PATCH /v1/activities/:id passes real JSON through ValidationPipe (valid, empty title, too long, rejected)', async () => {
    const store = new Map<string, ActivityWithDetails>();
    store.set('a_ok', makeActivity({ id: 'a_ok', status: 'verified', title: 'Old Title' }));
    store.set('a_rej', makeActivity({ id: 'a_rej', status: 'rejected', title: null }));

    const repo: jest.Mocked<ActivityRepository> = {
      create: jest.fn(),
      findById: jest.fn(async (id: string) => store.get(id) ?? null),
      findByClientRunId: jest.fn(async (_clientRunId: string) => null),
      countPendingByOwner: jest.fn(async (_ownerId: string) => 0),
      listByOwner: jest.fn(),
      getSummaryByOwner: jest.fn(),
      softDelete: jest.fn(async (_id: string, _ownerId: string) => true),
      updateMetadata: jest.fn(async (id: string, ownerId: string, data) => {
        const a = store.get(id);
        if (!a || a.owner_id !== ownerId) return null;
        a.title = data.title;
        a.note = data.note;
        return { ...a };
      }),
      sumTreadmillCoinsForDay: jest.fn(async () => 0),
      applyStatusEvent: jest.fn(),
      repointOwner: jest.fn(),
      deleteByOwner: jest.fn(),
      findPendingOlderThan: jest.fn(),
      findTrackRetentionCandidates: jest.fn(),
    };

    const configSvc = new ActivityConfigService();
    const query = new ActivityQueryService(
      repo,
      { enqueue: jest.fn() } as unknown as ObjectCleanupRepository,
      {
        signedGetUrl: jest.fn(async () => 'https://minio.local/signed'),
        delete: jest.fn(async () => undefined),
      } as unknown as TrackStorage,
      {
        runInTransaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
      } as unknown as TransactionHelper,
      baseAppConfig,
      configSvc,
    );

    const moduleRef = await Test.createTestingModule({
      controllers: [ActivitiesController],
      providers: [
        { provide: AppConfig, useValue: baseAppConfig },
        { provide: ActivityQueryService, useValue: query },
        { provide: ActivityUploadService, useValue: { submit: jest.fn() } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
        }) => {
          ctx.switchToHttp().getRequest().user = userSubject;
          return true;
        },
      })
      .compile();

    const app: INestApplication = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();

    try {
      // Valid body (with surrounding whitespace trimmed by DTO + service)
      const okRes = await request(app.getHttpServer())
        .patch('/v1/activities/a_ok')
        .send({ title: '  Evening Park Walk  ', note: '  Steady  ' });
      expect(okRes.status).toBe(200);
      expect(okRes.body.data).toMatchObject({
        id: 'a_ok',
        title: 'Evening Park Walk',
        note: 'Steady',
      });

      // Empty / whitespace-only title -> 422 VALIDATION_FAILED
      const emptyRes = await request(app.getHttpServer())
        .patch('/v1/activities/a_ok')
        .send({ title: '   ', note: 'Still fine' });
      expect(emptyRes.status).toBe(422);
      expect(emptyRes.body.error.code).toBe(ErrorCode.VALIDATION_FAILED);

      // Too long title (> 80 chars) -> 422 VALIDATION_FAILED
      const longTitleRes = await request(app.getHttpServer())
        .patch('/v1/activities/a_ok')
        .send({ title: 'x'.repeat(81) });
      expect(longTitleRes.status).toBe(422);
      expect(longTitleRes.body.error.code).toBe(ErrorCode.VALIDATION_FAILED);

      // Too long note (> 280 chars) -> 422 VALIDATION_FAILED
      const longNoteRes = await request(app.getHttpServer())
        .patch('/v1/activities/a_ok')
        .send({ title: 'Valid Title', note: 'n'.repeat(281) });
      expect(longNoteRes.status).toBe(422);
      expect(longNoteRes.body.error.code).toBe(ErrorCode.VALIDATION_FAILED);

      // Rejected activity -> 422 VALIDATION_FAILED
      const rejRes = await request(app.getHttpServer())
        .patch('/v1/activities/a_rej')
        .send({ title: 'Cannot Edit' });
      expect(rejRes.status).toBe(422);
      expect(rejRes.body.error.code).toBe(ErrorCode.VALIDATION_FAILED);
    } finally {
      await app.close();
    }
  });
});
