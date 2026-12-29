import * as fs from 'fs';
import * as path from 'path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { AppConfig } from '../../common/config/app.config';
import { TrackPoint } from '../../domain/types';
import { TransactionHelper } from '../../prisma/transaction.helper';
import {
  ActivityRepository,
  ActivityWithDetails,
  CreateActivityInput,
} from '../../repositories/activity.repository.interface';
import { ObjectCleanupRepository } from '../../repositories/object-cleanup.repository.interface';
import { TrackStorage } from '../tracks/track-storage.interface';
import { ActivityPersistenceService } from './activity-persistence.service';
import { ActivityQueryService } from './activity-query.service';

function loadRootActivitySubmittedSchema(): Record<string, unknown> {
  const rootSchemaPath = path.resolve(
    __dirname,
    '../../../../contracts/activity.submitted.v1.json',
  );
  return JSON.parse(fs.readFileSync(rootSchemaPath, 'utf-8')) as Record<string, unknown>;
}

function buildTrackPoints(count: number, stepM = 12): TrackPoint[] {
  const latStep = stepM / 111320;
  return Array.from({ length: count }, (_, idx) => ({
    lat: 12.9716 + idx * latStep,
    lng: 77.5946,
    t: idx * 3,
    acc: 5,
    alt: 900,
  }));
}

function createFakeConfig(): AppConfig {
  return {
    maxDistanceM: 250000,
    internalToken: 'dev-internal',
  } as unknown as AppConfig;
}

