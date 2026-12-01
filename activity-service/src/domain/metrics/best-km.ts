import { Split } from '../types';

/**
 * Returns the fastest (minimum) completed-kilometre split in seconds,
 * or null if no completed splits exist.
 */
export function computeBestKm(splits: readonly Split[]): number | null {
  if (splits.length === 0) {
    return null;
  }

  let best = splits[0].split_s;
  for (let i = 1; i < splits.length; i++) {
    if (splits[i].split_s < best) {
      best = splits[i].split_s;
    }
  }
  return best;
}
