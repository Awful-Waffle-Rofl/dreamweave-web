/**
 * The retail sky OBJECTS' per-frame state, three.js-free and allocation-free: for a day group's sky objects at a day phase, whether each is drawn,
 * its sticky material values (Emissive, Diffuse, translucency), its arc or static rotation, where it sits relative to the viewer and its texture
 * scroll. This is the loop SkyboxRenderer.updateSkyObjectProperties / updateSkyMotion / updateSkyObjectPositions ran over its three.js entries, lifted onto
 * the carved primitives of skyState.ts (findTimeSlot, skyObjectHiddenByState, skyObjectArcAngle, skyObjectStaticRotate, skyObjectFrameRaw): the order
 * of the steps, the sticky "-1 leaves the last value" rule and every float operation are the renderer's own, so acgl2 evaluates the sky from the same
 * rules the three.js path does. tests/verify-acgl2-sky-frame.ts pins the outputs against goldens recorded from the three.js renderer.
 *
 * Retail: GameSky::UseTime @ 005075b0 (the replace values and the arc window), SkyDesc::GetSky @ 00501ec0 (the replace interpolation and the static
 * heading), GameSky::UpdatePosition @ 00506dd0 (the frame), GameSky::Draw @ 00506ff0 (the draw gates), CPhysics::UpdateTexVelocity @ 00509820 (the scroll).
 *
 * Nothing here allocates per call: the state lives in typed arrays, the keyframe pair is found with an index search, and the replace rows are resolved
 * once at construction.
 */
import type { SkyObject, SkyTimeOfDay } from '@ac/dat-parser/file-types/RegionDesc.js';
import {
  skyObjectArcAngleInto, skyObjectFlags, skyObjectFrameRaw, skyObjectHasArc, skyObjectHiddenByState, skyObjectStaticRotate,
  type SkyObjectFlags, type SkyObjectFrameRaw,
} from './skyState.js';

/** The renderer draws the whole sky set at 1/4 size about the camera (retail draws it with zfar x 4; a uniform scale about the viewer is invisible in perspective). */
export const SKY_OBJ_SCALE = 1 / 4;
/** SkyboxRenderer.updateSkyObjectPositions keeps the sky group slightly off the camera (a camera-centred box has vertices exactly in the eye plane at 45 degree yaws). */
export const SKY_GROUP_EPS_X = 1.13;
export const SKY_GROUP_EPS_Z = 0.61;

/** What `SkyObjectsFrame.update` reads about the frame (reused by the caller; booleans only). */
export interface SkyHideInput {
  weatherEnabled: boolean;
  playerOutside: boolean;
  fogOverrideActive: boolean;
}

/** The texture scroll of one axis: CPhysics::UpdateTexVelocity advances the offset by texVelocity per second, kept as (time x velocity) mod 1. The one copy of the formula. */
export function skyCloudScroll(cloudUvTime: number, texVelocity: number): number {
  return (cloudUvTime * texVelocity) % 1.0;
}

/**
 * A planar texture projection over a geometry's own dome-local x / z: u = ux * x + uz * z + u0, v = vx * x + vz * z + v0 (the DreamWeave cloud counter-scroll's input,
 * dreamweave/world/skyFollow.ts `PlanarUv`). `maxResidual` is the worst |fit - actual| over the vertices, texture units.
 */
export interface SkyPlanarUv { ux: number; uz: number; u0: number; vx: number; vz: number; v0: number; maxResidual: number }

/** A fit worse than this is not a planar projection (a texel is 1/256 of a unit on the 256 px cloud maps): the layer gets no parallax. */
export const SKY_PLANAR_UV_TOLERANCE = 1e-3;

/** Keep an offset in [0, 1) (skyFollow.ts `wrapUnit`). */
export function skyWrapUnit(x: number): number {
  const r = x % 1;
  return r < 0 ? r + 1 : r;
}

