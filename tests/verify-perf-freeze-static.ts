/**
 * PERF (2026-09-30) — static meshes (terrain blocks, merged overlays) skip the per-frame matrix walk (~4% of the main thread).
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { freezeStaticTransform, refreeze } from '../packages/renderer/src/utils/freezeStatic.js';

describe('freezeStaticTransform', () => {
  it('bakes the current world matrix and the per-frame scene walk then leaves it alone', () => {
    const scene = new THREE.Scene();
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    mesh.position.set(192, 0, 384);
    scene.add(mesh);
    freezeStaticTransform(mesh);
    expect(mesh.matrixWorld.elements[12]).toBe(192);
    expect(mesh.matrixWorld.elements[14]).toBe(384);
    mesh.position.set(1, 2, 3); // a stray write is NOT picked up by the frame walk
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.elements[12]).toBe(192);
    refreeze(mesh); // a deliberate move re-bakes
    expect(mesh.matrixWorld.elements[12]).toBe(1);
  });
});
