/**
 * PERF.lod-material-share (2026-12-05, town-object-draw-submit spike) - a part's degrade level is built lazily
 * (DegradeLod.holderFor), long after its object's build scope closed, so MaterialFactory.getMaterial made one
 * fresh override material per level per object: 461 server-object draws (12 headings, classic preset, A9B4)
 * used per-object copies, almost all under `lod_1`..`lod_5`. SetupModelRenderer now builds each level inside a
 * scope tagged with the object's build signature, the part and the level, so identical objects draw the same
 * level materials while two parts of one object never share (three.js sorts opaque draws by material id first).
 * Drives the real SetupModelRenderer / DegradeLod / MaterialFactory / ObjectTranslucency code; only the
 * GfxObj mesh builder (one plain mesh per surface call) and the surface lookup are faked.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { DegradeLod, DegradeMode, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { disposeObjectTree, isSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { cellObjectBaseOf, setCellLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { setPartMaterialValue } from '../packages/renderer/src/models/PartMaterialState.js';
import { setObjectTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { applyViewerFade } from '../packages/renderer/src/scene/ViewerFade.js';
import { noteDatMiss } from '@ac/dat-parser/streaming/DatMiss.js';
import { Surface } from '@ac/dat-parser/file-types/Surface.js';

const SURFACE = 0x08000123;
const SETUP = 0x02000001;
const PART_A = 0x01000001, PART_B = 0x01000002;
const LOD_A1 = 0x01000011, LOD_B1 = 0x01000012;

function factory(): MaterialFactory {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mf = new MaterialFactory({ getFileData: () => null } as any, {} as any);
  const surface = Object.assign(Object.create(Surface.prototype), { type: 0x1, colorValue: 0xff808080, translucency: 0, luminosity: 0, diffuse: 1, origTextureId: 0, origPaletteId: 0 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mf as any).loadSurface = (id: number) => (id === SURFACE ? surface : null);
  return mf;
}

const palette = (seed: number) => Array.from({ length: 2048 }, (_, i) => (i * 2654435761 + seed) >>> 0);

function chain(infoId: number, base: number, lod1: number, threshold = 20): DegradeChain {
  const levels = [
    { gfxObjId: base, degradeMode: DegradeMode.Normal, minDist: 0, idealDist: threshold, maxDist: threshold },
    { gfxObjId: lod1, degradeMode: DegradeMode.Normal, minDist: threshold, idealDist: 5000, maxDist: 5000 },
    { gfxObjId: 0, degradeMode: DegradeMode.Normal, minDist: 3e38, idealDist: 3e38, maxDist: 3e38 },
  ];
  return { infoId, degrades: levels, levelIds: levels.map(l => l.gfxObjId), sortCenter: new THREE.Vector3() };
}

/** `sameGfx`: both parts are the same GfxObj (symmetric limbs): identical level ids and identical override keys, told apart only by part index. */
function world(sameGfx = false) {
  const mf = factory();
  // One mesh per surface call, the way ModelRenderer.createMesh builds a part (one material per call).
  const modelRenderer = {
    factory: mf,
    createMesh: (_id: number, tex?: Map<number, number>, pal?: number[]) => {
      const g = new THREE.Group();
      g.add(new THREE.Mesh(new THREE.BufferGeometry(), mf.getMaterial(SURFACE, undefined, tex, pal)));
      return g;
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sr = new SetupModelRenderer({ getFileData: () => null } as any, modelRenderer as any);
  const lod = new DegradeLod(null);
  lod.setChain(PART_A, chain(0x11000001, PART_A, LOD_A1));
  // Part 1 degrades earlier than part 0 (10 m vs 20 m, plus the 50 m Degrade Distance): a receding object crosses part 1 first.
  lod.setChain(PART_B, chain(0x11000002, PART_B, LOD_B1, 10));
  sr.setDegradeLod(lod);
  const setup = { parts: [PART_A, sameGfx ? PART_A : PART_B], placementFrames: new Map(), defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map() };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sr.loadSetupModel = () => setup as any;
  const scene = new THREE.Scene();
  const build = (pal: number[], x: number): THREE.Group => {
    const g = sr.createSetupMeshWithOverrides(SETUP, undefined, undefined, new Map([[0, new Map([[1, 2]])], [1, new Map([[1, 2]])]]), pal)!;
    g.position.set(x, 0, 0);
    scene.add(g);
    return g;
  };
  /** Update the degrade levels for a viewer `distance` m out on +z (level 1 from 70 m: the 20 m threshold plus the 50 m Degrade Distance preference). */
  const view = (distance: number) => {
    scene.updateMatrixWorld(true);
    lod.updateParts(new THREE.Vector3(0, 0, distance), scene);
  };
  return { mf, sr, lod, build, view, modelRenderer };
}

/** The meshes of part `partIndex`'s level-`level` holder. */
function holderMeshes(g: THREE.Object3D, partIndex: number, level: number): THREE.Mesh[] {
  const holder = g.getObjectByName(`part_${partIndex}`)!.getObjectByName(`lod_${level}`)!;
  const out: THREE.Mesh[] = [];
  holder.traverse(o => { if ((o as THREE.Mesh).isMesh) out.push(o as THREE.Mesh); });
  return out;
}
const matOf = (m: THREE.Mesh) => m.material as THREE.Material;
const idOf = (m: THREE.Material) => (m as unknown as { id: number }).id;

describe('PERF.lod-material-share - degrade level meshes draw the shared override materials', () => {
  it('two identical objects at degrade level 1 draw the same material instances (identity), marked shared', () => {
    const { build, view } = world();
    const a = build(palette(1), 0);
    const b = build(palette(1), 10);
    view(100);
    for (const part of [0, 1]) {
      const ma = holderMeshes(a, part, 1).map(matOf);
      const mb = holderMeshes(b, part, 1).map(matOf);
      expect(ma.length).toBeGreaterThan(0);
      expect(mb).toEqual(ma);
      for (const m of ma) expect(isSharedMaterial(m)).toBe(true);
    }
  });

  it('two parts of one object never share a level material, and keep their build order (the draw order)', () => {
    const { build, view } = world(true); // identical GfxObj, level GfxObj, overrides and palette: only the part index differs
    const a = build(palette(2), 0);
    view(100);
    const m0 = matOf(holderMeshes(a, 0, 1)[0]);
    const m1 = matOf(holderMeshes(a, 1, 1)[0]);
    expect(m0).not.toBe(m1);
    expect(idOf(m0)).toBeLessThan(idOf(m1));
    // and a twin built later draws the same pair, not a mix
    const b = build(palette(2), 10);
    view(100);
    expect(matOf(holderMeshes(b, 0, 1)[0])).toBe(m0);
    expect(matOf(holderMeshes(b, 1, 1)[0])).toBe(m1);
  });

  it('a different palette is its own set', () => {
    const { build, view } = world();
    const a = build(palette(3), 0);
    const b = build(palette(4), 10);
    view(100);
    expect(matOf(holderMeshes(b, 0, 1)[0])).not.toBe(matOf(holderMeshes(a, 0, 1)[0]));
  });

  it('a translucency fade on one object copies its level materials and never touches its twin', () => {
    const { build, view } = world();
    const a = build(palette(5), 0);
    const b = build(palette(5), 10);
    view(100);
    const shared = matOf(holderMeshes(a, 0, 1)[0]);
    expect(matOf(holderMeshes(b, 0, 1)[0])).toBe(shared);
    setObjectTranslucency(a, 0.6);
    const faded = matOf(holderMeshes(a, 0, 1)[0]);
    expect(faded).not.toBe(shared);
    expect(faded.opacity).toBeCloseTo(0.4, 6);
    expect(shared.opacity).toBe(1);
    expect(matOf(holderMeshes(b, 0, 1)[0])).toBe(shared);
    expect(matOf(holderMeshes(b, 0, 1)[0]).opacity).toBe(1);
  });

  it('a level built AFTER the object faded inherits the fade on a copy, not on the shared material', () => {
    const { build, view } = world();
    const near = build(palette(6), 0);   // 2 m from the viewer: level 0
    const far = build(palette(6), 10);   // 100 m: level 1 builds the shared set first
    near.position.z = 2; far.position.z = 100;
    view(0);
    const shared = matOf(holderMeshes(far, 0, 1)[0]);
    expect(near.getObjectByName('part_0')!.getObjectByName('lod_1')).toBeUndefined();
    setObjectTranslucency(near, 0.5);
    near.position.z = 100;           // now it degrades: lod_1 is built after the fade
    view(0);
    const inherited = matOf(holderMeshes(near, 0, 1)[0]);
    expect(inherited).not.toBe(shared);
    expect(inherited.opacity).toBeCloseTo(0.5, 6);
    expect(shared.opacity).toBe(1);
    expect(matOf(holderMeshes(far, 0, 1)[0])).toBe(shared);
  });

  it('a viewer fade (clone) on one object leaves the shared level material alone', () => {
    const { build, view } = world();
    const a = build(palette(7), 0);
    const b = build(palette(7), 10);
    view(100);
    const shared = matOf(holderMeshes(a, 1, 1)[0]);
    applyViewerFade(a, 0.5);
    expect(matOf(holderMeshes(a, 1, 1)[0])).not.toBe(shared);
    expect(shared.opacity).toBe(1);
    expect(matOf(holderMeshes(b, 1, 1)[0])).toBe(shared);
  });

  // Scope: ids follow part index for a family's FIRST reach of a level, whatever order its first object crossed its parts in. A set
  // later swept (unused warmed sets go with the 60 s sweep) or missed during the warm (a streamed DAT not resident) is rebuilt above
  // the survivors, as on main, where each object's order was crossing-dependent too; this test does not claim more.
  it('draw order: on a family\'s first reach of a level a twin draws its level materials in part order, however the first object crossed its parts', () => {
    const { build, view } = world();
    const a = build(palette(8), 0);
    view(65);   // part 1 (10 m threshold) is at lod_1, part 0 (20 m) still at level 0: part 1's level is reached first
    expect(a.getObjectByName('part_1')!.getObjectByName('lod_1')).toBeDefined();
    expect(a.getObjectByName('part_0')!.getObjectByName('lod_1')).toBeUndefined();
    view(100);  // now part 0 follows
    const b = build(palette(8), 10);
    view(100);  // b crosses both parts in one pass, part 0 first
    const ids = (g: THREE.Object3D) => [0, 1].map(part => idOf(matOf(holderMeshes(g, part, 1)[0])));
    expect(ids(a)[0]).toBeLessThan(ids(a)[1]);
    expect(ids(b)[0]).toBeLessThan(ids(b)[1]);
    expect(matOf(holderMeshes(b, 0, 1)[0])).toBe(matOf(holderMeshes(a, 0, 1)[0]));
    expect(matOf(holderMeshes(b, 1, 1)[0])).toBe(matOf(holderMeshes(a, 1, 1)[0]));
  });

  it('a warm build that meets a DAT miss makes no set, and its dropped meshes\' owned materials are disposed', () => {
    const { mf, build, view, modelRenderer } = world();
    const warmed: THREE.Material[] = [];
    let disposed = 0;
    let missed = false;
    const make = modelRenderer.createMesh;
    modelRenderer.createMesh = (id: number, tex?: Map<number, number>, pal?: number[]) => {
      const g = make(id, tex, pal);
      if (id === LOD_A1 && !missed) {   // part 0's level GfxObj, first built as part 1's warm companion
        missed = true;
        noteDatMiss();
        g.traverse(o => {
          if (!(o as THREE.Mesh).isMesh) return;
          const m = matOf(o as THREE.Mesh);
          warmed.push(m);
          m.addEventListener('dispose', () => { disposed++; });
        });
      }
      return g;
    };
    const a = build(palette(12), 0);
    const sets = mf.objectSetCount;
    view(65);   // part 1 reaches lod_1 first: part 0's level is built for its materials only, and misses
    expect(missed).toBe(true);
    expect(warmed.length).toBeGreaterThan(0);
    expect(a.getObjectByName('part_0')!.getObjectByName('lod_1')).toBeUndefined();
    for (const m of warmed) expect(isSharedMaterial(m)).toBe(false);   // no set was made for the missed build
    expect(mf.objectSetCount).toBe(sets + 1);                           // part 1's own set only
    expect(disposed).toBe(warmed.length);                               // the dropped warm meshes did not leak their materials
  });

  it('lifetime: tearing one twin down leaves the shared level material; the sweep frees it once no twin draws it', () => {
    const { mf, build, view } = world();
    const a = build(palette(9), 0);
    const b = build(palette(9), 10);
    view(100);
    const shared = matOf(holderMeshes(a, 0, 1)[0]);
    expect(matOf(holderMeshes(b, 0, 1)[0])).toBe(shared);
    let disposed = 0;
    shared.addEventListener('dispose', () => { disposed++; });
    disposeObjectTree(a);
    expect(disposed).toBe(0);
    const liveOf = (g: THREE.Object3D): Set<THREE.Material> => {
      const live = new Set<THREE.Material>();
      g.traverse(o => { if ((o as THREE.Mesh).isMesh) live.add((o as THREE.Mesh).material as THREE.Material); });
      return live;
    };
    mf.sweep(liveOf(b));
    expect(disposed).toBe(0);
    mf.sweep(new Set());
    expect(disposed).toBe(1);
  });

  it('cell lighting on a level built later swaps in a variant of the shared material and never writes the shared one', () => {
    const { build, view } = world();
    const a = build(palette(10), 0);
    const b = build(palette(10), 10);
    a.position.z = 2; b.position.z = 100;
    view(0);
    const shared = matOf(holderMeshes(b, 0, 1)[0]) as THREE.MeshLambertMaterial;
    const state = (m: THREE.MeshLambertMaterial): string => {
      let userData = '?';
      try { userData = JSON.stringify(m.userData); } catch { /* a non-JSON value: keys only below */ }
      return JSON.stringify([m.emissive.getHex(), m.color.getHex(), m.opacity, m.transparent, Object.keys(m.userData).sort(), userData]);
    };
    const before = state(shared);
    setCellLighting(a, true, true);      // a stands in a cell while still at level 0
    a.position.z = 100;
    view(0);                             // its lod_1 is built under the cell light set (inheritPartState)
    const variant = matOf(holderMeshes(a, 0, 1)[0]);
    expect(variant).not.toBe(shared);
    expect(cellObjectBaseOf(variant)).toBe(shared);
    expect(isSharedMaterial(variant)).toBe(true);
    expect(matOf(holderMeshes(b, 0, 1)[0])).toBe(shared);
    expect(state(shared)).toBe(before);  // the shared base was never written
    setCellLighting(a, false, true);     // leaving the cell lands back on the shared base
    expect(matOf(holderMeshes(a, 0, 1)[0])).toBe(shared);
    expect(state(shared)).toBe(before);
  });

  it('a script luminosity set on the part before its level is built lands on a copy, not on the shared material', () => {
    const { build, view } = world();
    const a = build(palette(11), 0);
    const b = build(palette(11), 10);
    a.position.z = 2; b.position.z = 100;
    view(0);
    const shared = matOf(holderMeshes(b, 0, 1)[0]) as THREE.MeshLambertMaterial;
    const before = shared.emissive.getHex();
    setPartMaterialValue('luminous', a.getObjectByName('part_0')!, 0.8);
    a.position.z = 100;
    view(0);
    const own = matOf(holderMeshes(a, 0, 1)[0]) as THREE.MeshLambertMaterial;
    expect(own).not.toBe(shared);
    expect(own.emissive.getHex()).not.toBe(before);
    expect(shared.emissive.getHex()).toBe(before);
    expect(matOf(holderMeshes(b, 0, 1)[0])).toBe(shared);
  });

  it('an object with no override materials builds its levels as before (no signature, no scope)', () => {
    const { sr, lod } = world();
    const g = sr.createSetupMeshWithOverrides(SETUP)!;
    const scene = new THREE.Scene(); scene.add(g);
    expect(g.userData.acObjectBuildSig).toBeUndefined();
    scene.updateMatrixWorld(true);
    lod.updateParts(new THREE.Vector3(0, 0, 100), scene);
    expect(holderMeshes(g, 0, 1).length).toBeGreaterThan(0);
  });
});
