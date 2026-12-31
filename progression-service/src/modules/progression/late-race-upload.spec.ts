import { ProgressionService } from './progression.service';

describe('ProgressionService late race upload & DNF Elo/wins idempotency', () => {
  const sampleConfig = {
    version: 1,
    rating: {
      start_rating: 1000,
      k_factor: 20,
      race_k: 24,
      min_rating: 100,
      max_rating: 3000,
      reference_pace: { run: 360, walk: 720 },
    },
    tiers: [
      { name: 'newbie', min_rating: 0, min_levels: 0 },
      { name: 'pupil', min_rating: 1100, min_levels: 1 },
    ],
    walk_tier_cap: 'pupil',
    badges: [],
  };

  function makeHarness() {
    const participations = new Map<string, Record<string, unknown>>();
    const stats = new Map<string, Record<string, unknown>>([
      ['u_host', { user_id: 'u_host', races_finished: 0, race_wins: 0, updated_at: new Date() }],
      ['u_late', { user_id: 'u_late', races_finished: 0, race_wins: 0, updated_at: new Date() }],
    ]);
    const ratings = new Map<string, Record<string, unknown>>([
      [
        'u_host',
        { user_id: 'u_host', type: 'run', rating: 1000, tier: 'newbie', config_version: 1 },
      ],
      [
        'u_late',
        { user_id: 'u_late', type: 'run', rating: 1000, tier: 'newbie', config_version: 1 },
      ],
    ]);
    const ratingEvents = new Map<string, Record<string, unknown>>();

    const keyFor = (roomId: string, userId: string) => `${roomId}:${userId}`;

    const tx = {
      $executeRaw: jest.fn(async () => 1),
      raceParticipation: {
        findMany: jest.fn(async ({ where }: { where: { room_id: string } }) =>
          Array.from(participations.values())
            .filter((p) => p.room_id === where.room_id)
            .map((p) => ({ ...p })),
        ),
        findUnique: jest.fn(
          async ({
            where,
          }: {
            where: { room_id_user_id: { room_id: string; user_id: string } };
          }) => {
            const p = participations.get(
              keyFor(where.room_id_user_id.room_id, where.room_id_user_id.user_id),
            );
            return p ? { ...p } : null;
          },
        ),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const rec = { ...data };
          participations.set(keyFor(String(rec.room_id), String(rec.user_id)), rec);
          return { ...rec };
        }),
        update: jest.fn(
          async ({
            where,
            data,
          }: {
            where: { room_id_user_id: { room_id: string; user_id: string } };
            data: Record<string, unknown>;
          }) => {
            const k = keyFor(where.room_id_user_id.room_id, where.room_id_user_id.user_id);
            const cur = participations.get(k)!;
            const next = { ...cur, ...data };
            participations.set(k, next);
            return { ...next };
          },
        ),
      },
      raceActivityState: {
        findMany: jest.fn(async () => []),
        findUnique: jest.fn(async () => null),
      },
      userStats: {
        findUnique: jest.fn(
          async ({ where }: { where: { user_id: string } }) => stats.get(where.user_id) ?? null,
        ),
        findUniqueOrThrow: jest.fn(async ({ where }: { where: { user_id: string } }) =>
          stats.get(where.user_id)!,
        ),
        update: jest.fn(
          async ({
            where,
            data,
          }: {
            where: { user_id: string };
            data: Record<string, unknown>;
          }) => {
            const cur = stats.get(where.user_id)!;
            const next = { ...cur, ...data };
            stats.set(where.user_id, next);
            return next;
          },
        ),
      },
      levelRecord: { count: jest.fn(async () => 0) },
      rating: {
        findUnique: jest.fn(
          async ({ where }: { where: { user_id_type: { user_id: string; type: string } } }) =>
            ratings.get(where.user_id_type.user_id) ?? null,
        ),
        update: jest.fn(
          async ({
            where,
            data,
          }: {
            where: { user_id_type: { user_id: string; type: string } };
            data: Record<string, unknown>;
          }) => {
            const cur = ratings.get(where.user_id_type.user_id)!;
            const next = { ...cur, ...data };
            ratings.set(where.user_id_type.user_id, next);
            return next;
          },
        ),
      },
      ratingEvent: {
        upsert: jest.fn(
          async ({
            where,
            create,
            update,
          }: {
            where: { user_id_type_source_ref_id: { user_id: string; ref_id: string } };
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }) => {
            const k = `${where.user_id_type_source_ref_id.ref_id}:${where.user_id_type_source_ref_id.user_id}`;
            const existing = ratingEvents.get(k);
            const next = existing ? { ...existing, ...update } : { ...create };
            ratingEvents.set(k, next);
            return next;
          },
        ),
        deleteMany: jest.fn(async () => ({ count: 0 })),
      },
      userBadge: {
        findMany: jest.fn(async () => []),
        createMany: jest.fn(async () => ({ count: 0 })),
      },
      streak: {
        findUnique: jest.fn(async () => ({ current_days: 0, longest_days: 0 })),
      },
      userLevel: {
        findUnique: jest.fn(async () => ({ current_level: 1 })),
      },
      outbox: { create: jest.fn(async () => ({})) },
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join(' ');
        if (sql.includes('"ratings"')) {
          const userId = String(values[0]);
          const row = ratings.get(userId);
          return row ? [{ rating: row.rating, tier: row.tier }] : [];
        }
        return [{ user_id: String(values[0] ?? '') }];
      }),
    };

    const configCache = { getSnapshot: () => sampleConfig };
    const contracts = {
      validate: jest.fn(() => ({ valid: true })),
      validateOrThrow: jest.fn(),
    };
    const service = new ProgressionService(
      {} as never,
      {} as never,
      configCache as never,
      contracts as never,
    );
    return { service, tx, stats, ratings, participations, ratingEvents };
  }

  it('excludes DNF runner from Elo/wins initially and updates results, Elo and wins exactly once on verified late upload', async () => {
    const { service, tx, stats, ratings, participations } = makeHarness();
    const t0 = new Date('2026-12-31T10:00:00.000Z');
    const t1 = new Date('2026-12-31T10:02:00.000Z');

    // 1. Race ends with host finished #1 and late runner marked DNF (finish_s: null)
    await service.processRaceFinishedInTx(
      tx as never,
      {
        room_id: 'rm_late_1',
        mode: 'distance',
        trace_id: 'tr_late_1',
        results: [
          {
            member_id: 'm_host',
            subject_id: 'u_host',
            subject_type: 'user',
            rank: 1,
            distance_m: 1000,
            finish_s: 120,
            tied: false,
            left_early: false,
          },
          {
            member_id: 'm_late',
            subject_id: 'u_late',
            subject_type: 'user',
            rank: 2,
            distance_m: 800,
            finish_s: null,
            tied: false,
            left_early: false,
          },
        ],
      },
      t0,
    );

    expect(participations.get('rm_late_1:u_late')?.status).toBe('dnf');
    expect(stats.get('u_host')?.races_finished).toBe(1);
    expect(stats.get('u_host')?.race_wins).toBe(1);
    expect(stats.get('u_late')?.races_finished).toBe(0);
    expect(stats.get('u_late')?.race_wins).toBe(0);
    expect(ratings.get('u_host')?.rating).toBe(1000);
    expect(ratings.get('u_late')?.rating).toBe(1000);

    // 2. Late upload verifies faster finish (rank 1 for u_late, rank 2 for u_host)
    const updatePayload = {
      room_id: 'rm_late_1',
      trigger_activity_id: 'a_late_1',
      trigger_subject_id: 'u_late',
      affected_members: [
        { subject_id: 'u_late', subject_type: 'user', disqualified: false, restored: false },
      ],
      participant_updates: [
        {
          member_id: 'm_late',
          subject_id: 'u_late',
          subject_type: 'user',
          rank: 1,
          tied: false,
          status: 'valid' as const,
          activity_id: 'a_late_1',
        },
        {
          member_id: 'm_host',
          subject_id: 'u_host',
          subject_type: 'user',
          rank: 2,
          tied: false,
          status: 'valid' as const,
          activity_id: 'a_host_1',
        },
      ],
      occurred_at: t1,
      trace_id: 'tr_late',
    };

    await service.handleRoomResultsUpdatedInTx(tx as never, updatePayload, t1);

    expect(stats.get('u_late')?.races_finished).toBe(1);
    expect(stats.get('u_late')?.race_wins).toBe(1);
    expect(stats.get('u_host')?.races_finished).toBe(1);
    expect(stats.get('u_host')?.race_wins).toBe(0);
    expect(Number(ratings.get('u_late')?.rating)).toBeGreaterThan(1000);
    expect(Number(ratings.get('u_host')?.rating)).toBeLessThan(1000);

    const lateRatingOnce = ratings.get('u_late')?.rating;
    const hostRatingOnce = ratings.get('u_host')?.rating;

    // 3. Replaying the same update with newer occurred_at must NOT double-count stats or Elo
    await service.handleRoomResultsUpdatedInTx(
      tx as never,
      { ...updatePayload, occurred_at: new Date(t1.getTime() + 1000) },
      new Date(t1.getTime() + 1000),
    );
    expect(stats.get('u_late')?.races_finished).toBe(1);
    expect(stats.get('u_late')?.race_wins).toBe(1);
    expect(stats.get('u_host')?.race_wins).toBe(0);
    expect(ratings.get('u_late')?.rating).toBe(lateRatingOnce);
    expect(ratings.get('u_host')?.rating).toBe(hostRatingOnce);
  });
});
