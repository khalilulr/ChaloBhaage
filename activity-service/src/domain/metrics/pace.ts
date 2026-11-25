/**
 * Average pace in seconds per kilometre.
 * Returns null if distance is 0 or undefined (treadmill).
 */
export function computePace(durationS: number, distanceM: number | null | undefined): number | null {
  if (!distanceM || distanceM === 0) return null;
  const km = distanceM / 1000;
  return durationS / km;
}
