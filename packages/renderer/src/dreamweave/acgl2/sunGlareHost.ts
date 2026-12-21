/**
 * The host half of the Enhanced effect `sunGlare` (High tier): a soft additive glare around the visible sun disc, a lens glow rather than a second sun.
 *
 * ONE marker item per frame, written into the marker record (world-geom records/markers.ts; the adopter copies it to acgl2's MarkerPass): a camera-facing sprite quad (MARKER_QUAD, the sprite
 * shade) with a procedural radial glare texture, BLEND_ADDITIVE, flagged `far` so acgl2 draws it at far-plane depth. Markers are depth tested against the scene, so a tree, a wall or a hill in
 * front of the sun clips the glare and the sky (which writes no depth) lets it through. Markers draw after the post chain, so the glare is not graded; that is right for a light source.
 *
 * WHERE: the sky record's sun DISC (`findSkyDisc(rec, 'sun')`, `disc.shown`) in the direction `skyDiscDirection` gives (viewer to disc as the sky draws it), not the lights record's `sunDir`, which is
 * the LIGHT direction and can sit about 20 degrees higher than the disc (gfx/shadows/sunAim.ts). The quad is placed GLARE_DISTANCE_M along that direction from the camera and sized in metres from an
 * ANGULAR diameter, so it covers the same part of the sky at any field of view or window size. A sprite quad anchors at its bottom centre, so the centre goes `size / 2` down the camera's up axis.
 *
 * WHEN: off (no item at all) with the key off, with the disc absent or hidden (night), in a sealed interior, in the indoor view (the player stands in an env cell) and while the indoor view's landscape
 * backdrop does not draw. The strength follows the sun's elevation (smoothstep from the horizon, so it is 0 at and below it) and the tint follows the frame's `sunColor`, a raw GAMMA-space value that is
 * converted to the linear colour markers take, warmed toward orange as the sun gets low.
 *
 * The pure step (`sunGlareStep`) takes plain numbers and writes the item (or nothing); the host reads the env into them once per frame and allocates nothing after warm-up.
 */
import { BLEND_ADDITIVE, CULL_NONE, MARKER_QUAD, SHADE_SPRITE, type MarkerItemRec, type MarkerRecord } from '@ac/world-geom/records/markers.js';
import { findSkyDisc, skyDiscDirection } from '@ac/world-geom/records/skyDisc.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

/** Metres from the camera to the glare quad. The `far` flag moves the quad's depth to the far plane whatever its distance, so the distance only sets the metre size of the quad (any positive distance projects the same angle). */
export const GLARE_DISTANCE_M = 600;
/** The glare's angular diameter in radians at tuning 1 (about 20 degrees: the halo of a lens glow, about a third of the screen height at the default field of view). */
export const GLARE_ANGULAR_DIAMETER = 0.34;
/** The item's alpha at full strength. The texture's own alpha carries the falloff; the additive blend multiplies the two. */
export const GLARE_ALPHA = 0.62;
/** Sun elevation as sin(elevation): the glare is 0 at and below SIN_EL_OFF and full from SIN_EL_FULL (smoothstep between: about 0 to 15 degrees). */
export const SIN_EL_OFF = 0;
export const SIN_EL_FULL = 0.26;
/** The linear tint the glare warms toward as the sun gets low (full warmth at the horizon, none from sin(elevation) 0.5). */
export const WARM_R = 1, WARM_G = 0.62, WARM_B = 0.32;
export const SIN_EL_NO_WARMTH = 0.5;
/** The glare texture's side in texels. */
export const GLARE_TEX_SIZE = 256;

function smoothstep(a: number, b: number, x: number): number {
  if (!(b > a)) return x >= b ? 1 : 0;
  const t = x <= a ? 0 : x >= b ? 1 : (x - a) / (b - a);
  return t * t * (3 - 2 * t);
}

/** The glare's strength 0..1 for a sun at `sinElevation` (the disc direction's y). */
export function glareStrength(sinElevation: number): number {
  return smoothstep(SIN_EL_OFF, SIN_EL_FULL, sinElevation);
}

