/**
 * DreamWeave perf (anim fast, `?animfast=`, default on in DreamWeave): the per-frame server-object animation update does the same work
 * with less of it. Two changes, one switch, both leaving every drawn value and every matrix bit-identical:
 *
 *  1. `poseNode` (called per part by `applyPartTransforms`) and `ServerObjectManager.syncBodyToMesh` write a node's quaternion
 *     components directly (`_x`.. `_w`) instead of through `Quaternion.set`. `set` ends in the quaternion's onChange callback, which
 *     three's Object3D wires to `rotation.setFromQuaternion`: a makeRotationFromQuaternion plus an Euler extraction per call, about
 *     2,200 per frame for a 98-creature crowd (tools/bench-anim-matrix.ts `variants`: -82 to -87 us of 113-128 us in Node). Nothing
 *     reads or writes the Euler of a server object's part or root node (tests/verify-dreamweave-perf-anim-fast.ts scans for it), and
 *     `updateMatrix` composes from the quaternion alone, so the matrices are unchanged; only the node's stale `.rotation` differs.
 *  2. `ServerObjectManager.updateAnimations` reuses its per-frame scratch (the stepped set, the sequence-motion frame, the step info)
 *     instead of allocating them again for every object every frame. They are consumed inside the same iteration and never kept.
 *
 * A leaf module: the switch, its live override (acDebug.setAnimFast) and the counter the perf-lab `anim.fast.off` row reads.
 */
import * as THREE from 'three';
import { pagePerfSwitch } from './perfSwitch.js';

/** DreamWeave default. `?animfast=0` turns it off on every build. */
export const ANIM_FAST_DREAMWEAVE_DEFAULT = true;
const animFastPage: () => boolean = pagePerfSwitch('animfast', ANIM_FAST_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setAnimFastOverride(on: boolean | null): void { override = on; }
export function animFastOverride(): boolean | null { return override; }
export function animFastOn(): boolean { return override ?? animFastPage(); }

/** Nodes posed through the fast path since the last acDebug report (the perf-lab `anim.fast.off` control reads it per frame). */
export const animFastStats = { posed: 0 };

type RawQuaternion = { _x: number; _y: number; _z: number; _w: number };

/** Set `q` to (x, y, z, w) without running its onChange callback (the Euler sync). The same components `Quaternion.set` stores. */
export function setQuaternionQuiet(q: THREE.Quaternion, x: number, y: number, z: number, w: number): void {
  const r = q as unknown as RawQuaternion;
  r._x = x; r._y = y; r._z = z; r._w = w;
}
