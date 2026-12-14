/**
 * PERF.integrated-gpu-cpu-bound (2026-11-15) - rayMayHit (world/RaycastBroadPhase.ts), the early-out the object pick pre-filter
 * (dreamweave/perf/pickRootPrefilter.ts) runs ahead of Raycaster.intersectObjects. It must be false only where three's own raycast
 * would return before testing triangles, so the pre-filter can never drop a pickable object. Kept from the deleted
 * verify-perf-raycast-broad-phase.ts when the camera boom stopped casting three meshes (acgl2 C8a); the StaticRayGrid cases went with
 * their subject, and the grid over plain parts is pinned in verify-world-geom-collision-parts-record.ts.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { rayMayHit } from '../packages/renderer/src/world/RaycastBroadPhase.js';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000; };
}

interface Town { objects: THREE.Object3D[]; materials: THREE.Material[]; meshCount: number }

function buildTown(r: () => number): Town {
  const materials = [THREE.FrontSide, THREE.BackSide, THREE.FrontSide, THREE.DoubleSide].map((side) => new THREE.MeshLambertMaterial({ side }));
  const geos = [new THREE.BoxGeometry(8, 6, 10), new THREE.BoxGeometry(3, 12, 3), new THREE.CylinderGeometry(2, 3, 5, 8)];
  const objects: THREE.Object3D[] = [];
  let meshCount = 0;
  for (let i = 0; i < 300; i++) {
    const building = new THREE.Group();
    building.position.set(r() * 600, r() * 4, r() * 600);
    building.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), r() * 6.28);
    if (i % 7 === 0) building.scale.setScalar(0.5 + r() * 1.5);
    const parts = 1 + Math.floor(r() * 3);
    for (let p = 0; p < parts; p++) {
      // a multi-material building: the box's six groups over three single-sided materials
      const g = i % 11 === 0 ? geos[0] : geos[Math.floor(r() * geos.length)];
      const mat = i % 11 === 0 ? [0, 1, 2, 0, 1, 2].map((k) => materials[k]) : materials[Math.floor(r() * materials.length)];
      const mesh = new THREE.Mesh(i === 5 ? g.clone() : g, mat as THREE.Material);
      mesh.position.set(r() * 4 - 2, r() * 2, r() * 4 - 2);
      building.add(mesh);
      meshCount++;
    }
    objects.push(building);
  }
  // A pooled building: one InstancedMesh, instances over the whole region.
  const pool = new THREE.InstancedMesh(geos[0], materials[0], 40);
  const m = new THREE.Matrix4();
  for (let i = 0; i < 40; i++) pool.setMatrixAt(i, m.compose(new THREE.Vector3(r() * 600, 0, r() * 600), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), r() * 6), new THREE.Vector3(1, 1, 1)));
  objects.push(pool);
  meshCount++;
  return { objects, materials, meshCount };
}

describe('RaycastBroadPhase - rayMayHit', () => {
  it('rayMayHit is false only where three would return before testing triangles', () => {
    const r = rng(5);
    const town = buildTown(r);
    const all: THREE.Mesh[] = [];
    for (const o of town.objects) { o.updateMatrixWorld(true); o.traverse((c) => { if ((c as THREE.Mesh).isMesh) all.push(c as THREE.Mesh); }); }
    const raycaster = new THREE.Raycaster();
    for (let i = 0; i < 2000; i++) {
      raycaster.set(new THREE.Vector3(r() * 600, r() * 8, r() * 600), new THREE.Vector3(r() - 0.5, r() - 0.5, r() - 0.5).normalize());
      raycaster.far = 2 + r() * 50;
      for (const m of all) {
        if (rayMayHit(m, raycaster)) continue;
        const hits: THREE.Intersection[] = [];
        m.raycast(raycaster, hits);
        expect(hits.length).toBe(0);
      }
    }
  });

  it('keeps objects with any other raycast, and drops a material-less mesh without computing its sphere', () => {
    const raycaster = new THREE.Raycaster(new THREE.Vector3(1e6, 0, 0), new THREE.Vector3(1, 0, 0), 0, 1);
    const points = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3)));
    expect(rayMayHit(points, raycaster)).toBe(true);
    const bare = new THREE.Mesh(new THREE.BoxGeometry());
    (bare as unknown as { material: undefined }).material = undefined;
    expect(rayMayHit(bare, raycaster)).toBe(false);
    expect(bare.geometry.boundingSphere).toBeNull();
  });
});
