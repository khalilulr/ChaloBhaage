import * as fs from 'fs';
import * as path from 'path';
import { ProgressionConfig } from '../common/config/progression-config.types';
import { computeTier } from './tier';

function loadSampleConfig(): ProgressionConfig {
  const filePath = path.resolve(__dirname, '../../config/progression-config.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ProgressionConfig;
}

describe('computeTier', () => {
  const config = loadSampleConfig();

  it('requires both min_rating and min_levels_cleared (cleared only, not skipped)', () => {
    // High rating (1600) but 0 cleared levels stays at newbie
    expect(computeTier({ rating: 1600, levelsClearedCount: 0, type: 'run', config })).toBe(
      'newbie',
    );

    // Rating 1350 + 4 cleared -> specialist
    expect(computeTier({ rating: 1350, levelsClearedCount: 4, type: 'run', config })).toBe(
      'specialist',
    );

    // Rating 1600 + 8 cleared -> expert
    expect(computeTier({ rating: 1600, levelsClearedCount: 8, type: 'run', config })).toBe(
      'expert',
    );
  });

  it('caps walk tier at walk_tier_cap', () => {
    expect(computeTier({ rating: 2200, levelsClearedCount: 20, type: 'run', config })).toBe(
      'grandmaster',
    );

    expect(computeTier({ rating: 2200, levelsClearedCount: 20, type: 'walk', config })).toBe(
      'specialist',
    );
  });
});
