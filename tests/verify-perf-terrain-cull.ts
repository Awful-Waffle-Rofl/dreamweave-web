/**
 * Visibility sweep Round 1 item A - frustum culling for the pooled terrain meshes, behind a flag, ON by default in the DreamWeave edition.
 *
 * What is pinned here:
 *  - every write path of a pool mesh's geometry (create, swap after an add, swap after a remove, the base pool's origin move) leaves
 *    bounds on the geometry that cover every vertex, READ OFF THE GEOMETRY without asking three to compute them lazily (three would
 *    hide a missing refresh, so a frustum test alone cannot prove it);
 *  - with culling on, the frustum test three runs keeps a mesh whose view only just came into range through a swap, and drops one that is out;
 *  - the flag: default ON in the DreamWeave edition (off upstream), config.json `"terrainCull": false` and `?terraincull=0` turn it off, `?terraincull=1` only where URL overrides are honoured.
 */
import { execFileSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { buildConfig } from '../tools/lib/web-release.mjs';
import { OverlayMergePool, type PooledOverlayBucket } from '../packages/renderer/src/terrain/OverlayMergePool.js';
import { BaseTerrainPool } from '../packages/renderer/src/terrain/BaseTerrainPool.js';
import { TerrainRenderer } from '../packages/renderer/src/terrain/TerrainRenderer.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { resetEdition, setEdition, terrainCullConfigOff } from '../packages/renderer/src/dreamweave/edition.js';
import { UPLOAD_HALF_EXTENT } from '../packages/renderer/src/scene/RendererWarmup.js';
import { ablationByName } from '../tools/lib/ablations.js';
import { shotTask } from '../tools/probe-terrain-cull-shots.js';
import { TERRAIN_CULL_DREAMWEAVE_DEFAULT, applyTerrainCull, terrainCullOn } from '../packages/renderer/src/dreamweave/perf/terrainCull.js';

const ROOT = resolve(__dirname, '..');
const readJson = (rel: string) => JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8'));

// ------------------------------------------------------------------------------------------------ geometry helpers

/** One flat overlay quad of `size` metres at world (x, y, z), the layout appendOverlayQuad produces (SW, SE, NW, NE). */
function quadBucket(x: number, z: number, size = 24, y = 3, material: THREE.Material = new THREE.MeshBasicMaterial()): PooledOverlayBucket {
  return {
    verts: [x, y, z + size, x + size, y, z + size, x, y + 1, z, x + size, y + 1, z],
    uvs: [0, 1, 1, 1, 0, 0, 1, 0],
    indices: [0, 1, 2, 1, 3, 2],
    quadCount: 1, material, layer: 0, rank: 0, name: 'blendmerge',
  };
}

/** The vertices of `mesh`, in world space, from its position attribute and its world matrix as drawn. */
function worldVerts(mesh: THREE.Mesh): THREE.Vector3[] {
  const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < pos.count; i++) out.push(new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld));
  return out;
}

/** What the geometry holds as bounds right now: no lazy compute (that is the point). The box is only computed with culling on. */
function heldBounds(g: THREE.BufferGeometry, expectBox = true): { box: THREE.Box3; sphere: THREE.Sphere } {
  if (expectBox) expect(g.boundingBox, 'geometry bounding box was never set').not.toBeNull();
  expect(g.boundingSphere, 'geometry bounding sphere was never set').not.toBeNull();
  return { box: g.boundingBox!, sphere: g.boundingSphere! };
}

/** The held bounds cover every vertex AND are the ones a fresh compute gives (neither stale nor loose). */
function expectBoundsMatchGeometry(mesh: THREE.Mesh): void {
  // the box is only computed with culling on (nothing at runtime reads it); the sphere always is
  const withBox = mesh.frustumCulled;
  const { box, sphere } = heldBounds(mesh.geometry, withBox);
  if (!withBox) expect(mesh.geometry.boundingBox, 'box computed with culling off').toBeNull();
  const fresh = mesh.geometry.clone();
  fresh.computeBoundingBox();
  fresh.computeBoundingSphere();
  if (withBox) {
    expect(box.min.toArray()).toEqual(fresh.boundingBox!.min.toArray());
    expect(box.max.toArray()).toEqual(fresh.boundingBox!.max.toArray());
  }
  expect(sphere.center.toArray()).toEqual(fresh.boundingSphere!.center.toArray());
  expect(sphere.radius).toBe(fresh.boundingSphere!.radius);
  // local-frame bounds, so check coverage through the world matrix the way three's frustum test applies it
  const world = sphere.clone().applyMatrix4(mesh.matrixWorld);
  for (const v of worldVerts(mesh)) expect(world.distanceToPoint(v)).toBeLessThanOrEqual(1e-3);
  fresh.dispose();
}

