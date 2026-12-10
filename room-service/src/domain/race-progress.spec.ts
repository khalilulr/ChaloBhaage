import {
  MAX_SPEED_MPS,
  computeDistanceFinishSeconds,
  computeStandings,
  evaluateProgressUpdate,
} from './race-progress';

describe('race-progress domain', () => {
  const goAtMs = 1_700_000_000_000;

  it('ignores progress before go_at or after finish', () => {
    expect(
      evaluateProgressUpdate({
        prevDistanceM: 0,
        prevObservedAtMs: null,
        newDistanceM: 10,
        observedAtMs: goAtMs - 1,
        goAtMs,
        roomFinished: false,
        memberFinished: false,
      }),
    ).toEqual({ accepted: false, reason: 'BEFORE_GO_AT', distanceM: 0 });

    expect(
      evaluateProgressUpdate({
        prevDistanceM: 500,
        prevObservedAtMs: goAtMs + 50_000,
        newDistanceM: 520,
        observedAtMs: goAtMs + 52_000,
        goAtMs,
        roomFinished: true,
        memberFinished: false,
      }),
    ).toEqual({ accepted: false, reason: 'RACE_FINISHED', distanceM: 500 });

    expect(
      evaluateProgressUpdate({
        prevDistanceM: 5000,
        prevObservedAtMs: goAtMs + 1_000_000,
        newDistanceM: 5010,
        observedAtMs: goAtMs + 1_002_000,
        goAtMs,
        roomFinished: false,
        memberFinished: true,
      }),
    ).toEqual({ accepted: false, reason: 'RACE_FINISHED', distanceM: 5000 });
  });

  it('never allows distance to decrease', () => {
    expect(
      evaluateProgressUpdate({
        prevDistanceM: 250,
        prevObservedAtMs: goAtMs + 60_000,
        newDistanceM: 249.9,
        observedAtMs: goAtMs + 62_000,
        goAtMs,
        roomFinished: false,
        memberFinished: false,
      }),
    ).toEqual({ accepted: false, reason: 'DISTANCE_DECREASED', distanceM: 250 });
  });

  it('rejects speed jumps above 12 m/s and accepts <= 12 m/s', () => {
    // 2 seconds after goAt: 24m is 12 m/s (accepted), 24.1m is >12 m/s (rejected)
    expect(
      evaluateProgressUpdate({
        prevDistanceM: 0,
        prevObservedAtMs: null,
        newDistanceM: MAX_SPEED_MPS * 2,
        observedAtMs: goAtMs + 2_000,
        goAtMs,
        roomFinished: false,
        memberFinished: false,
      }),
    ).toEqual({ accepted: true, distanceM: 24, observedAtMs: goAtMs + 2_000 });

    expect(
      evaluateProgressUpdate({
        prevDistanceM: 24,
        prevObservedAtMs: goAtMs + 2_000,
        newDistanceM: 48.5,
        observedAtMs: goAtMs + 4_000,
        goAtMs,
        roomFinished: false,
        memberFinished: false,
      }),
    ).toEqual({ accepted: false, reason: 'SPEED_JUMP', distanceM: 24 });

    // Zero distance delta with 0ms dt is accepted (heartbeat / steady state)
    expect(
      evaluateProgressUpdate({
        prevDistanceM: 24,
        prevObservedAtMs: goAtMs + 2_000,
        newDistanceM: 24,
        observedAtMs: goAtMs + 2_000,
        goAtMs,
        roomFinished: false,
        memberFinished: false,
      }),
    ).toEqual({ accepted: true, distanceM: 24, observedAtMs: goAtMs + 2_000 });
  });

  it('computes distance-mode standings capped at 1 with no coordinates', () => {
    const standings = computeStandings('distance', 1000, [
      { memberId: 'm1', name: 'A', color: '#111', distanceM: 1200, finishS: 250, leftEarly: false },
      { memberId: 'm2', name: 'B', color: '#222', distanceM: 500, finishS: null, leftEarly: false },
      { memberId: 'm3', name: 'C', color: '#333', distanceM: 1000, finishS: 260, leftEarly: false },
    ]);

    expect(standings.map((s) => s.member_id)).toEqual(['m1', 'm3', 'm2']);
    expect(standings[0].fraction).toBe(1);
    expect(standings[1].fraction).toBe(1);
    expect(standings[2].fraction).toBe(0.5);
  });

  it('computes timed-mode standings using max(leader distance, 1000)', () => {
    const below1k = computeStandings('timed', 600, [
      { memberId: 'm1', name: 'A', color: '#111', distanceM: 400, finishS: null, leftEarly: false },
      { memberId: 'm2', name: 'B', color: '#222', distanceM: 800, finishS: null, leftEarly: false },
    ]);
    expect(below1k[0].member_id).toBe('m2');
    expect(below1k[0].fraction).toBeCloseTo(0.8);
    expect(below1k[1].fraction).toBeCloseTo(0.4);

    const above1k = computeStandings('timed', 600, [
      {
        memberId: 'm1',
        name: 'A',
        color: '#111',
        distanceM: 2000,
        finishS: null,
        leftEarly: false,
      },
      {
        memberId: 'm2',
        name: 'B',
        color: '#222',
        distanceM: 1500,
        finishS: null,
        leftEarly: false,
      },
    ]);
    expect(above1k[0].fraction).toBe(1);
    expect(above1k[1].fraction).toBeCloseTo(0.75);
  });

  it('computes server-observed finish seconds from go_at', () => {
    expect(computeDistanceFinishSeconds(goAtMs + 123_400, goAtMs)).toBe(123);
    expect(computeDistanceFinishSeconds(goAtMs - 100, goAtMs)).toBe(0);
  });
});
