import { TransactionHelper } from '../../prisma/transaction.helper';
import { AppConfig } from '../../common/config/app.config';
import {
  ActivityRepository,
  ActivityWithDetails,
  CreateActivityInput,
} from '../../repositories/activity.repository.interface';
import { TrackStorage } from '../tracks/track-storage.interface';
import { ActivityPersistenceService } from './activity-persistence.service';

function createFakeConfig(): AppConfig {
  return {
    maxDistanceM: 250000,
    internalApiToken: 'dev-internal',
  } as unknown as AppConfig;
}

describe('ActivityPersistenceService.saveRoomPartialActivity', () => {
  it('saves a partial room activity with status left and no outbox event, and replays idempotently', async () => {
    let capturedCreate: CreateActivityInput | undefined;
    let stored: ActivityWithDetails | null = null;

    const activityRepo = {
      findByClientRunId: jest.fn(async () => stored),
      create: jest.fn(async (data: CreateActivityInput) => {
        capturedCreate = data;
        stored = {
          ...data,
          status: data.status ?? 'pending',
          last_event_at: null,
          created_at: new Date(),
          updated_at: new Date(),
          deleted_at: null,
          outcome: null,
          splits: [],
        } as unknown as ActivityWithDetails;
        return stored;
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

    const service = new ActivityPersistenceService(
      activityRepo,
      trackStorage,
      txHelper,
      createFakeConfig(),
    );

    const startedAt = new Date('2026-12-03T09:00:00.000Z');
    const endedAt = new Date('2026-12-03T09:08:20.000Z');

    const first = await service.saveRoomPartialActivity({
      owner_id: 'u_runner_1',
      owner_type: 'user',
      client_run_id: 'room-leave-r_1-m_1',
      activity_type: 'run',
      room_id: 'r_1',
      started_at: startedAt,
      ended_at: endedAt,
      duration_s: 500,
      distance_m: 1620,
    });

    expect(first.status).toBe('created');
    if (first.status !== 'id-taken') {
      expect(first.activity.status).toBe('left');
      expect(first.activity.distance_m).toBe(1620);
      expect(first.activity.room_id).toBe('r_1');
    }
    expect(capturedCreate?.outbox).toBeUndefined();
    expect(capturedCreate?.source).toBe('room_leave');

    const replay = await service.saveRoomPartialActivity({
      owner_id: 'u_runner_1',
      owner_type: 'user',
      client_run_id: 'room-leave-r_1-m_1',
      activity_type: 'run',
      room_id: 'r_1',
      started_at: startedAt,
      ended_at: new Date('2026-12-03T09:08:25.000Z'),
      duration_s: 505,
      distance_m: 1620,
    });

    expect(replay.status).toBe('replayed');
    expect(activityRepo.create).toHaveBeenCalledTimes(1);

    const conflict = await service.saveRoomPartialActivity({
      owner_id: 'u_other_user',
      owner_type: 'user',
      client_run_id: 'room-leave-r_1-m_1',
      activity_type: 'run',
      room_id: 'r_1',
      started_at: startedAt,
      ended_at: endedAt,
      duration_s: 500,
      distance_m: 1620,
    });
    expect(conflict.status).toBe('id-taken');
  });
});
