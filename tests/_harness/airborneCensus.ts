/**
 * Launch census for the airborne sweep: spots found by WALKING the ground path the game uses (so a body rests where the
 * game would leave it), then standing and running jumps from each, watched for their first 0.2 s.
 */
import { stepAirborneBody, takeOffBody, type AirBody } from '../../packages/renderer/src/world/AirborneBody.js';
import type { SlideState } from '../../packages/renderer/src/player/OutdoorMovement.js';
import { crossedAt, type JumpSample, type ReplayWorld } from './airborneReplay.js';

export type Kind = 'stairs' | 'ramp' | 'doorway' | 'ledge' | 'wall' | 'open';
export const KINDS: readonly Kind[] = ['stairs', 'ramp', 'doorway', 'ledge', 'wall', 'open'];

export interface Spot {
  kind: Kind;
  /** Block-local AC position of the feet (our rest height). */
  x: number; y: number; z: number;
  /** The direction walked to get there. */
  dx: number; dy: number;
  /** The sliding normal the walk ended with (AC x, y), or null. */
  slide: { x: number; y: number } | null;
}

const DT = 1 / 60;
const RUN_M_S = 4;
/** Frames of one walk leg: 6 m at a run. */
const LEG_FRAMES = 90;
const LEDGE_M = 0.6;
const WATCH_S = 0.2;

/**
 * Walk eight ways from each seed (block-local AC, feet) and on from where each walk ends, and keep up to `perKind`
 * resting spots of each kind, no two within half a metre.
 */
export function findSpots(w: ReplayWorld, seeds: readonly { x: number; y: number; z: number }[], perKind: number, maxLegs = 4000): Spot[] {
  const col = w.air.collider;
  const nav = w.nav;
  const low = col.bodySphereLayout.heights[0];
  const spots: Spot[] = [];
  const count = new Map<Kind, number>();
  const taken = new Set<string>();
  const seen = new Set<string>();
  const queue = seeds.map((s) => ({ x: w.bx + s.x, y: w.by + s.y, z: s.z }));
  const cellAt = (p: { x: number; y: number; z: number }): number => col.findCellContaining(p.x, p.y, p.z + low);
  const keep = (kind: Kind, p: { x: number; y: number; z: number }, dx: number, dy: number, walk: SlideState): void => {
    const key = `${Math.round(p.x * 2)},${Math.round(p.y * 2)},${Math.round(p.z * 2)}`;
    if ((count.get(kind) ?? 0) >= perKind || taken.has(key)) return;
    taken.add(key);
    count.set(kind, (count.get(kind) ?? 0) + 1);
    const n = walk.slidingNormal;
    spots.push({ kind, x: p.x - w.bx, y: p.y - w.by, z: p.z, dx, dy, slide: n ? { x: n.x, y: n.z } : null });
  };

  const full = (): boolean => KINDS.every((k) => (count.get(k) ?? 0) >= perKind);
  for (let legs = 0, head = 0; head < queue.length && legs < maxLegs && !full(); head++) {
    for (let d = 0; d < 8 && legs < maxLegs; d++, legs++) {
      const dx = Math.cos((d * Math.PI) / 4 + 0.1), dy = Math.sin((d * Math.PI) / 4 + 0.1);
      const slide: SlideState = { slidingNormal: null };
      let p = queue[head];
      const trail = [p];
      let stuck = 0;
      for (let i = 0; i < LEG_FRAMES && stuck < 6; i++) {
        const q = nav.stepBody(p, dx * RUN_M_S * DT, dy * RUN_M_S * DT, DT, slide);
        // A walk that leaves the floor (a drop the ground path allows) ends where it still stood.
        if (p.z - q.z > nav.stepDown + 0.05) break;
        stuck = Math.hypot(q.x - p.x, q.y - p.y) < RUN_M_S * DT * 0.2 ? stuck + 1 : 0;
        p = q;
        trail.push(p);
        const back = trail[Math.max(0, trail.length - 8)];
        const rise = p.z - back.z;
        const oneFrame = Math.abs(p.z - trail[trail.length - 2].z);
        if (oneFrame > 0.08) keep('stairs', p, dx, dy, slide);
        else if (Math.abs(rise) > 0.08 && oneFrame > 0.01) keep('ramp', p, dx, dy, slide);
        if (i % 3 === 0 && cellAt(p) !== cellAt(back)) keep('doorway', p, dx, dy, slide);
        if (i % 20 === 10 && stuck === 0 && Math.abs(rise) < 0.01) keep('open', p, dx, dy, slide);
      }
      const ahead = { x: p.x + dx * 0.7, y: p.y + dy * 0.7 };
      const floor = nav.kit.floor(ahead.x, ahead.y, p.z + 0.5);
      if (floor === null || p.z - floor > LEDGE_M) keep('ledge', p, dx, dy, slide);
      else if (stuck >= 6) keep('wall', p, dx, dy, slide);
      const key = `${Math.round(p.x / 2)},${Math.round(p.y / 2)},${Math.round(p.z)}`;
      if (!seen.has(key)) { seen.add(key); queue.push(p); }
    }
  }
  return spots;
}

