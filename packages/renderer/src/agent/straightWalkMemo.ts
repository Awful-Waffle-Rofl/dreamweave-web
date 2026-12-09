/**
 * A tick-scoped memo for straightWalk: one walk, once, per agent tick.
 *
 * On reaching a doorway, AgentApi.walkStep's `passed` walks here -> the doorway after next with straightWalk; the route then
 * advances and `planLegs` walks the identical here -> aim in the same tick. A straightWalk is up to ~21 collision probes
 * (each a 6-9 sub-step stepPlayerMovement), so the second one doubled the worst walking ticks (diagnosis 2026-12-08: 91% of
 * planLegs' probes were exact repeats of a probe made earlier in the same tick).
 *
 * The memo answers a walk only when EVERYTHING the answer depends on is the same as when it was computed:
 *   - the probe (the same function object), the start point (x, y, z) and the goal (x, y, z, zTop), compared bit for bit
 *     (Object.is: a walk to -0 is not a walk to 0, a NaN is its own input), straightWalk's spacing and tolerance being
 *     the defaults at every call site;
 *   - `world`: a signature of what the probe reads that the walk itself can change mid-tick (the avoid disks); a walk is
 *     remembered only when the signature was the same before and after it, so one that saw the disks change halfway is
 *     never replayed.
 * The collision itself cannot change inside the synchronous walkStep (a door opening, a landblock load and the body moving
 * all arrive between ticks), so the memo lives from begin() to end() around one walkStep and is empty outside it: it never
 * outlives the tick, and an inactive memo is a plain straightWalk. Any difference misses and runs the walk as before.
 * `step` is that bracket (end() in a `finally`, so a walkStep that throws leaves no live memo), and `walkMemoOver` makes the
 * memo and its world signature from the SAME disks function the probe is wrapped in, so they cannot drift apart.
 */
import { straightWalk, type NavGoal, type NavPoint, type NavProbe } from './navPlanner.js';

interface Walked {
  probe: NavProbe;
  world: string;
  fx: number; fy: number; fz: number;
  tx: number; ty: number; tz: number | undefined; tzTop: number | undefined;
  ok: boolean;
}

/** An avoid disk as the probe reads it (avoidDisks): where, how big, and which storeys it spans. */
export interface DiskLike { x: number; y: number; z: number; r: number; span?: number }

const bits = (v: number): string => (Object.is(v, -0) ? '-0' : String(v));

/** Every disk's numbers, exactly (a -0 is not a 0), in order: two equal strings are two equal sets of disks. */
export function disksSignature(disks: ReadonlyArray<DiskLike>): string {
  let out = '';
  for (const d of disks) out += `${bits(d.x)},${bits(d.y)},${bits(d.z)},${bits(d.r)},${d.span === undefined ? '' : bits(d.span)};`;
  return out;
}

export class StraightWalkMemo {
  /** Walks answered from the memo (for tests and the perf readout). */
  hits = 0;
  private active = false;
  private readonly walked: Walked[] = [];

  /** A tick's walkStep starts: nothing from before is kept. */
  begin(): void {
    this.active = true;
    this.walked.length = 0;
  }

  /** The tick's walkStep is over: forget every walk. */
  end(): void {
    this.active = false;
    this.walked.length = 0;
  }

  /** One tick's walkStep inside begin()/end(): the memo is empty again afterwards, whether `fn` returns or throws. */
  step<T>(fn: () => T): T {
    this.begin();
    try { return fn(); } finally { this.end(); }
  }

  /**
   * straightWalk(probe, from, to), answered from this tick's identical earlier walk when there is one. `world` is read
   * before and after a fresh walk and at every lookup; it is not called when the memo is not active.
   */
  walk(probe: NavProbe, from: NavPoint, to: NavGoal, world: () => string): boolean {
    if (!this.active) return straightWalk(probe, from, to);
    const w = world();
    for (const e of this.walked) {
      if (e.probe === probe && e.world === w && Object.is(e.fx, from.x) && Object.is(e.fy, from.y) && Object.is(e.fz, from.z)
        && Object.is(e.tx, to.x) && Object.is(e.ty, to.y) && Object.is(e.tz, to.z) && Object.is(e.tzTop, to.zTop)) {
        this.hits++;
        return e.ok;
      }
    }
    const ok = straightWalk(probe, from, to);
    if (world() === w) this.walked.push({ probe, world: w, fx: from.x, fy: from.y, fz: from.z, tx: to.x, ty: to.y, tz: to.z, tzTop: to.zTop, ok });
    return ok;
  }
}

/**
 * The memo for one walk and the signature of the world it asks about, both read from `disks`: the function the walk's probe
 * is wrapped in (avoidDisks). A disk the probe reads is then always a disk the signature sees; a second hand-written
 * list could silently stop doing so.
 */
export function walkMemoOver(disks: () => ReadonlyArray<DiskLike>): { memo: StraightWalkMemo; world: () => string } {
  return { memo: new StraightWalkMemo(), world: () => disksSignature(disks()) };
}
