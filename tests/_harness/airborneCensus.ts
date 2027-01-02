/**
 * Launch census for the airborne sweep: spots found by WALKING the ground path the game uses (so a body rests where the
 * game would leave it), then a standing and a running jump from each, watched for its first 0.2 s.
 */
import { stepAirborneBody, type AirBody } from '../../packages/renderer/src/world/AirborneBody.js';
import { crossedAt, type JumpSample, type ReplayWorld } from './airborneReplay.js';

export type Kind = 'stairs' | 'ramp' | 'doorway' | 'ledge' | 'wall' | 'open';
export const KINDS: readonly Kind[] = ['stairs', 'ramp', 'doorway', 'ledge', 'wall', 'open'];

export interface Spot {
  kind: Kind;
  /** Block-local AC position of the feet (our rest height). */
  x: number; y: number; z: number;
  /** The direction walked to get there. */
  dx: number; dy: number;
}

export interface Failure { spot: Spot; jump: 'standing' | 'running'; hz: number; what: string }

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
  const keep = (kind: Kind, p: { x: number; y: number; z: number }, dx: number, dy: number): void => {
    const key = `${Math.round(p.x * 2)},${Math.round(p.y * 2)},${Math.round(p.z * 2)}`;
    if ((count.get(kind) ?? 0) >= perKind || taken.has(key)) return;
    taken.add(key);
    count.set(kind, (count.get(kind) ?? 0) + 1);
    spots.push({ kind, x: p.x - w.bx, y: p.y - w.by, z: p.z, dx, dy });
  };

  const full = (): boolean => KINDS.every((k) => (count.get(k) ?? 0) >= perKind);
  for (let legs = 0, head = 0; head < queue.length && legs < maxLegs && !full(); head++) {
    for (let d = 0; d < 8 && legs < maxLegs; d++, legs++) {
      const dx = Math.cos((d * Math.PI) / 4 + 0.1), dy = Math.sin((d * Math.PI) / 4 + 0.1);
      const slide = { slidingNormal: null };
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
        if (oneFrame > 0.08) keep('stairs', p, dx, dy);
        else if (Math.abs(rise) > 0.08 && oneFrame > 0.01) keep('ramp', p, dx, dy);
        if (i % 3 === 0 && cellAt(p) !== cellAt(back)) keep('doorway', p, dx, dy);
        if (i % 20 === 10 && stuck === 0 && Math.abs(rise) < 0.01) keep('open', p, dx, dy);
      }
      const ahead = { x: p.x + dx * 0.7, y: p.y + dy * 0.7 };
      const floor = nav.kit.floor(ahead.x, ahead.y, p.z + 0.5);
      if (floor === null || p.z - floor > LEDGE_M) keep('ledge', p, dx, dy);
      else if (stuck >= 6) keep('wall', p, dx, dy);
      const key = `${Math.round(p.x / 2)},${Math.round(p.y / 2)},${Math.round(p.z)}`;
      if (!seen.has(key)) { seen.add(key); queue.push(p); }
    }
  }
  return spots;
}

/** Launch both jumps from `spot` at `hz` and report what went wrong in the first 0.2 s. */
export function launch(w: ReplayWorld, spot: Spot, hz: number, up: number): Failure[] {
  const col = w.air.collider;
  const low = col.bodySphereLayout.heights[0];
  const out: Failure[] = [];
  for (const jump of ['standing', 'running'] as const) {
    const run = jump === 'running' ? RUN_M_S * 2 : 0;
    let body: AirBody = {
      x: w.bx + spot.x, y: spot.z, z: w.by + spot.y, vx: spot.dx * run, vy: up, vz: spot.dy * run,
      contact: null, slide: { slidingNormal: null }, stationary: 0,
      cell: col.findCellContaining(w.bx + spot.x, w.by + spot.y, spot.z + low),
    };
    const sample = (t: number): JumpSample => ({ t, x: body.x - w.bx, y: body.z - w.by, z: body.y + w.restFloat });
    const path = [sample(0)];
    let far = 0;
    let wedged = false;
    let down = false;
    for (let i = 1; i <= Math.ceil(WATCH_S * hz - 1e-9); i++) {
      const s = stepAirborneBody(body, 1 / hz, w.air);
      body = s.body;
      path.push(sample(i / hz));
      far = Math.max(far, Math.hypot(body.x - w.bx - spot.x, body.z - w.by - spot.y, body.y - spot.z));
      wedged ||= body.stationary >= 2 || s.landed?.support.kind === 'wedged';
      down = !!s.landed || !!s.slope;
      if (down) break;
    }
    const fail = (what: string): void => { out.push({ spot, jump, hz, what }); };
    // A run up a face steeper than the jump's own climb meets it at once: a landing, not a refusal.
    if (wedged) fail('wedged');
    else if (far < 0.05) fail(down ? 'lands at once' : 'refused');
    const at = crossedAt(w, path);
    if (at !== null) fail(`through a face at step ${at}`);
    const ground = w.air.terrain?.(body.x, body.z);
    if (ground && body.cell === 0 && spot.z > ground.height - 0.1 && body.y < ground.height - 0.3) fail('under the terrain');
  }
  return out;
}
