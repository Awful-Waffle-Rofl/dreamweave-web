/**
 * DreamWeave perf (retail gap 7): a far building's interior is not drawn from outside.
 *
 * Retail draws a building's interior from outdoors only through the doorway polygons of its building part's CURRENT
 * degrade level (RenderDeviceD3D::DrawBuilding @ 0059f2a0 -> CPhysicsPart::Draw(part 0, portals only) ->
 * DrawMeshInternal @ 0059f360 -> BSPPORTAL::portal_draw_portals_only @ 0053d870 -> PView::DrawPortal @ 005a5ab0).
 * Most buildings keep portal nodes only at level 0, so their interiors stop at level 0's range plus the Degrade
 * Distance preference; a few (Arwic 0x0100228b) keep them one level further.
 *
 * What these pin is what the doorway gate RECEIVES from the real DAT buildings: the record the streamer builds
 * (resolveBuildingInteriorLod: which levels keep a portal node, the sort centre, the chain), and what
 * applySurfaceCellVisibility does with it at measured distances, through the real DegradeLod level pick. The
 * expected thresholds are computed by hand from the DAT's own numbers (GfxObjDegradeInfo get_degrade @ 0051e4b0:
 * level L holds while max(0, dist - DegradeDistance) < ideal + (max - ideal) * bias for bias >= 0, ideal +
 * (ideal - min) * bias below), never from selectDegradeLevel, so a wrong pick cannot agree with itself.
 * The chain 0x01000827 (Holtburg, 8 portals): L0 [18/24/48] has portal nodes, L1 [24/48/64] and L2 [192/390/390]
 * have none, L3 is the null level; 0x0100228b (Arwic): L1 holds 3 portal nodes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.js';
import { applySurfaceCellVisibility, buildBuildingGates, interiorLodShown, type BuildingGate, type SurfaceCellBlock, type SurfaceView } from '../packages/renderer/src/world/buildingCells.js';
import { resolveBuildingGatePolys } from '../packages/renderer/src/world/LandblockObjectStreamer.js';
import { DegradeLod, INVALID_DID, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { SceneryInstancer } from '../packages/renderer/src/terrain/SceneryInstancer.js';
import { SceneryInstancePool } from '../packages/renderer/src/terrain/SceneryInstancePool.js';
import { PLACEMENT_RESTING } from '../packages/renderer/src/models/SetupModelGroup.js';
import { resolveBuildingInteriorLod } from '../packages/renderer/src/dreamweave/world/farBuildingInterior.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const HAVE_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

interface Found {
  gates: BuildingGate[];
  punches: { visible: boolean }[];
  meshes: Map<number, { visible: boolean }>;
  /** the building's far-interior record as the streamer would attach it */
  lod: NonNullable<BuildingGate['interiorLod']>;
}

