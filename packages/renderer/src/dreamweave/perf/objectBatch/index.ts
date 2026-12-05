/**
 * Object batch (spike): the switch, the install, and the public surface. Design and mechanism: ObjectBatchRegistry.ts.
 */
import type * as THREE from 'three';
import { pagePerfSwitch } from '../perfSwitch.js';
import { ObjectBatchRegistry, type BatchRoot } from './ObjectBatchRegistry.js';

export { ObjectBatchRegistry, type BatchRoot, type ObjectBatchStats } from './ObjectBatchRegistry.js';
export { OBJECT_BATCH_PROXY_LAYER, enableProxyLayer, restoreProxyLayers, isProxy } from './proxyLayer.js';

/** Default ON in the DreamWeave edition after the live A/B (2026-12-05, RTX 4080 SUPER, 6 sessions per arm): town-40fps -0.70 ms
 *  work per frame (ci95 -1.0..-0.4), town-noon -0.75 ms (ci95 -1.4..-0.35), pixels inside the A/A floor in both.
 *  `?objbatch=0` turns it off on every build. */
export const OBJECT_BATCH_DREAMWEAVE_DEFAULT = true;
/** `?objbatch=`: draw eligible server-object parts through BatchedMesh batches (DreamWeave default on). */
export const objectBatchOn: () => boolean = pagePerfSwitch('objbatch', OBJECT_BATCH_DREAMWEAVE_DEFAULT);

/** The part of SceneManager the install reads and hooks. */
export interface ObjectBatchHost {
  readonly scene: THREE.Scene;
  readonly indoorView: unknown;
  preDrawHook: (() => void) | null;
  /** With both, each new batch's program is compiled (async) when it is created instead of on its first draw. */
  readonly renderer?: Pick<THREE.WebGLRenderer, 'compileAsync'> | null;
  readonly camera?: THREE.Camera;
}

/**
 * Build the registry over the server objects and hook it before the world draw. Active only while the viewer is not in a
 * building cell that sees outside (SceneManager.indoorView null): that view draws the scene several times with top-level
 * children toggled between passes, which a batch cannot follow.
 */
export function installObjectBatch(host: ObjectBatchHost, roots: () => Iterable<BatchRoot>): ObjectBatchRegistry {
  const registry = new ObjectBatchRegistry({ scene: host.scene, roots, isActive: () => host.indoorView === null || host.indoorView === undefined,
    prewarm: (batch) => {
      const r = host.renderer, cam = host.camera;
      if (r?.compileAsync && cam) void r.compileAsync(batch, cam, host.scene).catch(() => {});
    },
  });
  host.preDrawHook = () => registry.beginFrame();
  return registry;
}
