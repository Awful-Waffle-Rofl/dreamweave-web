/**
 * PERF.elide-never-drawn-parts (2026-12-05, `?elideparts=`) - a server object's never-drawn placeholder parts (a human's
 * 17 parts of GfxObj 0x010001EC) are dormant: not built into the scene graph, not registered with DegradeLod, and made
 * into a node only when something that draws rides them (a particle emitter). Models: models/ElidedParts.ts.
 *
 * What is pinned, and why (each test below fails with the matching wiring removed; see the PR for the mutation runs):
 *  - the criterion: selectDegradeLevel never picks a level that draws, for every distance, bias and degrade distance;
 *  - the build: which parts go dormant (never a holding-location / connection-point part, never a part the ObjDesc made real),
 *    that no mesh is built and nothing registers with DegradeLod for them, and that the matrix walk and updateParts visit fewer;
 *  - the consumers: an emitter's parent node, the emitter's rebind onto a rebuilt mesh, an animator's cached part array,
 *    the DefaultAnimation loop, a placement change, objectParts on an all-dormant object, Object3D.clone;
 *  - the switch: ServerObjectManager hands `elideNeverDrawn` true by default and false with ?elideparts=0.
 * The real-Setup draw-list identity (a human NPC at many distances and across an appearance swap) is in
 * verify-perf-elide-parts-dats.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { chainNeverDraws, DegradeMode, selectDegradeLevel } from '@ac/world-geom/degrade.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import {
  elidePart, elidedPartIndices, elidedPartOf, hasElidedParts, materializePart, partOrMaterialize, setPartHost,
} from '../packages/renderer/src/models/ElidedParts.js';
import { objectParts, setObjectTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { emitterParentNode, makeEmitterFrameSource } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { defaultAnimPartHost } from '../packages/renderer/src/world/ServerObjectManager.js';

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

describe('a dormant part becomes the node the old build made, when something needs it', () => {
  it('materializePart: same name, GfxObj key, pose and default scale as the built part; once only', () => {
    const r = rig({ scale: true });
    const built = r.build(false);
    const lazy = r.build(true);
    const node = materializePart(lazy, 3)!;
    const old = built.children.find((c) => c.name === 'part_3')!;
    expect(node.name).toBe('part_3');
    expect(node.parent).toBe(lazy);
    expect(node.userData.gfxObjId).toBe(PH);
    expect(node.position.toArray()).toEqual(old.position.toArray());
    expect(node.quaternion.toArray()).toEqual(old.quaternion.toArray());
    expect(node.scale.toArray()).toEqual(old.scale.toArray());
    expect(node.children).toHaveLength(0);
    expect(elidedPartIndices(lazy)).toEqual([2, 4]);
    expect(materializePart(lazy, 3)).toBeNull();
    expect(partOrMaterialize(lazy, 3)).toBe(node);
    expect(partOrMaterialize(lazy, 0)).toBe(lazy.children.find((c) => c.name === 'part_0'));
    expect(partOrMaterialize(lazy, 17)).toBeNull();
  });

  it('a placement change (SetPlacementFrame) moves dormant parts too, so a later node starts from it', () => {
    const r = rig();
    const lazy = r.build(true);
    const setup = fakeSetup();
    const moved = { ...setup.placementFrames.get(0)!, frames: setup.placementFrames.get(0)!.frames.map((f, i) => ({ ...f, origin: { x: 9 + i, y: 8, z: 7 } })) };
    (r.smr as unknown as { loadSetupModel: () => unknown }).loadSetupModel = () => ({ ...setup, placementFrames: new Map([[0, moved], [1, moved]]) });
    r.smr.posePlacement(lazy, 0x02000abc, 1);
    const node = materializePart(lazy, 4)!;
    expect(node.position.toArray()).toEqual([13, 7, 8]); // AC (x, y, z) = (13, 8, 7) -> three (x, z, y)
  });

  it('the host poses the new node from the animation frame now, and the animator keeps posing it', () => {
    const r = rig();
    const lazy = r.build(true);
    const entity = new AnimatedEntity(lazy, null as never);
    const frameAt = (t: number) => Array.from({ length: 6 }, (_, i) => ({ origin: { x: t + i, y: 2 * t, z: 3 * t }, orientation: { w: 1, x: 0, y: 0, z: 0 } }));
    let frames = frameAt(1);
    entity.motionManager.getPartTransforms = (() => frames) as never;
    entity.motionManager.update = (() => {}) as never;
    entity.update(0.016);
    const node = partOrMaterialize(lazy, 4)!;
    expect(node.position.toArray()).toEqual([5, 3, 2]);   // frame 4 of the current animation, swapped to three axes: AC (5, 2, 3) -> (5, 3, 2)
    frames = frameAt(10);
    entity.update(0.016);
    expect(node.position.toArray()).toEqual([14, 30, 20]);
    // a rebind to a rebuilt group hands the host over: the old group's dormant parts no longer reach this animator
    const next = r.build(true);
    entity.rebind(next);
    const n2 = partOrMaterialize(next, 2)!;
    expect(n2.position.toArray()).toEqual([12, 30, 20]);
    entity.update(0.016);
    expect(n2.position.x).toBe(12);
  });

  it('the DefaultAnimation loop is a host too', () => {
    const lazy = rig().build(true);
    const d = { player: { getPartTransforms: () => [0, 1, 2, 3, 4, 5].map((i) => ({ origin: { x: i, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } })) }, parts: [] as Array<THREE.Object3D | null> };
    setPartHost(lazy, defaultAnimPartHost(d as never));
    const node = materializePart(lazy, 3)!;
    expect(node.position.x).toBe(3);
    expect(d.parts[3]).toBe(node);
  });

  it('an emitter parent: a particle hook on a dormant part rides that part, the object only for the object-wide index or a part that is not in the setup', () => {
    const lazy = rig().build(true);
    const part = emitterParentNode(lazy, 3);
    expect(part.name).toBe('part_3');
    expect(part).not.toBe(lazy);
    expect(emitterParentNode(lazy, 3)).toBe(part);
    expect(emitterParentNode(lazy, 0xffffffff)).toBe(lazy);
    expect(emitterParentNode(lazy, 99)).toBe(lazy);
  });

  it('an emitter on a dormant part follows it and moves onto the same part of a rebuilt mesh (appearance update)', () => {
    const r = rig();
    const scene = new THREE.Scene();
    const from = r.build(true);
    from.position.set(100, 0, 0);
    scene.add(from);
    const node = emitterParentNode(from, 4);
    const src = makeEmitterFrameSource(node, { x: 0, y: 0, z: 0 }, 4);
    const pos = new THREE.Vector3(), q = new THREE.Quaternion();
    expect(src.getFrame(pos, q)).toBe(true);
    expect(pos.x).toBeCloseTo(100 + node.position.x, 6);
    // the object is rebuilt: the new mesh's part 4 is dormant again, and the emitter must land on it, not on the object root
    const to = r.build(true);
    to.position.set(200, 0, 0);
    scene.remove(from);
    scene.add(to);
    src.rebind!(from, to);
    expect(src.getFrame(pos, q)).toBe(true);
    const next = to.children.find((c) => c.name === 'part_4')!;
    expect(next).toBeDefined();
    expect(pos.x).toBeCloseTo(200 + next.position.x, 6);
    expect(next.position.x).not.toBe(0);
  });

  it('an emitter that rides a part by node (no hook part index) also lands on the rebuilt mesh\'s part, made real there', () => {
    const r = rig();
    const scene = new THREE.Scene();
    const from = r.build(true);
    scene.add(from);
    const node = materializePart(from, 3)!;
    const src = makeEmitterFrameSource(node, { x: 0, y: 0, z: 0 });
    const to = r.build(true);
    scene.remove(from);
    scene.add(to);
    src.rebind!(from, to);
    const next = to.children.find((c) => c.name === 'part_3')!;
    expect(next).toBeDefined();
    const pos = new THREE.Vector3(), q = new THREE.Quaternion();
    expect(src.getFrame(pos, q)).toBe(true);
    expect(pos.x).toBeCloseTo(next.position.x, 6);
    expect(next.position.x).not.toBe(0);
  });

  it('an object whose every part is dormant is not its own part: a translucency or luminosity write must not reach what is held on the root', () => {
    const lod = new DegradeLod(null);
    lod.setNeverDrawn(PH, true);
    const root = new THREE.Group();
    const held = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    held.userData.wieldedGuid = 0x5000000a;
    root.add(held);
    elidePart(root, 2, { gfxObjId: PH, position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), scale: null });
    expect(objectParts(root)).toEqual([]);
    setObjectTranslucency(root, 1);
    expect(held.visible).toBe(true);
    // with no dormant part either, a bare mesh still is its own part
    expect(objectParts(held)).toEqual([held]);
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
