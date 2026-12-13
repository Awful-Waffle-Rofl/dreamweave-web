/**
 * Object batch (spike): the switch, the install, and the public surface. Design and mechanism: ObjectBatchRegistry.ts.
 */
import type * as THREE from 'three';
import { pagePerfSwitch } from '../perfSwitch.js';
import { ObjectBatchRegistry, type BatchRoot, type CharacterRule, type MaterialBatchGate } from './ObjectBatchRegistry.js';
import { cutoutBatchExact, cutoutBatchOn } from '../cutoutBatch.js';
import { ClipOrderGuard, installClipOrderGuard } from './clipOrderGuard.js';
import { threeOffOn } from '../../gfx/shadows/live.js';

export { ObjectBatchRegistry, CLIP_AFTER_BATCH_RENDER_ORDER, restoreClonedCharacterOrder, type BatchRoot, type CharacterRule, type ObjectBatchStats, type MaterialBatchGate } from './ObjectBatchRegistry.js';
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
export function installObjectBatch(host: ObjectBatchHost, roots: () => Iterable<BatchRoot>, characters?: CharacterRule, skipRoot?: (root: THREE.Object3D) => boolean, skipOpen?: () => boolean, hideEmpty?: () => boolean): ObjectBatchRegistry {
  // The cut-out batch (perf/cutoutBatch.ts) is wired only when its switch is on at install: `?cutoutbatch=0` constructs nothing (no gate,
  // no guard, no class), and the live override then cannot turn it on (acDebug.setCutoutBatch reports `wired`).
  let materialBatch: MaterialBatchGate | undefined;
  let uninstallGuard: (() => void) | null = null;
  if (cutoutBatchOn()) {
    const guard = new ClipOrderGuard();
    uninstallGuard = installClipOrderGuard(guard);
    // The pools and landblocks built before this install never passed the hook: take in what the world scene already holds.
    guard.backfill(host.scene);
    materialBatch = {
      switchOn: cutoutBatchOn, clipExact: () => cutoutBatchExact(undefined, host.renderer), foreignClipConflict: (members, exclude) => guard.conflict(host.scene, host.camera, members, exclude),
      foreignTracked: () => guard.tracked, foreignDiagnostics: () => guard.diagnostics(),
    };
  }
  const registry = new ObjectBatchRegistry({ scene: host.scene, roots, isActive: () => host.indoorView === null || host.indoorView === undefined,
    prewarm: (batch) => {
      const r = host.renderer, cam = host.camera;
      if (r?.compileAsync && cam) void r.compileAsync(batch, cam, host.scene).catch(() => {});
    },
    materialBatch, characters, skipRoot, skipOpen, hideEmpty,
  });
  if (uninstallGuard) registry.onDispose(uninstallGuard);
  // Under acgl2 threeOff three draws nothing, so the batch has no job: the walk and sweep stop, and the first such frame hands every registered part back (releaseAll) so
  // nothing stays registered for objects that go away while the knob is on; the first frame after the knob goes off walks and registers from scratch.
  let releasedForThreeOff = false;
  host.preDrawHook = () => {
    if (threeOffOn()) {
      if (!releasedForThreeOff) { releasedForThreeOff = true; registry.releaseAll(); }
      return;
    }
    releasedForThreeOff = false;
    registry.beginFrame();
  };
  return registry;
}
