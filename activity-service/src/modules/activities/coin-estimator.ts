import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app.config';
import { ActivityType } from '../../domain/types';

export const COIN_ESTIMATOR = Symbol('COIN_ESTIMATOR');

export interface CoinEstimateInput {
  activity_type: ActivityType;
  distance_m: number | null | undefined;
}

/**
 * Estimates provisional coins shown immediately after activity upload.
 */
export interface CoinEstimator {
  estimate(input: CoinEstimateInput): number;
}

/**
 * Temporary coin estimation stub.
 * // TODO: wallet-service owns the authoritative coin reward formula
 */
@Injectable()
export class StubCoinEstimator implements CoinEstimator {
  constructor(private readonly config: AppConfig) {}

  estimate(input: CoinEstimateInput): number {
    const distanceM =
      typeof input.distance_m === 'number' && Number.isFinite(input.distance_m)
        ? Math.max(0, input.distance_m)
        : 0;
    const distanceKm = distanceM / 1000;
    const base = distanceKm * this.config.estimatedCoinsPerKm;
    const factor = input.activity_type === 'treadmill' ? this.config.estimatedTreadmillFactor : 1;
    return Math.round(base * factor);
  }
}
