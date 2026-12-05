import * as fc from 'fast-check';
import { computeSplits } from './splits';
import { computeAvgPace } from './pace';
import { computeBestKm } from './best-km';
import { TrackPoint } from '../types';

const METRES_PER_DEG_LAT = 111_320;

describe('Metrics Domain (Splits, Pace, Best Km)', () => {
  describe('computeSplits', () => {
    it('returns empty array for empty or single-point track', () => {
      expect(computeSplits([])).toEqual([]);
      expect(computeSplits([{ lat: 0, lng: 0, t: 0 }])).toEqual([]);
    });

    it('returns empty array when total distance is under 1000 m (no partial split)', () => {
      const pts: TrackPoint[] = [
        { lat: 0, lng: 0, t: 0, acc: 5 },
        { lat: 800 / METRES_PER_DEG_LAT, lng: 0, t: 240, acc: 5 },
      ];
      expect(computeSplits(pts)).toEqual([]);
    });

    it('computes interpolated splits for completed kilometres and omits partial final km', () => {
      // 2500 m in 750 s => constant 300 s/km => 2 completed splits of ~300 s each
      const totalDistM = 2500;
      const pts: TrackPoint[] = [
        { lat: 0, lng: 0, t: 1000, acc: 5 },
        { lat: totalDistM / METRES_PER_DEG_LAT, lng: 0, t: 1750, acc: 5 },
      ];
      const splits = computeSplits(pts);
      expect(splits).toHaveLength(2);
      expect(splits[0].km_index).toBe(1);
      expect(splits[1].km_index).toBe(2);
      expect(splits[0].split_s).toBeGreaterThanOrEqual(298);
      expect(splits[0].split_s).toBeLessThanOrEqual(302);
      expect(splits[1].split_s).toBeGreaterThanOrEqual(298);
      expect(splits[1].split_s).toBeLessThanOrEqual(302);
    });

    it('drops points with acc > 50 m before computing splits', () => {
      const pts: TrackPoint[] = [
        { lat: 0, lng: 0, t: 0, acc: 5 },
        { lat: 10, lng: 10, t: 5, acc: 99 }, // inaccurate outlier dropped
        { lat: 500 / METRES_PER_DEG_LAT, lng: 0, t: 150, acc: 5 },
      ];
      expect(computeSplits(pts)).toEqual([]);
    });

    it('handles duplicate points cleanly without division by zero', () => {
      const pts: TrackPoint[] = [
        { lat: 0, lng: 0, t: 0, acc: 5 },
        { lat: 0, lng: 0, t: 10, acc: 5 },
        { lat: 1050 / METRES_PER_DEG_LAT, lng: 0, t: 325, acc: 5 },
      ];
      const splits = computeSplits(pts);
      expect(splits).toHaveLength(1);
      expect(splits[0].split_s).toBeGreaterThan(0);
      expect(splits[0].split_s).toBeLessThanOrEqual(325);
    });
  });

  describe('computeAvgPace', () => {
    it('returns null when distance is 0, negative, or nullish', () => {
      expect(computeAvgPace(600, 0)).toBeNull();
      expect(computeAvgPace(600, -10)).toBeNull();
      expect(computeAvgPace(600, null)).toBeNull();
      expect(computeAvgPace(600, undefined)).toBeNull();
    });

    it('computes seconds per km accurately', () => {
      expect(computeAvgPace(1500, 5000)).toBe(300);
    });
  });

  describe('computeBestKm', () => {
    it('returns null when there are no splits', () => {
      expect(computeBestKm([])).toBeNull();
    });

    it('returns the minimum split_s', () => {
      expect(
        computeBestKm([
          { km_index: 1, split_s: 310 },
          { km_index: 2, split_s: 285 },
          { km_index: 3, split_s: 295 },
        ]),
      ).toBe(285);
    });
  });

  describe('Property tests (fast-check)', () => {
    it('sum of splits never exceeds total track duration and km_index is 1..N', () => {
      const arbSegments = fc.array(
        fc.record({
          dLat: fc.double({ min: 0, max: 0.03, noNaN: true }),
          dt: fc.integer({ min: 1, max: 1200 }),
        }),
        { minLength: 1, maxLength: 25 },
      );

      fc.assert(
        fc.property(arbSegments, (segs) => {
          const pts: TrackPoint[] = [{ lat: 12.97, lng: 77.59, t: 0, acc: 5 }];
          let lat = 12.97;
          let t = 0;
          for (const seg of segs) {
            lat += seg.dLat;
            t += seg.dt;
            pts.push({ lat, lng: 77.59, t, acc: 5 });
          }

          const duration = pts[pts.length - 1].t - pts[0].t;
          const splits = computeSplits(pts);
          const sumSplits = splits.reduce((sum, s) => sum + s.split_s, 0);

          expect(sumSplits).toBeLessThanOrEqual(duration);
          splits.forEach((s, idx) => {
            expect(s.km_index).toBe(idx + 1);
            expect(s.split_s).toBeGreaterThanOrEqual(0);
          });

          const best = computeBestKm(splits);
          if (splits.length === 0) {
            expect(best).toBeNull();
          } else {
            expect(best).not.toBeNull();
            for (const s of splits) {
              expect(best!).toBeLessThanOrEqual(s.split_s);
            }
          }
        }),
      );
    });
  });
});
