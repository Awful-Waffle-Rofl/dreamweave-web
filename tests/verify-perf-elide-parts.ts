/**
 * PERF.elide-never-drawn-parts (2026-12-05, `?elideparts=`) - a server object's never-drawn placeholder parts (a human's
 * 17 parts of GfxObj 0x010001EC) are dormant: not built into the scene graph, not registered with DegradeLod, and made
 * given no node (an emitter that rides one reads the object's record). Models: models/ElidedParts.ts.
 *
 * What is pinned, and why (each test below fails with the matching wiring removed; see the PR for the mutation runs):
 *  - the criterion: selectDegradeLevel never picks a level that draws, for every distance, bias and degrade distance;
 *  - the build: which parts go dormant (never a holding-location / connection-point part, never a part the ObjDesc made real),
 *    that no mesh is built and nothing registers with DegradeLod for them, and that the matrix walk and updateParts visit fewer;
 *  - the consumers: objectParts on an all-dormant object, Object3D.clone, and the node path's emitter parent (a dormant part has no node: the object);
 *    an emitter on a dormant part of a server object or a static reads its record's part frames (verify-c1b3c-part-pose-golden.ts);
 *  - the switch: ServerObjectManager hands `elideNeverDrawn` true by default and false with ?elideparts=0.
 * The real-Setup draw-list identity (a human NPC at many distances and across an appearance swap) is in
 * verify-perf-elide-parts-dats.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { chainNeverDraws, DegradeMode, selectDegradeLevel } from '@ac/world-geom/degrade.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { elidePart, elidedPartIndices, elidedPartOf, hasElidedParts } from '../packages/renderer/src/models/ElidedParts.js';
import { objectParts, setObjectTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { emitterParentNode } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { recordFromRoot } from './_harness/objectRecordFixture.js';

const PH = 0x010001ec;        // the human placeholder
const REAL = 0x01000010;      // an ordinary part
const REAL2 = 0x01000011;
const INF = 3.4028234663852886e38;
const lvl = (gfxObjId: number, min: number, ideal: number, max: number) => ({ gfxObjId, degradeMode: DegradeMode.Normal, minDist: min, idealDist: ideal, maxDist: max });
/** The dat's placeholder chain: level 0 is the GfxObj itself over a zero range, level 1 INVALID to infinity. */
const PH_LEVELS = [lvl(PH, 0, 0, 0), lvl(0, INF, INF, INF)];
const REAL_LEVELS = [lvl(REAL, 10, 25, 50), lvl(0x01000020, 25, 50, 100), lvl(0, INF, INF, INF)];
const chainOf = (levels: ReturnType<typeof lvl>[]): DegradeChain => ({
  infoId: 0x11000000, degrades: levels, levelIds: levels.map((l) => l.gfxObjId), sortCenter: new THREE.Vector3(),
});

describe('which chains never draw', () => {
  it('chainNeverDraws: zero-range or INVALID levels ending in INVALID', () => {
    expect(chainNeverDraws(PH_LEVELS)).toBe(true);
    expect(chainNeverDraws([lvl(0, 0, 0, 0)])).toBe(true);
    expect(chainNeverDraws([lvl(0xffffffff, INF, INF, INF)])).toBe(true);
    expect(chainNeverDraws(REAL_LEVELS)).toBe(false);
    // a real level before the INVALID tail, or a chain that ends in a GfxObj, draws somewhere
    expect(chainNeverDraws([lvl(PH, 0, 0, 1), lvl(0, INF, INF, INF)])).toBe(false);
    expect(chainNeverDraws([lvl(0, 0, 0, 0), lvl(REAL, INF, INF, INF)])).toBe(false);
    expect(chainNeverDraws([])).toBe(false);
  });

  it('selectDegradeLevel never picks a level that draws on such a chain, at any distance, bias or degrade distance', () => {
    for (const bias of [-1, -0.5, -0.01, 0, 0.01, 0.5, 1]) {
      for (const dd of [0, 25, 50, 75, 100]) {
        for (const dist of [0, 0.001, 1, 5, 24.9, 25, 50, 99, 100, 150, 1e4, 1e9, Number.POSITIVE_INFINITY, -7]) {
          const level = selectDegradeLevel(PH_LEVELS, dist, dd, bias);
          expect(PH_LEVELS[level].gfxObjId, `bias ${bias} dd ${dd} dist ${dist}`).toBe(0);
        }
      }
    }
  });

  it('a part is judged on its chain and on what its levels draw: neverDrawn is false without a portal to read the surfaces', () => {
    const lod = new DegradeLod(null);
    lod.setChain(PH, chainOf(PH_LEVELS));
    expect(lod.neverDrawn(PH)).toBe(false); // no portal: the levels' surfaces cannot be read, so the part is built
    lod.setNeverDrawn(PH, true);
    expect(lod.neverDrawn(PH)).toBe(true);
    lod.setChain(PH, chainOf(PH_LEVELS)); // a new chain forgets the verdict
    expect(lod.neverDrawn(PH)).toBe(false);
    expect(lod.neverDrawn(0x0100ffff)).toBe(false); // no chain at all
  });
});

