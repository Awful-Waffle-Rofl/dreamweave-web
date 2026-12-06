/**
 * Nav step text shared with the server (ACE NavStepText.cs). The vectors in Docs/WebClient/nav-route-v1.md are tested
 * identically on both sides. The server sends labels already built, so only the distance and line formatters live here.
 */

/** Whole metres under 1000 m, otherwise kilometres to one decimal. Halves round away from zero; the check uses the rounded value. */
export function formatDistance(meters: number): string {
  const m = meters;
  const roundHalfAway = (n: number): number => Math.sign(n) * Math.round(Math.abs(n));
  const whole = roundHalfAway(m);
  if (whole < 1000) return `${whole} m`;
  const tenths = roundHalfAway(m / 100);
  return `${Math.trunc(tenths / 10)}.${tenths % 10} km`;
}

/** One display line: "{index+1}/{total} {label}" plus " ({distance})" when distance is at least 1 m. */
export function stepLine(index: number, total: number, label: string, distance: number): string {
  const head = `${index + 1}/${total} ${label}`;
  return distance >= 1 ? `${head} (${formatDistance(distance)})` : head;
}
