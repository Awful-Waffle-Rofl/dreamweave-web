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
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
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
