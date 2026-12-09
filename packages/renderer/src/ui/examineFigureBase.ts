import type * as THREE from 'three';
import type { SetupModelRenderer } from '../models/SetupModelRenderer.js';
import { proxyLayerInUse, restoreProxyLayers } from '../dreamweave/perf/objectBatch/proxyLayer.js';
import { restoreClonedCharacterOrder } from '../dreamweave/perf/objectBatch/ObjectBatchRegistry.js';

/**
 * The examination figure's starting copy of a live world mesh (main.ts examineFigureClone strips, normalizes and poses it).
 * The clone carries no ElidedParts records, but the viewport frames the figure from its bounding box, which retail grows
 * over every part whatever it draws (CPartArray::GetBoundingBox @ 00518ef0), so the never-drawn parts the live mesh holds
 * dormant come back on the copy as the old build had them (SetupModelRenderer.restoreDormantParts).
 */
export function cloneForExamine(mesh: THREE.Object3D, setupModelRenderer: SetupModelRenderer): THREE.Group {
  const copy = mesh.clone(true) as THREE.Group;
  // A part a world batch draws sits on the proxy layer, and clone() copies layers: the viewport's camera renders layer 0 only.
  if (proxyLayerInUse()) restoreProxyLayers(copy);
  // clone() copies renderOrder: a character part the clip batch has moved after the band keeps its normal order on the figure.
  restoreClonedCharacterOrder(copy);
  setupModelRenderer.restoreDormantParts(mesh, copy);
  return copy;
}