/**
 * Least-squares fit of u and v against x / z over `positions` (xyz triples, dome-local, Y up) and `uvs` (uv pairs); null without usable data or when the position
 * matrix is singular. The same normal equations as the deleted skyFollow `fitPlanarUv` (three's Matrix3 inverse), solved here by Cramer's rule; the residual is computed alike.
 * Returns the fit only when its residual is within SKY_PLANAR_UV_TOLERANCE (the deleted skyFollow `planarUvOf`).
 */
export function fitSkyPlanarUv(positions: ArrayLike<number>, uvs: ArrayLike<number>): SkyPlanarUv | null {
  const n = Math.floor(positions.length / 3);
  if (n < 3 || Math.floor(uvs.length / 2) !== n) return null;
  let sxx = 0, sxz = 0, szz = 0, sx = 0, sz = 0;
  let sxu = 0, szu = 0, su = 0, sxv = 0, szv = 0, sv = 0;
  for (let i = 0; i < n; i++) {
    const x = positions[i * 3], z = positions[i * 3 + 2], u = uvs[i * 2], v = uvs[i * 2 + 1];
    sxx += x * x; sxz += x * z; szz += z * z; sx += x; sz += z;
    sxu += x * u; szu += z * u; su += u;
    sxv += x * v; szv += z * v; sv += v;
  }
  // | sxx sxz sx | |a|   |b0|
  // | sxz szz sz | |b| = |b1|
  // | sx  sz  n  | |c|   |b2|
  const det = (a0: number, a1: number, a2: number, b0: number, b1: number, b2: number, c0: number, c1: number, c2: number): number =>
    a0 * (b1 * c2 - b2 * c1) - a1 * (b0 * c2 - b2 * c0) + a2 * (b0 * c1 - b1 * c0);
  const d = det(sxx, sxz, sx, sxz, szz, sz, sx, sz, n);
  if (Math.abs(d) < 1e-9) return null;
  const solve = (b0: number, b1: number, b2: number): [number, number, number] => [
    det(b0, sxz, sx, b1, szz, sz, b2, sz, n) / d,
    det(sxx, b0, sx, sxz, b1, sz, sx, b2, n) / d,
    det(sxx, sxz, b0, sxz, szz, b1, sx, sz, b2) / d,
  ];
  const cu = solve(sxu, szu, su);
  const cv = solve(sxv, szv, sv);
  let maxResidual = 0;
  for (let i = 0; i < n; i++) {
    const x = positions[i * 3], z = positions[i * 3 + 2];
    maxResidual = Math.max(maxResidual, Math.abs(cu[0] * x + cu[1] * z + cu[2] - uvs[i * 2]), Math.abs(cv[0] * x + cv[1] * z + cv[2] - uvs[i * 2 + 1]));
  }
  if (maxResidual > SKY_PLANAR_UV_TOLERANCE) return null;
  return { ux: cu[0], uz: cu[1], u0: cu[2], vx: cv[0], vz: cv[1], v0: cv[2], maxResidual };
}

/** A border channel at or under this byte counts as black (the three skyQuadEdge.ts EDGE_BLACK_MAX, deleted in C4-sk layer 4). */
export const SKY_EDGE_BLACK_MAX = 2;
/** Fraction of the inscribed radius where the additive-quad edge fade starts (EDGE_FADE_INNER). */
export const SKY_EDGE_FADE_INNER = 0.7;

/** The brightest colour channel among the outermost texel ring's texels with alpha > 0 (the deleted skyQuadEdge.ts `borderMaxVisible`). */
export function skyBorderMaxVisible(img: { data: ArrayLike<number>; width: number; height: number }): number {
  const { data, width: w, height: h } = img;
  let max = 0;
  for (let y = 0; y < h; y++) {
    const edgeRow = y === 0 || y === h - 1;
    for (let x = 0; x < w; x += edgeRow ? 1 : Math.max(1, w - 1)) {
      const k = (y * w + x) * 4;
      if (data[k + 3] === 0) continue;
      max = Math.max(max, data[k], data[k + 1], data[k + 2]);
    }
  }
  return max;
}

