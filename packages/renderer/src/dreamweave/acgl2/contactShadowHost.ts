/**
 * The host half of acgl2's contact (blob) shadows (Enhanced V3, packages/acgl2/src/world/ContactShadows.ts): WHEN they show and WHERE. acgl2 draws one instanced list of soft dark
 * ellipses; this file decides, once per frame before the frame input is built, whether the feature is on and writes the list into the contact shadow record
 * (packages/world-geom/src/records/contactShadow.ts), which the frame input reads. NOT a port: the pre-acgl2 build had no blob shadow.
 *
 * ON when Enhanced is active (any effect key in force: Classic is NO_EFFECTS and stays retail, with no list, no pass and no GL call) AND the `shadows` effect is off (Low, Medium: a High
 * frame has the real sun shadow, and a blob is never drawn beside it). No Graphics panel key: the switch is those two existing facts.
 *
 * WHO gets one: every creature and player the object feed draws (`ItemType.Creature`, `record.drawn`, a built model), and the local player (`env.selfShadowSubject`, it has no
 * ServerObject). Items on the ground, doors, and held copies get none. At most CONTACT_SHADOW_MAX, the nearest to the CHARACTER (distance rule P7; the camera when the anchor is absent: Map View,
 * before login). The nearest-MAX set is a ranking, so it has membership hysteresis: a shadow listed last frame keeps its place unless a challenger is more than FX_GAP_M closer to the
 * character than it is (an incumbent ranks as if FX_GAP_M nearer), so a crowd jittering around the 64th place does not churn the list.
 *
 * SIZE: the footprint of the Setup's collision cylinders (`cylSpheres`, the object's own footprint in its local frame: the union of their extents, centre and half extents), padded by
 * FOOTPRINT_PAD and scaled by the object's ObjScale; a Setup with none falls back to its `radius`. Oriented by the object's heading (the horizontal projection of its local forward).
 * AC local (x, y) is the renderer's local (x, z) (world-geom acFrameMatrix: three position = (ac.x, ac.z, ac.y)).
 *
 * WHERE: on the ground. Outdoors (`cellId` 0) the terrain's height under the object, plus the slope (two more height reads, so the quad lies in the hillside and does not sink into it). Indoors
 * (`cellId` not 0) the floor the host's collision holds at or below the object's feet (a dungeon's: `env.groundHeight(.., indoor)`), flat; where the host knows no floor (a building
 * interior on a landscape block: the dungeon collision is not loaded) the object's own feet height stands in. A lookup that moved less than QUERY_EPS since the object's last one is reused,
 * so a standing crowd costs no BSP walk.
 * FADE: with height above the ground (`contactHeightFade`: a jumper's shadow thins and shrinks), with the object's own translucency and viewer fade (a cloaked or faded body
 * has no solid shadow), and with distance from the character (acgl2's `ContactShadowPass.stage`, up to the degrade distance; the camera
 * when no anchor): a continuous fade keyed to the character, so it does not move when the camera turns.
 */
import { ItemType } from '@ac/shared';
import { NO_EFFECTS, type GfxEffects } from '../gfx/contract.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';
import type { GfxWorldEnv } from '../gfx/env.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { distanceAnchor, type DistanceAnchorView } from '@ac/world-geom/distanceAnchor.js';
import { FX_GAP_M } from '@ac/world-geom/fxDistance.js';
import { RECORD_Q_ONE } from '@ac/world-geom/records/objectRecord.js';
import {
  CONTACT_SHADOW_MAX, CONTACT_SHADOW_OPACITY, CONTACT_SHRINK_AT_GONE, contactHeightFade, contactShadowRecord, type ContactShadowRecord,
} from '@ac/world-geom/records/contactShadow.js';

const EFFECT_KEYS = Object.keys(NO_EFFECTS) as Array<keyof GfxEffects>;

/** Whether the contact shadows are on for these effects: Enhanced active (some effect key in force) and no real shadows. */
export function contactShadowsOn(e: Readonly<GfxEffects>): boolean {
  if (e.shadows) return false;
  for (let i = 0; i < EFFECT_KEYS.length; i++) if (e[EFFECT_KEYS[i]]) return true;
  return false;
}

