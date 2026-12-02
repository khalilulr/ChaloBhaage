import { AppConfig } from '../../common/config/app.config';
import { StubCoinEstimator } from './coin-estimator';

describe('StubCoinEstimator', () => {
  const baseConfig = {
    estimatedCoinsPerKm: 10,
    estimatedTreadmillFactor: 0.5,
  } as AppConfig;

  it('estimates coins linearly and rounded for run and walk', () => {
    const estimator = new StubCoinEstimator(baseConfig);
    expect(estimator.estimate({ activity_type: 'run', distance_m: 5000 })).toBe(50);
    expect(estimator.estimate({ activity_type: 'walk', distance_m: 3240 })).toBe(32);
    expect(estimator.estimate({ activity_type: 'run', distance_m: 3260 })).toBe(33);
  });

  it('applies ESTIMATED_TREADMILL_FACTOR for treadmill sessions', () => {
    const estimator = new StubCoinEstimator(baseConfig);
    expect(estimator.estimate({ activity_type: 'treadmill', distance_m: 5000 })).toBe(25);
    expect(estimator.estimate({ activity_type: 'treadmill', distance_m: 1500 })).toBe(8);
  });

  it('returns 0 for null, missing, or zero distance', () => {
    const estimator = new StubCoinEstimator(baseConfig);
    expect(estimator.estimate({ activity_type: 'run', distance_m: 0 })).toBe(0);
    expect(estimator.estimate({ activity_type: 'treadmill', distance_m: null })).toBe(0);
    expect(estimator.estimate({ activity_type: 'walk', distance_m: -10 })).toBe(0);
  });
});
