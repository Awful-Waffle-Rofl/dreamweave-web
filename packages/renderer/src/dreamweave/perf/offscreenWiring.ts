/**
 * DreamWeave perf (perf-lab lead 2): the page wiring of dreamweave/perf/offscreenObjects.ts, kept out of main.ts so it can be
 * tested. It maps the shadow pass's published near cascade (gfx/shadows/live.ts nearCasterRecord, written by pass.ts
 * recordNear through publishNearCaster) to the volume decide and shadowPass read, sets the "shadow pass expected" input, and
 * installs the safety net on nearCasterHook. A failure inside the net turns the feature off for the page (`fail` wakes
 * everything) instead of leaving decide relying on a net that is gone; so does the hook being removed or replaced.
 * The live.ts objects are passed in (this module imports only offscreenObjects.ts and three).
 */
import * as THREE from 'three';
import { OffscreenObjects, type NearCasterVolume, type OffscreenHooks, type OffscreenObjectSource } from './offscreenObjects.js';

/** The fields of live.ts nearCasterRecord. */
export interface NearCasterRecordLike {
  readonly valid: boolean;
  readonly cx: number; readonly cy: number; readonly cz: number;
  readonly sx: number; readonly sy: number; readonly sz: number;
  readonly radius: number;
  readonly centerDepth: number;
  readonly pullback: number;
  readonly texel: number;
}

/** The record as a NearCasterVolume, written into `out` (no allocation). */
export function readNearCasterVolume(r: NearCasterRecordLike, out: NearCasterVolume): NearCasterVolume {
  out.center.set(r.cx, r.cy, r.cz);
  out.sun.set(r.sx, r.sy, r.sz);
  out.radius = r.radius;
  out.pullback = r.pullback;
  out.centerDepth = r.centerDepth;
  return out;
}

export interface OffscreenWiringDeps {
  scene: THREE.Scene;
  objects: () => OffscreenObjectSource | null | undefined;
  excluded?: (root: THREE.Object3D) => boolean;
  hooks?: OffscreenHooks;
  holdsLight?: (root: THREE.Object3D) => boolean;
  /** Dungeon flood (unreachedCells.ts): the env cells the camera's flood reaches, and the cell a root stands in. Both or neither. */
  floodCells?: (camera: THREE.Camera) => ReadonlySet<number> | null;
  cellOf?: (root: THREE.Object3D) => number;
  /** live.ts sunShadowsLive: the effects in force carry shadows. */
  sunShadowsLive: { readonly on: boolean };
  /** live.ts shadowPassGate: the pass's gate as it last decided. */
  shadowPassGate: { readonly on: boolean };
  /** live.ts threeOffOn: acgl2 draws the frame alone, so three's two gates above say nothing about whether a caster is drawn (absent: three draws, as ever). */
  threeOff?: () => boolean;
  /** live.ts acgl2ShadowRecord: `drawn` is whether acgl2 drew its casters in the last frame (read only while `threeOff` answers true). */
  acgl2Shadow?: { readonly drawn: boolean };
  /** live.ts nearCasterRecord. */
  nearCasterRecord: NearCasterRecordLike;
  /** live.ts nearCasterHook: the net is installed here. */
  nearCasterHook: { fn: (() => void) | null };
}

/** Build the page's OffscreenObjects and install its shadow safety net. */
export function createOffscreenWiring(d: OffscreenWiringDeps): OffscreenObjects {
  const volume: NearCasterVolume = { center: new THREE.Vector3(), sun: new THREE.Vector3(0, 1, 0), radius: 0, pullback: 0, centerDepth: 0 };
  const read = (): NearCasterVolume => readNearCasterVolume(d.nearCasterRecord, volume);
  const off = new OffscreenObjects({
    scene: d.scene,
    objects: d.objects,
    excluded: d.excluded,
    hooks: d.hooks,
    holdsLight: d.holdsLight,
    floodCells: d.floodCells,
    cellOf: d.cellOf,
    // Expected to draw this frame: the effect is on and the pass's gate was open last frame (night, a sealed interior or the
    // dusk fade close it). A wrong guess is corrected by the net below before any caster draws.
    // Under threeOff three's pass does not run, so what decides is acgl2's own caster draw of the last frame.
    sunShadows: () => (d.threeOff?.() === true && d.acgl2Shadow ? d.acgl2Shadow.drawn : d.sunShadowsLive.on && d.shadowPassGate.on),
    casterVolume: () => (d.nearCasterRecord.valid ? read() : null),
    shadowNetLive: () => d.nearCasterHook.fn === net,
  });
  // The net, before any caster draws: a suppressed creature inside the near cascade actually fitted is woken, and every
  // suppressed non-creature when decide did not expect the pass this frame. Slack: two texels (the fit snaps to texels).
  const net = (): void => {
    try { off.shadowPass(read(), 2 * d.nearCasterRecord.texel); } catch (err) { off.fail(err); }
  };
  d.nearCasterHook.fn = net;
  return off;
}