/** Pad on the cylinders' extents so the blob peeks out from under the body. */
export const FOOTPRINT_PAD = 1.15;
/** Semi-axis limits (metres, before ObjScale): a pinprick Setup still gets a visible blob, a colossus one that is not a lake. */
export const FOOTPRINT_MIN = 0.2;
export const FOOTPRINT_MAX = 4;
/** Lift above the ground (metres): with acgl2's polygon offset, enough that the blob wins the z-fight with the terrain it lies on. */
export const GROUND_LIFT = 0.04;
/** The slope is read from heights this far (metres) along x and z. */
export const SLOPE_STEP = 0.5;
/** A cached ground lookup is reused while the object is within this horizontal distance (and QUERY_EPS_Y vertically) of where it was made. */
export const QUERY_EPS = 0.15;
export const QUERY_EPS_Y = 0.15;
/** How far below the object's feet an indoor floor is searched (metres). */
export const INDOOR_SEARCH_DROP = 4;
/** Prefilter: an object farther than this from the character (the camera without an anchor) is not considered (acgl2 fades by the degrade distance, which is never larger, so nothing on screen depends on this edge and it needs no band). */
export const PREFILTER_M = 400;
/** The incumbent memory is swept past this many entries. */
const HELD_MAX = 512;
/** The cached lookups are dropped past this many entries (objects that left leave their entry behind). */
const GROUND_CACHE_MAX = 512;

/** The ellipse of a Setup in its local renderer frame: centre offset (x, z) and half extents along x and z, before ObjScale. */
export interface Footprint { cx: number; cz: number; hx: number; hz: number }

/** The shape of a Setup this reads (`SetupModel` is assignable). */
export interface FootprintSetup {
  readonly radius: number;
  readonly cylSpheres?: ReadonlyArray<{ readonly origin: { readonly x: number; readonly y: number }; readonly radius: number }>;
}

const clampSemi = (v: number): number => (v < FOOTPRINT_MIN ? FOOTPRINT_MIN : v > FOOTPRINT_MAX ? FOOTPRINT_MAX : v);

/** The footprint ellipse of a Setup: the union of its collision cylinders' extents (AC local x, y), padded; else its radius as a circle. */
export function footprintOf(s: FootprintSetup): Footprint {
  const cs = s.cylSpheres;
  if (cs && cs.length > 0) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const c of cs) {
      const r = Math.max(0, c.radius);
      x0 = Math.min(x0, c.origin.x - r); x1 = Math.max(x1, c.origin.x + r);
      y0 = Math.min(y0, c.origin.y - r); y1 = Math.max(y1, c.origin.y + r);
    }
    if (Number.isFinite(x0 + x1 + y0 + y1)) {
      return { cx: (x0 + x1) / 2, cz: (y0 + y1) / 2, hx: clampSemi(((x1 - x0) / 2) * FOOTPRINT_PAD), hz: clampSemi(((y1 - y0) / 2) * FOOTPRINT_PAD) };
    }
  }
  const r = clampSemi((s.radius > 0 ? s.radius : 0.4) * FOOTPRINT_PAD);
  return { cx: 0, cz: 0, hx: r, hz: r };
}

/** Which objects have a shadow: a creature (a player is one) the feed draws, with a built model. */
export function wantsContactShadow(itemType: number, r: Pick<ObjectRecord, 'drawn' | 'geometry' | 'hidden'>): boolean {
  return (itemType & ItemType.Creature) !== 0 && r.drawn && r.geometry && !r.hidden;
}

/** Opacity factor of an object's own fade: translucency (a cloaked one: 1 = invisible) and the camera's viewer fade (millionths). */
export function fadeFactor(r: Pick<ObjectRecord, 'liveTranslucency' | 'viewerFadeQ'>): number {
  const t = r.liveTranslucency;
  const solid = t === t ? 1 - Math.min(1, Math.max(0, t)) : 1; // NaN = none written
  return solid * (1 - Math.min(RECORD_Q_ONE, Math.max(0, r.viewerFadeQ)) / RECORD_Q_ONE);
}

interface GroundEntry { x: number; y: number; z: number; ground: number; gx: number; gz: number; indoor: boolean; has: boolean }

/** What this reads of the world (the frame's env, narrowed). */
export type ContactShadowEnv = Pick<GfxWorldEnv, 'serverObjects' | 'loadSetupModel' | 'cameraRecord' | 'selfShadowSubject' | 'groundHeight'>;

export interface ContactShadowHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: ContactShadowRecord;
  /** The distance anchor the ranking measures from (tests inject their own). Default: the shared one the host steps. Unplaced or suspended (Map View): the camera. */
  anchor?: DistanceAnchorView;
}

