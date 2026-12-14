/**
 * The world's degrade-level pass skips the scenery and statics pools and keeps the buildings pool's (dreamweave/perf/poolLod.ts).
 * The consumers it must not break are pinned here on real SceneryInstancePools:
 *  - the buildings pool still re-picks levels every frame, so the InstancedMeshes in the camera-collision raycast list
 *    are the ones the viewer's distance selects (compared with a twin pool updated directly);
 *  - the scenery and statics pools' levels do not move;
 *  - acgl2's pool feed (teeObjectsSignal) forwards add/remove/setVisible and the objects signal with the skipped passes never entered.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { DegradeLod, INVALID_DID, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { SceneryInstancer, type InstanceEntry } from '../packages/renderer/src/terrain/SceneryInstancer.js';
import { SceneryInstancePool } from '../packages/renderer/src/terrain/SceneryInstancePool.js';
import { createWorldPoolLodUpdate, type LodPool } from '../packages/renderer/src/dreamweave/perf/poolLod.js';
import { Acgl2FeedHub, teeObjectsSignal } from '../packages/renderer/src/dreamweave/acgl2/feed.js';
import type { GfxObjLOD } from '@ac/dat-parser';

const GFX = 0x1003769, GFX_L1 = 0x100376e, GFX_L2 = 0x100376f;
const lodEntry = (gfxObjId: number, min: number, ideal: number, max: number): GfxObjLOD => ({ gfxObjId, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max });
const CHAIN: GfxObjLOD[] = [lodEntry(GFX, 10, 25, 50), lodEntry(GFX_L1, 25, 50, 100), lodEntry(GFX_L2, 50, 100, 200), lodEntry(INVALID_DID, 3.4e38, 3.4e38, 3.4e38)];

function makePool(name: string) {
  const createMesh = vi.fn((id: number): THREE.Group | null => {
    if (![GFX, GFX_L1, GFX_L2].includes(id)) return null;
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial()));
    return g;
  });
  const lod = new DegradeLod(null);
  const chain: DegradeChain = { infoId: 0x11000000, degrades: CHAIN, levelIds: CHAIN.map((l) => l.gfxObjId), sortCenter: new THREE.Vector3() };
  lod.setChain(GFX, chain); lod.setChain(GFX_L1, null); lod.setChain(GFX_L2, null);
  const inst = new SceneryInstancer({ createMesh }, { loadSetupModel: () => null });
  const scene = new Set<THREE.InstancedMesh>();
  const pool = new SceneryInstancePool(inst, name, (m) => scene.add(m as THREE.InstancedMesh), (m) => scene.delete(m as THREE.InstancedMesh), { lod });
  return { pool, scene };
}

const at = (x: number, z: number): InstanceEntry => ({ objId: GFX, matrix: new THREE.Matrix4().makeTranslation(x, 0, z) });
const ENTRIES = [at(3, 0), at(30, 0), at(70, 0), at(130, 0), at(400, 0)];

/** What the pool draws, and so what a raycast over its meshes can hit: per mesh name, the instance x positions. */
function drawn(scene: Set<THREE.InstancedMesh>): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  const m = new THREE.Matrix4();
  for (const mesh of scene) {
    if (!mesh.visible) continue;
    for (let i = 0; i < mesh.count; i++) { mesh.getMatrixAt(i, m); (out[mesh.name] ??= []).push(new THREE.Vector3().setFromMatrixPosition(m).x); }
  }
  for (const k of Object.keys(out)) out[k].sort((a, b) => a - b);
  return out;
}

function world() {
  const scenery = makePool('sceneryinst'), statics = makePool('staticinst'), buildings = makePool('bldginst');
  const twin = { scenery: makePool('sceneryinst'), statics: makePool('staticinst'), buildings: makePool('bldginst') };
  for (const w of [scenery, statics, buildings, twin.scenery, twin.statics, twin.buildings]) w.pool.addBlock(1, ENTRIES);
  return { scenery, statics, buildings, twin };
}


