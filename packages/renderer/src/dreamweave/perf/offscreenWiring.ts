/**
 * DreamWeave perf (perf-lab lead 2): the page wiring of dreamweave/perf/offscreenObjects.ts, kept out of main.ts so it can be
 * tested. It maps the shadow record's near volume (packages/world-geom/src/records/shadow.ts, written by the shadow fit in
 * dreamweave/acgl2/shadowHost.ts) to the volume decide and shadowPass read, sets the "shadow pass expected" input (acgl2 drew its casters
 * last frame: `record.drawn`), and installs the safety net on the record's `onFit` listener. A failure inside the net turns the feature
 * off for the page (`fail` wakes everything) instead of leaving decide relying on a net that is gone; so does the listener being removed
 * or replaced. The record is passed in (this module imports only offscreenObjects.ts, the record's type and three).
 */
import * as THREE from 'three';
import type { ShadowRecord } from '@ac/world-geom/records/shadow.js';
import { OffscreenObjects, type NearCasterVolume, type OffscreenHooks, type OffscreenObjectSource } from './offscreenObjects.js';

/** The near-volume fields of the shadow record (records/shadow.ts). */
export interface NearCasterRecordLike {
  readonly volumeValid: boolean;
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
  /** The shadow record: `drawn` (acgl2 drew its casters in the last frame), the near volume and the fit listener the net is installed on. */
  shadow: Pick<ShadowRecord, 'drawn' | 'onFit'> & NearCasterRecordLike;
}

/** Build the page's OffscreenObjects and install its shadow safety net. */
export function createOffscreenWiring(d: OffscreenWiringDeps): OffscreenObjects {
  const volume: NearCasterVolume = { center: new THREE.Vector3(), sun: new THREE.Vector3(0, 1, 0), radius: 0, pullback: 0, centerDepth: 0 };
  const read = (): NearCasterVolume => readNearCasterVolume(d.shadow, volume);
  const off = new OffscreenObjects({
    scene: d.scene,
    objects: d.objects,
    excluded: d.excluded,
    hooks: d.hooks,
    holdsLight: d.holdsLight,
    floodCells: d.floodCells,
    cellOf: d.cellOf,
    // Expected to draw this frame: acgl2 drew its near-cascade casters in the last frame (night, a sealed interior, the dusk fade and the indoor skip leave `drawn` false). A wrong
    // guess is corrected by the net below before any caster draws.
    sunShadows: () => d.shadow.drawn,
    casterVolume: () => (d.shadow.volumeValid ? read() : null),
    shadowNetLive: () => d.shadow.onFit === net,
  });
  // The net, before any object is posed into acgl2: a suppressed creature inside the near cascade actually fitted is woken, and every
  // suppressed non-creature when decide did not expect the pass this frame. Slack: two texels (the fit snaps to texels).
  const net = (): void => {
    try { off.shadowPass(read(), 2 * d.shadow.texel); } catch (err) { off.fail(err); }
  };
  d.shadow.onFit = net;
  return off;
}
