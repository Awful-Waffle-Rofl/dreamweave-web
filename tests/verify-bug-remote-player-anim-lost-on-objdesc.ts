/**
 * BUG.remote-player-anim-lost-on-objdesc — "other players aren't animated at
 * all: TestPartner casts and moves but just slides around". An ObjDescEvent
 * (a wield, a clothing change - players get them constantly) rebuilt a
 * remote object's mesh into a NEW Group; the AnimatedEntity kept posing the
 * discarded group (now nothing is rebuilt: the record and its part slots survive), so the visible character stood in its rest pose while its
 * position moved. Retail DoObjDescChanges @ 0050fa30 swaps only the parts —
 * the motion state carries on. Drives the real ServerObjectManager +
 * AnimatedEntity.
 */
import { describe, it, expect } from 'vitest';
import { makeSom } from './_harness/somFixture.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';

const GUID = 0x50000003;
function baseData() {
  return {
    guid: GUID, name: 'TestPartner', weenieClassId: 1, itemType: 0x10, position: { landblock: 0x00000001, x: 0, y: 0, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 } /* a world object has a cell (HandleCreateObject enter_world) */, setupId: 0x02000001,
    motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
    wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
    maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
    velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
    defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}
/** A posed frame: part i lifted to y = 1 + i (AC z, the Setup frame). */
const frames = [0, 1].map((i) => ({ origin: { x: 0, y: 0, z: 1 + i }, orientation: { w: 1, x: 0, y: 0, z: 0 } }));

function setup() {
  const { som } = makeSom({ numParts: 2, appearance: 'palette' });
  const obj = som.createObject(baseData())!;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const animated = new AnimatedEntity({} as any);
  animated.motionManager.update = () => {};
  animated.motionManager.getPartTransforms = () => frames as never;
  som.registerAnimatedEntity(GUID, animated);
  return { som, obj, animated };
}
const desc = (seq: number) => ({ guid: GUID, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], visualDescSequence: seq } as never);

describe('BUG.remote-player-anim-lost-on-objdesc', () => {
  it('after an appearance rebuild the animation keeps driving the object: the part frames its record is written from are the sequence\'s', () => {
    const { som, obj, animated } = setup();
    const rec = obj.record!;
    expect(rec.partCount).toBe(2);
    let changed = 0;
    som.onAppearanceChanged = () => { changed++; };
    som.updateAppearance(desc(1));
    // Nothing is rebuilt (C1b-3f-5): the record, its two live part slots and the animation survive the new look.
    expect(changed).toBe(1);
    expect(obj.record).toBe(rec);
    expect(rec.geometry).toBe(true);
    expect(rec.partCount).toBe(2);
    expect(som.getAnimated(GUID)).toBe(animated);
    som.updateAnimations(0.016);
    expect(som.partFramesOf(GUID)!.map((f) => f.origin.z)).toEqual([1, 2]);
  });
  it('the same MotionManager carries on (no reset of the motion state)', () => {
    const { som, animated } = setup();
    const mm = animated.motionManager;
    som.updateAppearance(desc(1));
    expect(som.getAnimated(GUID)).toBe(animated);
    expect(animated.motionManager).toBe(mm);
  });
});
