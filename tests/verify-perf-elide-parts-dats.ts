/**
 * PERF.elide-never-drawn-parts (`?elideparts=`) on the REAL human Setup and dat: the pixels cannot change.
 *
 * "Pixel identical" is pinned at the part list the record is built from (acgl2 has no scene graph, so there is no mesh to walk): for the real human
 * Setup built with and without dormant parts, every part the elided build leaves out has an effective GfxObj that DegradeLod judges never drawn (a level-0 chain whose
 * surface is fully translucent, such as the placeholder's 0x08000015), and every part that is NOT never-drawn stays live. That holds across an appearance swap that
 * turns a placeholder into a real part (it must be built) and a real part into a placeholder (it may be elided). DegradeLod.neverDrawn is itself pinned on the real dat
 * below (the placeholder, a zero-range level, the Map View chains). The materialized part's pose is checked against the animation in the two loop tests.
 * Skipped without the dats (ACJS_DAT_DIR).
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { fakeSetup } from './_harness/somFixture.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { PLACEMENT_RESTING } from '../packages/renderer/src/models/SetupModelGroup.js';
import { resolveSetupParts } from '@ac/world-geom/setupParts.js';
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




  describe('draw list identity for a human', () => {
    // the part indices the human's placeholders sit at, and what each swap does to the set of dormant parts (a placeholder made real is built; a real part made a placeholder is elided)
    const swaps: Array<[string, (() => Map<number, number> | undefined), number[], number[]]> = [
      ['no swap', () => undefined, [], []],
      ['a placeholder (part 18) made a real part', () => new Map([[18, BODY_PART]]), [18], []],
      ['a real part (part 2) made a placeholder', () => new Map([[2, PLACEHOLDER]]), [], [2]],
      ['both at once', () => new Map([[19, BODY_PART], [3, PLACEHOLDER]]), [19], [3]],
    ];
    for (const [label, partChanges, nowBuilt, nowDormant] of swaps) {
      it(`${label}: the elided build leaves out exactly the parts that can never draw`, () => {
        const { smr, lod } = arm(portal);
        const changes = partChanges();
        const setup = smr.loadSetupModel(HUMAN)!;
        const every = resolveSetupParts(setup, PLACEMENT_RESTING, { partChanges: changes }, lod, false);
        expect(every.some((p) => p.elided), 'without elideNeverDrawn nothing is elided').toBe(false);
        const live = smr.livePartIndices(HUMAN, PLACEMENT_RESTING, changes, true)!;
        expect(smr.livePartIndices(HUMAN, PLACEMENT_RESTING, changes, false), 'the old build keeps every part live').toEqual(every.map((p) => p.partIndex));
        const kept = new Set(live);
        const dormant = every.filter((p) => !kept.has(p.partIndex));
        // the pixel claim: a part left out has nothing that can draw, at any distance or degrade setting
        expect(dormant.length).toBeGreaterThan(0);
        for (const p of dormant) expect(lod.neverDrawn(p.gfxObjId), `part ${p.partIndex} (gfx ${p.gfxObjId.toString(16)}) is elided`).toBe(true);
        // and nothing that can draw is left out (a part with a real GfxObj, or one a swap made real, stays live)
        for (const p of every) if (!lod.neverDrawn(p.gfxObjId)) expect(kept.has(p.partIndex), `part ${p.partIndex} can draw and is live`).toBe(true);
        const expected = HUMAN_PLACEHOLDERS.filter((i) => !nowBuilt.includes(i)).concat(nowDormant).sort((a, b) => a - b);
        expect(dormant.map((p) => p.partIndex).sort((a, b) => a - b), 'the dormant set is the placeholders, adjusted by the swap').toEqual(expected);
        for (const i of nowBuilt) expect(kept.has(i), `part ${i} was a placeholder and a swap made it real: built`).toBe(true);
      });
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
