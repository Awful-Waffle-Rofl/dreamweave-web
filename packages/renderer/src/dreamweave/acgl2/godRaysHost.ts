/**
 * The host half of acgl2's god rays (Enhanced effect `godRays`, High; docs/acgl2-dropped-enhanced.md): WHERE the sun is on the screen and HOW MUCH of the effect shows. acgl2 owns the how (the god rays
 * post stage, packages/acgl2/src/post/GodRaysStage.ts: quarter-size mask and radial blur, a full-size composite); this file decides, once per frame before the post chain asks its stages `enabled()`, whether the
 * rays are wanted and writes the answer into the god rays record (packages/world-geom/src/records/godRays.ts), which the acgl2 install hands to the post chain (`PostChain.godRays`).
 *
 * The rays are wanted on a frame when ALL of these hold; otherwise the strength is 0, the stage is off and the chain falls back to the inline grade (nothing of the effect is paid for):
 *   - the `godRays` effect is in force (the High tier);
 *   - the viewer is outdoors: not in a sealed interior and not in an indoor view (a room that sees outside draws its own backdrop pass, and the sun reaches none of it);
 *   - the sun disc is shown (not hidden by the draw state, inside its arc window; the same disc the sun aim reads, `findSkyDisc(env.skyDiscs(), 'sun')`);
 *   - the sun stands in front of the camera and within GODRAYS_GONE_BEYOND screen widths of the view centre (it need not be on the screen: a sun just off the edge still throws shafts across it).
 * The strength eases to 0 as the sun nears each limit (its distance from the centre, its elevation at the horizon, the end of the disc's arc window), so the rays fade instead of popping.
 *
 * The sun position is the disc's own direction as the sky draws it (`skyDiscDirection`, NOT the light's direction, which can stand about 20 degrees higher: gfx/shadows/sunAim.ts), projected through the
 * world camera record's acgl2 view and projection (`cellCamera`, the matrices the world draws with). The tint is the sky lights record's sun colour times its intensity: retail's gamma-space value, the
 * space the scene is in, and it follows the weather (an overcast sun is dim).
 */
import { godRaysRecord, godRaysStrength, projectDirection, sunDistanceWidths, type GodRaysRecord } from '@ac/world-geom/records/godRays.js';
import { findSkyDisc, skyDiscDirection } from '@ac/world-geom/records/skyDisc.js';
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import { sunAimWeightOf } from '../gfx/shadows/sunAim.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface GodRaysHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the acgl2 install reads. */
  record?: GodRaysRecord;
  /** The world camera record (tests inject). Default: the one the gfx env hands the frame (`env.cameraRecord()`); none, no rays. */
  camera?: () => CameraRecord | null;
}

export class GodRaysHost {
  private readonly record: GodRaysRecord;
  private readonly cameraOf: (ctx: Pick<GfxFrameContext, 'env'>) => CameraRecord | null;
  private readonly dir = new Float64Array(3);
  private readonly screen = { x: 0.5, y: 0.5, w: 0 };
  /** Debug switch `godRaysTintOff`: the stage runs (the chain is on, the passes draw) but adds nothing, so the frame is the picture under the rays. The live check's control for "the chain changes nothing but the rays". */
  tintOff = false;
  /** Live tuning values (`gfxDebug.set('godRaysGain' | 'godRaysSkyShare' | 'godRaysReach', n)`); -1 = none, acgl2's shipped value. The stage clamps them. */
  gain = -1;
  skyShare = -1;
  reach = -1;
  /** Frames the rays were wanted (tests, debug), and the last frame's answer (the record itself is zeroed in `endFrame`). */
  framesOn = 0;
  readonly last = { strength: 0, x: 0.5, y: 0.5 };

  constructor(opts: GodRaysHostOptions = {}) {
    this.record = opts.record ?? godRaysRecord;
    const injected = opts.camera;
    this.cameraOf = injected ? () => injected() : (ctx) => ctx.env.cameraRecord?.() ?? null;
  }

  /** The frame hook's `before`: write this frame's strength and sun position (strength 0 whenever any gate is closed). */
  frame(ctx: Pick<GfxFrameContext, 'effects' | 'env'>): void {
    const rec = this.record;
    rec.strength = 0;
    this.last.strength = 0;
    if (ctx.effects.godRays !== true) return;
    const env = ctx.env;
    if (env.sealedInterior() || env.indoorView()) return;
    const disc = findSkyDisc(env.skyDiscs(), 'sun');
    if (disc === null || !disc.shown) return;
    const cam = this.cameraOf(ctx);
    if (cam === null) return;
    if (!skyDiscDirection(disc, this.dir)) return;
    const cc = cam.cellCamera;
    const s = this.screen;
    const inFront = projectDirection(cc.view, cc.proj, this.dir[0], this.dir[1], this.dir[2], s);
    if (!inFront) return;
    const aspect = cam.aspect > 0 ? cam.aspect : 1;
    const strength = godRaysStrength(true, true, true, true, sunDistanceWidths(s.x, s.y, aspect), this.dir[1], sunAimWeightOf(env.timeOfDay(), disc.begin, disc.end));
    if (!(strength > 0)) return;
    const sun = env.sun();
    if (sun === null) return;
    const k = sun.sunIntensity;
    rec.x = s.x; rec.y = s.y; rec.aspect = aspect;
    rec.gain = this.gain; rec.skyShare = this.skyShare; rec.reach = this.reach;
    const t = this.tintOff ? 0 : 1;
    rec.r = t * Math.min(1, Math.max(0, sun.sunColor[0] * k)); rec.g = t * Math.min(1, Math.max(0, sun.sunColor[1] * k)); rec.b = t * Math.min(1, Math.max(0, sun.sunColor[2] * k));
    rec.strength = strength;
    this.last.strength = strength; this.last.x = s.x; this.last.y = s.y;
    this.framesOn++;
  }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.strength = 0; }
}

export const installGodRays: GfxFeatureInstaller = (rt) => {
  const host = new GodRaysHost();
  // Not `rendersWithThree`: the record is data the acgl2 install hands the post chain.
  rt.pipeline.addFrameHook({ id: 'godRays', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugSwitch('godRaysTintOff', (on) => { host.tintOff = on; });
  // The owner's strength knobs (debug pages): `__ac.gfxDebug.set('godRaysGain', 0..3)` (shipped 1.0), `set('godRaysSkyShare', 0..1)` (0.12), `set('godRaysReach', 0.25..3)` (1); a negative number restores the shipped value.
  rt.debugValue?.('godRaysGain', (v) => { host.gain = v; });
  rt.debugValue?.('godRaysSkyShare', (v) => { host.skyShare = v; });
  rt.debugValue?.('godRaysReach', (v) => { host.reach = v; });
  rt.debugInfo('godRays', () => ({ ...host.last, tint: [godRaysRecord.r, godRaysRecord.g, godRaysRecord.b], knobs: [host.gain, host.skyShare, host.reach], framesOn: host.framesOn }));
};
