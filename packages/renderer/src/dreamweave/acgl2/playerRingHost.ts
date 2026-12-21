/**
 * The player ring (Enhanced High, effect key `playerRing`): a thin glowing white ring on the ground round the local player and a soft warm additive light pool inside it, drawn by
 * acgl2's marker pass. NOT a port: the pre-acgl2 build had no ring. The look follows the retail-era "Pyreal" reference: a white ring about 0.9 m in radius and a golden pool that fades
 * out past it, subtle, not a spotlight.
 *
 * The retail viewer light cannot make the pool (it is on only inside env cells and never reaches the landscape), so the pool is drawn ground light: it does not light the character.
 *
 * WHEN: the effect is on (`playerRing`), there is a local player (`env.selfShadowSubject`, drawn and not hidden), a marker record (`env.markerRecord`) and the camera is not in the
 * player's head (first person, or a zoom so close that the ring would cut across the view). Shown at all times when on, in or out of combat.
 * WHERE: on the ground under the player, like the contact shadow: the terrain outdoors (plus its slope from two more height reads), the floor the host's collision holds indoors
 * (`groundHeight(.., true)`), GROUND_LIFT above it. A lookup that moved less than QUERY_EPS since the last one is reused. The two meshes are tilted into the slope by rewriting their
 * vertex heights (the marker item has a yaw, no tilt), only when the slope changed.
 * SOFT EDGE (`softGlow` on): both items are DECALS (`soft` = SOFT_DECAL): the marker pass draws them with the depth test off and a depth window around the surface (acgl2 shaders/softDepth.ts `softDecal`), so where the flat
 * disc lies a little under the terrain (the plane is fitted through three height samples and the terrain is not a plane) it fades out instead of being cut on a straight line, and a ring over a drop fades instead of floating. Off: depth-tested as before.
 * FADE: with height above the ground (`contactHeightFade`, the same fade the contact shadow uses): a jumper's ring thins out and is gone at the top.
 *
 * Writes nothing when off: no item, and the meshes are removed from the record on the frame the key goes off (none are defined before it was first on). The items go into the marker record AFTER the frame's other overlays (this runs in the frame hook, which is after `markerRecord.begin()`).
 */
import type { GfxEffects } from '../gfx/contract.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';
import type { GfxWorldEnv } from '../gfx/env.js';
import { BLEND_ADDITIVE, CULL_NONE, SHADE_COLOR, SOFT_DECAL, type MarkerRecord } from '@ac/world-geom/records/markers.js';
import { CONTACT_FADE_HEIGHT_FULL, contactHeightFade } from '@ac/world-geom/records/contactShadow.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { pinPoolGeometry, pinRingGeometry } from '../pins/PinBeamOverlay.js';

/** Ring radius (metres; the band is its outer 15%) and pool radius. */
export const RING_RADIUS_M = 0.9;
export const POOL_RADIUS_M = 1.6;
/** LINEAR tints: a near-white ring, a warm gold pool at low intensity (additive: the pool only brightens the ground). */
export const RING_TINT: readonly [number, number, number] = [0.8, 0.8, 0.76];
export const POOL_TINT: readonly [number, number, number] = [0.36, 0.2, 0.05];
/** Lift above the ground (metres) and the polygon offset that keeps the ring from z-fighting the terrain. */
export const GROUND_LIFT = 0.04;
export const OFFSET_FACTOR = -2, OFFSET_UNITS = -2;
/** The slope is read from heights this far (metres) along x and z; its gradient is clamped to this (a cliff face is not a floor). */
export const SLOPE_STEP = 0.5;
export const SLOPE_MAX = 2;
/** A rewritten slope is a change of at least this gradient (the mesh is re-uploaded only then). */
export const SLOPE_EPS = 0.005;
/** A cached ground lookup is reused while the player is within this horizontal distance (and QUERY_EPS_Y vertically). */
export const QUERY_EPS = 0.15;
export const QUERY_EPS_Y = 0.15;
/** How far below the feet an indoor floor is searched (metres). */
export const INDOOR_SEARCH_DROP = 4;
/** The camera this close to the player's head (feet + HEAD_HEIGHT_M) is first person or as good: no ring. */
export const HEAD_HEIGHT_M = 1.5;
export const FIRST_PERSON_RADIUS_M = 1.5;

/** Whether the ring is on for these effects. */
export function playerRingOn(e: Readonly<GfxEffects>): boolean { return e.playerRing === true; }

/** What this reads of the world (the frame's env, narrowed). */
export type PlayerRingEnv = Pick<GfxWorldEnv, 'cameraRecord' | 'selfShadowSubject' | 'groundHeight' | 'markerRecord'>;