/** The four launches from a spot: standing and running, two jump heights. Velocity in AC axes. */
export function launches(spot: Spot): { jump: string; v: [number, number, number] }[] {
  return [0, RUN_M_S * 2].flatMap((run) => [4.5, 9].map((up) => ({
    jump: `${run ? 'r' : 's'}-${up}`, v: [spot.dx * run, spot.dy * run, up] as [number, number, number],
  })));
}

export function takeOff(w: ReplayWorld, spot: Spot, [vx, vy, vz]: readonly number[], floor: readonly number[] = [0, 0, 1]): AirBody {
  const col = w.air.collider;
  const layout = col.bodySphereLayout;
  const x = w.bx + spot.x, z = w.by + spot.y;
  const [nx, ny, nz] = floor;
  return takeOffBody(
    { x, y: spot.z, z }, { x: vx, y: vz, z: vy }, { x: nx, y: nz, z: ny },
    { slidingNormal: spot.slide ? { x: spot.slide.x, z: spot.slide.y } : null },
    col.findCellContaining(x, z, spot.z + layout.heights[0]), layout,
  );
}

/**
 * The game's ground path walking from `from` (block-local AC, feet) along `dir` at 4 m/s until it has gone nowhere for
 * ten frames, or for a second: where it stands and the sliding normal it holds.
 */
export function walkIn(
  w: ReplayWorld, from: { x: number; y: number; z: number }, dir: { x: number; y: number },
): { x: number; y: number; z: number; slide: { x: number; y: number } | null } {
  const slide: { slidingNormal: { x: number; z: number } | null } = { slidingNormal: null };
  let p = { x: w.bx + from.x, y: w.by + from.y, z: from.z };
  const dt = 1 / 60;
  for (let frames = 0, blocked = 0; frames < 60 && blocked < 10; frames++) {
    const q = w.nav.stepBody(p, dir.x * 4 * dt, dir.y * 4 * dt, dt, slide);
    blocked = Math.hypot(q.x - p.x, q.y - p.y) < 0.2 * 4 * dt ? blocked + 1 : 0;
    p = q;
  }
  const n = slide.slidingNormal;
  return { x: p.x - w.bx, y: p.y - w.by, z: p.z, slide: n ? { x: n.x, y: n.z } : null };
}

/** How high a take-off gets above where it left, over one second at 30 Hz. */
export function rise(w: ReplayWorld, spot: Spot, v: readonly number[], floor: readonly number[]): number {
  let body = takeOff(w, spot, v, floor);
  let top = 0;
  for (let i = 0; i < 30; i++) {
    const s = stepAirborneBody(body, 1 / 30, w.air);
    body = s.body;
    top = Math.max(top, body.y - spot.z);
    if (s.landed || s.slope) break;
  }
  return top;
}

/**
 * Fly a take-off for its first 0.2 s. `stopped`: it never left the spot, or its velocity was taken (gone nowhere for two
 * retail steps). `through`: a body sphere went through a face or the body ended under the terrain.
 */
export function fly(
  w: ReplayWorld, spot: Spot, v: readonly number[], floor: readonly number[], hz: number,
): { stopped: boolean; through: boolean } {
  let body = takeOff(w, spot, v, floor);
  const sample = (t: number): JumpSample => ({ t, x: body.x - w.bx, y: body.z - w.by, z: body.y + w.restFloat });
  const path = [sample(0)];
  let far = 0;
  let wedged = false;
  for (let i = 1; i <= Math.ceil(WATCH_S * hz - 1e-9); i++) {
    const s = stepAirborneBody(body, 1 / hz, w.air);
    body = s.body;
    path.push(sample(i / hz));
    far = Math.max(far, Math.hypot(body.x - w.bx - spot.x, body.z - w.by - spot.y, body.y - spot.z));
    wedged ||= body.stationary >= 2 || s.landed?.support.kind === 'wedged';
    if (s.landed || s.slope) break;
  }
  const ground = w.air.terrain?.(body.x, body.z);
  const under = !!ground && body.cell === 0 && spot.z > ground.height - 0.1 && body.y < ground.height - 0.3;
  return { stopped: far < 0.05 || wedged, through: under || crossedAt(w, path) !== null };
}