/** A camera at (cx, 60, cz) looking straight down; its frustum reaches about `reach` metres around that point at the ground. */
function downCamera(cx: number, cz: number, reach = 30): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(90, 1, 1, 90);
  cam.position.set(cx, 3 + reach, cz);
  cam.lookAt(cx, 3, cz);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}
function sees(cam: THREE.Camera, mesh: THREE.Mesh): boolean {
  const f = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
  return f.intersectsObject(mesh);
}

// ------------------------------------------------------------------------------------------------ overlay pool

describe('OverlayMergePool bounds and culling', () => {
  it('default: pool meshes are created with frustum culling OFF (the behaviour before the flag)', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.addBlock(1, new Map([['k', quadBucket(0, 0)]])); pool.flush();
    expect(pool.meshes[0].frustumCulled).toBe(false);
  });

  it('setFrustumCull(true) turns culling on for existing meshes and for meshes made later; false turns it back off', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.addBlock(1, new Map([['k', quadBucket(0, 0)]])); pool.flush();
    pool.setFrustumCull(true);
    pool.addBlock(2, new Map([['k2', quadBucket(500, 0)]])); pool.flush();
    expect(pool.meshes.map(m => m.frustumCulled)).toEqual([true, true]);
    pool.setFrustumCull(false);
    expect(pool.meshes.map(m => m.frustumCulled)).toEqual([false, false]);
  });

  it('a new mesh carries bounds that cover its quads: sphere only with culling off, sphere and box with it on', () => {
    const off = new OverlayMergePool(new THREE.Scene());
    off.addBlock(1, new Map([['k', quadBucket(100, 200)]])); off.flush();
    expectBoundsMatchGeometry(off.meshes[0]);
    const on = new OverlayMergePool(new THREE.Scene());
    on.setFrustumCull(true);
    on.addBlock(1, new Map([['k', quadBucket(100, 200)]])); on.flush();
    expectBoundsMatchGeometry(on.meshes[0]);
  });

  it('after a geometry SWAP (a block added, then one removed) the new geometry holds bounds that match it, not the old ones', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setFrustumCull(true);
    pool.addBlock(1, new Map([['k', quadBucket(0, 0)]])); pool.flush();
    const mesh = pool.meshes[0];
    const g1 = mesh.geometry;
    const r1 = heldBounds(g1).sphere.radius;

    pool.addBlock(2, new Map([['k', quadBucket(2000, 1500)]])); pool.flush();
    expect(pool.meshes[0]).toBe(mesh);
    expect(mesh.geometry).not.toBe(g1); // really a swap
    expectBoundsMatchGeometry(mesh);
    expect(heldBounds(mesh.geometry).sphere.radius).toBeGreaterThan(r1 * 10);

    pool.removeBlock(1); pool.flush();
    expect(mesh.geometry).not.toBe(g1);
    expectBoundsMatchGeometry(mesh);
    // only the far block is left: the sphere has moved there and shrunk back
    const { sphere } = heldBounds(mesh.geometry);
    expect(sphere.center.distanceTo(new THREE.Vector3(2012, 3.5, 1512))).toBeLessThan(20);
    expect(sphere.radius).toBeLessThan(40);
  });

  it('with culling on, a camera over only the block that just arrived by a swap still draws the mesh; one over empty ground does not', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setFrustumCull(true);
    pool.addBlock(1, new Map([['k', quadBucket(0, 0)]])); pool.flush();
    const mesh = pool.meshes[0];
    const farCam = downCamera(2012, 1512);
    expect(sees(farCam, mesh)).toBe(false); // nothing there yet
    pool.addBlock(2, new Map([['k', quadBucket(2000, 1500)]])); pool.flush();
    expect(sees(farCam, mesh)).toBe(true);
    expect(sees(downCamera(-3000, -3000), mesh)).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ base pool

function blockMesh(bx: number, bz: number, mat: THREE.Material, rise = 0): THREE.Mesh {
  const geom = new THREE.BufferGeometry();
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [];
  for (let x = 0; x <= 2; x++) for (let z = 0; z <= 2; z++) {
    positions.push(x * 96, (x * 7 + z * 3) % 11 + rise, z * 96); normals.push(0, 1, 0); uvs.push(x / 2, z / 2);
  }
  const at = (x: number, z: number) => x * 3 + z;
  const index: number[] = [];
  for (let x = 0; x < 2; x++) for (let z = 0; z < 2; z++) index.push(at(x, z), at(x + 1, z), at(x, z + 1), at(x + 1, z), at(x + 1, z + 1), at(x, z + 1));
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(index);
  const mesh = new THREE.Mesh(geom, mat);
  mesh.position.set(bx * 192, 0, bz * 192);
  return mesh;
}

describe('BaseTerrainPool bounds and culling', () => {
  const grass = new THREE.MeshLambertMaterial();

  it('default: the pool mesh is created with frustum culling OFF; setFrustumCull flips existing and later meshes', () => {
    const pool = new BaseTerrainPool(new THREE.Scene());
    pool.addBlock(1, blockMesh(10, 10, grass)); pool.flush();
    expect(pool.meshes[0].frustumCulled).toBe(false);
    pool.setFrustumCull(true);
    expect(pool.meshes[0].frustumCulled).toBe(true);
    const other = new THREE.MeshLambertMaterial();
    pool.addBlock(2, blockMesh(11, 10, other)); pool.flush();
    expect(pool.meshes.map(m => m.frustumCulled)).toEqual([true, true]);
  });

  it('bounds match the geometry through every swap, including the ones that move the mesh origin', () => {
    const pool = new BaseTerrainPool(new THREE.Scene());
    pool.setFrustumCull(true);
    pool.addBlock(1, blockMesh(160, 180, grass)); pool.flush();
    const mesh = pool.meshes[0];
    expectBoundsMatchGeometry(mesh);
    const origin1 = mesh.position.clone();
    const g1 = mesh.geometry;

    pool.addBlock(2, blockMesh(170, 195, grass, 40)); pool.flush();
    expect(mesh.geometry).not.toBe(g1);
    expectBoundsMatchGeometry(mesh);

    pool.removeBlock(1); pool.flush();
    expect(mesh.position.equals(origin1)).toBe(false); // the origin followed the block set
    expectBoundsMatchGeometry(mesh);
    // the world-space sphere (bounds through the world matrix as drawn) covers the surviving block's whole footprint
    const world = heldBounds(mesh.geometry).sphere.clone().applyMatrix4(mesh.matrixWorld);
    for (const [x, z] of [[170 * 192, 195 * 192], [170 * 192 + 192, 195 * 192 + 192]]) expect(world.distanceToPoint(new THREE.Vector3(x, 40, z))).toBeLessThanOrEqual(1e-3);
  });

  it('with culling on, a camera over the surviving block sees the mesh after the origin moved; a camera over the removed block does not', () => {
    const pool = new BaseTerrainPool(new THREE.Scene());
    pool.setFrustumCull(true);
    pool.addBlock(1, blockMesh(10, 10, grass));
    pool.addBlock(2, blockMesh(40, 40, grass)); pool.flush();
    const mesh = pool.meshes[0];
    const overOne = downCamera(10 * 192 + 96, 10 * 192 + 96, 120);
    const overTwo = downCamera(40 * 192 + 96, 40 * 192 + 96, 120);
    expect([sees(overOne, mesh), sees(overTwo, mesh)]).toEqual([true, true]);
    pool.removeBlock(1); pool.flush();
    expect(sees(overTwo, mesh)).toBe(true);
    // the sphere spans the whole surviving block, so a camera on its far corner still sees it
    expect(sees(downCamera(40 * 192 + 190, 40 * 192 + 190, 60), mesh)).toBe(true);
    expect(sees(overOne, mesh)).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ the renderer's seam

describe('TerrainRenderer.setTerrainFrustumCull', () => {
  it('reaches both pools: meshes of each get frustumCulled on, and a default renderer leaves both off', () => {
    const tr = new TerrainRenderer(new THREE.Scene(), new TerrainManager({ loadRadius: 1, landHeightTable: new Float32Array(256) }));
    tr.baseTerrainPool.addBlock(1, blockMesh(5, 5, new THREE.MeshLambertMaterial())); tr.baseTerrainPool.flush();
    tr.overlayMergePool.addBlock(1, new Map([['k', quadBucket(0, 0)]])); tr.overlayMergePool.flush();
    expect(tr.poolMeshes().map(m => m.frustumCulled)).toEqual([false, false]);
    tr.setTerrainFrustumCull(true);
    expect(tr.poolMeshes().map(m => m.frustumCulled)).toEqual([true, true]);
    tr.setTerrainFrustumCull(false);
    expect(tr.poolMeshes().map(m => m.frustumCulled)).toEqual([false, false]);
  });
});

// ------------------------------------------------------------------------------------------------ warm-up upload of rebuilt meshes

describe('rebuilt pool meshes reach the renderer warm-up while culling is on', () => {
  const rec = () => { const seen: THREE.Object3D[] = []; return { seen, noteAdded: (o: THREE.Object3D) => { seen.push(o); } }; };

  it('overlay pool: the hook gets the mesh on creation and on every swap, only while culling is on', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    const r = rec();
    pool.setFrustumCull(true, (m) => r.noteAdded(m));
    pool.addBlock(1, new Map([['k', quadBucket(0, 0)]])); pool.flush();
    const mesh = pool.meshes[0];
    expect(r.seen).toEqual([mesh]);
    pool.addBlock(2, new Map([['k', quadBucket(500, 0)]])); pool.flush();
    pool.removeBlock(1); pool.flush();
    expect(r.seen).toEqual([mesh, mesh, mesh]);
    pool.flush(); // nothing dirty
    expect(r.seen).toHaveLength(3);
    pool.setFrustumCull(false, (m) => r.noteAdded(m)); // off: the hook is not called
    pool.addBlock(3, new Map([['k', quadBucket(900, 0)]])); pool.flush();
    expect(r.seen).toHaveLength(3);
  });

  it('base pool: the hook gets the mesh on creation and on every swap (origin move included), only while culling is on', () => {
    const pool = new BaseTerrainPool(new THREE.Scene());
    const grass = new THREE.MeshLambertMaterial();
    const r = rec();
    pool.setFrustumCull(true, (m) => r.noteAdded(m));
    pool.addBlock(1, blockMesh(160, 180, grass)); pool.flush();
    const mesh = pool.meshes[0];
    pool.addBlock(2, blockMesh(170, 195, grass)); pool.flush();
    pool.removeBlock(1); pool.flush();
    expect(r.seen).toEqual([mesh, mesh, mesh]);
    pool.setFrustumCull(false);
    pool.addBlock(3, blockMesh(180, 195, grass)); pool.flush();
    expect(r.seen).toHaveLength(3);
  });

  it('each pool keeps its hook across flag-only toggles (undefined keeps it, null removes it, off suppresses it)', () => {
    const grass = new THREE.MeshLambertMaterial();
    const cases: Array<[string, { setFrustumCull(on: boolean, h?: ((m: THREE.Mesh) => void) | null): void }, (n: number) => void]> = [];
    const o = new OverlayMergePool(new THREE.Scene());
    cases.push(['overlay', o, (n) => { o.addBlock(n, new Map([['k', quadBucket(n * 100, 0)]])); o.flush(); }]);
    const b = new BaseTerrainPool(new THREE.Scene());
    cases.push(['base', b, (n) => { b.addBlock(n, blockMesh(n, 5, grass)); b.flush(); }]);
    for (const [name, pool, rebuild] of cases) {
      const r = rec();
      pool.setFrustumCull(true, (m) => r.noteAdded(m));
      rebuild(1);
      expect(r.seen.length, name).toBe(1);
      pool.setFrustumCull(false); rebuild(2);
      expect(r.seen.length, `${name}: off`).toBe(1);
      pool.setFrustumCull(true); rebuild(3);
      expect(r.seen.length, `${name}: on again without a hook`).toBe(2);
      pool.setFrustumCull(true, null); rebuild(4);
      expect(r.seen.length, `${name}: null removes it`).toBe(2);
    }
  });

  it('the upload pass can still see a culled-out mesh: RendererWarmup\'s upload camera is a +-UPLOAD_HALF_EXTENT box around the player', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.setFrustumCull(true);
    // a bucket 1.5 km behind the player: outside the player's own view frustum, inside the ring the warm covers
    pool.addBlock(1, new Map([['k', quadBucket(0, 1500)]])); pool.flush();
    const mesh = pool.meshes[0];
    const player = new THREE.PerspectiveCamera(60, 1.6, 0.1, 400);
    player.position.set(0, 20, 0); player.lookAt(0, 20, -100); player.updateMatrixWorld(true);
    expect(sees(player, mesh)).toBe(false);
    const upload = new THREE.OrthographicCamera(-UPLOAD_HALF_EXTENT, UPLOAD_HALF_EXTENT, UPLOAD_HALF_EXTENT, -UPLOAD_HALF_EXTENT, -UPLOAD_HALF_EXTENT, UPLOAD_HALF_EXTENT);
    upload.position.copy(player.position); upload.updateMatrixWorld(true); upload.updateProjectionMatrix();
    expect(sees(upload, mesh)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------ applyTerrainCull (main.ts's step)

describe('applyTerrainCull', () => {
  const DW = { edition: 'dreamweave' as const, features: { automation: false } };
  afterEach(() => resetEdition());
  const renderer = () => {
    const tr = new TerrainRenderer(new THREE.Scene(), new TerrainManager({ loadRadius: 1, landHeightTable: new Float32Array(256) }));
    tr.baseTerrainPool.addBlock(1, blockMesh(5, 5, new THREE.MeshLambertMaterial())); tr.baseTerrainPool.flush();
    tr.overlayMergePool.addBlock(1, new Map([['k', quadBucket(0, 0)]])); tr.overlayMergePool.flush();
    return tr;
  };

  it('default (DreamWeave, no URL, no config): culling goes on for both pools and rebuilt meshes reach the warm-up, read per call (the warm-up may not exist yet)', () => {
    setEdition({ ...DW });
    const tr = renderer();
    const noted: THREE.Object3D[] = [];
    let warm: { noteAdded(o: THREE.Object3D): void } | null = null;
    expect(applyTerrainCull(tr, () => warm, '', false)).toBe(true);
    expect(tr.poolMeshes().map(m => m.frustumCulled)).toEqual([true, true]);
    tr.overlayMergePool.addBlock(2, new Map([['k', quadBucket(400, 0)]])); tr.overlayMergePool.flush(); // no warm-up yet: no throw, nothing noted
    expect(noted).toEqual([]);
    warm = { noteAdded: (o) => { noted.push(o); } };
    tr.overlayMergePool.addBlock(3, new Map([['k', quadBucket(800, 0)]])); tr.overlayMergePool.flush();
    tr.baseTerrainPool.addBlock(2, blockMesh(6, 5, new THREE.MeshLambertMaterial())); tr.baseTerrainPool.flush();
    expect(noted).toEqual([tr.overlayMergePool.meshes[0], tr.baseTerrainPool.meshes[1]]);
  });

  it('config terrainCull: false (the kill switch): culling stays off on every pool mesh and nothing is reported to the warm-up', () => {
    setEdition({ ...DW, terrainCull: false });
    const tr = renderer();
    const noted: THREE.Object3D[] = [];
    expect(applyTerrainCull(tr, () => ({ noteAdded: (o) => { noted.push(o); } }), '', false)).toBe(false);
    expect(tr.poolMeshes().map(m => m.frustumCulled)).toEqual([false, false]);
    tr.overlayMergePool.addBlock(2, new Map([['k', quadBucket(400, 0)]])); tr.overlayMergePool.flush();
    expect(noted).toEqual([]);
  });

  it('?terraincull=0 turns the default off; the kill switch beats ?terraincull=1; the upstream edition stays off unless the URL asks where overrides are honoured', () => {
    setEdition({ ...DW });
    const a = renderer();
    expect(applyTerrainCull(a, () => null, '?terraincull=0', true)).toBe(false);
    expect(a.poolMeshes().map(m => m.frustumCulled)).toEqual([false, false]);
    resetEdition(); setEdition({ ...DW, terrainCull: false });
    const b = renderer();
    expect(applyTerrainCull(b, () => null, '?terraincull=1', true)).toBe(false);
    resetEdition(); setEdition({ edition: 'webac', features: { automation: true } });
    const c = renderer();
    expect(applyTerrainCull(c, () => null, '', true)).toBe(false);
    expect(applyTerrainCull(c, () => null, '?terraincull=1', false)).toBe(false);
    expect(applyTerrainCull(c, () => null, '?terraincull=1', true)).toBe(true);
    expect(c.poolMeshes().map(m => m.frustumCulled)).toEqual([true, true]);
  });
});

// ------------------------------------------------------------------------------------------------ toggling the flag keeps the hook

describe('callers that only toggle the flag leave the warm-up hook in place', () => {
  const DW = { edition: 'dreamweave' as const, features: { automation: false } };
  afterEach(() => resetEdition());
  const live = () => {
    setEdition({ ...DW });
    const tr = new TerrainRenderer(new THREE.Scene(), new TerrainManager({ loadRadius: 1, landHeightTable: new Float32Array(256) }));
    tr.baseTerrainPool.addBlock(1, blockMesh(5, 5, new THREE.MeshLambertMaterial())); tr.baseTerrainPool.flush();
    tr.overlayMergePool.addBlock(1, new Map([['k', quadBucket(0, 0)]])); tr.overlayMergePool.flush();
    const noted: THREE.Object3D[] = [];
    applyTerrainCull(tr, () => ({ noteAdded: (o) => { noted.push(o); } }), '', false);
    let n = 10;
    /** Streams one more overlay block (a rebuild of the one overlay mesh) and reports who was noted for it. */
    const rebuild = (): THREE.Object3D[] => { noted.length = 0; tr.overlayMergePool.addBlock(n, new Map([['k', quadBucket(n * 100, 0)]])); n++; tr.overlayMergePool.flush(); return [...noted]; };
    return { tr, rebuild };
  };

  it('setTerrainFrustumCull(false) then (true) without a hook: the next rebuild still reaches the warm-up; while off it does not', () => {
    const { tr, rebuild } = live();
    expect(rebuild()).toEqual([tr.overlayMergePool.meshes[0]]);
    tr.setTerrainFrustumCull(false);
    expect(rebuild()).toEqual([]);
    tr.setTerrainFrustumCull(true);
    expect(rebuild()).toEqual([tr.overlayMergePool.meshes[0]]);
  });

  it('the flag off at boot (kill switch): the hook is installed anyway, so a later toggle on (the ablation row, the probe) runs with it', () => {
    setEdition({ ...DW, terrainCull: false });
    const tr = new TerrainRenderer(new THREE.Scene(), new TerrainManager({ loadRadius: 1, landHeightTable: new Float32Array(256) }));
    const noted: THREE.Object3D[] = [];
    expect(applyTerrainCull(tr, () => ({ noteAdded: (o) => { noted.push(o); } }), '', false)).toBe(false);
    tr.setTerrainFrustumCull(true);
    tr.overlayMergePool.addBlock(1, new Map([['k', quadBucket(0, 0)]])); tr.overlayMergePool.flush();
    expect(noted).toEqual([tr.overlayMergePool.meshes[0]]);
  });

  it('an explicit null removes the hook (the only way to)', () => {
    const { tr, rebuild } = live();
    tr.setTerrainFrustumCull(true, null);
    expect(rebuild()).toEqual([]);
  });

  it('the terrain.cull ablation, run as the page runs it (apply, apply again, revert), leaves the hook installed', () => {
    const { tr, rebuild } = live();
    const a = ablationByName('terrain.cull');
    const win = { __ac: { terrainRenderer: tr } };
    tr.setTerrainFrustumCull(false); // the row's base arm: page opened with ?terraincull=0
    runInNewContext(a.apply, { window: win });
    expect(tr.poolMeshes().every(m => m.frustumCulled)).toBe(true);
    expect(rebuild()).toEqual([tr.overlayMergePool.meshes[0]]);
    runInNewContext(a.apply, { window: win });
    runInNewContext(a.revert, { window: win });
    expect(tr.poolMeshes().some(m => m.frustumCulled)).toBe(false);
    tr.setTerrainFrustumCull(true);
    expect(rebuild()).toEqual([tr.overlayMergePool.meshes[0]]);
  });

  it('the pixel probe, run as the page runs it, restores the flag AND leaves the hook installed', () => {
    const { tr, rebuild } = live();
    const gl = { drawingBufferWidth: 4, drawingBufferHeight: 4, RGBA: 1, UNSIGNED_BYTE: 2, readPixels: () => {} };
    const sm = { renderer: { getContext: () => gl, renderBufferDirect: () => {} }, render: () => {} };
    const win = { __ac: { sceneManager: sm, terrainRenderer: tr }, performance: { now: () => 1 } };
    const out = runInNewContext(shotTask(), { window: win, btoa: (x: string) => x }) as { wasOn: boolean; poolMeshes: number };
    expect(out.wasOn).toBe(true);
    expect(out.poolMeshes).toBe(2);
    expect(tr.poolMeshes().every(m => m.frustumCulled)).toBe(true); // restored to what it found
    expect(rebuild()).toEqual([tr.overlayMergePool.meshes[0]]);
  });
});

// ------------------------------------------------------------------------------------------------ the flag

describe('terrainCull flag', () => {
  const DW = { edition: 'dreamweave' as const, features: { automation: false } };
  afterEach(() => resetEdition());

  it('is ON by default in the DreamWeave edition, with no URL and no config; off in the upstream edition', () => {
    expect(TERRAIN_CULL_DREAMWEAVE_DEFAULT).toBe(true);
    setEdition({ ...DW });
    expect(terrainCullOn('', false)).toBe(true);
    expect(terrainCullOn('', true)).toBe(true);
    expect(terrainCullOn('?x=1', true)).toBe(true);
    resetEdition(); setEdition({ edition: 'webac', features: { automation: true } });
    expect(terrainCullOn('', true)).toBe(false);
  });

  it('config.json terrainCull: false is the kill switch; only exactly false, only in the DreamWeave edition (true is the default, so it is not carried)', () => {
    expect(resolveRuntimeConfig({ edition: 'dreamweave', terrainCull: false }, '', false).terrainCull).toBe(false);
    for (const bad of [true, 0, 'false', null, 'off', undefined]) {
      expect(resolveRuntimeConfig({ edition: 'dreamweave', terrainCull: bad }, '', false), JSON.stringify(bad)).not.toHaveProperty('terrainCull');
    }
    expect(resolveRuntimeConfig({ edition: 'webac', terrainCull: false }, '', false)).not.toHaveProperty('terrainCull');
    expect(resolveRuntimeConfig({ terrainCull: false }, '', false)).not.toHaveProperty('terrainCull');

    // the chain main.ts runs: config.json -> resolveRuntimeConfig -> setEdition -> terrainCullOn
    setEdition(resolveRuntimeConfig({ edition: 'dreamweave', terrainCull: false }, '', false));
    expect(terrainCullConfigOff()).toBe(true);
    expect(terrainCullOn('', false)).toBe(false);
    expect(terrainCullOn('?terraincull=1', true)).toBe(false); // a deployment kill switch beats the URL, as the doorway cull's does
  });

  it('the kill switch is not read before setEdition, and resetEdition clears it', () => {
    expect(terrainCullConfigOff()).toBe(false);
    setEdition({ ...DW, terrainCull: false });
    expect(terrainCullConfigOff()).toBe(true);
    resetEdition();
    expect(terrainCullConfigOff()).toBe(false);
    setEdition({ ...DW });
    expect(terrainCullOn('', false)).toBe(true);
  });

  it('the upstream edition never takes the config key, even if a caller hands it over', () => {
    setEdition({ edition: 'webac', features: { automation: true }, terrainCull: false });
    expect(terrainCullConfigOff()).toBe(false);
    expect(terrainCullOn('?terraincull=1', true)).toBe(true); // not killed: the key was ignored
  });

  it('?terraincull=0 (and false/off/no) turns it off on every build', () => {
    setEdition({ ...DW });
    for (const v of ['0', 'false', 'off', 'no', 'OFF']) {
      expect(terrainCullOn(`?terraincull=${v}`, false), v).toBe(false);
      expect(terrainCullOn(`?terraincull=${v}`, true), v).toBe(false);
    }
  });

  it('?terraincull=1 turns it on where URL overrides are honoured; the DreamWeave default is on anyway, the upstream edition needs the override', () => {
    setEdition({ ...DW });
    for (const v of ['1', 'true', 'on', 'yes']) {
      expect(terrainCullOn(`?terraincull=${v}`, true), v).toBe(true);
      expect(terrainCullOn(`?terraincull=${v}`, false), v).toBe(true); // the default
    }
    resetEdition(); setEdition({ edition: 'webac', features: { automation: true } });
    for (const v of ['1', 'true', 'on', 'yes']) {
      expect(terrainCullOn(`?terraincull=${v}`, true), v).toBe(true);
      expect(terrainCullOn(`?terraincull=${v}`, false), v).toBe(false); // a public page ignores it
    }
  });

  it('the old camelCase ?terrainCull= is not a switch (URL names are lowercase, like ?doorwaycull)', () => {
    setEdition({ ...DW });
    expect(terrainCullOn('?terrainCull=0', true)).toBe(true); // ignored: the default stays
    resetEdition(); setEdition({ edition: 'webac', features: { automation: true } });
    expect(terrainCullOn('?terrainCull=1', true)).toBe(false);
  });

  it('the release builder writes it only for a DreamWeave env file that says false', () => {
    const base = readJson('deploy/web/env/dreamweave.json');
    expect(buildConfig({ ...base, terrainCull: false }).terrainCull).toBe(false);
    for (const v of [true, 'false', 0, null]) expect(buildConfig({ ...base, terrainCull: v }), JSON.stringify(v)).not.toHaveProperty('terrainCull');
    expect(buildConfig(base)).not.toHaveProperty('terrainCull');
    expect(buildConfig({ ...readJson('deploy/web/env/production.json'), terrainCull: false })).not.toHaveProperty('terrainCull');
  });

  it('no committed env file carries it: culling stays on in every deployment until an env file says false', () => {
    for (const f of ['dreamweave', 'dreamweave-stage', 'production']) expect(readJson(`deploy/web/env/${f}.json`), f).not.toHaveProperty('terrainCull');
  });

  describe('entrypoint.sh (the Caddy image)', () => {
    let dir: string;
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'dw-terraincull-cfg-')); });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const run = (extra: Record<string, string>, envDir = resolve(ROOT, 'deploy/web/env')) => {
      const srv = mkdtempSync(join(dir, 'srv-'));
      const script = readFileSync(resolve(ROOT, 'deploy/web/entrypoint.sh'), 'utf8')
        .replaceAll('/srv/', `${srv}/`)
        .replace(/^exec caddy.*$/m, `printf "%s" "$ACJS_CSP" > "${srv}/csp.txt"`);
      const ep = join(srv, 'ep.sh');
      writeFileSync(ep, script);
      execFileSync('sh', [ep], { env: { PATH: process.env.PATH ?? '', ACJS_ENV_DIR: envDir, ...extra }, stdio: 'pipe' });
      return { config: JSON.parse(readFileSync(join(srv, 'config.json'), 'utf8')), raw: readFileSync(join(srv, 'config.json'), 'utf8') };
    };
    const envDirWith = (name: string, patch: Record<string, unknown>): string => {
      const d = mkdtempSync(join(dir, 'env-'));
      writeFileSync(join(d, `${name}.json`), JSON.stringify({ ...readJson('deploy/web/env/dreamweave.json'), ...patch }, null, 2) + '\n');
      return d;
    };

    it('an env file saying "terrainCull": false writes the kill switch, identical to the static release; the committed env files and an ambient variable never do', () => {
      const off = run({ ACJS_ENV: 'dw-off' }, envDirWith('dw-off', { terrainCull: false }));
      expect(off.config.terrainCull).toBe(false);
      expect(off.config).toEqual(buildConfig({ ...readJson('deploy/web/env/dreamweave.json'), terrainCull: false }));
      expect(off.raw).toMatch(/,"terrainCull":false,"telemetry":true\}\n$/);
      for (const name of ['dreamweave', 'dreamweave-stage']) expect(run({ ACJS_ENV: name }).config, name).not.toHaveProperty('terrainCull');
      expect(run({ ACJS_ENV: 'dreamweave', TERRAIN_CULL: '0', ACJS_TERRAIN_CULL: '0' }).config).not.toHaveProperty('terrainCull');
      expect(run({ ACJS_BRIDGE_URL: 'wss://bridge.example.org', ACJS_EDITION: 'dreamweave', TERRAIN_CULL_OFF: '1' }).config).not.toHaveProperty('terrainCull');
      // true is the default, not a kill switch
      expect(run({ ACJS_ENV: 'dw-true' }, envDirWith('dw-true', { terrainCull: true })).config).not.toHaveProperty('terrainCull');
    });
  });
});
