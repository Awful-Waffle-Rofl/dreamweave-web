/**
 * PERF.elide-never-drawn-parts (`?elideparts=`) on the REAL human Setup and dat: the pixels cannot change.
 *
 * "Pixel identical" is pinned at the draw list: for a human built with and without dormant parts, the meshes that can
 * produce a pixel (visible, with every ancestor visible, at an opacity above 0) are the same set at every distance
 * and degrade distance, with Map View's DisableDegrades and a forced level, and across an appearance swap that turns a
 * placeholder into a real part and a real part into a placeholder. The one thing the old build drew that the new one
 * does not is the placeholder's own triangle, and that is fully translucent (surface 0x08000015, type 0x14,
 * translucency 1): the test asserts every extra mesh in the old arm has opacity 0.
 * The materialized part is checked to stand exactly where the old build's part stood after the same animation.
 * Skipped without the dats (ACJS_DAT_DIR).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { MaterialFactory, surfaceMaterialState } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { PLACEMENT_RESTING } from '../packages/renderer/src/models/SetupModelGroup.js';
import { elidedPartIndices } from '../packages/renderer/src/models/ElidedParts.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { emitterParentNode } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { elidePart, partOrMaterialize } from '../packages/renderer/src/models/ElidedParts.js';
import { EXAMINE_HEADING_DEG, examineCameraPosition, headingToModelYaw } from '../packages/renderer/src/ui/CreatureViewCamera.js';
import { cloneForExamine } from '../packages/renderer/src/ui/examineFigureBase.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const HUMAN = 0x02000001;
const PLACEHOLDER = 0x010001ec;
const BODY_PART = 0x0100004e; // human part 0
const HUMAN_PLACEHOLDERS = Array.from({ length: 17 }, (_, i) => 17 + i);

interface Arm { smr: SetupModelRenderer; lod: DegradeLod; model: ModelRenderer }

function arm(portal: DatDatabase): Arm {
  const mf = new MaterialFactory(portal, new TextureManager(portal));
  const model = new ModelRenderer(portal, mf);
  const smr = new SetupModelRenderer(portal, model);
  const lod = new DegradeLod(portal);
  smr.setDegradeLod(lod);
  return { smr, lod, model };
}

/** The meshes that can produce a pixel: visible, every ancestor up to the root visible, material opacity above 0. */
function drawn(root: THREE.Object3D): string[] {
  const out: string[] = [];
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    for (let q: THREE.Object3D | null = o; q; q = q.parent) if (!q.visible) return;
    const mat = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.Material;
    if (mat.opacity <= 0) return;
    let part = o; while (part.parent && part.parent !== root) part = part.parent;
    out.push(`${part.name}/${m.userData.surfaceId}/${m.geometry.index?.count ?? m.geometry.attributes.position.count}/${mat.transparent ? 't' : 'o'}`);
  });
  return out.sort();
}