/** The radial window at texel (x, y) of a w x h image: 1 inside SKY_EDGE_FADE_INNER of the inscribed radius, smoothstepping to 0 at the circle (the deleted skyQuadEdge.ts `edgeWindow`). */
export function skyEdgeWindow(x: number, y: number, w: number, h: number): number {
  const half = Math.min(w, h) / 2;
  const r = Math.sqrt((x + 0.5 - w / 2) * (x + 0.5 - w / 2) + (y + 0.5 - h / 2) * (y + 0.5 - h / 2)) / half;
  const t = Math.min(1, Math.max(0, (r - SKY_EDGE_FADE_INNER) / (1 - SKY_EDGE_FADE_INNER)));
  return 1 - t * t * (3 - 2 * t);
}

export class SkyObjectsFrame {
  readonly count: number;
  readonly flags: readonly SkyObjectFlags[];
  readonly properties: Uint32Array;
  /** Per object: drawn this frame (1) or not (0). */
  readonly visible: Uint8Array;
  /** Per object: the last SetLuminosity (0..1), -1 = never set (the Surface's own applies). Never a null, so a store does not allocate. */
  readonly luminosity: Float64Array;
  /** Per object: the last SetDiffusion (the sun term's scale), 1 until set. */
  readonly diffuse: Float64Array;
  /** Per object: 1 - the last SetTranslucency (the base sky never takes one). */
  readonly opacity: Float64Array;
  /** Per object: 1 once a frame has applied its material state (an object hidden by the draw state since the start has none). */
  readonly applied: Uint8Array;
  /** Per object: the last SetTranslucency (0..1), 0 until set. */
  private readonly transl: Float64Array;
  /** Per object: pivot rotation about Y and Z in radians (the renderer's Euler (0, y, z)). */
  readonly rotY: Float64Array;
  readonly rotZ: Float64Array;
  /** Per object: the camera-relative position of the object's origin, already scaled by SKY_OBJ_SCALE (SkyboxRenderer's pivot position). */
  readonly posX: Float64Array;
  readonly posY: Float64Array;
  readonly posZ: Float64Array;
  /** Per object: the texture offset (the scroll of a cloud layer or the rain sheet), 0 for an object that does not scroll. */
  readonly uvX: Float64Array;
  readonly uvY: Float64Array;

  private readonly objects: readonly SkyObject[];
  private readonly skyTime: readonly SkyTimeOfDay[];
  private readonly drawable: Uint8Array;
  private readonly scrolls: Uint8Array;
  /** Per object: the planar UV fit of a cloud layer's mesh (DreamWeave counter-scroll), null = none. */
  private readonly planar: ReadonlyArray<SkyPlanarUv | null>;
  /** `repIdx[k * count + i]`: the index in keyframe k's skyObjReplace of the first row for object i, -1 = none. */
  private readonly repIdx: Int32Array;
  /** The timeline phase of the current `updateIn` (a typed cell: a double passed to `slot` would box). */
  private readonly tl = new Float64Array(1);
  /** Scratch cells for the arc angle at the live phase [0] and at the timeline phase [1]. */
  private readonly ang = new Float64Array(2);
  private readonly fr: SkyObjectFrameRaw = { cellX: 0, cellY: 0, cellZ: 0, localX: 0, localY: 0, localZ: 0 };
  // The keyframe pair of the last `update` (read back by tests).
  private prevIdx = 0;
  private nextIdx = 0;
  private frac = 0;
  /**
   * The per-frame doubles (day phase, cloud time, viewer x/y/z) as a typed array: a double passed as an ARGUMENT to a call V8 does not inline is boxed (a heap number per
   * call), so the per-frame path (`updateFrame`) reads them from here, where `SkyPass` writes them. `inp[5]` is the day phase the TIMELINE state is evaluated at (the era's cadence: the last 0.8 s tick in 1999, the live phase otherwise); `inp[0]` is the live phase the arc angle takes every frame. `update` / `scroll` / `place` are the same code for tests and tools.
   */
  readonly inp = new Float64Array(6).fill(-1, 5); // inp[5] = -1: unset (the timeline phase follows inp[0])

