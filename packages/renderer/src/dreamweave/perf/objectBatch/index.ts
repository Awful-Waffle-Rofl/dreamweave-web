/**
 * Object batch (spike): the switch, the install, and the public surface. Design and mechanism: ObjectBatchRegistry.ts.
 */
import type * as THREE from 'three';
import { pagePerfSwitch } from '../perfSwitch.js';
import { ObjectBatchRegistry, type BatchRoot } from './ObjectBatchRegistry.js';

export { ObjectBatchRegistry, type BatchRoot, type ObjectBatchStats } from './ObjectBatchRegistry.js';
export { OBJECT_BATCH_PROXY_LAYER, enableProxyLayer, restoreProxyLayers, isProxy } from './proxyLayer.js';

/** Default OFF: a spike behind a URL flag until a live A/B decides (docs/perf-lab.md). `?objbatch=1` turns it on where URL overrides are honoured. */
export const OBJECT_BATCH_DREAMWEAVE_DEFAULT = false;
/** `?objbatch=`: draw eligible server-object parts through BatchedMesh batches (default off). */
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
