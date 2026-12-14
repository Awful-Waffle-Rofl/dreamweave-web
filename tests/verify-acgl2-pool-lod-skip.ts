/**
 * threeOff skips the degrade-level pass of the scenery and statics pools (dreamweave/perf/poolLod.ts) and keeps the buildings pool's.
 * The consumers it must not break are pinned here on real SceneryInstancePools:
 *  - the buildings pool still re-picks levels every frame under threeOff, so the InstancedMeshes in the camera-collision raycast list
 *    are the ones the viewer's distance selects (compared with a twin pool updated directly);
 *  - with threeOff off all three passes run in the old order and give the old levels (hybrid unchanged);
 *  - the scenery pool's levels do not move under threeOff, and converge to the always-updated twin's on the first frame after;
 *  - acgl2's pool feed (teeObjectsSignal) forwards add/remove/setVisible and the objects signal the same whether or not the pass ran.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { DegradeLod, INVALID_DID, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { SceneryInstancer, type InstanceEntry } from '../packages/renderer/src/terrain/SceneryInstancer.js';
import { SceneryInstancePool } from '../packages/renderer/src/terrain/SceneryInstancePool.js';
import { createWorldPoolLodUpdate, updateWorldPoolLods, type LodPool } from '../packages/renderer/src/dreamweave/perf/poolLod.js';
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

describe('updateWorldPoolLods', () => {
  it('threeOff off: all three passes run, scenery then statics then buildings, with the viewer', () => {
    const calls: string[] = [];
    const v = new THREE.Vector3(1, 2, 3);
    const mk = (n: string): LodPool => ({ updateLod: (p) => { calls.push(`${n}:${p === v}`); } });
    updateWorldPoolLods({ scenery: mk('scenery'), statics: mk('statics'), buildings: mk('buildings') }, v, false);
    expect(calls).toEqual(['scenery:true', 'statics:true', 'buildings:true']);
  });

  it('threeOff on: only the buildings pass runs', () => {
    const calls: string[] = [];
    const mk = (n: string): LodPool => ({ updateLod: () => { calls.push(n); } });
    updateWorldPoolLods({ scenery: mk('scenery'), statics: mk('statics'), buildings: mk('buildings') }, new THREE.Vector3(), true);
    expect(calls).toEqual(['buildings']);
  });

  it('hybrid (threeOff off): every pool ends at the levels a direct updateLod gives', () => {
    const w = world();
    const viewer = new THREE.Vector3(5, 0, 0);
    updateWorldPoolLods({ scenery: w.scenery.pool, statics: w.statics.pool, buildings: w.buildings.pool }, viewer, false);
    for (const k of ['scenery', 'statics', 'buildings'] as const) w.twin[k].pool.updateLod(viewer);
    for (const k of ['scenery', 'statics', 'buildings'] as const) {
      const got = (w as any)[k] as ReturnType<typeof makePool>;
      expect(got.pool.levelCensusFor(GFX)).toEqual(w.twin[k].pool.levelCensusFor(GFX));
      expect(drawn(got.scene)).toEqual(drawn(w.twin[k].scene));
    }
    expect(w.buildings.pool.levelCensusFor(GFX)).not.toEqual({ 0: 5 }); // the viewer really moves levels: the comparison is not between two untouched pools
  });

  it('threeOff on: the buildings pool (camera collision) still tracks the viewer; scenery and statics do not move', () => {
    const w = world();
    const pools = { scenery: w.scenery.pool, statics: w.statics.pool, buildings: w.buildings.pool };
    const initial = w.scenery.pool.levelCensusFor(GFX);
    const initialDrawn = drawn(w.scenery.scene);
    for (const x of [5, 60, 150, 20]) {
      const viewer = new THREE.Vector3(x, 0, 0);
      updateWorldPoolLods(pools, viewer, true);
      w.twin.buildings.pool.updateLod(viewer);
      expect(w.buildings.pool.levelCensusFor(GFX)).toEqual(w.twin.buildings.pool.levelCensusFor(GFX));
      expect(drawn(w.buildings.scene)).toEqual(drawn(w.twin.buildings.scene));
    }
    expect(w.scenery.pool.levelCensusFor(GFX)).toEqual(initial);
    expect(w.statics.pool.levelCensusFor(GFX)).toEqual(initial);
    expect(drawn(w.scenery.scene)).toEqual(initialDrawn);
    // positive control: the always-updated twin did move, so "did not move" above is a real difference
    w.twin.scenery.pool.updateLod(new THREE.Vector3(150, 0, 0));
    expect(w.twin.scenery.pool.levelCensusFor(GFX)).not.toEqual(initial);
  });

  it('threeOff ends: the first hybrid frame brings a pool that sat out to the levels of one updated every frame', () => {
    const w = world();
    const pools = { scenery: w.scenery.pool, statics: w.statics.pool, buildings: w.buildings.pool };
    for (const x of [5, 60, 150]) { const v = new THREE.Vector3(x, 0, 0); updateWorldPoolLods(pools, v, true); w.twin.scenery.pool.updateLod(v); }
    const v = new THREE.Vector3(40, 0, 0);
    updateWorldPoolLods(pools, v, false);
    w.twin.scenery.pool.updateLod(v);
    expect(w.scenery.pool.levelCensusFor(GFX)).toEqual(w.twin.scenery.pool.levelCensusFor(GFX));
    expect(drawn(w.scenery.scene)).toEqual(drawn(w.twin.scenery.scene));
  });
});

describe('createWorldPoolLodUpdate (the wiring main.ts uses)', () => {
  const stubs = () => {
    const calls: string[] = [];
    const mk = (n: string): LodPool => ({ updateLod: () => { calls.push(n); } });
    return { calls, pools: { sceneryPool: mk('scenery'), staticsPool: mk('statics'), buildingsPool: mk('buildings') } };
  };

  it('maps each named pool to its own slot, and reads threeOff at call time', () => {
    const { calls, pools } = stubs();
    let off = false;
    const update = createWorldPoolLodUpdate(pools, () => off);
    update(new THREE.Vector3());
    expect(calls).toEqual(['scenery', 'statics', 'buildings']);
    calls.length = 0;
    off = true;
    update(new THREE.Vector3());
    expect(calls).toEqual(['buildings']); // a threeOff read once at construction (or a constant false) would still run all three
    calls.length = 0;
    off = false;
    update(new THREE.Vector3());
    expect(calls).toEqual(['scenery', 'statics', 'buildings']);
  });

  it('passes the viewer through to every pool it runs', () => {
    const seen: THREE.Vector3[] = [];
    const rec: LodPool = { updateLod: (v) => { seen.push(v); } };
    const v = new THREE.Vector3(7, 8, 9);
    createWorldPoolLodUpdate({ sceneryPool: rec, staticsPool: rec, buildingsPool: rec }, () => false)(v);
    expect(seen).toEqual([v, v, v]);
    expect(seen.every((x) => x === v)).toBe(true);
  });
});

describe('acgl2 pool feed', () => {
  it('under threeOff the skipped passes are never entered (throwing stubs), and the feed forwards what it always did', () => {
    const boom: LodPool = { updateLod: () => { throw new Error('a skipped pass ran'); } };
    const real = makePool('bldginst');
    const log: string[] = [];
    const spy = { addBlock: (k: number, e: InstanceEntry[]) => { log.push(`add ${k} ${e.length}`); real.pool.addBlock(k, e); }, removeBlock: (k: number) => { log.push(`remove ${k}`); real.pool.removeBlock(k); }, setVisible: (v: boolean) => { log.push(`vis ${v}`); real.pool.setVisible(v); } };
    const hub = new Acgl2FeedHub();
    hub.objectsShown = ((id: number, shown: boolean) => { log.push(`signal ${id.toString(16)} ${shown}`); }) as typeof hub.objectsShown;
    const tee = teeObjectsSignal(spy, hub);
    const update = createWorldPoolLodUpdate({ sceneryPool: boom, staticsPool: boom, buildingsPool: real.pool }, () => true);
    tee.addBlock(0xa9b4, ENTRIES);
    expect(() => update(new THREE.Vector3(5, 0, 0))).not.toThrow(); // scenery and statics (both throwing) are skipped; buildings runs on the real pool
    tee.setVisible(false);
    tee.setVisible(true);
    expect(() => update(new THREE.Vector3(90, 0, 0))).not.toThrow();
    tee.removeBlock(0xa9b4);
    expect(log).toEqual(['add 43444 5', 'signal a9b4ffff true', 'vis false', 'vis true', 'remove 43444', 'signal a9b4ffff false']);
    // the same stubs with threeOff off do enter the throwing passes: the throw is what makes the skip observable
    expect(() => createWorldPoolLodUpdate({ sceneryPool: boom, staticsPool: boom, buildingsPool: real.pool }, () => false)(new THREE.Vector3())).toThrow('a skipped pass ran');
  });
});
