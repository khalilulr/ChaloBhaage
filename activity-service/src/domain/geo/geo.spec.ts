import * as fc from 'fast-check';
import { haversineMetres } from './haversine';
import { computeTrackDistance, filterAccuratePoints } from './distance';
import { computeElevationGain, smoothAltitudes } from './elevation';
import { TrackPoint } from '../types';

describe('Geo Domain (Haversine, Track Distance, Elevation)', () => {
  describe('haversineMetres', () => {
    it('returns 0 for identical coordinates', () => {
      expect(haversineMetres(12.9716, 77.5946, 12.9716, 77.5946)).toBe(0);
    });

    it('computes ~111.195 km for 1 degree longitude at the equator', () => {
      const dist = haversineMetres(0, 0, 0, 1);
      expect(dist).toBeGreaterThan(111_000);
      expect(dist).toBeLessThan(111_400);
    });

    it('handles antipodal coordinates without NaN', () => {
      const dist = haversineMetres(0, 0, 0, 180);
      expect(Number.isFinite(dist)).toBe(true);
      expect(dist).toBeCloseTo(Math.PI * 6_371_000, -1);
    });
  });

  describe('computeTrackDistance & filterAccuratePoints', () => {
    it('returns 0 and 0 dropped for empty track', () => {
      expect(computeTrackDistance([])).toEqual({
        computed_distance_m: 0,
        dropped_points: 0,
        kept_points: [],
      });
    });

    it('returns 0 for single-point track', () => {
      const result = computeTrackDistance([{ lat: 12.97, lng: 77.59, t: 0, acc: 5 }]);
      expect(result.computed_distance_m).toBe(0);
      expect(result.dropped_points).toBe(0);
    });

    it('does not add distance for duplicate points', () => {
      const pts: TrackPoint[] = [
        { lat: 12.97, lng: 77.59, t: 0, acc: 5 },
        { lat: 12.97, lng: 77.59, t: 5, acc: 5 },
        { lat: 12.97, lng: 77.59, t: 10, acc: 5 },
      ];
      expect(computeTrackDistance(pts).computed_distance_m).toBe(0);
    });

    it('drops points with acc > 50 m, keeps acc <= 50 and undefined acc, and counts dropped', () => {
      const pts: TrackPoint[] = [
        { lat: 12.97, lng: 77.59, t: 0, acc: 50 },
        { lat: 13.5, lng: 78.5, t: 5, acc: 50.1 }, // dropped spike
        { lat: 12.979, lng: 77.59, t: 10 }, // kept (acc undefined)
        { lat: 14.0, lng: 79.0, t: 15, acc: 120 }, // dropped spike
      ];
      const result = computeTrackDistance(pts);
      expect(result.dropped_points).toBe(2);
      expect(result.kept_points).toHaveLength(2);
      expect(result.computed_distance_m).toBeCloseTo(
        haversineMetres(12.97, 77.59, 12.979, 77.59),
        5,
      );
    });

    it('filterAccuratePoints respects custom threshold', () => {
      const pts: TrackPoint[] = [
        { lat: 0, lng: 0, t: 0, acc: 10 },
        { lat: 0, lng: 0.01, t: 1, acc: 25 },
      ];
      const res = filterAccuratePoints(pts, 20);
      expect(res.kept).toHaveLength(1);
      expect(res.dropped).toBe(1);
    });
  });

  describe('computeElevationGain & smoothAltitudes', () => {
    it('returns null if all altitudes are missing', () => {
      const pts: TrackPoint[] = [
        { lat: 12.97, lng: 77.59, t: 0 },
        { lat: 12.98, lng: 77.59, t: 10 },
      ];
      expect(computeElevationGain(pts)).toBeNull();
    });

    it('returns 0 when only one kept point has altitude', () => {
      const pts: TrackPoint[] = [
        { lat: 12.97, lng: 77.59, t: 0, alt: 900 },
        { lat: 12.98, lng: 77.59, t: 10 },
      ];
      expect(computeElevationGain(pts)).toBe(0);
    });

    it('returns 0 for purely descending or flat altitude changes', () => {
      const pts: TrackPoint[] = [
        { lat: 12.97, lng: 77.59, t: 0, alt: 150 },
        { lat: 12.971, lng: 77.59, t: 5, alt: 140 },
        { lat: 12.972, lng: 77.59, t: 10, alt: 140 },
        { lat: 12.973, lng: 77.59, t: 15, alt: 120 },
      ];
      expect(computeElevationGain(pts)).toBe(0);
    });

    it('applies light smoothing and sums positive elevation changes', () => {
      const pts: TrackPoint[] = [
        { lat: 12.97, lng: 77.59, t: 0, alt: 100 },
        { lat: 12.971, lng: 77.59, t: 5, alt: 100 },
        { lat: 12.972, lng: 77.59, t: 10, alt: 106 }, // single noisy spike -> smoothed
        { lat: 12.973, lng: 77.59, t: 15, alt: 100 },
        { lat: 12.974, lng: 77.59, t: 20, alt: 100 },
      ];
      const gain = computeElevationGain(pts);
      // Smoothed: [100, 102, 102, 102, 100] -> gain is 2 m instead of raw 6 m
      expect(gain).toBeCloseTo(2, 5);
    });

    it('smoothAltitudes returns copy unchanged when length <= 2 or windowSize <= 1', () => {
      expect(smoothAltitudes([10, 20])).toEqual([10, 20]);
      expect(smoothAltitudes([10, 20, 30], 1)).toEqual([10, 20, 30]);
    });
  });

  describe('Property tests (fast-check)', () => {
    const arbPoint = fc.record({
      lat: fc.double({ min: -89, max: 89, noNaN: true }),
      lng: fc.double({ min: -179, max: 179, noNaN: true }),
      t: fc.integer({ min: 0, max: 1_000_000 }),
      acc: fc.option(fc.double({ min: 0, max: 100, noNaN: true }), { nil: undefined }),
    });

    it('distance is never negative', () => {
      fc.assert(
        fc.property(fc.array(arbPoint, { maxLength: 40 }), (pts) => {
          const { computed_distance_m } = computeTrackDistance(pts);
          expect(computed_distance_m).toBeGreaterThanOrEqual(0);
        }),
      );
    });

    it('reversing a track produces the same distance', () => {
      fc.assert(
        fc.property(fc.array(arbPoint, { maxLength: 40 }), (pts) => {
          const forward = computeTrackDistance(pts).computed_distance_m;
          const reversed = computeTrackDistance([...pts].reverse()).computed_distance_m;
          expect(Math.abs(forward - reversed)).toBeLessThanOrEqual(1e-5 * Math.max(1, forward));
        }),
      );
    });

    it('adding duplicate points does not change distance', () => {
      fc.assert(
        fc.property(fc.array(arbPoint, { minLength: 1, maxLength: 30 }), (pts) => {
          const base = computeTrackDistance(pts).computed_distance_m;
          const withDuplicates = pts.flatMap((p) => [p, { ...p }]);
          const dupDist = computeTrackDistance(withDuplicates).computed_distance_m;
          expect(Math.abs(base - dupDist)).toBeLessThanOrEqual(1e-6 * Math.max(1, base));
        }),
      );
    });
  });
});
