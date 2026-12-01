/**
 * Computes average pace in seconds per kilometre.
 * Returns null when distance is 0, negative, or missing (e.g. stationary / treadmill without GPS).
 */
export function computeAvgPace(
  durationS: number,
  distanceM: number | null | undefined,
): number | null {
  if (
    distanceM === null ||
    distanceM === undefined ||
    !Number.isFinite(distanceM) ||
    distanceM <= 0
  ) {
    return null;
  }
  const km = distanceM / 1000;
  return durationS / km;
}
