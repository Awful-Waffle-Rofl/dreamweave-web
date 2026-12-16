/**
 * REND.appearance-rebuild-orphans-emitters - an ObjDescEvent changes how the object looks, nothing else. Retail keeps the same CPhysicsObj (CPhysicsObj::DoObjDescChanges
 * @ 0050fa30 only swaps the part array's parts and re-applies translucency), so running scripts / endless emitters / pending CallPES carry on. Since C1b-3f-5 the object has no
 * scene node to swap: its record is the anchor and updateAppearance rebuilds nothing, so the pin is that the record, its translucency, its parts and what runs on it all survive,
 * and that the owner is told (onAppearanceChanged). Drives the real ServerObjectManager + PhysicsScriptPlayer.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { makeSom } from './_harness/somFixture.js';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';

function baseData(overrides: Record<string, unknown> = {}) {
  return {
    guid: 0x50000001, name: 'Lich', weenieClassId: 1, itemType: 0, position: null, setupId: 0x02000abc,
    motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
    wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
    maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
    velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
    defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0,
    ...overrides,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}
const descEvent = (seq: number) => ({
  guid: 0x50000001, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], visualDescSequence: seq,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any);

function makeOne() {
  // A Setup with two parts: the object's parts are its record's slots (C1b-3f-5), so an appearance change has nothing to rebuild.
  return makeSom({ numParts: 2, appearance: 'palette' }).som;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('ServerObjectManager.updateAppearance -> onAppearanceChanged', () => {
  it('tells the owner, keeps the record, its parts and the object\'s translucency (nothing is rebuilt)', () => {
    const som = makeOne();
    const obj = som.createObject(baseData({ translucency: 0.4 }))!;
    const rec = obj.record!;
    expect(rec).toBeDefined();
    expect(rec.liveTranslucency).toBe(0.4);
    expect(rec.translucencyOriginal).toBe(0.4);
    const epoch = rec.epoch, drawnBefore = rec.drawn; // a position-less object is out of the world: not drawn, before and after
    const calls: unknown[] = [];
    som.onAppearanceChanged = (o) => calls.push(o);
    som.updateAppearance(descEvent(1));
    expect(calls).toEqual([obj]);
    expect(obj.record).toBe(rec);
    expect(rec.epoch).toBe(epoch);
    expect(rec.geometry).toBe(true);
    expect(rec.drawn).toBe(drawnBefore);
    expect([rec.partLive[0], rec.partLive[1]]).toEqual([1, 1]);
    expect(rec.liveTranslucency).toBeCloseTo(0.4, 6); // DoObjDescChanges keeps the object's translucency (the record's: no material is written)
    expect(rec.translucencyOriginal).toBeCloseTo(0.4, 6);
  });

  it('a stale ObjDesc (an older visual sequence) changes nothing and tells no one', () => {
    const som = makeOne();
    const obj = som.createObject(baseData())!;
    som.updateAppearance(descEvent(5));
    const calls: unknown[] = [];
    som.onAppearanceChanged = (o) => calls.push(o);
    som.updateAppearance(descEvent(4));
    expect(calls).toEqual([]);
    expect(obj.lastVisualDescSeq).toBe(5);
  });

  it('a throwing owner callback never blocks the update (the parts stay, the sequence is recorded)', () => {
    const { som } = makeSom({ numParts: 2, appearance: 'palette' });
    const obj = som.createObject(baseData())!;
    const rec = obj.record!;
    som.onAppearanceChanged = () => { throw new Error('owner bug'); };
    som.updateAppearance(descEvent(1));
    expect(rec.geometry).toBe(true);
    expect(rec.partCount).toBe(2);
    expect(obj.lastVisualDescSeq).toBe(1);
  });
});

describe('an appearance change leaves what runs on the object\'s record running', () => {
  it('the object\'s emitters and pending CallPES stay on its record across the ObjDesc, and despawning stops the emitter', () => {
    const removed: unknown[] = [];
    const system = { handle: {}, isDone: false, isDisposed: false, stop() {}, rebindParent() {} };
    const nested = { id: 0x33000001, steps: [{ startTime: 0, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0a000002 } }] };
    const player = new PhysicsScriptPlayer({
      spellEffects: { spawnParticleEffect: () => system, removeParticleSystem: (s: unknown) => removed.push(s) },
      soundPlayer: { playPositionalSound: () => Promise.resolve() },
      loadEmitterInfo: () => ({ hwGfxObjId: 0x01000001, totalSeconds: 0, totalParticles: 0, lifespan: 1, lifespanRand: 0 }),
      getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
      loadScript: () => nested,
      rollDice: (_min: number, max: number) => max,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const som = makeOne();
    const obj = som.createObject(baseData())!;
    const rec = obj.record!;
    // A script with a pending step at 2 s, an endless emitter and a CallPES waiting 1 s, all anchored on the record.
    player.play({
      id: 0x33000100,
      steps: [
        { startTime: 0, hook: { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x32000001, partIndex: 0xFFFFFFFF, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 3 } },
        { startTime: 0, hook: { hookType: AnimationHookType.CallPES, direction: 0, pes: 0x33000001, pause: 1 } },
        { startTime: 2, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0a000001 } },
      ],
    } as never, rec);
    expect(player.emittersFor(rec).get(3)).toBe(system);
    expect(player.queuedScripts(rec)).toHaveLength(1);

    som.updateAppearance(descEvent(1));

    expect(obj.record).toBe(rec);
    expect(player.emittersFor(rec).get(3)).toBe(system);
    expect(player.queuedScripts(rec)).toHaveLength(1);
    player.update(1.0);
    // The CallPES fired at 1 s and queued its script behind the running one (ScriptManager FIFO).
    expect(player.queuedScripts(rec)).toHaveLength(2);
    player.stopForAnchor(rec);
    expect(removed).toContain(system);
  });
});
