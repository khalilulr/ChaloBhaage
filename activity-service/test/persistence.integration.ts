import * as fs from 'fs';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { AppConfig } from '../src/common/config/app.config';
import { generateActivityId, generateEventId } from '../src/common/ids/generate-id';
import { generateSteadyRun } from '../src/domain/fixtures/synthetic-tracks';
import { ActivityPersistenceService } from '../src/modules/activities/activity-persistence.service';
import { S3TrackStorage } from '../src/modules/tracks/s3-track.storage';
import { decodeTrack, encodeTrack, TrackCodecError } from '../src/modules/tracks/track-codec';
import { StorageUnavailableError } from '../src/modules/tracks/track-storage.interface';
import { ActivityRepository } from '../src/repositories/activity.repository.interface';
import { PersistenceTestEnv, startPersistenceTestEnv } from './helpers/testcontainers-env';

describe('Activity Service Persistence (Testcontainers Postgres + MinIO)', () => {
  let env: PersistenceTestEnv;

  beforeAll(async () => {
    env = await startPersistenceTestEnv();
  });

  afterAll(async () => {
    if (env) {
      await env.stop();
    }
  });

  async function resetState(): Promise<void> {
    await env.prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "splits", "activity_outcomes", "activities", "outbox", "processed_events" RESTART IDENTITY CASCADE',
    );
    const keys = await env.listAllBucketKeys();
    await Promise.all(keys.map((k) => env.storage.delete(k)));
  }

  beforeEach(async () => {
    await resetState();
  });

  function makeRunInput(
    overrides: Partial<Parameters<ActivityPersistenceService['saveNewActivity']>[0]> = {},
  ) {
    const startedAt = new Date('2026-12-01T06:00:00.000Z');
    const endedAt = new Date('2026-12-01T06:26:00.000Z');
    return {
      owner_id: 'u_owner_01',
      client_run_id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      activity_type: 'run' as const,
      started_at: startedAt,
      ended_at: endedAt,
      duration_s: 1560,
      reported_distance_m: 5200,
      track: generateSteadyRun(5_200, 300, 10),
      trace_id: 'trace-int-001',
      ...overrides,
    };
  }

  it('saveNewActivity writes activity, splits, S3 object, and schema-valid outbox row', async () => {
    const res = await env.persistenceService.saveNewActivity(makeRunInput());
    expect(res.status).toBe('created');
    if (res.status !== 'created') return;

    expect(res.activity.splits).toHaveLength(5);
    expect(res.activity.track_ref).toMatch(/^tracks\/2026\/12\/a_.*\.json\.gz$/);
    expect(res.activity.route_polyline).toBeTruthy();

    const keys = await env.listAllBucketKeys();
    expect(keys).toEqual([res.activity.track_ref]);

    const outboxRows = await env.prisma.outbox.findMany();
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0].event_type).toBe('activity.submitted');

    const schemaPath = path.resolve(__dirname, '../contracts/activity.submitted.v1.json');
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8')) as Record<string, unknown>;
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    expect(validate(outboxRows[0].payload)).toBe(true);
  });

  it('failure after S3 upload leaves zero DB rows and an orphan object findable by listOlderThan', async () => {
    const failingRepo: ActivityRepository = Object.assign(
      Object.create(Object.getPrototypeOf(env.activityRepo)),
      env.activityRepo,
      {
        create: async () => {
          throw new Error('Injected DB failure after S3 put');
        },
      },
    );

    const svc = new ActivityPersistenceService(
      failingRepo,
      env.storage,
      env.txHelper,
      env.appConfig,
    );

    await expect(svc.saveNewActivity(makeRunInput())).rejects.toThrow('Injected DB failure');

    expect(await env.prisma.activity.count()).toBe(0);
    expect(await env.prisma.outbox.count()).toBe(0);

    const orphans = await env.storage.listOlderThan('tracks/', new Date(Date.now() + 60_000), 10);
    expect(orphans).toHaveLength(1);
  });

  it('throws StorageUnavailableError and writes zero DB rows when storage is unreachable', async () => {
    const brokenConfig = new AppConfig(
      new ConfigService({
        DATABASE_URL: env.databaseUrl,
        RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
        S3_ENDPOINT: 'http://127.0.0.1:19999', // closed port
        S3_REGION: 'us-east-1',
        S3_BUCKET: env.bucket,
        S3_ACCESS_KEY: 'minioadmin',
        S3_SECRET_KEY: 'minioadmin',
        IDENTITY_JWKS_URL: 'http://localhost:3001/.well-known/jwks.json',
        INTERNAL_API_TOKEN: 'test-internal-token',
      }),
    );
    const brokenStorage = new S3TrackStorage(brokenConfig);
    const svc = new ActivityPersistenceService(
      env.activityRepo,
      brokenStorage,
      env.txHelper,
      brokenConfig,
    );

    await expect(svc.saveNewActivity(makeRunInput())).rejects.toThrow(StorageUnavailableError);
    brokenStorage.onModuleDestroy();

    expect(await env.prisma.activity.count()).toBe(0);
    expect(await env.prisma.outbox.count()).toBe(0);
  });

  it('20 concurrent saves with identical client_run_id and payload create 1 activity, 1 object, 1 outbox row', async () => {
    const sharedInput = makeRunInput({ client_run_id: 'concurrent-run-001' });

    const results = await Promise.all(
      Array.from({ length: 20 }, () => env.persistenceService.saveNewActivity(sharedInput)),
    );

    const created = results.filter((r) => r.status === 'created');
    const replayed = results.filter((r) => r.status === 'replayed');

    expect(created).toHaveLength(1);
    expect(replayed).toHaveLength(19);

    const winnerId = created[0].status === 'created' ? created[0].activity.id : '';
    for (const r of results) {
      expect(r.status === 'created' || r.status === 'replayed').toBe(true);
      if (r.status === 'created' || r.status === 'replayed') {
        expect(r.activity.id).toBe(winnerId);
      }
    }

    expect(await env.prisma.activity.count()).toBe(1);
    expect(await env.prisma.outbox.count()).toBe(1);
    expect(await env.listAllBucketKeys()).toHaveLength(1);
  });

  it('returns conflict for same owner + different payload, and id-taken for different owner', async () => {
    const base = makeRunInput({ client_run_id: 'idemp-case-001' });
    const first = await env.persistenceService.saveNewActivity(base);
    expect(first.status).toBe('created');

    const diffPayload = await env.persistenceService.saveNewActivity({
      ...base,
      duration_s: base.duration_s + 10,
    });
    expect(diffPayload.status).toBe('conflict');

    const diffOwner = await env.persistenceService.saveNewActivity({
      ...base,
      owner_id: 'u_different_owner',
    });
    expect(diffOwner.status).toBe('id-taken');
  });

  it('keyset pagination has no duplicates or gaps across tied started_at timestamps and filters', async () => {
    const tiedStart = new Date('2026-12-01T08:00:00.000Z');
    const earlierStart = new Date('2026-11-30T08:00:00.000Z');

    const createdIds: string[] = [];
    for (let i = 0; i < 7; i++) {
      const id = generateActivityId();
      createdIds.push(id);
      await env.activityRepo.create({
        id,
        owner_id: 'u_paginate',
        client_run_id: `page-run-${i}`,
        payload_hash: 'a'.repeat(64),
        activity_type: i % 2 === 0 ? 'run' : 'walk',
        started_at: i < 4 ? tiedStart : earlierStart,
        ended_at: new Date((i < 4 ? tiedStart : earlierStart).getTime() + 600_000),
        duration_s: 600,
        distance_m: 2000,
        reported_distance_m: 2000,
        elevation_gain_m: 10,
        avg_pace_s_per_km: 300,
        route_polyline: 'abc',
        track_ref: null,
        dropped_points: 0,
        steps: i % 2 === 1 ? 2500 : null,
        source: null,
        room_id: null,
        estimated_coins: 16,
        device_model: null,
        app_version: null,
        splits: [],
        outbox: {
          id: generateEventId(),
          event_type: 'activity.submitted',
          routing_key: 'activity.submitted',
          payload: {},
        },
      });
    }

    const collected: string[] = [];
    let cursor: { started_at: Date; id: string } | undefined;
    let pages = 0;

    do {
      const page = await env.activityRepo.listByOwner({
        owner_id: 'u_paginate',
        limit: 2,
        cursor,
      });
      pages += 1;
      collected.push(...page.items.map((a) => a.id));
      cursor = page.next_cursor ?? undefined;
    } while (cursor);

    expect(pages).toBe(4);
    expect(collected).toHaveLength(7);
    expect(new Set(collected).size).toBe(7);

    // Filtered by activity_type + date window
    const filteredRuns = await env.activityRepo.listByOwner({
      owner_id: 'u_paginate',
      limit: 10,
      activity_type: 'run',
      from: tiedStart,
      to: tiedStart,
    });
    expect(filteredRuns.items.every((a) => a.activity_type === 'run')).toBe(true);
    expect(filteredRuns.items).toHaveLength(2);
  });

  it('summary counts only verified non-deleted activities and computes best 5 km from splits', async () => {
    const createWithSplits = async (
      idx: number,
      splits: number[],
      status: 'pending' | 'verified' | 'rejected' | 'left',
      deleted = false,
    ) => {
      const id = generateActivityId();
      await env.activityRepo.create({
        id,
        owner_id: 'u_summary',
        client_run_id: `sum-run-${idx}`,
        payload_hash: 'b'.repeat(64),
        activity_type: 'run',
        started_at: new Date('2026-12-01T07:00:00.000Z'),
        ended_at: new Date('2026-12-01T07:30:00.000Z'),
        duration_s: 1800,
        distance_m: 6000,
        reported_distance_m: 6000,
        elevation_gain_m: 50,
        avg_pace_s_per_km: 300,
        route_polyline: 'poly',
        track_ref: 'tracks/2026/12/x.json.gz',
        dropped_points: 0,
        steps: null,
        source: null,
        room_id: null,
        estimated_coins: 48,
        device_model: null,
        app_version: null,
        splits: splits.map((s, k) => ({ km_index: k + 1, split_s: s })),
        outbox: {
          id: generateEventId(),
          event_type: 'activity.submitted',
          routing_key: 'activity.submitted',
          payload: {},
        },
      });
      if (status !== 'pending') {
        await env.prisma.activity.update({ where: { id }, data: { status } });
      }
      if (deleted) {
        await env.activityRepo.softDelete(id, 'u_summary');
      }
    };

    // Verified run 1: best 5km window = 290+285+280+285+290 = 1430
    await createWithSplits(1, [310, 290, 285, 280, 285, 290], 'verified');
    // Pending & rejected & deleted runs with faster splits MUST be excluded
    await createWithSplits(2, [200, 200, 200, 200, 200], 'pending');
    await createWithSplits(3, [190, 190, 190, 190, 190], 'rejected');
    await createWithSplits(4, [180, 180, 180, 180, 180], 'verified', true);
    await createWithSplits(5, [170, 170, 170, 170, 170], 'left');

    const summary = await env.activityRepo.getSummaryByOwner('u_summary');
    expect(summary.by_type.run.count).toBe(1);
    expect(summary.by_type.run.distance_m).toBe(6000);
    expect(summary.by_type.run.elevation_gain_m).toBe(50);
    expect(summary.best_5km_s).toBe(1430);
  });

  it('softDelete clears track_ref and route_polyline, is repeatable, and hides from listByOwner', async () => {
    const saved = await env.persistenceService.saveNewActivity(makeRunInput({ owner_id: 'u_del' }));
    expect(saved.status).toBe('created');
    if (saved.status !== 'created') return;

    const id = saved.activity.id;
    expect(await env.activityRepo.softDelete(id, 'u_del')).toBe(true);
    // Repeatable
    expect(await env.activityRepo.softDelete(id, 'u_del')).toBe(true);

    const raw = await env.activityRepo.findById(id, true);
    expect(raw?.deleted_at).not.toBeNull();
    expect(raw?.track_ref).toBeNull();
    expect(raw?.route_polyline).toBeNull();

    expect(await env.activityRepo.findById(id)).toBeNull();
    const history = await env.activityRepo.listByOwner({ owner_id: 'u_del', limit: 10 });
    expect(history.items).toHaveLength(0);
  });

  it('applyStatusEvent enforces state machine, stale events, and optimistic concurrency', async () => {
    const saved = await env.persistenceService.saveNewActivity(makeRunInput());
    if (saved.status !== 'created') throw new Error('expected created');
    const id = saved.activity.id;

    const t1 = new Date('2026-12-01T07:00:00.000Z');
    const t0 = new Date('2026-12-01T06:55:00.000Z');
    const t2 = new Date('2026-12-01T07:05:00.000Z');

    // Invalid direct transition pending -> rejected
    const invalid = await env.activityRepo.applyStatusEvent({
      activity_id: id,
      next_status: 'rejected',
      occurred_at: t1,
    });
    expect(invalid).toEqual({
      applied: false,
      reason: 'invalid_transition',
      status: 'pending',
    });

    // Two concurrent events on pending activity -> exactly one winner
    const [w1, w2] = await Promise.all([
      env.activityRepo.applyStatusEvent({
        activity_id: id,
        next_status: 'needs_review',
        occurred_at: t1,
      }),
      env.activityRepo.applyStatusEvent({
        activity_id: id,
        next_status: 'verified',
        occurred_at: t1,
      }),
    ]);
    const winners = [w1, w2].filter((r) => r.applied);
    expect(winners).toHaveLength(1);

    // If winner happened to be needs_review, test stale event + valid completion
    if (winners[0].applied && winners[0].status === 'needs_review') {
      const stale = await env.activityRepo.applyStatusEvent({
        activity_id: id,
        next_status: 'verified',
        occurred_at: t0,
      });
      expect(stale).toEqual({
        applied: false,
        reason: 'stale_event',
        status: 'needs_review',
      });

      const final = await env.activityRepo.applyStatusEvent({
        activity_id: id,
        next_status: 'verified',
        occurred_at: t2,
      });
      expect(final).toEqual({ applied: true, status: 'verified', last_event_at: t2 });
    }
  });

  it('repointOwner and deleteByOwner execute safely in batches and handle repeats', async () => {
    for (let i = 0; i < 5; i++) {
      await env.persistenceService.saveNewActivity(
        makeRunInput({ owner_id: 'g_temp', client_run_id: `guest-run-${i}` }),
      );
    }

    expect(await env.activityRepo.repointOwner('g_temp', 'u_merged', 2)).toBe(2);
    expect(await env.activityRepo.repointOwner('g_temp', 'u_merged', 2)).toBe(2);
    expect(await env.activityRepo.repointOwner('g_temp', 'u_merged', 2)).toBe(1);
    expect(await env.activityRepo.repointOwner('g_temp', 'u_merged', 2)).toBe(0);

    const b1 = await env.activityRepo.deleteByOwner('u_merged', 2);
    const b2 = await env.activityRepo.deleteByOwner('u_merged', 2);
    const b3 = await env.activityRepo.deleteByOwner('u_merged', 2);
    const b4 = await env.activityRepo.deleteByOwner('u_merged', 2);

    expect(b1).toHaveLength(2);
    expect(b2).toHaveLength(2);
    expect(b3).toHaveLength(1);
    expect(b4).toHaveLength(0);
    expect(await env.prisma.activity.count()).toBe(0);
  });

  it('OutcomeRepository upserts coins_awarded and level_cleared/new_level independently in either order', async () => {
    const a1 = await env.persistenceService.saveNewActivity(
      makeRunInput({ client_run_id: 'out-order-1' }),
    );
    const a2 = await env.persistenceService.saveNewActivity(
      makeRunInput({ client_run_id: 'out-order-2' }),
    );
    if (a1.status !== 'created' || a2.status !== 'created') throw new Error('expected created');

    await env.outcomeRepo.upsertCoinsAwarded(a1.activity.id, 42);
    await env.outcomeRepo.upsertLevelOutcome(a1.activity.id, true, 7);

    await env.outcomeRepo.upsertLevelOutcome(a2.activity.id, true, 7);
    await env.outcomeRepo.upsertCoinsAwarded(a2.activity.id, 42);

    const o1 = await env.outcomeRepo.findByActivityId(a1.activity.id);
    const o2 = await env.outcomeRepo.findByActivityId(a2.activity.id);

    expect(o1?.coins_awarded).toBe(42);
    expect(o1?.level_cleared).toBe(true);
    expect(o1?.new_level).toBe(7);
    expect(o2?.coins_awarded).toBe(42);
    expect(o2?.level_cleared).toBe(true);
    expect(o2?.new_level).toBe(7);
  });

  it('OutboxRepository FOR UPDATE SKIP LOCKED ensures two concurrent workers never claim the same row', async () => {
    await env.txHelper.runInTransaction(async (tx) => {
      for (let i = 0; i < 4; i++) {
        await env.outboxRepo.insert(
          {
            id: generateEventId(),
            event_type: 'activity.submitted',
            routing_key: 'activity.submitted',
            payload: { idx: i },
          },
          tx,
        );
      }
    });

    // Hold Worker 1's lock open while Worker 2 calls fetchUnpublished(2, tx)
    let releaseWorker1!: () => void;
    const worker1Locked = new Promise<void>((res) => {
      releaseWorker1 = res;
    });
    let worker1Signal!: () => void;
    const worker1HasRows = new Promise<void>((res) => {
      worker1Signal = res;
    });

    const w1Promise = env.txHelper.runInTransaction(async (tx) => {
      const rows = await env.outboxRepo.fetchUnpublished(2, tx);
      worker1Signal();
      await worker1Locked;
      return rows.map((r) => r.id);
    });

    await worker1HasRows;
    const w2Ids = await env.txHelper.runInTransaction(async (tx) => {
      const rows = await env.outboxRepo.fetchUnpublished(2, tx);
      return rows.map((r) => r.id);
    });
    releaseWorker1();
    const w1Ids = await w1Promise;

    expect(w1Ids).toHaveLength(2);
    expect(w2Ids).toHaveLength(2);
    expect(w1Ids.some((id) => w2Ids.includes(id))).toBe(false);
  });

  it('ProcessedEventsRepository.runOnce runs fn once on duplicate delivery and leaves no record on failure', async () => {
    let calls = 0;
    const firstFail = env.processedEventsRepo.runOnce('ev_fail_01', async () => {
      calls += 1;
      throw new Error('transient consumer error');
    });
    await expect(firstFail).rejects.toThrow('transient consumer error');
    expect(await env.processedEventsRepo.exists('ev_fail_01')).toBe(false);

    // Retry succeeds and duplicate delivery skips
    const retry = await env.processedEventsRepo.runOnce('ev_fail_01', async () => {
      calls += 1;
      return 'ok';
    });
    const dup = await env.processedEventsRepo.runOnce('ev_fail_01', async () => {
      calls += 1;
      return 'should-not-run';
    });

    expect(retry).toEqual({ executed: true, result: 'ok' });
    expect(dup).toEqual({ executed: false });
    expect(calls).toBe(2); // 1 failed + 1 succeeded; duplicate skipped
  });

  it('TrackStorage handles put, getStream, exists, delete, signed URL expiry, and codec blocks gzip bombs', async () => {
    const pts = generateSteadyRun(1_000, 300, 30);
    const { buffer } = await encodeTrack(pts);
    const key = 'tracks/2026/12/a_storage_test.json.gz';

    expect(await env.storage.exists(key)).toBe(false);
    await env.storage.put(key, buffer);
    expect(await env.storage.exists(key)).toBe(true);

    // Stream download + decode
    const stream = await env.storage.getStream(key);
    const chunks: Buffer[] = [];
    for await (const ch of stream) {
      chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
    }
    const decoded = await decodeTrack(Buffer.concat(chunks), 1_048_576);
    expect(decoded).toHaveLength(pts.length);

    // Signed URL works initially, then expires after TTL
    const signed = await env.storage.signedGetUrl(key, 2);
    const okRes = await fetch(signed);
    expect(okRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 2600));
    const expiredRes = await fetch(signed);
    expect(expiredRes.status).toBe(403);

    await env.storage.delete(key);
    expect(await env.storage.exists(key)).toBe(false);

    // Gzip bomb test: 1 MB of zeros compresses to ~1 KB, refused when cap is 64 KB
    const { gzipSync } = await import('zlib');
    const bomb = gzipSync(Buffer.alloc(1024 * 1024, 0x41));
    await expect(decodeTrack(bomb, 64 * 1024)).rejects.toThrow(TrackCodecError);
  });

  it('persists partial left activity with zero coins, no outbox event, terminal status, and excludes it from verified summary', async () => {
    const partial = await env.persistenceService.saveRoomPartialActivity({
      owner_id: 'u_left_summary',
      owner_type: 'user',
      client_run_id: 'room-leave-r_pg-m_pg',
      activity_type: 'run',
      room_id: 'r_pg',
      started_at: new Date('2026-12-02T07:00:00.000Z'),
      ended_at: new Date('2026-12-02T07:12:00.000Z'),
      duration_s: 720,
      distance_m: 2350,
    });
    expect(partial.status).toBe('created');
    if (partial.status === 'id-taken') return;
    expect(partial.activity.status).toBe('left');
    expect(partial.activity.estimated_coins).toBe(0);

    const outboxCount = await env.prisma.outbox.count({
      where: { event_type: 'activity.submitted' },
    });
    expect(outboxCount).toBe(0);

    const transition = await env.activityRepo.applyStatusEvent({
      activity_id: partial.activity.id,
      next_status: 'verified',
      occurred_at: new Date('2026-12-02T07:13:00.000Z'),
    });
    expect(transition).toEqual({
      applied: false,
      reason: 'already_final',
      status: 'left',
    });

    const summary = await env.activityRepo.getSummaryByOwner('u_left_summary');
    expect(summary.by_type.run.count).toBe(0);
    expect(summary.by_type.run.distance_m).toBe(0);
  });
});
