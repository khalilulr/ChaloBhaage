import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validateRiskConfig } from '../../common/config/risk-config.provider';
import { loadRealGpxScenarios, runEvaluationHarness } from './evaluation-harness';

describe('Evaluation Harness & Confusion Matrix Targets (Section 11)', () => {
  const cfgPath = path.resolve(__dirname, '../../../config/risk-config.json');
  const config = validateRiskConfig(JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as unknown);

  it('meets confusion matrix targets: 0% honest high, <= 2% honest medium, 100% cheats >= medium', () => {
    const report = runEvaluationHarness(config);

    if (report.warning) {
      console.warn(report.warning);
    }

    expect(report.honestCount).toBeGreaterThanOrEqual(10);
    expect(report.cheatCount).toBeGreaterThanOrEqual(9);
    expect(report.matrix.honest.high).toBe(0);
    expect(report.falsePositiveRatePct).toBeLessThanOrEqual(2);
    expect(report.matrix.cheat.low).toBe(0);
    expect(report.detectionRatePct).toBe(100);
    expect(report.misses).toEqual([]);
    expect(report.targetsPassed).toBe(true);
  });

  it('loads real GPX + sidecar JSON fixtures when present in honest/ or cheats/', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verif-gpx-'));
    try {
      fs.mkdirSync(path.join(tempDir, 'honest'));
      fs.mkdirSync(path.join(tempDir, 'cheats'));
      fs.writeFileSync(
        path.join(tempDir, 'honest', 'morning.gpx'),
        `<gpx><trk><trkseg>
          <trkpt lat="12.9716" lon="77.5946"><ele>920</ele><time>2026-12-01T06:00:00Z</time></trkpt>
          <trkpt lat="12.9726" lon="77.5956"><ele>922</ele><time>2026-12-01T06:00:50Z</time></trkpt>
        </trkseg></trk></gpx>`,
      );
      fs.writeFileSync(
        path.join(tempDir, 'honest', 'morning.json'),
        JSON.stringify({ expected_label: 'honest', expected_min_level: 'low', steps: 180 }),
      );
      fs.writeFileSync(
        path.join(tempDir, 'cheats', 'spoof.gpx'),
        `<gpx><trk><trkseg>
          <trkpt lat="12.9716" lon="77.5946" />
          <trkpt lat="12.9816" lon="77.5946" />
        </trkseg></trk></gpx>`,
      );
      const loaded = loadRealGpxScenarios(tempDir);
      expect(loaded).toHaveLength(2);
      expect(loaded[0].source).toBe('gpx');
      expect(loaded[0].expectedLabel).toBe('honest');
      expect(loaded[0].input.activity.steps).toBe(180);
      expect(loaded[1].expectedLabel).toBe('cheat');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
