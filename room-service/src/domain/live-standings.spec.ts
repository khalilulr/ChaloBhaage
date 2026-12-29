import {
  buildEnrichedRunners,
  buildRaceMeta,
  deriveRoomStatus,
  personalizeStandingsPayload,
  shouldRoomFinish,
} from './index';

describe('live-standings & timeout domain rules', () => {
  const goAtMs = 1_700_000_000_000;

  it('computes distance race ranks, signed gaps, ties, finished/left/disconnected statuses', () => {
    const runners = buildEnrichedRunners({
      mode: 'distance',
      targetValue: 5000,
      goAtMs,
      serverNowMs: goAtMs + 600_000,
      runners: [
        {
          runner_id: 'm_disc',
          display_name: 'Deepak',
          color: '#2A9D8F',
          distance_m: 3100,
          finish_s: null,
          left_at: null,
          connected: false,
        },
        {
          runner_id: 'm_fin1',
          display_name: 'Aarav',
          color: '#E63946',
          distance_m: 5000,
          finish_s: 1200,
          left_at: null,
          connected: true,
        },
        {
          runner_id: 'm_fin2',
          display_name: 'Meera',
          color: '#E9C46A',
          distance_m: 5000,
          finish_s: 1200,
          left_at: null,
          connected: true,
        },
        {
          runner_id: 'm_active',
          display_name: 'Kabir',
          color: '#457B9D',
          distance_m: 4100,
          finish_s: null,
          left_at: null,
          connected: true,
        },
        {
          runner_id: 'm_left',
          display_name: 'Rohan',
          color: '#9B5DE5',
          distance_m: 4500,
          finish_s: null,
          left_at: new Date(goAtMs + 300_000),
          connected: false,
        },
      ],
    });

    expect(runners.map((r) => ({ id: r.runner_id, rank: r.rank, status: r.status }))).toEqual([
      { id: 'm_fin1', rank: 1, status: 'finished' },
      { id: 'm_fin2', rank: 1, status: 'finished' },
      { id: 'm_active', rank: 3, status: 'active' },
      { id: 'm_disc', rank: 4, status: 'disconnected' },
      { id: 'm_left', rank: 5, status: 'left' },
    ]);
    expect(runners[0].finished_at_ms).toBe(goAtMs + 1_200_000);
    expect(runners[2].progress_pct).toBe(82);

    const personalized = personalizeStandingsPayload(
      {
        type: 'standings',
        race: buildRaceMeta('distance', 5000, 'live'),
        runners,
      },
      'm_active',
    );
    expect(personalized['me_runner_id']).toBe('m_active');
    const pRunners = personalized['runners'] as Array<{ runner_id: string; gap_to_me_m: number }>;
    expect(pRunners.find((r) => r.runner_id === 'm_fin1')?.gap_to_me_m).toBe(900);
    expect(pRunners.find((r) => r.runner_id === 'm_active')?.gap_to_me_m).toBe(0);
    expect(pRunners.find((r) => r.runner_id === 'm_disc')?.gap_to_me_m).toBe(-1000);
  });

  it('uses elapsed time for timed progress_pct and ranks timed races by distance', () => {
    const runners = buildEnrichedRunners({
      mode: 'timed',
      targetValue: 600,
      goAtMs,
      serverNowMs: goAtMs + 300_000, // 50% elapsed
      runners: [
        {
          runner_id: 'm1',
          display_name: 'One',
          color: '#E63946',
          distance_m: 1200,
          finish_s: null,
          left_at: null,
          connected: true,
        },
        {
          runner_id: 'm2',
          display_name: 'Two',
          color: '#2A9D8F',
          distance_m: 1800,
          finish_s: null,
          left_at: null,
          connected: true,
        },
      ],
    });

    expect(runners.map((r) => r.runner_id)).toEqual(['m2', 'm1']);
    expect(runners[0].rank).toBe(1);
    expect(runners[1].rank).toBe(2);
    expect(runners[0].progress_pct).toBe(50);
    expect(runners[1].progress_pct).toBe(50);
  });

  it('supports config-driven distance race timeout in deriveRoomStatus and shouldRoomFinish', () => {
    const goAt = new Date(goAtMs);
    const beforeTimeout = new Date(goAtMs + 3599_000);
    const atTimeout = new Date(goAtMs + 3600_000);

    expect(deriveRoomStatus('live', goAt, beforeTimeout, 'distance', 5000, 3600)).toBe('live');
    expect(deriveRoomStatus('live', goAt, atTimeout, 'distance', 5000, 3600)).toBe('finished');

    expect(
      shouldRoomFinish({
        mode: 'distance',
        goAt,
        targetValue: 5000,
        raceTimeoutS: 3600,
        now: atTimeout,
        members: [{ leftAt: null, removed: false, finished: false }],
      }),
    ).toBe(true);
  });
});