describe('activity.submitted & GET /internal/activities/:id contract alignment', () => {
  it('keeps activity-service/contracts/activity.submitted.v1.json byte-identical to root contracts/', () => {
    const rootBytes = fs.readFileSync(
      path.resolve(__dirname, '../../../../contracts/activity.submitted.v1.json'),
    );
    const localBytes = fs.readFileSync(
      path.resolve(__dirname, '../../../contracts/activity.submitted.v1.json'),
    );
    expect(Buffer.compare(localBytes, rootBytes)).toBe(0);
  });

  it('produces outbox activity.submitted matching root contract for GPS runs', async () => {
    let capturedCreate: CreateActivityInput | undefined;
    const activityRepo = {
      findByClientRunId: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(async (data: CreateActivityInput) => {
        capturedCreate = data;
        return {
          ...data,
          status: 'pending',
          coins_awarded: null,
          reject_reason: null,
          created_at: new Date(),
          updated_at: new Date(),
          deleted_at: null,
          outcome: null,
          splits: data.splits.map((s, idx) => ({
            id: idx + 1,
            activity_id: data.id,
            km_index: s.km_index,
            split_s: s.split_s,
          })),
        } as unknown as ActivityWithDetails;
      }),
    } as unknown as ActivityRepository;

    const trackStorage = {
      put: jest.fn().mockResolvedValue(undefined),
      get: jest.fn(),
      delete: jest.fn(),
    } as unknown as TrackStorage;

    const txHelper = {
      runInTransaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => fn({})),
    } as unknown as TransactionHelper;

    const persistence = new ActivityPersistenceService(
      activityRepo,
      trackStorage,
      txHelper,
      createFakeConfig(),
    );

    const startedAt = new Date('2026-12-03T09:00:00.000Z');
    const endedAt = new Date('2026-12-03T09:10:00.000Z');
    const result = await persistence.saveNewActivity({
      owner_id: 'u_contract_01',
      owner_type: 'user',
      client_run_id: 'run-contract-01',
      activity_type: 'run',
      started_at: startedAt,
      ended_at: endedAt,
      duration_s: 600,
      reported_distance_m: 1200,
      steps: 1450,
      source: null,
      room_id: 'room_weekly_5k',
      device_model: 'Pixel 8',
      app_version: '1.4.0',
      mock_location: false,
      track: buildTrackPoints(101, 12),
      trace_id: 'trace-contract-01',
    });

    expect(result.status).toBe('created');
    expect(capturedCreate).toBeDefined();

    const envelope = capturedCreate!.outbox!.payload as Record<string, unknown>;
    const payload = envelope.payload as Record<string, unknown>;

    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const validateRoot = ajv.compile(loadRootActivitySubmittedSchema());
    expect(validateRoot(envelope)).toBe(true);

    expect(payload).toMatchObject({
      owner_id: 'u_contract_01',
      owner_type: 'user',
      type: 'run',
      source: 'gps',
      reported_distance_m: 1200,
      steps: 1450,
      dropped_points: 0,
      track_available: true,
      room_id: 'room_weekly_5k',
      device: {
        model: 'Pixel 8',
        app_version: '1.4.0',
        mock_location: false,
      },
    });
    expect(payload).not.toHaveProperty('activity_type');
    expect(typeof payload.computed_distance_m).toBe('number');
    expect(typeof payload.avg_pace_s_per_km).toBe('number');
    expect(Array.isArray(payload.splits)).toBe(true);
    expect((payload.splits as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect((payload.splits as unknown[]).every((s) => Number.isInteger(s))).toBe(true);
  });

  it('produces outbox activity.submitted matching root contract for treadmill without track', async () => {
    let capturedCreate: CreateActivityInput | undefined;
    const activityRepo = {
      findByClientRunId: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(async (data: CreateActivityInput) => {
        capturedCreate = data;
        return {
          ...data,
          status: 'pending',
          coins_awarded: null,
          reject_reason: null,
          created_at: new Date(),
          updated_at: new Date(),
          deleted_at: null,
          outcome: null,
          splits: [],
        } as unknown as ActivityWithDetails;
      }),
    } as unknown as ActivityRepository;

    const persistence = new ActivityPersistenceService(
      activityRepo,
      { put: jest.fn(), get: jest.fn(), delete: jest.fn() } as unknown as TrackStorage,
      {
        runInTransaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => fn({})),
      } as unknown as TransactionHelper,
      createFakeConfig(),
    );

    const result = await persistence.saveNewActivity({
      owner_id: 'g_contract_02',
      owner_type: 'guest',
      client_run_id: 'tm-contract-02',
      activity_type: 'treadmill',
      started_at: new Date('2026-12-03T10:00:00.000Z'),
      ended_at: new Date('2026-12-03T10:20:00.000Z'),
      duration_s: 1200,
      distance_m: 3000,
      source: null,
    });

    expect(result.status).toBe('created');
    const envelope = capturedCreate!.outbox!.payload as Record<string, unknown>;
    const payload = envelope.payload as Record<string, unknown>;

    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const validateRoot = ajv.compile(loadRootActivitySubmittedSchema());
    expect(validateRoot(envelope)).toBe(true);

    expect(payload).toMatchObject({
      owner_id: 'g_contract_02',
      owner_type: 'guest',
      type: 'treadmill',
      source: 'manual',
      distance_m: 3000,
      reported_distance_m: 3000,
      computed_distance_m: 3000,
      avg_pace_s_per_km: null,
      splits: [],
      steps: null,
      dropped_points: 0,
      track_available: false,
    });
  });

  it('returns GET /internal/activities/:id payload aligned with contract fields', async () => {
    const stored: ActivityWithDetails = {
      id: 'a_01CONTRACT',
      owner_id: 'u_contract_03',
      owner_type: 'user',
      client_run_id: 'cr_01',
      payload_hash: 'a'.repeat(64),
      activity_type: 'run',
      status: 'pending',
      last_event_at: null,
      started_at: new Date('2026-12-03T09:00:00.000Z'),
      ended_at: new Date('2026-12-03T09:10:00.000Z'),
      duration_s: 600,
      distance_m: 2010,
      reported_distance_m: null,
      elevation_gain_m: 12,
      avg_pace_s_per_km: 298.5,
      route_polyline: '_p~iF~ps|U',
      track_ref: 'tracks/2026/12/a_01CONTRACT.json.gz',
      point_count: 100,
      dropped_points: 2,
      steps: 2400,
      source: null,
      room_id: null,
      estimated_coins: 20,
      device_model: 'Pixel 8',
      app_version: '1.4.0',
      mock_location: false,
      title: null,
      note: null,
      created_at: new Date(),
      updated_at: new Date(),
      deleted_at: null,
      splits: [
        { id: 1, activity_id: 'a_01CONTRACT', km_index: 1, split_s: 295 },
        { id: 2, activity_id: 'a_01CONTRACT', km_index: 2, split_s: 305 },
      ],
      outcome: null,
    };

    const queryService = new ActivityQueryService(
      { findById: jest.fn().mockResolvedValue(stored) } as unknown as ActivityRepository,
      {} as ObjectCleanupRepository,
      {} as TrackStorage,
      {} as TransactionHelper,
      createFakeConfig(),
    );

    const internalDetail = await queryService.getInternalById('a_01CONTRACT');
    expect(internalDetail).toMatchObject({
      id: 'a_01CONTRACT',
      owner_id: 'u_contract_03',
      owner_type: 'user',
      type: 'run',
      source: 'gps',
      reported_distance_m: 2010,
      computed_distance_m: 2010,
      avg_pace_s_per_km: 298.5,
      splits: [295, 305],
      steps: 2400,
      dropped_points: 2,
      track_available: true,
      coins_awarded: null,
      route_polyline: '_p~iF~ps|U',
      deleted_at: null,
      device: {
        model: 'Pixel 8',
        app_version: '1.4.0',
        mock_location: false,
      },
    });
  });
});
