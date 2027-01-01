import { validateTrack, filterTrackPointsToWindow, TrackValidationError } from './track-validator';
import {
  validateActivity,
  ActivityValidationError,
  ActivityValidationInput,
} from './activity-validator';

describe('Validation Domain (TrackValidator & ActivityValidator)', () => {
  const now = new Date('2026-12-01T12:00:00.000Z');
  const startedAt = new Date(now.getTime() - 1_800_000); // 30 min ago
  const endedAt = new Date(now.getTime() - 60_000); // 1 min ago

  const validTrack = [
    { lat: 12.9716, lng: 77.5946, t: 100, acc: 5, alt: 910 },
    { lat: 12.975, lng: 77.5946, t: 200, acc: 10, alt: 915 },
  ];

  const baseRunInput = (): ActivityValidationInput => ({
    activity_type: 'run',
    client_run_id: 'run-client-1234',
    started_at: startedAt,
    ended_at: endedAt,
    reported_distance_m: 400,
    track: validTrack,
  });

  describe('validateTrack (one test per rule)', () => {
    it('rejects uncompressed payload exceeding maxUncompressedBytes', () => {
      expect(() => validateTrack(validTrack, { maxUncompressedBytes: 100 }, 101)).toThrow(
        TrackValidationError,
      );
    });

    it('rejects non-array track', () => {
      expect(() => validateTrack({ points: [] })).toThrow('Track must be an array');
    });

    it('rejects tracks with fewer than 2 points (0 and 1 point)', () => {
      expect(() => validateTrack([])).toThrow(TrackValidationError);
      expect(() => validateTrack([validTrack[0]])).toThrow(TrackValidationError);
    });

    it('rejects tracks exceeding maxPoints (default 20000)', () => {
      expect(() => validateTrack(validTrack, { maxPoints: 1 })).toThrow(TrackValidationError);
      const tooMany = Array.from({ length: 20_001 }, (_, i) => ({
        lat: 12.9762,
        lng: 77.5929,
        t: i,
      }));
      expect(() => validateTrack(tooMany)).toThrow('maximum is 20000');
    });

    it('rejects non-object track elements', () => {
      expect(() => validateTrack([null, validTrack[1]])).toThrow(TrackValidationError);
    });

    it('rejects out-of-range or non-finite latitude (must be in [-90, 90])', () => {
      expect(() =>
        validateTrack([
          { lat: -90.1, lng: 0, t: 0 },
          { lat: 0, lng: 0, t: 1 },
        ]),
      ).toThrow('invalid lat');
      expect(() =>
        validateTrack([
          { lat: 90.1, lng: 0, t: 0 },
          { lat: 0, lng: 0, t: 1 },
        ]),
      ).toThrow('invalid lat');
      expect(() =>
        validateTrack([
          { lat: Number.NaN, lng: 0, t: 0 },
          { lat: 0, lng: 0, t: 1 },
        ]),
      ).toThrow('invalid lat');
    });

    it('rejects out-of-range or non-finite longitude (must be in [-180, 180])', () => {
      expect(() =>
        validateTrack([
          { lat: 0, lng: -180.1, t: 0 },
          { lat: 0, lng: 0, t: 1 },
        ]),
      ).toThrow('invalid lng');
      expect(() =>
        validateTrack([
          { lat: 0, lng: 180.1, t: 0 },
          { lat: 0, lng: 0, t: 1 },
        ]),
      ).toThrow('invalid lng');
    });

    it('requires strictly increasing finite timestamps t >= 0', () => {
      expect(() =>
        validateTrack([
          { lat: 0, lng: 0, t: -1 },
          { lat: 0, lng: 0, t: 1 },
        ]),
      ).toThrow('invalid t');
      expect(() =>
        validateTrack([
          { lat: 0, lng: 0, t: 10 },
          { lat: 0, lng: 0, t: 10 },
        ]),
      ).toThrow('not strictly greater');
      expect(() =>
        validateTrack([
          { lat: 0, lng: 0, t: 10 },
          { lat: 0, lng: 0, t: 9 },
        ]),
      ).toThrow('not strictly greater');
    });

    it('enforces acc range [0, maxAccuracyInputM] (default 1000 m) when provided', () => {
      expect(() =>
        validateTrack([
          { lat: 0, lng: 0, t: 0, acc: -0.1 },
          { lat: 0, lng: 0, t: 1 },
        ]),
      ).toThrow('invalid acc');
      expect(() =>
        validateTrack([
          { lat: 0, lng: 0, t: 0, acc: 1_001 },
          { lat: 0, lng: 0, t: 1 },
        ]),
      ).toThrow('invalid acc');
      // acc in (50, 1000] is accepted at ingestion (dropped later from distance)
      expect(
        validateTrack([
          { lat: 0, lng: 0, t: 0, acc: 1000 },
          { lat: 0, lng: 0, t: 1, acc: 0 },
        ]),
      ).toHaveLength(2);
    });

    it('rejects non-finite alt when provided', () => {
      expect(() =>
        validateTrack([
          { lat: 0, lng: 0, t: 0, alt: Number.POSITIVE_INFINITY },
          { lat: 0, lng: 0, t: 1 },
        ]),
      ).toThrow('invalid alt');
    });
  });

  describe('validateActivity (one test per rule)', () => {
    it('accepts valid run, walk, and treadmill activities', () => {
      const run = validateActivity(baseRunInput(), { now, computedDistanceM: 380 });
      expect(run.activity_type).toBe('run');
      expect(run.duration_s).toBe(1740);

      const walk = validateActivity(
        { ...baseRunInput(), activity_type: 'walk', steps: 4500 },
        { now },
      );
      expect(walk.activity_type).toBe('walk');

      const treadmill = validateActivity(
        {
          activity_type: 'treadmill',
          client_run_id: 'Treadmill-01',
          started_at: startedAt,
          ended_at: endedAt,
          source: 'health_connect',
          distance_m: 3500,
          duration_s: 1200,
        },
        { now },
      );
      expect(treadmill.activity_type).toBe('treadmill');
      expect(treadmill.track).toBeUndefined();
    });

    it('rejects unsupported activity_type', () => {
      expect(() =>
        validateActivity({ ...baseRunInput(), activity_type: 'cycling' }, { now }),
      ).toThrow(ActivityValidationError);
    });

    it('validates client_run_id format (8..64 chars, letters, digits, hyphen)', () => {
      expect(() =>
        validateActivity({ ...baseRunInput(), client_run_id: 'short' }, { now }),
      ).toThrow('client_run_id');
      expect(() =>
        validateActivity({ ...baseRunInput(), client_run_id: 'a'.repeat(65) }, { now }),
      ).toThrow('client_run_id');
      expect(() =>
        validateActivity({ ...baseRunInput(), client_run_id: 'bad_underscore_1' }, { now }),
      ).toThrow('client_run_id');
    });

    it('rejects invalid dates and requires started_at strictly before ended_at', () => {
      expect(() =>
        validateActivity({ ...baseRunInput(), started_at: 'not-a-date' }, { now }),
      ).toThrow('valid ISO timestamp');
      expect(() =>
        validateActivity({ ...baseRunInput(), started_at: endedAt, ended_at: endedAt }, { now }),
      ).toThrow('strictly before ended_at');
      expect(() =>
        validateActivity({ ...baseRunInput(), started_at: endedAt, ended_at: startedAt }, { now }),
      ).toThrow('strictly before ended_at');
    });

    it('rejects timestamps in the future beyond 300 s skew', () => {
      const okFutureEnded = new Date(now.getTime() + 299 * 1000);
      expect(
        validateActivity({ ...baseRunInput(), ended_at: okFutureEnded }, { now }).activity_type,
      ).toBe('run');

      const badFutureEnded = new Date(now.getTime() + 301 * 1000);
      expect(() =>
        validateActivity({ ...baseRunInput(), ended_at: badFutureEnded }, { now }),
      ).toThrow('300 seconds');
    });

    it('rejects started_at older than 14 days', () => {
      const tooOldStart = new Date(now.getTime() - 14 * 86_400 * 1000 - 1000);
      expect(() =>
        validateActivity({ ...baseRunInput(), started_at: tooOldStart }, { now }),
      ).toThrow('older than 14 days');
    });

    it('enforces duration between 1 and 86400 seconds', () => {
      expect(() =>
        validateActivity(
          {
            ...baseRunInput(),
            started_at: new Date(endedAt.getTime() - 200), // 0.2 s -> rounds to 0 s
            ended_at: endedAt,
          },
          { now },
        ),
      ).toThrow('duration_s');

      expect(() =>
        validateActivity(
          {
            ...baseRunInput(),
            started_at: new Date(endedAt.getTime() - 86_401 * 1000),
            ended_at: endedAt,
          },
          { now },
        ),
      ).toThrow('duration_s');
    });

    it('allows duration_s shorter than (ended_at - started_at) but rejects exceeding by > 5 s', () => {
      // Window is 1740 s: paused shorter duration (1200 s) is valid across run, walk, treadmill
      expect(validateActivity({ ...baseRunInput(), duration_s: 1200 }, { now }).duration_s).toBe(
        1200,
      );
      expect(
        validateActivity(
          { ...baseRunInput(), activity_type: 'walk', steps: 1000, duration_s: 1200 },
          { now },
        ).duration_s,
      ).toBe(1200);
      // Up to +5 s clock rounding tolerance is allowed
      expect(validateActivity({ ...baseRunInput(), duration_s: 1745 }, { now }).duration_s).toBe(
        1745,
      );

      // Exceeding (ended_at - started_at) by > 5 s throws VALIDATION_FAILED
      for (const payload of [
        { ...baseRunInput(), duration_s: 1746 },
        { ...baseRunInput(), activity_type: 'walk', steps: 1000, duration_s: 1746 },
        {
          activity_type: 'treadmill',
          client_run_id: 'treadmill-1234',
          started_at: startedAt,
          ended_at: endedAt,
          source: 'manual',
          distance_m: 3000,
          duration_s: 1746,
        },
      ]) {
        try {
          validateActivity(payload, { now });
          fail('Expected ActivityValidationError');
        } catch (err) {
          expect(err).toBeInstanceOf(ActivityValidationError);
          expect((err as ActivityValidationError).code).toBe('VALIDATION_FAILED');
        }
      }
    });

    it('enforces distance between 0 and 250000 metres', () => {
      expect(() =>
        validateActivity({ ...baseRunInput(), reported_distance_m: -1 }, { now }),
      ).toThrow('Distance must be between 0 and 250000');
      expect(() =>
        validateActivity({ ...baseRunInput(), reported_distance_m: 250_001 }, { now }),
      ).toThrow('Distance must be between 0 and 250000');
      expect(() => validateActivity(baseRunInput(), { now, computedDistanceM: 250_001 })).toThrow(
        'Computed distance',
      );
    });

    it('requires non-negative integer steps for walk activities', () => {
      expect(() => validateActivity({ ...baseRunInput(), activity_type: 'walk' }, { now })).toThrow(
        'steps',
      );
      expect(() =>
        validateActivity({ ...baseRunInput(), activity_type: 'walk', steps: -5 }, { now }),
      ).toThrow('steps');
      expect(() =>
        validateActivity({ ...baseRunInput(), activity_type: 'walk', steps: 100.5 }, { now }),
      ).toThrow('steps');
    });

    it('enforces treadmill rules: requires source, distance, duration and rejects room_id', () => {
      const baseTreadmill: ActivityValidationInput = {
        activity_type: 'treadmill',
        client_run_id: 'treadmill-1234',
        started_at: startedAt,
        ended_at: endedAt,
        source: 'apple_health',
        distance_m: 5000,
        duration_s: 1500,
      };

      expect(() => validateActivity({ ...baseTreadmill, room_id: 'r_123' }, { now })).toThrow(
        'room_id',
      );
      expect(() => validateActivity({ ...baseTreadmill, source: '   ' }, { now })).toThrow(
        'source',
      );
      expect(() => validateActivity({ ...baseTreadmill, distance_m: undefined }, { now })).toThrow(
        'distance',
      );
      expect(() => validateActivity({ ...baseTreadmill, duration_s: undefined }, { now })).toThrow(
        'duration_s',
      );
    });

    it('filterTrackPointsToWindow keeps only GPS points inside race window and rebases timestamps', () => {
      const raceStart = new Date('2026-12-01T11:32:00.000Z');
      const raceEnd = new Date('2026-12-01T11:40:00.000Z');
      const pts = [
        { lat: 12.97, lng: 77.59, t: 0, acc: 5 }, // 11:30:00 (before race)
        { lat: 12.971, lng: 77.59, t: 150, acc: 5 }, // 11:32:30 (in race)
        { lat: 12.972, lng: 77.59, t: 300, acc: 5 }, // 11:35:00 (in race)
        { lat: 12.973, lng: 77.59, t: 700, acc: 5 }, // 11:41:40 (after race)
      ];
      const filtered = filterTrackPointsToWindow({
        points: pts,
        startedAt, // 11:30:00
        endedAt: new Date(startedAt.getTime() + 700_000),
        durationS: 700,
        windowStart: raceStart,
        windowEnd: raceEnd,
      });

      expect(filtered.points).toHaveLength(2);
      expect(filtered.filteredOutCount).toBe(2);
      expect(filtered.points[0].t).toBe(0);
      expect(filtered.points[1].t).toBe(150);
      expect(filtered.startedAt.toISOString()).toBe('2026-12-01T11:32:30.000Z');
      expect(filtered.endedAt.toISOString()).toBe('2026-12-01T11:35:00.000Z');
      expect(filtered.durationS).toBe(150);

      expect(() =>
        filterTrackPointsToWindow({
          points: [pts[0], pts[3]],
          startedAt,
          endedAt: new Date(startedAt.getTime() + 700_000),
          durationS: 700,
          windowStart: raceStart,
          windowEnd: raceEnd,
        }),
      ).toThrow('Fewer than 2 GPS track points');
    });
  });
});
