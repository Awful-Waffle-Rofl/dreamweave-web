/**
 * BUG.hidden-object-lights-leave-pool — an object's Setup lights were
 * children of its mesh root, so hiding the mesh (PhysicsState Hidden /
 * NoDraw, a NoDraw hook, the first-person viewer fade) took them out of
 * three's light list and the DAT light pool.
 *
 * Retail keeps a hidden object's LIGHTOBJs in its cell:
 * CPhysicsObj::set_hidden @ 00514c60 / set_nodraw only flip the state bit
 * and the parts' no-draw (CPartArray::SetNoDrawInternal); the lights go
 * only with CPartArray::DestroyLights (LightingOn off — set_lights
 * @ 0050fcf0) or when the object leaves the world.
 *
 * Ours: with a scene light parent (a pool's sink; the retired DatLightBudget was the only one) the lights hang off an
 * ObjectLightCarrier at the scene root that follows the object's frame and
 * stays lit while the object is merely not drawn (NO_DRAW_KEY); a
 * cell-culled object (not flagged) still loses them.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import {
  initObjectLights, objectLightsOf, objectLightCarrierOf, setObjectLightSink,
  destroyObjectLights,
} from '../packages/renderer/src/effects/ObjectLights.js';
import { setCellLighting } from '../packages/renderer/src/models/RetailLighting.js';
import type { LightInfo } from '../packages/dat-parser/src/file-types/SetupModel.js';

function light(): LightInfo {
  return {
    viewerSpaceLocation: { origin: { x: 0.5, y: 1, z: 2 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
    color: 0xffc89664, intensity: 3, falloff: 8, coneAngle: 0,
  } as LightInfo;
}

function rig() {
  const scene = new THREE.Scene();
  setObjectLightSink({ track: () => undefined, untrack: () => undefined, lightParent: scene });
  const torch = new THREE.Group();
  torch.position.set(4, 1, -2);
  torch.scale.setScalar(2);
  scene.add(torch);
  setCellLighting(torch, true);
  const [pl] = initObjectLights(torch, [light()], false);
  return { scene, torch, pl };
}

afterEach(() => setObjectLightSink(null));

describe('ObjectLightCarrier — lights independent of NoDraw', () => {
  it('the lights hang off a carrier at the scene root that follows the object (unscaled offset)', () => {
    const { scene, torch, pl } = rig();
    const carrier = objectLightCarrierOf(torch)!;
    expect(carrier.parent).toBe(scene);
    expect(pl.parent).toBe(carrier);
    const wp = pl.getWorldPosition(new THREE.Vector3());
    expect([wp.x, wp.y, wp.z].map((v) => +v.toFixed(6))).toEqual([4.5, 3, -1]); // (4,1,-2) + AC (0.5,1,2) → three (0.5,2,1)
    torch.position.set(10, 0, 0);
    expect(pl.getWorldPosition(new THREE.Vector3()).x).toBeCloseTo(10.5, 6);
  });

  it('DestroyLights removes the carrier', () => {
    const { scene, torch } = rig();
    expect(objectLightCarrierOf(torch)).toBeDefined();
    destroyObjectLights(torch);
    expect(objectLightCarrierOf(torch)).toBeUndefined();
    expect(scene.children.some((c) => c.name === 'object-light-carrier')).toBe(false);
    expect(objectLightsOf(torch)).toHaveLength(0);
  });
});