// ---- a synthetic Setup through the real SetupModelRenderer ----------------------------------------------------------

interface FakeSetupOptions { holding?: Array<[number, number]>; connection?: Array<[number, number]>; scale?: boolean }

/** Six parts: 0 and 1 real, 2 3 4 placeholders, 5 a placeholder that is a holding location. Distinct placement frames. */
function fakeSetup(opts: FakeSetupOptions = {}) {
  const parts = [REAL, REAL2, PH, PH, PH, PH];
  const frames = parts.map((_, i) => ({ origin: { x: i * 0.1, y: i * 0.2 + 0.05, z: i * 0.3 + 0.5 }, orientation: { w: Math.cos(0.1 * (i + 1)), x: 0, y: Math.sin(0.1 * (i + 1)), z: 0 } }));
  return {
    id: 0x02000abc,
    parts,
    parentIndex: [],
    defaultScale: opts.scale ? parts.map((_, i) => ({ x: 1 + i * 0.1, y: 1 + i * 0.2, z: 1 + i * 0.3 })) : [],
    holdingLocations: new Map((opts.holding ?? [[5, 5]]).map(([k, partId]) => [k, { partId, frame: frames[0] }])),
    connectionPoints: new Map((opts.connection ?? []).map(([k, partId]) => [k, { partId, frame: frames[0] }])),
    placementFrames: new Map([[0, { frames, hooks: [] }]]),
  };
}

interface Rig { smr: SetupModelRenderer; lod: DegradeLod; made: number[]; build: (elide: boolean, partChanges?: Map<number, number>) => THREE.Group }

function rig(opts: FakeSetupOptions = {}): Rig {
  const lod = new DegradeLod(null);
  lod.setChain(PH, chainOf(PH_LEVELS));
  lod.setNeverDrawn(PH, true);
  lod.setChain(REAL, chainOf(REAL_LEVELS));
  lod.setChain(REAL2, chainOf([lvl(REAL2, 10, 25, 50), ...REAL_LEVELS.slice(1)]));
  const made: number[] = [];
  const model = {
    createMesh: (id: number): THREE.Group => {
      made.push(id);
      const g = new THREE.Group();
      g.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
      return g;
    },
  };
  const smr = new SetupModelRenderer(null as never, model as never);
  smr.setDegradeLod(lod);
  const setup = fakeSetup(opts);
  (smr as unknown as { loadSetupModel: () => unknown }).loadSetupModel = () => setup;
  return {
    smr, lod, made,
    build: (elide, partChanges) => smr.createSetupMeshWithOverrides(setup.id, 0, partChanges, undefined, undefined, false, false, elide)!,
  };
}

const names = (g: THREE.Object3D): string[] => g.children.map((c) => c.name).sort();

describe('SetupModelRenderer builds dormant parts', () => {
  it('off: every part is built and registered, as before', () => {
    const r = rig();
    const g = r.build(false);
    expect(names(g)).toEqual(['part_0', 'part_1', 'part_2', 'part_3', 'part_4', 'part_5']);
    expect(hasElidedParts(g)).toBe(false);
    expect(r.lod.partCount).toBe(6);
  });

  it('on: placeholders 2-4 are dormant; the holding-location placeholder 5 and the real parts are built', () => {
    const r = rig();
    const g = r.build(true);
    expect(names(g)).toEqual(['part_0', 'part_1', 'part_5']);
    expect(elidedPartIndices(g)).toEqual([2, 3, 4]);
    expect(r.made.sort()).toEqual([REAL, REAL2, PH]); // no mesh was built for a dormant part
    expect(r.lod.partCount).toBe(3);                   // DegradeLod never registered them
  });

  it('a connection point keeps its part too', () => {
    const g = rig({ holding: [], connection: [[0, 3]] }).build(true);
    expect(names(g)).toContain('part_3');
    expect(elidedPartIndices(g)).toEqual([2, 4, 5]);
  });

  it('an ObjDesc part change decides on the part that is built: a placeholder made real is built, a real part made a placeholder is dormant', () => {
    const r = rig();
    const g = r.build(true, new Map([[2, REAL], [0, PH]]));
    expect(names(g)).toEqual(['part_1', 'part_2', 'part_5']);
    expect(elidedPartIndices(g)).toEqual([0, 3, 4]);
    expect(elidedPartOf(g, 0)!.gfxObjId).toBe(PH);
    // and back: the rebuild an appearance update does is a whole new group, so nothing carries over
    const back = r.build(true);
    expect(elidedPartIndices(back)).toEqual([2, 3, 4]);
    expect(names(back)).toEqual(['part_0', 'part_1', 'part_5']);
  });

  it('without a DegradeLod nothing is elided (no chain to judge by)', () => {
    const r = rig();
    r.smr.setDegradeLod(null);
    expect(names(r.build(true))).toHaveLength(6);
  });

  it('the matrix walk and DegradeLod.updateParts visit fewer nodes and parts, and the real parts are updated as before', () => {
    const count = (elide: boolean) => {
      const r = rig();
      const scene = new THREE.Scene();
      const g = r.build(elide);
      scene.add(g);
      scene.updateMatrixWorld(true);
      r.lod.updateParts(new THREE.Vector3(0, 0, 30), scene);
      let nodes = 0; scene.traverse(() => nodes++);
      return { nodes, evaluated: r.lod.lastUpdate.evaluated, levels: r.lod.levelCensus() };
    };
    const off = count(false), on = count(true);
    expect(off.nodes - on.nodes).toBe(3 * 2);  // each placeholder: the part group and its one mesh
    expect(off.evaluated - on.evaluated).toBe(3);
  });
});