  /** `drawable[i]` = 0 marks an object with no mesh (a GfxObj the renderer found no geometry for): it never draws. Omitted = all draw. */
  constructor(objects: readonly SkyObject[], skyTime: readonly SkyTimeOfDay[], drawable?: ArrayLike<number>, planar?: ReadonlyArray<SkyPlanarUv | null>) {
    const n = objects.length;
    this.planar = planar ?? [];
    this.count = n;
    this.objects = objects;
    this.skyTime = skyTime;
    this.flags = objects.map((o, i) => skyObjectFlags(o, skyTime, i));
    this.properties = new Uint32Array(n);
    this.visible = new Uint8Array(n);
    this.luminosity = new Float64Array(n).fill(-1);
    this.diffuse = new Float64Array(n).fill(1);
    this.opacity = new Float64Array(n).fill(1);
    this.transl = new Float64Array(n);
    this.applied = new Uint8Array(n);
    this.rotY = new Float64Array(n);
    this.rotZ = new Float64Array(n);
    this.posX = new Float64Array(n); this.posY = new Float64Array(n); this.posZ = new Float64Array(n);
    this.uvX = new Float64Array(n); this.uvY = new Float64Array(n);
    this.drawable = new Uint8Array(n);
    this.scrolls = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      this.properties[i] = (objects[i].properties ?? 0) >>> 0;
      this.drawable[i] = drawable ? (drawable[i] ? 1 : 0) : 1;
      this.scrolls[i] = objects[i].texVelocityX !== 0 || objects[i].texVelocityY !== 0 ? 1 : 0;
    }
    this.repIdx = new Int32Array(Math.max(1, skyTime.length * n)).fill(-1);
    for (let k = 0; k < skyTime.length; k++) {
      const rows = skyTime[k].skyObjReplace;
      for (let r = rows.length - 1; r >= 0; r--) {
        const oi = rows[r].objectIndex;
        if (oi >= 0 && oi < n) this.repIdx[k * n + oi] = r; // backwards, so the FIRST row wins (Array.find)
      }
    }
  }

  /** The keyframe pair of the last `update` and its interpolation factor (skyState.findTimeSlot, without the result object). */
  private slot(): void {
    const t = this.tl[0];
    const st = this.skyTime;
    let prevIdx = 0;
    for (let i = 1; i < st.length; i++) {
      if (st[i].begin <= t) prevIdx = i;
      else break;
    }
    const nextIdx = (prevIdx + 1) % st.length;
    const prev = st[prevIdx];
    const next = st[nextIdx];
    const range = nextIdx > prevIdx ? next.begin - prev.begin : (1.0 - prev.begin) + next.begin;
    const frac = range > 0.0001 ? ((t - prev.begin + 1.0) % 1.0) / range : 0;
    this.prevIdx = prevIdx; this.nextIdx = nextIdx;
    this.frac = Math.max(0, Math.min(1, frac));
  }

  /**
   * The timeline and motion half of a frame at day phase `t` (0..1): SkyboxRenderer.updateSkyObjectProperties then updateSkyMotion's rotation. An object
   * hidden by the draw state keeps its sticky values and rotation (the renderer `continue`s before touching them). `hide` is read, never stored.
   */
  update(t: number, hide: SkyHideInput, timelineT: number = t): void {
    this.inp[0] = t;
    this.inp[5] = timelineT;
    this.updateIn(hide);
  }

  /**
   * `update` at the day phases in `inp[0]` (live: the arc angle) and `inp[5]` (the timeline: keyframe pair, replace columns, the arc window). `inp[5]` applies to ONE call: it is consumed
   * here and reset to -1 (unset), and unset means the timeline is evaluated at the live phase `inp[0]`, so a caller that writes only `inp[0]` gets the live-phase result and never a stale phase.
   */
  updateIn(hide: SkyHideInput): void {
    const t = this.inp[0];
    const tt = this.inp[5] >= 0 ? this.inp[5] : t;
    this.tl[0] = tt;
    this.inp[5] = -1;
    const n = this.count;
    if (n === 0 || this.skyTime.length === 0) return;
    this.slot();
    const prev = this.skyTime[this.prevIdx];
    const next = this.skyTime[this.nextIdx];
    const frac = this.frac;
    for (let i = 0; i < n; i++) {
      const skyObj = this.objects[i];
      const fl = this.flags[i];
      if (skyObjectHiddenByState(fl.isWeather, skyObj.properties, fl.hideOnFogOverride, hide)) {
        this.visible[i] = 0;
        // updateSkyMotion runs for every entry, hidden or not: an arc object still takes its angle.
        if (skyObjectHasArc(skyObj) && skyObjectArcAngleInto(skyObj, t, this.ang, 0)) { this.rotY[i] = 0; this.rotZ[i] = this.ang[0] * Math.PI / 180; }
        continue;
      }
      this.applied[i] = 1;
      // SkyDesc::GetSky @ 00501ec0 + GameSky::UseTime @ 005075b0: skyReplaceAt / applySkyReplace, with the replace rows resolved once.
      const ai = this.repIdx[this.prevIdx * n + i];
      if (ai >= 0) {
        const a = prev.skyObjReplace[ai];
        if (a.luminosity > 0 || a.maxBright > 0 || a.transparent >= 0) {
          const bi = this.repIdx[this.nextIdx * n + i];
          if (bi >= 0) {
            const b = next.skyObjReplace[bi];
            let lum = -1, maxBright = -1, transparent = -1;
            if (a.luminosity > 0 && b.luminosity > 0) lum = (b.luminosity - a.luminosity) * frac + a.luminosity;
            if (a.maxBright > 0 && b.maxBright > 0) maxBright = (b.maxBright - a.maxBright) * frac + a.maxBright;
            if (a.transparent >= 0 && b.transparent >= 0) transparent = (b.transparent - a.transparent) * frac + a.transparent;
            if (lum > 0) this.luminosity[i] = lum * 0.01;
            if (maxBright > 0) this.diffuse[i] = maxBright * 0.01;
            if (transparent >= 0) this.transl[i] = transparent * 0.01;
          }
        }
      }
      // skyObjectDrawState: opacity = 1 - translucency (the base sky never takes one); CPhysicsPart::SetTranslucency(1.0) stops the part drawing.
      const translucency = this.transl[i];
      this.opacity[i] = fl.isBaseSky ? 1 : 1 - translucency;
      const visible = this.drawable[i] === 1 && (fl.isBaseSky || translucency < 1);
      if (skyObjectHasArc(skyObj)) {
        // The window (show / hide) is the timeline's, at the era's cadence; the angle is the live phase's, every frame, and an object past its window holds its last angle (retail).
        const live = skyObjectArcAngleInto(skyObj, t, this.ang, 0); // the angles go through a typed cell, not a returned double (a heap number per call otherwise)
        const inWindow = tt === t ? live : skyObjectArcAngleInto(skyObj, tt, this.ang, 1);
        if (!inWindow) { this.visible[i] = 0; if (live) { this.rotY[i] = 0; this.rotZ[i] = this.ang[0] * Math.PI / 180; } continue; }
        this.visible[i] = visible ? 1 : 0;
        if (live) { this.rotY[i] = 0; this.rotZ[i] = this.ang[0] * Math.PI / 180; }
        continue;
      }
      this.visible[i] = visible ? 1 : 0;
      const rotate = skyObjectStaticRotate(skyObj, prev, i);
      if (rotate !== 0) { this.rotY[i] = rotate * Math.PI / 180; this.rotZ[i] = 0; }
    }
  }

  /** Placement (SkyboxRenderer.updateSkyObjectPositions): each object's camera-relative position for a viewer at (vx, vy, vz). `follow` = the DreamWeave rule (see below). */
  place(vx: number, vy: number, vz: number, follow: boolean): void {
    this.inp[2] = vx; this.inp[3] = vy; this.inp[4] = vz;
    this.placeIn(follow);
  }

  /** `place` for the viewer in `inp[2..4]`. */
  placeIn(follow: boolean): void {
    const vx = this.inp[2], vy = this.inp[3], vz = this.inp[4];
    const n = this.count;
    const fr = this.fr;
    for (let i = 0; i < n; i++) {
      const props = this.properties[i];
      skyObjectFrameRaw(props, vx, vy, vz, fr);
      // DreamWeave (dreamweave/world/skyFollow.ts followViewerFrame): a non-weather object sits under the viewer horizontally, vertical anchor world 0.
      if (follow && (props & 0x4) === 0) { fr.cellX = vx; fr.cellY = 0; fr.cellZ = vz; fr.localX = 0; fr.localY = 0; fr.localZ = 0; }
      this.posX[i] = ((fr.cellX + fr.localX) - vx) * SKY_OBJ_SCALE;
      this.posY[i] = ((fr.cellY + fr.localY) - vy) * SKY_OBJ_SCALE;
      this.posZ[i] = ((fr.cellZ + fr.localZ) - vz) * SKY_OBJ_SCALE;
    }
  }

  /**
   * The texture scroll of every layer that has a velocity, at `cloudUvTime` seconds. With `follow` (the DreamWeave edition) a cloud layer (not weather) with a planar
   * UV fit also takes the parallax that keeps its clouds fixed over the world: offset = wrap(scroll + J * R^T * viewer) (the three code this replaced, skyFollow `applyCloudParallax`, deleted in C4-sk layer 2; its values are the goldens in tests/_harness/skyCloudLayersGolden.ts; R = the pivot
   * rotation, the viewer in `inp[2..4]`, which `place` / the host set), so call it after `update` and with the viewer written.
   */
  scroll(cloudUvTime: number, follow = false): void {
    this.inp[1] = cloudUvTime;
    this.scrollIn(follow);
  }

  /** `scroll` at the cloud time in `inp[1]`. */
  scrollIn(follow: boolean): void {
    const cloudUvTime = this.inp[1];
    const vx = this.inp[2], vz = this.inp[4];
    for (let i = 0; i < this.count; i++) {
      if (this.scrolls[i] === 0) continue;
      const sx = skyCloudScroll(cloudUvTime, this.objects[i].texVelocityX);
      const sy = skyCloudScroll(cloudUvTime, this.objects[i].texVelocityY);
      const fit = follow && (this.properties[i] & 0x4) === 0 ? this.planar[i] : null;
      if (fit) {
        // The viewer in the mesh's own frame: the node chain is pivot (Ry * Rz) then the 1/4 mesh scale, so (viewer * 1/4) through the inverse linear part is R^T * viewer.
        const cy = Math.cos(this.rotY[i]), sy_ = Math.sin(this.rotY[i]), cz = Math.cos(this.rotZ[i]);
        const lx = cy * cz * vx - sy_ * cz * vz;
        const lz = sy_ * vx + cy * vz;
        this.uvX[i] = skyWrapUnit(sx + fit.ux * lx + fit.uz * lz);
        this.uvY[i] = skyWrapUnit(sy + fit.vx * lx + fit.vz * lz);
      } else {
        this.uvX[i] = sx;
        this.uvY[i] = sy;
      }
    }
  }

  /** Emissive for a surface of object i: the last SetLuminosity, else the surface's own (SkyboxRenderer's `state.luminosity ?? surfaceLuminosity`). */
  emissiveOf(i: number, surfaceLuminosity: number): number {
    const l = this.luminosity[i];
    return l >= 0 ? l : surfaceLuminosity;
  }
}
