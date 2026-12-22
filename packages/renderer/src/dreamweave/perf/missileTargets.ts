/**
 * missileTargets - the objects a missile could hit this frame, listed once for every projectile in flight.
 *
 * ServerObjectManager.missileSweepFor used to walk every server object for every projectile. Most of them can never be hit (other missiles, ethereal and carried objects) or are far
 * away. The manager now walks them once a frame into this list, with where each stands and how far from there anything of it can reach, and each projectile's sweep only runs the full
 * tests on what `outOfReach` leaves.
 *
 * It is a coarse filter and nothing more: the sweep still reads the live object and makes every decision itself, so a target too many costs time and a target too few would lose a hit.
 * The order is the order of `add` (the manager's own object order): of two contacts at the same time the first one found wins.
 */
export class MissileTargets<T> {
  private readonly objects: T[] = [];
  /** x, y (AC ground axes) and reach of each target, three numbers apiece. */
  private spots = new Float64Array(3 * 64);

  get count(): number { return this.objects.length; }

  at(i: number): T { return this.objects[i]; }

  clear(): void { this.objects.length = 0; }

  /** `reach`: no part of the object is further than this from (x, y) over the ground. Infinity: always look at it. */
  add(o: T, x: number, y: number, reach: number): void {
    const k = this.objects.length * 3;
    if (k === this.spots.length) { const grown = new Float64Array(k * 2); grown.set(this.spots); this.spots = grown; }
    this.spots[k] = x; this.spots[k + 1] = y; this.spots[k + 2] = reach;
    this.objects.push(o);
  }

  /**
   * Is target `i` surely out of a sweep's way: further from (x, y) than `reach` and its own reach together? Squared, with room for rounding, so it never drops one the sweep's own
   * distance test keeps. A NaN anywhere answers false.
   */
  outOfReach(i: number, x: number, y: number, reach: number): boolean {
    const s = this.spots, k = i * 3;
    const dx = s[k] - x, dy = s[k + 1] - y, r = reach + s[k + 2];
    return dx * dx + dy * dy > r * r * (1 + 1e-9);
  }
}