describe('createWorldPoolLodUpdate (the wiring main.ts uses)', () => {
  const stubs = () => {
    const calls: string[] = [];
    const mk = (n: string): LodPool => ({ updateLod: () => { calls.push(n); } });
    return { calls, pools: { sceneryPool: mk('scenery'), staticsPool: mk('statics'), buildingsPool: mk('buildings') } };
  };

  it('runs only the buildings pass, whichever named slot holds which pool', () => {
    const { calls, pools } = stubs();
    createWorldPoolLodUpdate(pools)(new THREE.Vector3());
    expect(calls).toEqual(['buildings']);
  });

  it('passes the viewer through to the buildings pool', () => {
    const seen: THREE.Vector3[] = [];
    const rec: LodPool = { updateLod: (v) => { seen.push(v); } };
    const v = new THREE.Vector3(7, 8, 9);
    createWorldPoolLodUpdate({ sceneryPool: { updateLod: () => { throw new Error('scenery ran'); } }, staticsPool: { updateLod: () => { throw new Error('statics ran'); } }, buildingsPool: rec })(v);
    expect(seen).toEqual([v]);
    expect(seen[0]).toBe(v);
  });

  it('the buildings pool (camera collision) tracks the viewer like a pool updated directly; scenery and statics do not move', () => {
    const w = world();
    const update = createWorldPoolLodUpdate({ sceneryPool: w.scenery.pool, staticsPool: w.statics.pool, buildingsPool: w.buildings.pool });
    const initial = w.scenery.pool.levelCensusFor(GFX);
    const initialDrawn = drawn(w.scenery.scene);
    for (const x of [5, 60, 150, 20]) {
      const viewer = new THREE.Vector3(x, 0, 0);
      update(viewer);
      w.twin.buildings.pool.updateLod(viewer);
      expect(w.buildings.pool.levelCensusFor(GFX)).toEqual(w.twin.buildings.pool.levelCensusFor(GFX));
      expect(drawn(w.buildings.scene)).toEqual(drawn(w.twin.buildings.scene));
    }
    expect(w.scenery.pool.levelCensusFor(GFX)).toEqual(initial);
    expect(w.statics.pool.levelCensusFor(GFX)).toEqual(initial);
    expect(drawn(w.scenery.scene)).toEqual(initialDrawn);
    // positive control: a directly updated twin did move, so "did not move" above is a real difference
    w.twin.scenery.pool.updateLod(new THREE.Vector3(150, 0, 0));
    expect(w.twin.scenery.pool.levelCensusFor(GFX)).not.toEqual(initial);
  });
});

describe('acgl2 pool feed', () => {
  it('the skipped passes are never entered (throwing stubs), and the feed forwards what it always did', () => {
    const boom: LodPool = { updateLod: () => { throw new Error('a skipped pass ran'); } };
    const real = makePool('bldginst');
    const log: string[] = [];
    const spy = { addBlock: (k: number, e: InstanceEntry[]) => { log.push(`add ${k} ${e.length}`); real.pool.addBlock(k, e); }, removeBlock: (k: number) => { log.push(`remove ${k}`); real.pool.removeBlock(k); }, setVisible: (v: boolean) => { log.push(`vis ${v}`); real.pool.setVisible(v); } };
    const hub = new Acgl2FeedHub();
    hub.objectsShown = ((id: number, shown: boolean) => { log.push(`signal ${id.toString(16)} ${shown}`); }) as typeof hub.objectsShown;
    const tee = teeObjectsSignal(spy, hub);
    const update = createWorldPoolLodUpdate({ sceneryPool: boom, staticsPool: boom, buildingsPool: real.pool });
    tee.addBlock(0xa9b4, ENTRIES);
    expect(() => update(new THREE.Vector3(5, 0, 0))).not.toThrow(); // scenery and statics (both throwing) are skipped; buildings runs on the real pool
    tee.setVisible(false);
    tee.setVisible(true);
    expect(() => update(new THREE.Vector3(90, 0, 0))).not.toThrow();
    tee.removeBlock(0xa9b4);
    expect(log).toEqual(['add 43444 5', 'signal a9b4ffff true', 'vis false', 'vis true', 'remove 43444', 'signal a9b4ffff false']);
  });
});
