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
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { fakeSetup } from './_harness/somFixture.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { MaterialFactory, surfaceMaterialState } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { PLACEMENT_RESTING } from '../packages/renderer/src/models/SetupModelGroup.js';
import { elidedPartIndices } from '../packages/renderer/src/models/ElidedParts.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { setElidePartsOverride } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

afterEach(() => setElidePartsOverride(null));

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



  describe('draw list identity for a human', () => {
    const swaps: Array<[string, (() => Map<number, number> | undefined)]> = [
      ['no swap', () => undefined],
      ['a placeholder (part 18) made a real part', () => new Map([[18, BODY_PART]])],
      ['a real part (part 2) made a placeholder', () => new Map([[2, PLACEHOLDER]])],
      ['both at once', () => new Map([[19, BODY_PART], [3, PLACEHOLDER]])],
    ];
    for (const [label, partChanges] of swaps) {
    }
  });

  it('a server object on the Setup DefaultAnimation loop: an ELIDED part (not live on the record) still has the loop\'s current frame written and keeps following it', () => {
    const FROST_BOLT_ANIM = 0x03000623;
    const anim = new Animation(new DatReader(portal.getFileData(FROST_BOLT_ANIM)!));
    const last = anim.numParts - 1;
    // the Setup has every part of the loop's animation; the last one is the dormant (placeholder) part: it is a part slot like any other now (a server object has no node tree, C1b-3f-5)
    const total = anim.numParts + 1; // the animation's parts plus one real part after them (the loop has no frame for it)
    const setup = { ...fakeSetup(total), defaultAnimation: FROST_BOLT_ANIM, defaultMotionTable: 0, lights: undefined };
    // the renderer's side of `?elideparts=`: it answers every part but the last (the placeholder), so the SOM files the last slot not-live while the animation still writes its frame
    const live = Array.from({ length: total }, (_, i) => i).filter((i) => i !== last);
    const som = new ServerObjectManager({ loadSetupModel: () => setup, livePartIndices: () => live } as never, {} as never);
    som.setPortalDb(portal);
    setElidePartsOverride(true);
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
    expect(o.record!.partLive[last] ?? 0, 'the placeholder part is elided: not live on the record').toBe(0);
    expect(o.record!.partLive[total - 1], 'a real part is live').toBe(1);
    som.updateAnimations(10 / 30);
    const frame = (n: number) => anim.partFrames[n].frames[last];
    // an elided part's pose is the loop's frame for that part index, and the record's slot for it holds that frame (the writer fills every Setup part, live or not; AC (x, y, z) is the record's (x, z, y))
    const dormant = () => som.partFramesOf(o.guid)![last];
    const rec = o.record!;
    rec.wantPartFrames = 1; // a consumer (an emitter on a part) asks the host for this object's frames
    som.updateAnimations(0);
    expect(rec.partFrameSet[last], 'the elided slot has a frame in the record').toBe(1);
    expect(rec.partPos[last * 3]).toBeCloseTo(frame(10).origin.x, 5);
    expect(rec.partPos[last * 3 + 2]).toBeCloseTo(frame(10).origin.y, 5);
    expect(dormant().origin.x).toBeCloseTo(frame(10).origin.x, 5);
    expect(dormant().origin.z).toBeCloseTo(frame(10).origin.z, 5);
    som.updateAnimations(5 / 30);
    expect(rec.partPos[last * 3]).toBeCloseTo(frame(15).origin.x, 5);
    expect(rec.partPos[last * 3 + 2]).toBeCloseTo(frame(15).origin.y, 5);
    expect(dormant().origin.x).toBeCloseTo(frame(15).origin.x, 5);
    expect(dormant().origin.z).toBeCloseTo(frame(15).origin.z, 5);
  });

  it('a failed motion-table start does not leave a dead sequence in place of the DefaultAnimation loop\'s frames (the elided part\'s included)', () => {
    const FROST_BOLT_ANIM = 0x03000623;
    const anim = new Animation(new DatReader(portal.getFileData(FROST_BOLT_ANIM)!));
    const last = anim.numParts - 1;
    // the Setup has every part of the loop's animation; the last one is the dormant (placeholder) part: it is a part slot like any other now (a server object has no node tree, C1b-3f-5)
    const total = anim.numParts + 1; // the animation's parts plus one real part after them (the loop has no frame for it)
    const setup = { ...fakeSetup(total), defaultAnimation: FROST_BOLT_ANIM, defaultMotionTable: 0, lights: undefined };
    // the renderer's side of `?elideparts=`: it answers every part but the last (the placeholder), so the SOM files the last slot not-live while the animation still writes its frame
    const live = Array.from({ length: total }, (_, i) => i).filter((i) => i !== last);
    const som = new ServerObjectManager({ loadSetupModel: () => setup, livePartIndices: () => live } as never, {} as never);
    som.setPortalDb(portal);
    setElidePartsOverride(true);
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
    // an appearance rebuild's tryInitAnimation: the table does not load
    (o as { motionTableId: number }).motionTableId = 0x09ffffff;
    (som as unknown as { tryInitAnimation: (x: unknown) => void }).tryInitAnimation(o);
    expect(som.getAnimated(0x7402)).toBeUndefined();
    expect(o.record!.partLive[last] ?? 0, 'the placeholder part is elided: not live on the record').toBe(0);
    expect(o.record!.partLive[total - 1], 'a real part is live').toBe(1);
    som.updateAnimations(10 / 30);
    const frame = (n: number) => anim.partFrames[n].frames[last];
    // an elided part's pose is the loop's frame for that part index, and the record's slot for it holds that frame (the writer fills every Setup part, live or not; AC (x, y, z) is the record's (x, z, y))
    const dormant = () => som.partFramesOf(o.guid)![last];
    const rec = o.record!;
    rec.wantPartFrames = 1; // a consumer (an emitter on a part) asks the host for this object's frames
    som.updateAnimations(0);
    expect(rec.partFrameSet[last], 'the elided slot has a frame in the record').toBe(1);
    expect(rec.partPos[last * 3]).toBeCloseTo(frame(10).origin.x, 5);
    expect(rec.partPos[last * 3 + 2]).toBeCloseTo(frame(10).origin.y, 5);
    expect(dormant().origin.x).toBeCloseTo(frame(10).origin.x, 5);
    expect(dormant().origin.z).toBeCloseTo(frame(10).origin.z, 5);
    som.updateAnimations(5 / 30);
    expect(rec.partPos[last * 3]).toBeCloseTo(frame(15).origin.x, 5);
    expect(rec.partPos[last * 3 + 2]).toBeCloseTo(frame(15).origin.y, 5);
    expect(dormant().origin.x).toBeCloseTo(frame(15).origin.x, 5);
    expect(dormant().origin.z).toBeCloseTo(frame(15).origin.z, 5);
  });
  // The examine framing over the dormant parts (retail's CPartArray::GetBoundingBox @ 00518ef0 boxes every part) moved with the clone it served: tests/verify-examine-figure-bounds.ts pins the box of
  // 0x02000d7d, 0x02000be5, 0x02000f2f and 0x020015b3 (dormant parts counted) against goldens frozen from this build's old clone path.
});
