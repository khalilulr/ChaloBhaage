import * as fc from 'fast-check';
import { douglasPeucker, pointToSegmentDistanceM, preDecimateTrack } from './douglas-peucker';
import { encodePolyline, decodePolyline } from './encoder';
import { generatePerfectlyStraightLine } from '../fixtures/synthetic-tracks';
import { TrackPoint } from '../types';

describe('Polyline Domain (Douglas-Peucker & Google Encoded Polyline)', () => {
  describe('pointToSegmentDistanceM', () => {
    it('handles zero-length segment (a === b)', () => {
      const a: TrackPoint = { lat: 12.97, lng: 77.59, t: 0 };
      const p: TrackPoint = { lat: 12.9701, lng: 77.59, t: 1 };
      expect(pointToSegmentDistanceM(p, a, a)).toBeGreaterThan(5);
    });
  });

  describe('douglasPeucker', () => {
    it('returns input copy when length <= 2', () => {
      expect(douglasPeucker([], 5)).toEqual([]);
      const one: TrackPoint[] = [{ lat: 12.97, lng: 77.59, t: 0 }];
      expect(douglasPeucker(one, 5)).toEqual(one);
      const two: TrackPoint[] = [
        { lat: 12.97, lng: 77.59, t: 0 },
        { lat: 12.98, lng: 77.59, t: 10 },
      ];
      expect(douglasPeucker(two, 5)).toEqual(two);
    });

    it('simplifies a perfectly straight line down to first and last point', () => {
      const line = generatePerfectlyStraightLine(100, 20);
      const simplified = douglasPeucker(line, 5);
      expect(simplified).toHaveLength(2);
      expect(simplified[0]).toEqual(line[0]);
      expect(simplified[1]).toEqual(line[line.length - 1]);
    });

    it('preserves sharp corners beyond 5 m tolerance', () => {
      const corner: TrackPoint[] = [
        { lat: 12.97, lng: 77.59, t: 0 },
        { lat: 12.975, lng: 77.595, t: 50 }, // ~750 m off direct diagonal
        { lat: 12.98, lng: 77.59, t: 100 },
      ];
      const simplified = douglasPeucker(corner, 5);
      expect(simplified).toHaveLength(3);
    });

    it('caps output near maxPoints (500) even on oscillating zig-zag tracks', () => {
      const zigzag: TrackPoint[] = [];
      for (let i = 0; i < 1200; i++) {
        zigzag.push({
          lat: 12.97 + i * 0.0001,
          lng: 77.59 + (i % 2 === 0 ? 0.002 : -0.002),
          t: i,
        });
      }
      const simplified = douglasPeucker(zigzag, 0, 500);
      expect(simplified.length).toBeLessThanOrEqual(500);
      expect(simplified[0]).toEqual(zigzag[0]);
      expect(simplified[simplified.length - 1]).toEqual(zigzag[zigzag.length - 1]);
    });
  });

  describe('encodePolyline & decodePolyline', () => {
    it('matches Google canonical reference test vector', () => {
      const sample = [
        { lat: 38.5, lng: -120.2 },
        { lat: 40.7, lng: -120.95 },
        { lat: 43.252, lng: -126.453 },
      ];
      const encoded = encodePolyline(sample);
      expect(encoded).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    });

    it('encodes empty array as empty string and handles negative coordinates', () => {
      expect(encodePolyline([])).toBe('');
      expect(decodePolyline('')).toEqual([]);

      const southWest = [
        { lat: -33.8688, lng: 151.2093 },
        { lat: -33.865, lng: 151.215 },
      ];
      const decoded = decodePolyline(encodePolyline(southWest));
      expect(decoded[0].lat).toBeCloseTo(-33.8688, 5);
      expect(decoded[0].lng).toBeCloseTo(151.2093, 5);
    });

    it('pre-decimates 20000-point track to <= 5000 points keeping endpoints and polyline within a few metres', () => {
      const baseLat = 12.9762;
      const baseLng = 77.5929;
      const track20k: TrackPoint[] = Array.from({ length: 20_000 }, (_, i) => ({
        lat: baseLat + (i * 1.2) / 111_320,
        lng: baseLng + Math.sin(i / 400) * 0.0005,
        t: i,
      }));

      const decimated = preDecimateTrack(track20k, 5_000);
      expect(decimated).toHaveLength(5_000);
      expect(decimated[0]).toEqual(track20k[0]);
      expect(decimated[decimated.length - 1]).toEqual(track20k[track20k.length - 1]);

      const decimatedPoly = decodePolyline(encodePolyline(douglasPeucker(track20k)));
      const fullPoly = decodePolyline(encodePolyline(douglasPeucker(track20k, 5, 500, 0)));

      expect(decimatedPoly[0].lat).toBeCloseTo(fullPoly[0].lat, 5);
      expect(decimatedPoly[decimatedPoly.length - 1].lat).toBeCloseTo(
        fullPoly[fullPoly.length - 1].lat,
        5,
      );

      // Every vertex of the pre-decimated polyline stays within a few metres of the full-track polyline
      const maxDeviationM = decimatedPoly.reduce((worst, pt) => {
        const p: TrackPoint = { ...pt, t: 0 };
        let bestSegDist = Infinity;
        for (let i = 0; i < fullPoly.length - 1; i++) {
          const d = pointToSegmentDistanceM(
            p,
            { ...fullPoly[i], t: 0 },
            { ...fullPoly[i + 1], t: 0 },
          );
          if (d < bestSegDist) bestSegDist = d;
        }
        return Math.max(worst, bestSegDist);
      }, 0);

      expect(maxDeviationM).toBeLessThan(8);
    });
  });

  describe('Property tests (fast-check)', () => {
    const arbTrack = fc.array(
      fc.record({
        lat: fc.double({ min: -80, max: 80, noNaN: true }),
        lng: fc.double({ min: -170, max: 170, noNaN: true }),
        t: fc.integer({ min: 0, max: 100_000 }),
      }),
      { minLength: 2, maxLength: 80 },
    );

    it('simplification always preserves first and last points and stays <= maxPoints', () => {
      fc.assert(
        fc.property(arbTrack, (pts) => {
          const simplified = douglasPeucker(pts, 5, 20);
          expect(simplified.length).toBeLessThanOrEqual(20);
          expect(simplified[0]).toEqual(pts[0]);
          expect(simplified[simplified.length - 1]).toEqual(pts[pts.length - 1]);
        }),
      );
    });

    it('polyline encode -> decode round-trips within precision 5 (1e-5 deg)', () => {
      fc.assert(
        fc.property(arbTrack, (pts) => {
          const decoded = decodePolyline(encodePolyline(pts));
          expect(decoded).toHaveLength(pts.length);
          for (let i = 0; i < pts.length; i++) {
            expect(Math.abs(decoded[i].lat - pts[i].lat)).toBeLessThan(1e-5);
            expect(Math.abs(decoded[i].lng - pts[i].lng)).toBeLessThan(1e-5);
          }
        }),
      );
    });
  });
});