describe.skipIf(!HAVE_DATS)('far building interior (retail gap 7)', () => {
  let degradeLod: DegradeLod;
  let load: (block: number, part0: number) => Found;

  beforeAll(async () => {
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const mr = new ModelRenderer(portalDb, mf);
    const smr = new SetupModelRenderer(portalDb, mr);
    degradeLod = new DegradeLod(portalDb);
    load = (block, part0) => {
      const info = new LandblockInfo(new DatReader(cellDb.getFileData((((block << 16) >>> 0) | 0xfffe) >>> 0)!));
      const ox = ((block >>> 8) & 0xff) * 192, oy = (block & 0xff) * 192;
      const deps = { setupModels: smr, models: mr, warn: { warn: () => {} } };
      // a building's model is a Setup (0x02......) or, for a few, the GfxObj itself (0x01......): only a Setup is read as one
      const b = info.buildings.find((x) => (x.modelId >>> 24) === 0x02 ? smr.loadSetupModel(x.modelId)?.parts[0] === part0 : x.modelId === part0);
      if (!b) throw new Error(`no building with part 0 0x${part0.toString(16)} in block 0x${block.toString(16)}`);
      const resolved = resolveBuildingGatePolys(b, ox, oy, deps as never);
      const punches: { visible: boolean }[] = [];
      const gates = buildBuildingGates(b.portals, resolved.gatePolys, info.numCells, () => { const p = { visible: true }; punches.push(p); return p; });
      const lod = resolveBuildingInteriorLod(b, ox, oy, { setupModels: smr, models: mr, chainFor: (id) => degradeLod.chainFor(id) });
      if (!lod) throw new Error('no far-interior record');
      for (const g of gates) g.interiorLod = lod;
      const meshes = new Map<number, { visible: boolean }>();
      for (const g of gates) for (const c of g.cells) meshes.set(c, { visible: true });
      return { gates, punches, meshes, lod };
    };
  });
  afterAll(() => { degradeLod.forceLevel = -1; });

  /** Every plane accepts everything: the frustum is not what these tests are about. */
  const openFrustum = (): SurfaceView['frustum'] => Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 0, d: 1 }));

  /**
   * A viewpoint on the enterable side of the building's first doorway polygon, straight out from its centre, at `dist` metres
   * (3-D) from part 0's sort centre. The distance is solved by bisection along the polygon normal (monotone this far out).
   */
  function viewpointAt(f: Found, dist: number): { x: number; y: number; z: number } {
    const poly = f.gates.find((g) => g.polys.length > 0)!.polys[0];
    const s = poly.requirePositive ? 1 : -1;
    const at = (t: number) => ({ x: poly.center.x + s * poly.plane.nx * t, y: poly.center.y + s * poly.plane.ny * t, z: poly.center.z + s * poly.plane.nz * t });
    const d = (t: number) => { const p = at(t); return Math.hypot(p.x - f.lod.cx, p.y - f.lod.cy, p.z - f.lod.cz) * f.lod.invScale; };
    let lo = 0, hi = 2000;
    expect(d(hi)).toBeGreaterThan(dist);
    expect(d(lo)).toBeLessThan(dist);
    for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2; if (d(mid) < dist) lo = mid; else hi = mid; }
    const p = at(hi);
    expect(Math.hypot(p.x - f.lod.cx, p.y - f.lod.cy, p.z - f.lod.cz) * f.lod.invScale).toBeCloseTo(dist, 3);
    return p;
  }

  /** The surface-cell pass for one viewpoint with the rule at `prefs`; answers whether every cell of the building draws, and whether the punch of the doorway the viewpoint faces (the first gate with a polygon) shows. A building has several doorways on different faces, so "every punch" is not a fact about one viewpoint. */
  function pass(f: Found, vp: { x: number; y: number; z: number }, rule: boolean, prefs: { degradeDistance: number; adaptiveDegradeBias: number }): { cellsDrawn: boolean; punchesShown: boolean } {
    degradeLod.setPrefs({ ...prefs, adaptiveDegrade: false });
    const view: SurfaceView = {
      viewpoints: [vp], frustum: openFrustum(),
      ...(rule ? { interiorLevel: (chain, distance) => degradeLod.levelFor(chain, distance) } : {}),
    };
    const block: SurfaceCellBlock<{ visible: boolean }> = { meshes: f.meshes, stabSet: new Set(f.meshes.keys()), gates: f.gates };
    applySurfaceCellVisibility(new Map([[1, block]]), -1, new Set(), view);
    const faced = f.gates.find((g) => g.polys.length > 0)!;
    return { cellsDrawn: [...f.meshes.values()].every((m) => m.visible), punchesShown: !!(faced.punch as { visible: boolean } | null)?.visible };
  }
  const DEFAULT = { degradeDistance: 50, adaptiveDegradeBias: 1 };
  const CLASSIC = { degradeDistance: 25, adaptiveDegradeBias: -0.5 };
  const HIGH = { degradeDistance: 100, adaptiveDegradeBias: 1 };

  describe('Holtburg building 0x01000827 (level 0 only has portal nodes)', () => {
    let f: Found;
    beforeAll(() => { f = load(0xa9b4, 0x01000827); });

    it('the gate record names the levels with portal nodes, taken from the DAT: level 0 only, the null level last', () => {
      expect(f.lod.chain.levelIds.map((id) => id !== 0)).toEqual([true, true, true, false]);
      expect(f.lod.levelHasPortals).toEqual([true, false, false, false]);
      expect(f.lod.invScale).toBeCloseTo(1, 5);
      expect(f.gates.length).toBeGreaterThan(0);
      expect(f.gates.every((g) => g.interiorLod === f.lod)).toBe(true);
    });

    it('the part 0 sort centre in the record is the DAT sort centre through the building frame (it sits inside the doorway-bearing shell, within 40 m of every doorway)', () => {
      for (const g of f.gates) for (const p of g.polys) {
        expect(Math.hypot(p.center.x - f.lod.cx, p.center.y - f.lod.cy, p.center.z - f.lod.cz)).toBeLessThan(40);
      }
    });

    it('the record\'s sort centre is the DAT GfxObj\'s through the building frame: block (169, 180) + pos (57.5, 133.5, 66) turned 180 degrees about z', () => {
      // the level-0 sort centre in the DAT, part-local (x, up, z): (0.6828, 7.7505, -0.4661); a half turn negates its x and z, so the world point is
      // (32448 + 57.5 - 0.6828, 34560 + 133.5 + 0.4661, 66 + 7.7505), worked by hand from the dat numbers, not read back from the record
      expect(f.lod.chain.sortCenter.x).toBeCloseTo(0.6828, 3);
      expect(f.lod.chain.sortCenter.y).toBeCloseTo(7.7505, 3);
      expect(f.lod.chain.sortCenter.z).toBeCloseTo(-0.4661, 3);
      expect(f.lod.cx).toBeCloseTo(32448 + 57.5 - 0.6828, 2);
      expect(f.lod.cy).toBeCloseTo(34560 + 133.5 + 0.4661, 2);
      expect(f.lod.cz).toBeCloseTo(66 + 7.7505, 2);
    });

    it('retail default prefs (Degrade Distance 50, bias 1): the interior draws to 98 m (50 + max 48) and not past it', () => {
      for (const [dist, drawn] of [[60, true], [97.5, true], [98.5, false], [150, false], [400, false]] as const) {
        const r = pass(f, viewpointAt(f, dist), true, DEFAULT);
        expect([dist, r.cellsDrawn, r.punchesShown]).toEqual([dist, drawn, drawn]);
      }
    });

    it('Classic prefs (Degrade Distance 25, bias -0.5): the range is 25 + (24 - 6 * 0.5) = 46 m; High (100, 1) reaches 148 m', () => {
      expect(pass(f, viewpointAt(f, 45), true, CLASSIC).cellsDrawn).toBe(true);
      expect(pass(f, viewpointAt(f, 47), true, CLASSIC).cellsDrawn).toBe(false);
      expect(pass(f, viewpointAt(f, 147), true, HIGH).cellsDrawn).toBe(true);
      expect(pass(f, viewpointAt(f, 149), true, HIGH).cellsDrawn).toBe(false);
    });

    it('with the rule off the doorway cells draw at any distance (the old behaviour, side + frustum only)', () => {
      expect(pass(f, viewpointAt(f, 400), false, DEFAULT).cellsDrawn).toBe(true);
      expect(pass(f, viewpointAt(f, 400), false, DEFAULT).punchesShown).toBe(true);
    });

    it('a forced degrade level 0 (Render::force_level) and disabled degrades (the Map View) keep the interior at any distance, as retail does', () => {
      degradeLod.forceLevel = 0;
      expect(pass(f, viewpointAt(f, 400), true, DEFAULT).cellsDrawn).toBe(true);
      degradeLod.forceLevel = -1;
      degradeLod.disabled = true;
      expect(pass(f, viewpointAt(f, 400), true, DEFAULT).cellsDrawn).toBe(true);
      degradeLod.disabled = false;
      expect(pass(f, viewpointAt(f, 400), true, DEFAULT).cellsDrawn).toBe(false);
    });

    it('a viewpoint behind a doorway keeps that doorway closed, rule on or off (the side test is untouched)', () => {
      const poly = f.gates.find((g) => g.polys.length > 0)!.polys[0];
      const s = poly.requirePositive ? -1 : 1; // the wrong side
      const vp = { x: poly.center.x + s * poly.plane.nx * 20, y: poly.center.y + s * poly.plane.ny * 20, z: poly.center.z + s * poly.plane.nz * 20 };
      // the doorway faced from behind is closed by the side test, with the rule on or off (a doorway on another face of the building may be open from here)
      expect(pass(f, vp, true, DEFAULT).punchesShown).toBe(false);
      expect(pass(f, vp, false, DEFAULT).punchesShown).toBe(false);
    });

    it('interiorLodShown is true with no record, with no level pick, and with no viewpoint', () => {
      const vp = viewpointAt(f, 400);
      const pick = (c: Parameters<NonNullable<SurfaceView['interiorLevel']>>[0], d: number) => degradeLod.levelFor(c, d);
      expect(interiorLodShown(null, { viewpoints: [vp], frustum: [], interiorLevel: pick })).toBe(true);
      expect(interiorLodShown(f.lod, { viewpoints: [vp], frustum: [] })).toBe(true);
      expect(interiorLodShown(f.lod, { viewpoints: [], frustum: [], interiorLevel: pick })).toBe(true);
      degradeLod.setPrefs({ ...DEFAULT, adaptiveDegrade: false });
      expect(interiorLodShown(f.lod, { viewpoints: [vp], frustum: [], interiorLevel: pick })).toBe(false);
    });
  });

  describe('Arwic building 0x0100228b (level 1 keeps portal nodes)', () => {
    let f: Found;
    beforeAll(() => { f = load(0xc6a9, 0x0100228b); });

    it('the gate record keeps level 1: [true, true, false, false] (L1 holds 3 portal nodes in the DAT)', () => {
      expect(f.lod.levelHasPortals).toEqual([true, true, false, false]);
    });

    it('default prefs: level 0 to 98 m, level 1 (24/48/64: 50 + 48 + 16 = 114 m) keeps the interior to 114 m, level 2 has none', () => {
      for (const [dist, drawn] of [[90, true], [105, true], [113.5, true], [114.5, false], [200, false]] as const) {
        expect([dist, pass(f, viewpointAt(f, dist), true, DEFAULT).cellsDrawn]).toEqual([dist, drawn]);
      }
    });
  });
});