describe.skipIf(!existsSync(DAT_PATHS.portal))('never-drawn parts on the real dat', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });

  it('judges the human placeholder never drawn, and an ordinary part, and the chains that would draw when degrades are disabled, not', () => {
    const lod = new DegradeLod(portal);
    expect(lod.neverDrawn(PLACEHOLDER)).toBe(true);
    expect(lod.neverDrawn(0x010008a8)).toBe(true);      // zero-range level over a fully translucent surface (0x080000dd, type 0x11)
    expect(lod.neverDrawn(BODY_PART)).toBe(false);
    // these chains never draw by distance either, but their level 0 is an opaque or clip-map surface that Map View
    // (DisableDegrades) draws: they must keep being built
    for (const id of [0x010028c7, 0x010028c6, 0x010028ca, 0x010028cb, 0x010028cd, 0x01002a65, 0x01002c11, 0x01004e0b]) {
      expect(lod.neverDrawn(id), id.toString(16)).toBe(false);
    }
  });

  it('the placeholder surface is fully translucent: opacity 0, blended, no depth write', () => {
    const st = surfaceMaterialState(0x14, 1, null);
    expect(st.opacity).toBe(0);
    expect(st.transparent).toBe(true);
    expect(st.depthWrite).toBe(false);
  });

  it('a human: 17 dormant parts, no mesh built for them, nothing registered with DegradeLod for them', () => {
    const on = arm(portal), off = arm(portal);
    const lazy = on.smr.createSetupMeshWithOverrides(HUMAN, PLACEMENT_RESTING, undefined, undefined, undefined, false, true, true)!;
    const full = off.smr.createSetupMeshWithOverrides(HUMAN, PLACEMENT_RESTING, undefined, undefined, undefined, false, true, false)!;
    expect(elidedPartIndices(lazy)).toEqual(HUMAN_PLACEHOLDERS);
    expect(lazy.children).toHaveLength(17);
    expect(full.children).toHaveLength(34);
    expect(on.lod.partCount).toBe(17);
    expect(off.lod.partCount).toBe(34);
  });

  it('a setup that hangs a holding location on a placeholder keeps that part (0x020006a3: parts 9, 11, 12, 15)', () => {
    const a = arm(portal);
    const g = a.smr.createSetupMeshWithOverrides(0x020006a3, PLACEMENT_RESTING, undefined, undefined, undefined, false, true, true)!;
    const built = g.children.map((c) => c.name);
    for (const i of [9, 11, 12, 15]) expect(built, `part_${i}`).toContain(`part_${i}`);
  });

  describe('draw list identity for a human', () => {
    const swaps: Array<[string, (() => Map<number, number> | undefined)]> = [
      ['no swap', () => undefined],
      ['a placeholder (part 18) made a real part', () => new Map([[18, BODY_PART]])],
      ['a real part (part 2) made a placeholder', () => new Map([[2, PLACEHOLDER]])],
      ['both at once', () => new Map([[19, BODY_PART], [3, PLACEHOLDER]])],
    ];
    for (const [label, partChanges] of swaps) {
      it(`${label}: the same meshes can draw at every distance, degrade distance and mode`, () => {
        const on = arm(portal), off = arm(portal);
        const scene = (a: Arm, elide: boolean, landCell: boolean): THREE.Group => {
          const g = a.smr.createSetupMeshWithOverrides(HUMAN, PLACEMENT_RESTING, partChanges(), undefined, undefined, false, true, elide)!;
          if (landCell) g.userData[DegradeLod.LAND_CELL_KEY] = true;
          const s = new THREE.Scene();
          s.add(g);
          s.updateMatrixWorld(true);
          return g;
        };
        let compared = 0;
        for (const landCell of [false, true]) {
          const gOn = scene(on, true, landCell), gOff = scene(off, false, landCell);
          for (const dd of [0, 25, 50, 75, 100]) {
            for (const lod of [on.lod, off.lod]) lod.setPrefs({ degradeDistance: dd, adaptiveDegrade: false, adaptiveDegradeBias: 1 });
            for (const dist of [1, 8, 20, 45, 70, 110, 160, 300, 800]) {
              const viewer = new THREE.Vector3(0, 1.5, dist);
              on.lod.updateParts(viewer, gOn.parent); off.lod.updateParts(viewer, gOff.parent);
              expect(drawn(gOn), `dd ${dd} dist ${dist} landCell ${landCell}`).toEqual(drawn(gOff));
              compared++;
            }
          }
          // Map View's DisableDegrades and the debug force level: the old build shows the placeholders, fully translucent
          for (const mode of ['disabled', 'force0', 'force1', 'force4'] as const) {
            for (const lod of [on.lod, off.lod]) {
              lod.disabled = mode === 'disabled';
              lod.forceLevel = mode === 'disabled' ? -1 : Number(mode.slice(5));
            }
            for (const dist of [5, 60]) {
              const viewer = new THREE.Vector3(0, 1.5, dist);
              on.lod.updateParts(viewer, gOn.parent); off.lod.updateParts(viewer, gOff.parent);
              expect(drawn(gOn), `${mode} dist ${dist}`).toEqual(drawn(gOff));
              compared++;
            }
          }
          for (const lod of [on.lod, off.lod]) { lod.disabled = false; lod.forceLevel = -1; }
        }
        expect(compared).toBeGreaterThan(100);
        // and the old arm's extra meshes under Map View are all opacity 0 (the claim the equality above rests on)
        const gOff = scene(off, false, false);
        off.lod.disabled = true;
        off.lod.updateParts(new THREE.Vector3(0, 1.5, 5), gOff.parent);
        const extra: THREE.Mesh[] = [];
        gOff.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh && /^part_(1[7-9]|2\d|3[0-3])$/.test(m.parent?.name ?? '') && m.parent!.userData.gfxObjId === PLACEHOLDER) extra.push(m); });
        expect(extra.length).toBeGreaterThan(0);
        for (const m of extra) expect((m.material as THREE.Material).opacity).toBe(0);
      });
    }
  });

  it('a materialized part stands where the old build\'s part stood after the same animation, and keeps following it', () => {
    const on = arm(portal), off = arm(portal);
    const motionTable = 0x09000001; // the human MotionTable (the server's CreateObject names it; the Setup's default is 0)
    const make = (a: Arm, elide: boolean) => {
      const g = a.smr.createSetupMeshWithOverrides(HUMAN, PLACEMENT_RESTING, undefined, undefined, undefined, false, true, elide)!;
      const s = new THREE.Scene();
      s.add(g);
      g.position.set(3, 1, -2);
      g.rotation.y = 0.7;
      const e = new AnimatedEntity(g, portal);
      expect(e.initFromMotionTable(motionTable)).toBe(true);
      return { g, s, e };
    };
    const A = make(on, true), B = make(off, false);
    const step = (n: number, dt: number): void => { for (let i = 0; i < n; i++) { A.e.update(dt); B.e.update(dt); } A.s.updateMatrixWorld(true); B.s.updateMatrixWorld(true); };
    step(7, 0.05);
    const world = (g: THREE.Object3D, i: number): number[] => g.children.find((c) => c.name === `part_${i}`)!.matrixWorld.elements.slice();
    const nodes = new Map<number, THREE.Object3D>();
    for (const i of HUMAN_PLACEHOLDERS) nodes.set(i, emitterParentNode(A.g, i));
    A.s.updateMatrixWorld(true);
    for (const i of HUMAN_PLACEHOLDERS) expect(nodes.get(i)!.name).toBe(`part_${i}`);
    for (const i of HUMAN_PLACEHOLDERS) expect(world(A.g, i), `part_${i} at materialization`).toEqual(world(B.g, i));
    step(40, 0.05);
    for (const i of HUMAN_PLACEHOLDERS) expect(world(A.g, i), `part_${i} 40 frames later`).toEqual(world(B.g, i));
    expect(elidedPartIndices(A.g)).toEqual([]);
  });

  it('a server object on the Setup DefaultAnimation loop: a dormant part is posed from the loop\'s current frame and keeps following it', () => {
    const FROST_BOLT_ANIM = 0x03000623;
    const anim = new Animation(new DatReader(portal.getFileData(FROST_BOLT_ANIM)!));
    const setup = { defaultAnimation: FROST_BOLT_ANIM, defaultMotionTable: 0, lights: undefined };
    const som = new ServerObjectManager({ loadSetupModel: () => setup } as never, {} as never, { add: () => {}, remove: () => {} } as never);
    const last = anim.numParts - 1;
    (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => {
      const g = new THREE.Group();
      for (let i = 0; i < last; i++) { const p = new THREE.Group(); p.name = `part_${i}`; g.add(p); }
      elidePart(g, last, { gfxObjId: PLACEHOLDER, position: new THREE.Vector3(-9, -9, -9), quaternion: new THREE.Quaternion(), scale: null });
      return g;
    };
    som.setPortalDb(portal);
    const o = som.createObject({
      guid: 0x7401, name: 'Bolt', weenieClassId: 1, itemType: 0x80,
      position: { landblock: 0xA9B40017, x: 100, y: 120, z: 12, rw: 1, rx: 0, ry: 0, rz: 0 },
      setupId: 0x02000999, motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
      basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
      validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, useRadius: 0.6,
      velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0, defaultScriptIntensity: 1,
      iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 5],
    } as never)!;
    som.updateAnimations(10 / 30);
    const frame = (n: number) => anim.partFrames[n].frames[last];
    const node = partOrMaterialize(o.mesh!, last)!;
    expect(node.position.x).toBeCloseTo(frame(10).origin.x, 5);
    expect(node.position.y).toBeCloseTo(frame(10).origin.z, 5);
    som.updateAnimations(5 / 30);
    expect(node.position.x).toBeCloseTo(frame(15).origin.x, 5);
    expect(node.position.y).toBeCloseTo(frame(15).origin.z, 5);
  });

  it('a failed motion-table start does not leave a dead sequence as the part host of an object on a DefaultAnimation loop', () => {
    const FROST_BOLT_ANIM = 0x03000623;
    const anim = new Animation(new DatReader(portal.getFileData(FROST_BOLT_ANIM)!));
    const setup = { defaultAnimation: FROST_BOLT_ANIM, defaultMotionTable: 0, lights: undefined };
    const som = new ServerObjectManager({ loadSetupModel: () => setup } as never, {} as never, { add: () => {}, remove: () => {} } as never);
    const last = anim.numParts - 1;
    (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => {
      const g = new THREE.Group();
      for (let i = 0; i < last; i++) { const p = new THREE.Group(); p.name = `part_${i}`; g.add(p); }
      elidePart(g, last, { gfxObjId: PLACEHOLDER, position: new THREE.Vector3(-9, -9, -9), quaternion: new THREE.Quaternion(), scale: null });
      return g;
    };
    som.setPortalDb(portal);
    const o = som.createObject({
      guid: 0x7402, name: 'Bolt', weenieClassId: 1, itemType: 0x80,
      position: { landblock: 0xA9B40017, x: 100, y: 120, z: 12, rw: 1, rx: 0, ry: 0, rz: 0 },
      setupId: 0x02000999, motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
      basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
      validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, useRadius: 0.6,
      velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0, defaultScriptIntensity: 1,
      iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 5],
    } as never)!;
    // an appearance rebuild's tryInitAnimation: its AnimatedEntity registers as the part host, then the table does not load
    (o as { motionTableId: number }).motionTableId = 0x09ffffff;
    (som as unknown as { tryInitAnimation: (x: unknown) => void }).tryInitAnimation(o);
    expect(som.getAnimated(0x7402)).toBeUndefined();
    som.updateAnimations(10 / 30);
    const frame = (n: number) => anim.partFrames[n].frames[last];
    const node = partOrMaterialize(o.mesh!, last)!;
    expect(node.position.x).toBeCloseTo(frame(10).origin.x, 5);
    expect(node.position.y).toBeCloseTo(frame(10).origin.z, 5);
    som.updateAnimations(5 / 30);
    expect(node.position.x).toBeCloseTo(frame(15).origin.x, 5);
    expect(node.position.y).toBeCloseTo(frame(15).origin.z, 5);
  });

  describe('examine framing (CPartArray::GetBoundingBox @ 00518ef0 grows the box over every part)', () => {
    /** GameUI's examine figure: rotate the clone to the examine heading, box it seeded at the origin, fit the camera. */
    function examineCamera(figure: THREE.Group): [number, number, number] {
      figure.rotation.set(0, headingToModelYaw(EXAMINE_HEADING_DEG), 0);
      figure.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(figure).expandByPoint(new THREE.Vector3(0, 0, 0));
      const min: [number, number, number] = [box.min.x, box.min.z, box.min.y], max: [number, number, number] = [box.max.x, box.max.z, box.max.y];
      return examineCameraPosition(min, max, 300, 265);
    }
    // 0x02000d7d moves 1.57 m, 0x02000be5 0.83 m, 0x02000f2f 0.64 m without the dormant parts; the human does not move.
    for (const setup of [HUMAN, 0x02000be5, 0x02000d7d, 0x02000f2f, 0x020015b3]) {
      it(`setup 0x${setup.toString(16)}: the figure cloned from an elided mesh frames like the old build's`, () => {
        const on = arm(portal), off = arm(portal);
        const lazy = on.smr.createSetupMeshWithOverrides(setup, PLACEMENT_RESTING, undefined, undefined, undefined, false, true, true)!;
        const full = off.smr.createSetupMeshWithOverrides(setup, PLACEMENT_RESTING, undefined, undefined, undefined, false, true, false)!;
        expect(elidedPartIndices(lazy).length, 'the setup has dormant parts').toBeGreaterThan(0);
        const want = examineCamera(full.clone(true));
        const bare = examineCamera(lazy.clone(true));
        const n = elidedPartIndices(lazy).length;
        const restored = cloneForExamine(lazy, on.smr);
        expect(restored.children.length).toBe(lazy.children.length + n);
        const got = examineCamera(restored);
        for (let i = 0; i < 3; i++) expect(Math.abs(got[i] - want[i]), `axis ${i}`).toBeLessThan(0.01);
        if (setup !== HUMAN) {
          // positive control: without the restore the camera is somewhere else, so the equality above can fail
          expect(Math.max(...bare.map((v, i) => Math.abs(v - want[i])))).toBeGreaterThan(0.05);
        }
      });
    }
  });
});
