import type * as THREE from 'three';

/**
 * The `acNoDraw` userData flag on an object root: "invisible because NOT DRAWN, still in the world".
 *
 * Its reader, the three light carrier that kept a NoDraw object's Setup lights lit (BUG.hidden-object-lights-leave-pool), is gone: an object's Setup lights are acgl2's
 * (`ServerObjects.collectLights`), and retail's keep-on-hide rule lives in `ServerObjects.hide` (C1b-3f-4; `set_hidden @ 00514c60`, `set_nodraw @ 0050fca0`).
 * Only the write below is left, called from PhysicsScriptPlayer's NoDraw hook. Delete it, and that call, with the unit that next owns PhysicsScriptPlayer.
 */
export const NO_DRAW_KEY = 'acNoDraw';

/** Mark (or clear) `root` as not drawn but still in the world. Nothing reads the flag. */
export function setObjectNoDraw(root: THREE.Object3D, noDraw: boolean): void {
  const ud = root.userData as Record<string, unknown> | undefined;
  if (noDraw) {
    if (ud) ud[NO_DRAW_KEY] = true;
    else root.userData = { [NO_DRAW_KEY]: true };
  } else if (ud) {
    delete ud[NO_DRAW_KEY];
  }
}