/**
 * The record for a Setup building, from synthetic DAT-shaped parts (no dats needed): what part 0 is, where it sits in the building's frame, and what turning
 * the building does to the sort centre. The expected world points are worked by hand from the numbers below, in AC coordinates (x east, y north, z up; a
 * quaternion about z by +90 degrees turns +x into +y), never read back from the record.
 */
describe('far building interior: a Setup building built from synthetic parts', () => {
  const SETUP = 0x02000a00, P0 = 0x01000a00, P0L1 = 0x01000a01, P1 = 0x01000b00;
  const ident = { w: 1, x: 0, y: 0, z: 0 };
  const gfxOf = (hasPortal: boolean) => ({
    drawingBSP: { rootNode: { inPortals: hasPortal ? [{ portalIndex: 0, polygonId: 7 }] : [] } },
    polygonMap: new Map([[7, { vertexIndices: [0, 1, 2] }]]),
    vertexArray: { vertices: new Map() },
  });
  /** A fresh chain per case: levelsWithPortals caches per chain object. Level 0 [18/24/48], level 1 [24/48/64], then the null level; sort centre (0, 5, 0) three part-local = AC (0, 0, 5). */
  const makeChain = (): DegradeChain => ({
    infoId: 0x11000a00,
    degrades: [
      { gfxObjId: P0, degradeMode: 1, minDist: 18, idealDist: 24, maxDist: 48 },
      { gfxObjId: P0L1, degradeMode: 1, minDist: 24, idealDist: 48, maxDist: 64 },
      { gfxObjId: INVALID_DID, degradeMode: 1, minDist: 192, idealDist: 390, maxDist: 390 },
    ] as never,
    levelIds: [P0, P0L1, INVALID_DID],
    sortCenter: new THREE.Vector3(0, 5, 0),
  });
  /** Part 0 at (3, -2, 1) in the building's frame; part 1 (the doorway part in the second case) at (-10, 0, 0). */
  const setup = {
    parts: [P0, P1],
    placementFrames: new Map([[PLACEMENT_RESTING, { frames: [{ origin: { x: 3, y: -2, z: 1 }, orientation: ident }, { origin: { x: -10, y: 0, z: 0 }, orientation: ident }] }]]),
    defaultScale: [], parentIndex: [],
  };
  const loadSetupModel = (id: number) => (id === SETUP ? setup : null) as never;
  const building = (yawDeg: number) => {
    const h = (yawDeg * Math.PI) / 360;
    return { modelId: SETUP, frame: { origin: { x: 100, y: 200, z: 10 }, orientation: { w: Math.cos(h), x: 0, y: 0, z: Math.sin(h) } }, portals: [] } as never;
  };
  const depsFor = (chain: DegradeChain, portalAtLevel0Of: number) => ({
    setupModels: { loadSetupModel } as never,
    models: { loadGfxObj: (id: number) => (id === portalAtLevel0Of ? gfxOf(true) : gfxOf(false)) as never } as never,
    chainFor: (id: number) => (id === P0 ? chain : null),
  });

  it('part 0 is the Setup\'s first part and its placement frame moves the sort centre: turned 0 / 90 / 180 / 270 degrees about z the point is (103, 198), (102, 203), (97, 202), (98, 197) at z 16', () => {
    // part 0 origin (3, -2, 1) + sort centre (0, 0, 5) = (3, -2, 6) in the building's frame, turned by the building, then + the building origin (100, 200, 10)
    for (const [yaw, x, y] of [[0, 103, 198], [90, 102, 203], [180, 97, 202], [270, 98, 197]] as const) {
      const lod = resolveBuildingInteriorLod(building(yaw), 0, 0, depsFor(makeChain(), P0))!;
      expect([yaw, lod.cx, lod.cy, lod.cz].map((v) => Math.round(v * 1e3) / 1e3)).toEqual([yaw, x, y, 16]);
    }
    // the landblock's world offset adds to the building origin in x and y only
    const off = resolveBuildingInteriorLod(building(90), 192 * 3, 192 * 5, depsFor(makeChain(), P0))!;
    expect([off.cx, off.cy, off.cz].map((v) => Math.round(v * 1e3) / 1e3)).toEqual([192 * 3 + 102, 192 * 5 + 203, 16]);
  });

  it('the record holds Float32 values (the pool measures from Float32 centres, so the gate must too): a building turned 37 degrees, with a world offset, hands the gate Float32-exact cx, cy, cz and invScale', () => {
    const lod = resolveBuildingInteriorLod(building(37), 192 * 3, 192 * 5, depsFor(makeChain(), P0))!;
    for (const v of [lod.cx, lod.cy, lod.cz, lod.invScale]) expect(v).toBe(Math.fround(v));
    // control: the same point in double precision is off the Float32 grid, so the assertion above can fail
    const c = Math.cos((37 * Math.PI) / 180), sn = Math.sin((37 * Math.PI) / 180);
    const exact = 3 * c + 2 * sn + 100 + 192 * 3;
    expect(exact).not.toBe(Math.fround(exact));
  });

  it('a Setup whose part 0 is NOT the doorway part gets no record (retail draws part 0 only, and its level 0 has no portal node: the gates stay unlimited)', () => {
    expect(resolveBuildingInteriorLod(building(0), 0, 0, depsFor(makeChain(), P1))).toBeNull();
    // and with the doorway in part 0 the record names part 0's levels only: [true, false, false] (level 1 has none, the null level never does)
    expect(resolveBuildingInteriorLod(building(0), 0, 0, depsFor(makeChain(), P0))!.levelHasPortals).toEqual([true, false, false]);
  });

  it('the gate\'s pick and the pooled exterior\'s pick agree for a turned Setup building, ring after ring, to the millimetre around the switch', () => {
    for (const yaw of [0, 37, 90, 211]) {
      const chain = makeChain();
      const record = resolveBuildingInteriorLod(building(yaw), 192, 192 * 2, depsFor(chain, P0))!;
      const lod = new DegradeLod(null);
      lod.setChain(P0, chain); lod.setChain(P0L1, null); lod.setChain(P1, null);
      lod.setPrefs({ degradeDistance: 50, adaptiveDegrade: false, adaptiveDegradeBias: 1 });
      const mesh = (): THREE.Group => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshLambertMaterial())); return g; };
      const pool = new SceneryInstancePool(new SceneryInstancer({ createMesh: mesh }, { loadSetupModel }), 'bldginst', () => {}, () => {}, { lod, partDistanceOnly: true });
      // the building's world matrix as the streamer composes it: three (X, Y, Z) = (ox + x, z, oz + y), quaternion (-x, -z, -y, w)
      const h = (yaw * Math.PI) / 360;
      const q = { w: Math.cos(h), z: Math.sin(h) };
      pool.addBlock(1, [{ objId: SETUP, matrix: new THREE.Matrix4().compose(new THREE.Vector3(192 + 100, 10, 192 * 2 + 200), new THREE.Quaternion(0, -q.z, 0, q.w), new THREE.Vector3(1, 1, 1)) }]);
      const frustum: never[] = [];
      let shell0 = 0, far = 0;
      const check = (bearing: number, r: number): void => {
        // a viewer r metres from the record's sort centre on this bearing, 1.7 m above it
        const vp = { x: record.cx + Math.cos(bearing) * r, y: record.cy + Math.sin(bearing) * r, z: record.cz + 1.7 };
        pool.updateLod(new THREE.Vector3(vp.x, vp.z, vp.y));
        const shellLevel0 = pool.levelCensusFor(P0)![0] === 1;
        const shown = interiorLodShown(record, { viewpoints: [vp], frustum, interiorLevel: (c, d) => lod.levelFor(c, d) });
        expect(shown, `yaw ${yaw} bearing ${bearing.toFixed(2)} r ${r.toFixed(4)}`).toBe(shellLevel0);
        if (shellLevel0) shell0++; else far++;
      };
      for (let b = 0; b < 6.28; b += 0.7) for (let r = 60; r <= 130; r += 0.5) check(b, r);
      for (let b = 0.3; b < 6.28; b += 1.9) { for (let r = 96.5; r <= 99.5; r += 0.001) check(b, r); }
      expect(shell0).toBeGreaterThan(50);
      expect(far).toBeGreaterThan(50);
    }
  });

  it('setPartDistanceOnly(false) restores the land-cell pick (so a screenshot can show the old switch distance), and setPartDistanceOnly(true) puts the shared rule back', () => {
    const chain = makeChain();
    const record = resolveBuildingInteriorLod(building(37), 192, 192 * 2, depsFor(chain, P0))!;
    const lod = new DegradeLod(null);
    lod.setChain(P0, chain); lod.setChain(P0L1, null); lod.setChain(P1, null);
    lod.setPrefs({ degradeDistance: 50, adaptiveDegrade: false, adaptiveDegradeBias: 1 });
    const mesh = (): THREE.Group => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshLambertMaterial())); return g; };
    const pool = new SceneryInstancePool(new SceneryInstancer({ createMesh: mesh }, { loadSetupModel }), 'bldginst', () => {}, () => {}, { lod, partDistanceOnly: true });
    const h = (37 * Math.PI) / 360;
    pool.addBlock(1, [{ objId: SETUP, matrix: new THREE.Matrix4().compose(new THREE.Vector3(192 + 100, 10, 192 * 2 + 200), new THREE.Quaternion(0, -Math.sin(h), 0, Math.cos(h)), new THREE.Vector3(1, 1, 1)) }]);
    const level0At = (r: number): boolean => {
      pool.updateLod(new THREE.Vector3(record.cx + r, record.cz + 1.7, record.cy));
      return pool.levelCensusFor(P0)![0] === 1;
    };
    const ring = (): boolean[] => { const out: boolean[] = []; for (let r = 80; r <= 120; r += 0.25) out.push(level0At(r)); return out; };
    expect(pool.partDistanceOnlyOn).toBe(true);
    const shared = ring();
    pool.setPartDistanceOnly(false);
    expect(pool.partDistanceOnlyOn).toBe(false);
    const landCell = ring();
    // the land-cell rule measures from the cell centre, not the part: the two rules switch at different distances on this line
    expect(landCell.filter((v, i) => v !== shared[i]).length).toBeGreaterThan(2);
    pool.setPartDistanceOnly(true);
    expect(ring()).toEqual(shared);
  });
});