interface Ground { x: number; y: number; z: number; ground: number; gx: number; gz: number; indoor: boolean; has: boolean }

export class PlayerRingHost {
  private readonly ringBase = pinRingGeometry();
  private readonly poolBase = pinPoolGeometry();
  // The vertex arrays handed to the record (kept; rewritten in place when the slope changes).
  private readonly ringPos = Float32Array.from(this.ringBase.positions);
  private readonly poolPos = Float32Array.from(this.poolBase.positions);
  private record: MarkerRecord | null = null;
  private ringId = 0;
  private poolId = 0;
  /** The slope the meshes are laid at (x, z gradient; NaN = none yet). Typed storage: a double field would box on every store. */
  private readonly laid = new Float64Array([NaN, NaN]);
  private readonly g: Ground = { x: 0, y: 0, z: 0, ground: 0, gx: 0, gz: 0, indoor: false, has: false };
  /** What the last frame did (debug): items written, ground lookups made, lookups reused, mesh uploads asked. */
  written = 0;
  lookups = 0;
  reused = 0;
  touches = 0;
  on = false;

  frame(ctx: GfxFrameContext): void { this.write(playerRingOn(ctx.effects), ctx.env, ctx.effects.softGlow === true); }

  /** The frame hook's body with the switch given (tests call this). */
  write(on: boolean, env: PlayerRingEnv, soft = false): void {
    this.written = 0; this.lookups = 0; this.reused = 0; this.touches = 0;
    this.on = on;
    if (!on) { this.release(); return; }
    const rec = env.markerRecord?.() ?? null;
    if (!rec) return;
    const self = env.selfShadowSubject?.() ?? null;
    if (!self || self.setupId === 0 || !self.record.drawn || self.record.hidden) return;
    const r = self.record;
    const px = r.pos[0], py = r.pos[1], pz = r.pos[2];
    if (!(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz))) return;
    const cam = env.cameraRecord?.() ?? null;
    if (cam) {
      const dx = cam.pos[0] - px, dy = cam.pos[1] - (py + HEAD_HEIGHT_M), dz = cam.pos[2] - pz;
      if (dx * dx + dy * dy + dz * dz < FIRST_PERSON_RADIUS_M * FIRST_PERSON_RADIUS_M) return; // first person
    }
    const g = this.groundAt(env, r);
    if (g === null) return; // outdoors with the terrain not loaded under the player: no ring rather than a floating one
    // A cached lookup is the plane at its own x, z: evaluate it at the player's (indoors the slope is 0, so this is the floor).
    const groundNow = g.ground + g.gx * (px - g.x) + g.gz * (pz - g.z);
    // On the ground (the usual frame) there is no call: a double passed to a function that is not inlined is boxed, an allocation per frame.
    const h = py - groundNow;
    const fade = h > CONTACT_FADE_HEIGHT_FULL ? contactHeightFade(h) : 1;
    if (!(fade > 0)) return;
    this.define(rec);
    this.tilt(rec, g);
    const y = groundNow + GROUND_LIFT;
    const pool = rec.next();
    pool.mesh = this.poolId; pool.x = px; pool.y = y; pool.z = pz;
    pool.sx = pool.sy = pool.sz = POOL_RADIUS_M;
    pool.r = POOL_TINT[0] * fade; pool.g = POOL_TINT[1] * fade; pool.b = POOL_TINT[2] * fade;
    pool.blend = BLEND_ADDITIVE; pool.shade = SHADE_COLOR; pool.cull = CULL_NONE;
    pool.offsetFactor = OFFSET_FACTOR; pool.offsetUnits = OFFSET_UNITS;
    pool.soft = soft ? SOFT_DECAL : 0;
    const ring = rec.next();
    ring.mesh = this.ringId; ring.x = px; ring.y = y; ring.z = pz;
    ring.sx = ring.sy = ring.sz = RING_RADIUS_M;
    ring.r = RING_TINT[0] * fade; ring.g = RING_TINT[1] * fade; ring.b = RING_TINT[2] * fade;
    ring.blend = BLEND_ADDITIVE; ring.shade = SHADE_COLOR; ring.cull = CULL_NONE;
    ring.offsetFactor = OFFSET_FACTOR; ring.offsetUnits = OFFSET_UNITS;
    ring.soft = soft ? SOFT_DECAL : 0;
    this.written = 2;
  }

  /** The slope the meshes are laid at now (gradient along x and z; NaN before the first tilt). */
  slope(): [number, number] { return [this.laid[0], this.laid[1]]; }

  /** The key went off: take the two meshes out of the record (the items live in the record, which its owner clears every frame). */
  private release(): void {
    const rec = this.record;
    if (!rec) return;
    rec.removeMesh(this.ringId); rec.removeMesh(this.poolId);
    this.record = null;
    this.laid[0] = this.laid[1] = NaN;
  }

  /** Define the meshes once per record (and again if the record lost them). */
  private define(rec: MarkerRecord): void {
    if (this.record === rec && rec.hasMesh(this.ringId) && rec.hasMesh(this.poolId)) return;
    this.record = rec;
    this.ringId = rec.allocMeshId(); this.poolId = rec.allocMeshId();
    this.laid[0] = this.laid[1] = NaN; // force the first tilt to write
    this.ringPos.set(this.ringBase.positions); this.poolPos.set(this.poolBase.positions);
    rec.defineMesh(this.ringId, this.ringPos, this.ringBase.indices, null, this.ringBase.colors, true);
    rec.defineMesh(this.poolId, this.poolPos, this.poolBase.indices, null, this.poolBase.colors, true);
  }

  /** Lay both meshes in the plane y = gx * x + gz * z (unit coordinates; the item's uniform scale makes it the metre slope). */
  // Takes the ground entry, not its two gradients: a double passed to a method that is not inlined is boxed (a 16 B heap number per call), which showed as 16 B/frame on a slope under CI's V8.
  private tilt(rec: MarkerRecord, g: Ground): void {
    const gx = g.gx, gz = g.gz;
    if (Math.abs(gx - this.laid[0]) < SLOPE_EPS && Math.abs(gz - this.laid[1]) < SLOPE_EPS) return;
    this.laid[0] = gx; this.laid[1] = gz;
    const rp = this.ringPos, rb = this.ringBase.positions, pp = this.poolPos, pb = this.poolBase.positions;
    for (let i = 0; i < rp.length; i += 3) rp[i + 1] = rb[i + 1] + gx * rb[i] + gz * rb[i + 2];
    for (let i = 0; i < pp.length; i += 3) pp[i + 1] = pb[i + 1] + gx * pb[i] + gz * pb[i + 2];
    rec.touchMesh(this.ringId); rec.touchMesh(this.poolId);
    this.touches += 2;
  }

  /** The ground under the player (reused while it stands), or null when there is none to put a ring on. */
  // Takes the record and reads the position itself: three doubles passed as arguments to a method that is not inlined are boxed, 48 B a frame.
  private groundAt(env: PlayerRingEnv, r: ObjectRecord): Ground | null {
    const x = r.pos[0], y = r.pos[1], z = r.pos[2], indoor = r.cellId !== 0;
    const e = this.g;
    if (e.has && e.indoor === indoor && Math.abs(e.x - x) < QUERY_EPS && Math.abs(e.z - z) < QUERY_EPS && Math.abs(e.y - y) < QUERY_EPS_Y) { this.reused++; return e; }
    this.lookups++;
    const gh = env.groundHeight;
    e.x = x; e.y = y; e.z = z; e.indoor = indoor; e.has = true; e.gx = 0; e.gz = 0;
    if (!indoor) {
      const g0 = gh ? gh(x, z, y, false) : null;
      if (g0 === null) { e.has = false; return null; }
      e.ground = g0;
      const gx = gh!(x + SLOPE_STEP, z, y, false), gz = gh!(x, z + SLOPE_STEP, y, false);
      // The clamp is written out, not a helper: a double passed to a call that is not inlined is boxed.
      if (gx !== null) { const k = (gx - g0) / SLOPE_STEP; e.gx = k > SLOPE_MAX ? SLOPE_MAX : k < -SLOPE_MAX ? -SLOPE_MAX : k; }
      if (gz !== null) { const k = (gz - g0) / SLOPE_STEP; e.gz = k > SLOPE_MAX ? SLOPE_MAX : k < -SLOPE_MAX ? -SLOPE_MAX : k; }
      if (gx === null || gz === null) e.has = false; // a neighbour block is not loaded yet: flat this frame, ask again next
      return e;
    }
    // Indoors: the host's floor, else the feet (and never above them: a floor "found" over the feet is a ceiling's far side).
    const f = gh ? gh(x, z, y + 0.6, true) : null;
    e.ground = f !== null && f <= y + 0.6 && f >= y - INDOOR_SEARCH_DROP ? f : y;
    return e;
  }
}

export const installPlayerRing: GfxFeatureInstaller = (rt) => {
  const host = new PlayerRingHost();
  // Not `rendersWithThree`: the items are data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'playerRing', before: (ctx) => host.frame(ctx) });
  rt.debugInfo('playerRing', () => ({ on: host.on, written: host.written, lookups: host.lookups, reused: host.reused, touches: host.touches, slope: host.slope() }));
};