/** A gamma-space (display) channel as a linear one: the plain 2.2 power the retail colours were authored under. */
export function gammaToLinear(c: number): number {
  return Math.pow(Math.min(1, Math.max(0, c)), 2.2);
}

/** What one frame's decision reads. */
export interface SunGlareInput {
  /** The effect key. */
  on: boolean;
  /** The viewer is in an env cell, or in a frame that draws no outdoor surfaces. */
  indoor: boolean;
  /** The sun disc exists and is drawn this frame. */
  shown: boolean;
  /** Unit direction viewer-to-disc, renderer axes (x east, y up, z north). */
  dirX: number; dirY: number; dirZ: number;
  /** The frame's raw sun colour, gamma space 0..1. */
  sunR: number; sunG: number; sunB: number;
  /** Camera world position (f64) and unit up axis. */
  camX: number; camY: number; camZ: number;
  upX: number; upY: number; upZ: number;
  /** A multiplier on the glare's angular size (the debug tuning; 1 = GLARE_ANGULAR_DIAMETER). */
  size: number;
}

/**
 * The frame's decision: write ONE item into `rec` and return true, or write nothing and return false. `tex` is the glare texture's id in the record.
 */
export function sunGlareStep(rec: Pick<MarkerRecord, 'next'>, tex: number, i: SunGlareInput): boolean {
  if (!i.on || i.indoor || !i.shown) return false;
  const k = glareStrength(i.dirY);
  if (!(k > 0)) return false;
  const warm = 1 - smoothstep(SIN_EL_OFF, SIN_EL_NO_WARMTH, i.dirY);
  const it: MarkerItemRec = rec.next();
  const size = 2 * GLARE_DISTANCE_M * Math.tan(Math.min(3, Math.max(0.01, GLARE_ANGULAR_DIAMETER * i.size)) / 2);
  // The sprite quad hangs up from its position (bottom-centre anchor): put the quad's centre on the ray.
  it.mesh = MARKER_QUAD;
  it.x = i.camX + i.dirX * GLARE_DISTANCE_M - i.upX * size * 0.5;
  it.y = i.camY + i.dirY * GLARE_DISTANCE_M - i.upY * size * 0.5;
  it.z = i.camZ + i.dirZ * GLARE_DISTANCE_M - i.upZ * size * 0.5;
  it.sx = size; it.sy = size; it.sz = 1;
  it.r = gammaToLinear(i.sunR) * (1 + (WARM_R - 1) * warm);
  it.g = gammaToLinear(i.sunG) * (1 + (WARM_G - 1) * warm);
  it.b = gammaToLinear(i.sunB) * (1 + (WARM_B - 1) * warm);
  it.a = GLARE_ALPHA * k;
  it.blend = BLEND_ADDITIVE; it.shade = SHADE_SPRITE; it.tex = tex; it.cull = CULL_NONE;
  it.far = true;
  return true;
}

/**
 * The glare texture: RGBA8, straight alpha, white colour with the falloff in alpha (the sprite shade multiplies the item's linear tint by the colour and its alpha by the texture's). A bright core,
 * a soft halo that falls to exactly 0 at the quad's edge, and a faint six-point streak in the halo. Generated in code: our own asset, nothing from the client's files.
 */
export function makeGlareTexture(size = GLARE_TEX_SIZE): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = ((x + 0.5) / size) * 2 - 1, dy = ((y + 0.5) / size) * 2 - 1;
      const r = Math.sqrt(dx * dx + dy * dy);
      let a = 0;
      if (r < 1) {
        const th = Math.atan2(dy, dx);
        const streak = 1 + 0.35 * Math.pow(Math.abs(Math.cos(3 * th)), 8); // six faint spokes
        const core = Math.exp(-Math.pow(r / 0.07, 2));
        const glow = 0.55 * Math.exp(-r * 6.5);
        const halo = 0.22 * Math.exp(-r * 2.6) * streak;
        const edge = 1 - smoothstep(0.45, 1, r); // zero at the rim
        a = Math.min(1, core + (glow + halo) * edge);
      }
      const o = (y * size + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = 255;
      data[o + 3] = Math.round(a * 255);
    }
  }
  return { width: size, height: size, data };
}