describe('dormant parts: what still reads them', () => {
  it('an object whose every part is dormant is not its own part: a translucency or luminosity write must not reach what is held on the root', () => {
    const lod = new DegradeLod(null);
    lod.setNeverDrawn(PH, true);
    const root = new THREE.Group();
    const held = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    held.userData.wieldedGuid = 0x5000000a;
    root.add(held);
    elidePart(root, 2, { gfxObjId: PH });
    expect(objectParts(root)).toEqual([]);
    const rec = recordFromRoot(root);
    setObjectTranslucency(root, 1);
    expect(held.visible).toBe(true);
    expect(rec.partCount).toBe(0); // no part slot was written for the held item
    expect(rec.liveTranslucency).toBe(1);
    // with no dormant part either, a bare mesh still is its own part
    expect(objectParts(held)).toEqual([held]);
  });

  it('the node path\'s emitter parent: a dormant part has no node, so the object is the parent (as for a part that is not in the setup)', () => {
    const lazy = rig().build(true);
    expect(emitterParentNode(lazy, 3)).toBe(lazy);
    expect(emitterParentNode(lazy, 0xffffffff)).toBe(lazy);
    expect(emitterParentNode(lazy, 99)).toBe(lazy);
    expect(emitterParentNode(lazy, 0)).toBe(lazy.children.find((c) => c.name === 'part_0'));
  });

  it('Object3D.clone (the examine portrait) neither throws nor carries dormant parts', () => {
    const lazy = rig().build(true);
    const copy = lazy.clone(true);
    expect(hasElidedParts(lazy)).toBe(true);
    expect(hasElidedParts(copy)).toBe(false);
    expect(copy.children.map((c) => c.name).sort()).toEqual(['part_0', 'part_1', 'part_5']);
  });
});

describe('ServerObjectManager hands the switch to the object build', () => {
  afterEach(() => { vi.resetModules(); delete (globalThis as { location?: unknown }).location; });

  async function buildArgs(search: string): Promise<unknown[]> {
    vi.resetModules();
    (globalThis as { location?: unknown }).location = { search };
    const { setEdition } = await import('../packages/renderer/src/dreamweave/edition.js');
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
    let args: unknown[] = [];
    const smr = { createSetupMeshWithOverrides: (...a: unknown[]) => { args = a; return new THREE.Group(); }, loadSetupModel: () => null };
    const som = new ServerObjectManager(smr as never, { loadPaletteColors: () => null } as never, { add: () => {}, remove: () => {} } as never);
    const data = {
      guid: 0x80007777, name: 'N', weenieClassId: 300, itemType: 0, position: null, setupId: 0x02000abc, motionTableId: 0, iconId: 1,
      physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
      uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
      defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0,
    };
    som.createObject(data as never);
    return args;
  }

  it('passes elideNeverDrawn = true by default in DreamWeave and false with ?elideparts=0', async () => {
    expect((await buildArgs(''))[7]).toBe(true);
    expect((await buildArgs('?elideparts=0'))[7]).toBe(false);
  });

  it('the override (the draw census states the DreamWeave default) wins over the page', async () => {
    const { elidePartsOn, setElidePartsOverride: force } = await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js');
    force(false);
    expect(elidePartsOn()).toBe(false);
    force(true);
    expect(elidePartsOn()).toBe(true);
    force(null);
  });
});
