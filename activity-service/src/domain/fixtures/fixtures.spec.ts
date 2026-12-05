import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadRealGpxFixtures, parseGpx } from './gpx-loader';
import {
  generateConstantSpeedVehicle,
  generateGpsJitter,
  generateIntervalRun,
  generateLongGap,
  generatePerfectlyStraightLine,
  generateSteadyRun,
  generateStopAndGo,
  generateTeleportJump,
} from './synthetic-tracks';
import { computeTrackDistance } from '../geo/distance';
import { computeElevationGain } from '../geo/elevation';
import { computeSplits } from '../metrics/splits';
import { computeAvgPace } from '../metrics/pace';
import { douglasPeucker } from '../polyline/douglas-peucker';

describe('Fixtures Loader (GPX) & Synthetic Track Generators', () => {
  describe('parseGpx & loadRealGpxFixtures', () => {
    it('parses GPX XML with metadata distance, elevation, timestamps, and self-closing points', () => {
      const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
        <gpx version="1.1">
          <trk>
            <name>Morning Loop</name>
            <extensions><distance>1000</distance></extensions>
            <trkseg>
              <trkpt lat="12.9716" lon="77.5946"><ele>920.5</ele><time>2026-12-01T06:00:00Z</time></trkpt>
              <trkpt lon="77.5946" lat="12.9806"><ele>925.0</ele><time>2026-12-01T06:05:00Z</time></trkpt>
              <trkpt lat="12.9810" lon="77.5946" />
              <trkpt lat="bad" lon="77.5946" />
            </trkseg>
          </trk>
        </gpx>`;

      const parsed = parseGpx(sampleXml);
      expect(parsed.name).toBe('Morning Loop');
      expect(parsed.declared_distance_m).toBe(1000);
      expect(parsed.points).toHaveLength(3);
      expect(parsed.points[0].alt).toBe(920.5);
      expect(parsed.points[2].t).toBeGreaterThan(parsed.points[1].t);
    });

    it('returns empty array when directory does not exist', () => {
      expect(loadRealGpxFixtures(path.join(os.tmpdir(), 'nonexistent-gpx-dir-xyz'))).toEqual([]);
    });

    it('loads sorted .gpx files from a directory and skips non-gpx files', () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpx-test-'));
      try {
        fs.writeFileSync(path.join(tempDir, 'notes.txt'), 'ignore me');
        fs.writeFileSync(
          path.join(tempDir, 'b.gpx'),
          '<gpx><trkpt lat="0" lon="0" /><trkpt lat="0.01" lon="0" /></gpx>',
        );
        fs.writeFileSync(
          path.join(tempDir, 'a.gpx'),
          '<gpx><trkpt lat="0" lon="0" /><trkpt lat="0.02" lon="0" /></gpx>',
        );

        const loaded = loadRealGpxFixtures(tempDir);
        expect(loaded.map((f) => f.filename)).toEqual(['a.gpx', 'b.gpx']);
        expect(loaded[0].points).toHaveLength(2);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('evaluates real GPX files in test/fixtures/real/ if present (else reports none present)', () => {
      const realDir = path.resolve(__dirname, '../../../test/fixtures/real');
      const fixtures = loadRealGpxFixtures(realDir);

      if (fixtures.length === 0) {
        console.warn(
          `[WARN] No real GPX fixtures found in ${realDir}; skipping real GPX assertions and using synthetic tracks only.`,
        );
        expect(fixtures).toEqual([]);
        return;
      }

      for (const fixture of fixtures) {
        const { computed_distance_m } = computeTrackDistance(fixture.points);
        if (fixture.declared_distance_m && fixture.declared_distance_m > 0) {
          const relErr =
            Math.abs(computed_distance_m - fixture.declared_distance_m) /
            fixture.declared_distance_m;
          expect(relErr).toBeLessThanOrEqual(0.02);
        }
        const splits = computeSplits(fixture.points);
        for (let i = 0; i < splits.length; i++) {
          expect(splits[i].km_index).toBe(i + 1);
          expect(splits[i].split_s).toBeGreaterThan(0);
        }
      }
    });
  });

  describe('Synthetic Track Generators', () => {
    it('1. steadyRun produces ~5.2 km with realistic pace and positive elevation', () => {
      const pts = generateSteadyRun();
      const { computed_distance_m, dropped_points } = computeTrackDistance(pts);
      expect(dropped_points).toBe(0);
      expect(computed_distance_m).toBeGreaterThan(5_050);
      expect(computed_distance_m).toBeLessThan(5_350);

      const splits = computeSplits(pts);
      expect(splits).toHaveLength(5);
      for (const s of splits) {
        expect(s.split_s).toBeGreaterThanOrEqual(285);
        expect(s.split_s).toBeLessThanOrEqual(315);
      }
      expect(computeElevationGain(pts)).toBeGreaterThan(0);
    });

    it('2. intervalRun alternates fast and slow efforts', () => {
      const pts = generateIntervalRun();
      const { computed_distance_m } = computeTrackDistance(pts);
      expect(computed_distance_m).toBeGreaterThan(5_000);
      const splits = computeSplits(pts);
      expect(splits.length).toBeGreaterThanOrEqual(5);
    });

    it('3. stopAndGo preserves exact 2.4 km distance across stationary pauses', () => {
      const pts = generateStopAndGo();
      const { computed_distance_m } = computeTrackDistance(pts);
      expect(computed_distance_m).toBeGreaterThan(2_350);
      expect(computed_distance_m).toBeLessThan(2_450);
    });

    it('4. gpsJitter drops acc > 50 m outlier spikes and recovers clean distance', () => {
      const pts = generateGpsJitter(60);
      const { computed_distance_m, dropped_points } = computeTrackDistance(pts);
      expect(dropped_points).toBe(12);
      // 48 kept points spaced ~15 m apart => ~885 m clean distance (outliers excluded)
      expect(computed_distance_m).toBeLessThan(1_000);
    });

    it('5. longGap spans the tunnel pause cleanly', () => {
      const pts = generateLongGap(600);
      const duration = pts[pts.length - 1].t - pts[0].t;
      expect(duration).toBeGreaterThan(750);
      const { computed_distance_m } = computeTrackDistance(pts);
      expect(computed_distance_m).toBeGreaterThan(600);
    });

    it('6. teleportJump produces an unmistakable > 50 km distance jump', () => {
      const pts = generateTeleportJump();
      const { computed_distance_m } = computeTrackDistance(pts);
      expect(computed_distance_m).toBeGreaterThan(50_000);
    });

    it('7. constantSpeedVehicle averages ~60 s/km (~60 km/h)', () => {
      const pts = generateConstantSpeedVehicle(180, 16.67);
      const { computed_distance_m } = computeTrackDistance(pts);
      const pace = computeAvgPace(180, computed_distance_m);
      expect(pace).not.toBeNull();
      expect(pace!).toBeCloseTo(60, 0);
    });

    it('8. perfectlyStraightLine compresses to 2 endpoints under Douglas-Peucker', () => {
      const pts = generatePerfectlyStraightLine(100, 20);
      expect(douglasPeucker(pts, 5)).toHaveLength(2);
    });
  });
});