/** The slice of the world env the host reads (tests pass a plain object). */
export interface SunGlareEnv {
  skyDiscs: GfxFrameContext['env']['skyDiscs'];
  sun: GfxFrameContext['env']['sun'];
  sealedInterior(): boolean;
  indoorView(): boolean;
  outdoorSurfacesInView(): boolean;
  cameraRecord?: GfxFrameContext['env']['cameraRecord'];
  markerRecord?: GfxFrameContext['env']['markerRecord'];
}

const _dir = new Float64Array(3);

export class SunGlareHost {
  /** The input of the last frame (debug and tests). */
  readonly last: SunGlareInput = {
    on: false, indoor: false, shown: false, dirX: 0, dirY: 0, dirZ: 0, sunR: 1, sunG: 1, sunB: 1, camX: 0, camY: 0, camZ: 0, upX: 0, upY: 1, upZ: 0, size: 1,
  };
  /** Whether the last frame wrote an item. */
  drawn = false;
  /** The angular size multiplier (the debug tuning). */
  size = 1;
  private tex = -1;
  private texRecord: MarkerRecord | null = null;

  /** The frame hook's `before`: decide and write this frame's item. */
  frame(ctx: Pick<GfxFrameContext, 'effects'> & { env: SunGlareEnv }): void {
    this.drawn = false;
    const on = ctx.effects.sunGlare === true;
    this.last.on = on;
    if (!on) return; // key off: no item, nothing else touched
    const env = ctx.env;
    const rec = env.markerRecord?.() ?? null;
    const cam = env.cameraRecord?.() ?? null;
    if (!rec || !cam) return;
    const i = this.last;
    i.indoor = env.sealedInterior() || env.indoorView() || !env.outdoorSurfacesInView();
    const disc = findSkyDisc(env.skyDiscs(), 'sun');
    i.shown = disc !== null && disc.shown && skyDiscDirection(disc, _dir);
    if (!i.shown || i.indoor) return; // `shown` is the disc's own state, `indoor` the viewer's: the debug record keeps them apart
    i.dirX = _dir[0]; i.dirY = _dir[1]; i.dirZ = _dir[2];
    const sun = env.sun();
    if (sun) { i.sunR = sun.sunColor[0]; i.sunG = sun.sunColor[1]; i.sunB = sun.sunColor[2]; } else { i.sunR = i.sunG = i.sunB = 1; }
    i.camX = cam.pos[0]; i.camY = cam.pos[1]; i.camZ = cam.pos[2];
    // up = q * (0, 1, 0)
    const qx = cam.quat[0], qy = cam.quat[1], qz = cam.quat[2], qw = cam.quat[3];
    i.upX = 2 * (qx * qy - qw * qz); i.upY = 1 - 2 * (qx * qx + qz * qz); i.upZ = 2 * (qy * qz + qw * qx);
    i.size = this.size;
    if (this.texRecord !== rec || !rec.hasTexture(this.tex)) {
      this.tex = rec.allocTextureId();
      this.texRecord = rec;
      rec.defineTexture(this.tex, makeGlareTexture());
    }
    this.drawn = sunGlareStep(rec, this.tex, i);
  }

  /** The key went off: free the texture. */
  release(): void {
    if (this.texRecord && this.tex >= 0) this.texRecord.removeTexture(this.tex);
    this.texRecord = null; this.tex = -1; this.drawn = false;
  }
}

export const installSunGlare: GfxFeatureInstaller = (rt) => {
  const host = new SunGlareHost();
  rt.pipeline.addFrameHook({ id: 'sunGlare', before: (ctx) => host.frame(ctx) });
  rt.onEffects((e) => { if (e.sunGlare !== true) host.release(); });
  rt.debugValue?.('sunGlareSize', (v) => { host.size = v; });
  rt.debugInfo('sunGlare', () => ({ drawn: host.drawn, size: host.size, input: { ...host.last } }));
};