export class ContactShadowHost {
  private readonly record: ContactShadowRecord;
  private readonly footprints = new Map<number, Footprint>();
  private readonly ground = new Map<number, GroundEntry>();
  // The candidates of one frame: the nearest CONTACT_SHADOW_MAX.
  private readonly candRec: Array<ObjectRecord | null> = new Array<ObjectRecord | null>(CONTACT_SHADOW_MAX).fill(null);
  private readonly candSetup = new Int32Array(CONTACT_SHADOW_MAX);
  /** The candidates' ranking keys: the distance from the character, less FX_GAP_M for last frame's incumbents (distance rule P7). */
  private readonly candKey = new Float64Array(CONTACT_SHADOW_MAX);
  private readonly anchor: DistanceAnchorView;
  /** guid -> the `frameNo` it was last listed in: an incumbent was listed in the frame before. Entries of objects that left are swept past HELD_MAX. */
  private readonly held = new Map<number, number>();
  private frameNo = 0;
  private anchored = false;
  private candN = 0;
  private candMax = -Infinity;
  private candMaxAt = 0;
  /** What the last frame did (debug): instances written, ground lookups made, lookups reused. */
  written = 0;
  lookups = 0;
  reused = 0;
  on = false;

  constructor(opts: ContactShadowHostOptions = {}) {
    this.record = opts.record ?? contactShadowRecord;
    this.anchor = opts.anchor ?? distanceAnchor;
  }

  /** The frame hook's `before`: write this frame's list (or nothing). */
  frame(ctx: GfxFrameContext): void { this.write(contactShadowsOn(ctx.effects), ctx.env); }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.clear(); }

  /** Exposed for tests: the hook's body with the switch given. */
  write(on: boolean, env: ContactShadowEnv): void {
    const rec = this.record;
    this.frameNo++;
    rec.begin();
    this.written = 0; this.lookups = 0; this.reused = 0;
    this.on = on;
    if (!on) return;
    const cam = env.cameraRecord?.() ?? null;
    if (!cam) return;
    const an = this.anchor;
    const anchored = an.placed && !an.suspended;
    const from = anchored ? an.char : cam.pos; // distance rule P7: rank from the character; the camera only without an anchor
    const cx = from[0], cy = from[1], cz = from[2];
    this.anchored = anchored;
    this.candN = 0; this.candMax = -Infinity; this.candMaxAt = 0;
    const self = env.selfShadowSubject?.() ?? null;
    // The self record carries no `geometry` flag (selfSource never sets it); its parts being filed is the same fact.
    if (self && self.setupId !== 0 && self.record.drawn && !self.record.hidden && (self.record.geometry || self.record.partCount > 0)) this.consider(self.record, self.setupId, cx, cy, cz);
    for (const o of env.serverObjects()) {
      const r = o.record;
      if (!r || o.wielderId || !wantsContactShadow(o.itemType, r)) continue;
      this.consider(r, o.setupId, cx, cy, cz);
    }
    for (let i = 0; i < this.candN; i++) this.emit(this.candRec[i]!, this.candSetup[i], env);
    for (let i = 0; i < this.candN; i++) { this.held.set(this.candRec[i]!.guid, this.frameNo); this.candRec[i] = null; } // no record is held past the frame; the listed ones are next frame's incumbents
    if (this.held.size > HELD_MAX) for (const [g, f] of this.held) if (f !== this.frameNo) this.held.delete(g);
    this.written = rec.count;
    rec.active = rec.count > 0;
    if (this.ground.size > GROUND_CACHE_MAX) this.ground.clear();
  }

  /** Keep the nearest CONTACT_SHADOW_MAX candidates (by distance from the character, an incumbent ranking FX_GAP_M nearer than it is). */
  private consider(r: ObjectRecord, setupId: number, cx: number, cy: number, cz: number): void {
    const dx = r.pos[0] - cx, dy = r.pos[1] - cy, dz = r.pos[2] - cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > PREFILTER_M * PREFILTER_M) return;
    const key = this.anchored && this.held.get(r.guid) === this.frameNo - 1 ? Math.sqrt(d2) - FX_GAP_M : Math.sqrt(d2);
    if (this.candN < CONTACT_SHADOW_MAX) {
      const i = this.candN++;
      this.candRec[i] = r; this.candSetup[i] = setupId; this.candKey[i] = key;
      if (key >= this.candMax) { this.candMax = key; this.candMaxAt = i; }
      return;
    }
    if (key >= this.candMax) return;
    const k = this.candMaxAt;
    this.candRec[k] = r; this.candSetup[k] = setupId; this.candKey[k] = key;
    let m = -Infinity, at = 0;
    for (let i = 0; i < CONTACT_SHADOW_MAX; i++) if (this.candKey[i] > m) { m = this.candKey[i]; at = i; }
    this.candMax = m; this.candMaxAt = at;
  }

  private footprint(env: ContactShadowEnv, setupId: number): Footprint | null {
    let f = this.footprints.get(setupId);
    if (f) return f;
    const s = env.loadSetupModel(setupId);
    if (!s) return null; // not loaded yet: asked again next frame
    f = footprintOf(s);
    this.footprints.set(setupId, f);
    return f;
  }

  private emit(r: ObjectRecord, setupId: number, env: ContactShadowEnv): void {
    const fp = this.footprint(env, setupId);
    if (!fp) return;
    const fade = fadeFactor(r);
    if (!(fade > 0)) return;
    const px = r.pos[0], py = r.pos[1], pz = r.pos[2];
    const indoor = r.cellId !== 0;
    const g = this.groundAt(r, env, px, py, pz, indoor);
    if (g === null) return; // outdoors with the terrain not loaded under it: no shadow rather than a floating one
    const h = py - g.ground;
    const hf = contactHeightFade(h);
    const opacity = CONTACT_SHADOW_OPACITY * hf * fade;
    if (!(opacity > 0)) return;
    // Heading: the horizontal projection of the local forward (local +z in the renderer's frame).
    const qx = r.quat[0], qy = r.quat[1], qz = r.quat[2], qw = r.quat[3];
    let fx = 2 * (qx * qz + qw * qy), fz = 1 - 2 * (qx * qx + qy * qy);
    const fl = Math.hypot(fx, fz);
    if (fl < 1e-6) { fx = 0; fz = 1; } else { fx /= fl; fz /= fl; }
    const s = r.objScale > 0 ? r.objScale : 1;
    const shrink = s * (1 - CONTACT_SHRINK_AT_GONE * (1 - hf));
    const hx = fp.hx * shrink, hz = fp.hz * shrink;
    // right = (fz, -fx): the local x axis; forward = (fx, fz): the local z axis. Centre offset in the same axes.
    const ox = (fp.cx * fz + fp.cz * fx) * s, oz = (-fp.cx * fx + fp.cz * fz) * s;
    const ax = fz * hx, az = -fx * hx, bx = fx * hz, bz = fz * hz;
    const ay = g.gx * ax + g.gz * az, by = g.gx * bx + g.gz * bz;
    const cy = g.ground + GROUND_LIFT + g.gx * ox + g.gz * oz;
    this.record.push(px + ox, cy, pz + oz, ax, ay, az, bx, by, bz, opacity);
  }

  /** The ground under an object (reused while it stands), or null when there is none to put a shadow on. */
  private groundAt(r: ObjectRecord, env: ContactShadowEnv, x: number, y: number, z: number, indoor: boolean): GroundEntry | null {
    let e = this.ground.get(r.guid);
    if (!e) { e = { x: 0, y: 0, z: 0, ground: 0, gx: 0, gz: 0, indoor, has: false }; this.ground.set(r.guid, e); }
    if (e.has && e.indoor === indoor && Math.abs(e.x - x) < QUERY_EPS && Math.abs(e.z - z) < QUERY_EPS && Math.abs(e.y - y) < QUERY_EPS_Y) { this.reused++; return e; }
    this.lookups++;
    const gh = env.groundHeight;
    e.x = x; e.y = y; e.z = z; e.indoor = indoor; e.has = true; e.gx = 0; e.gz = 0;
    if (!indoor) {
      const g0 = gh ? gh(x, z, y, false) : null;
      if (g0 === null) { e.has = false; return null; } // no terrain here yet (or no source): not remembered, so the next frame asks again
      e.ground = g0;
      const gx = gh!(x + SLOPE_STEP, z, y, false), gz = gh!(x, z + SLOPE_STEP, y, false);
      if (gx !== null) e.gx = (gx - g0) / SLOPE_STEP;
      if (gz !== null) e.gz = (gz - g0) / SLOPE_STEP;
      if (gx === null || gz === null) e.has = false; // a neighbour block is not loaded yet: use the flat quad this frame and look again next frame
      return e;
    }
    // Indoors: the host's floor, else the feet the object stands at (and never above them: a floor "found" over the feet is a ceiling's far side).
    const f = gh ? gh(x, z, y + 0.6, true) : null;
    e.ground = f !== null && f <= y + 0.6 && f >= y - INDOOR_SEARCH_DROP ? f : y;
    return e;
  }
}

export const installContactShadows: GfxFeatureInstaller = (rt) => {
  const host = new ContactShadowHost();
  // Not `rendersWithThree`: the list is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'contactShadows', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('contactShadows', () => ({ on: host.on, written: host.written, lookups: host.lookups, reused: host.reused }));
};
