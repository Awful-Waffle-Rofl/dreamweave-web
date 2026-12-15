/**
 * BUG.server-object-manager-mesh-catch-silent — ServerObjectManager.createObject's
 * mesh-build try/catch was completely silent (no logging at all) and wrapped
 * far more surface than "missing DAT assets": objScale/translucency
 * application, tryInitAnimation, and corpse-pose detection all ran inside the
 * same try, so any exception anywhere in that broader surface vanished with
 * zero diagnostics — indistinguishable from a legitimate server-side despawn.
 *
 * Fix (packages/renderer/src/world/ServerObjectManager.ts, createObject):
 *  - The try/catch now wraps ONLY the this.buildMesh(data) call (the actual
 *    DAT-loading step that can legitimately fail on missing assets).
 *  - The catch now logs via console.warn(guid, setupId, err), matching the
 *    ~15 other parse/load catches in the codebase (see main.ts).
 *  - objScale/translucency/tryInitAnimation/corpse-pose/collision-radius all
 *    run outside the try, so a bug in that code now surfaces as a real
 *    exception instead of being silently absorbed.
 *
 * C1b-3f-5: the build step is now the part resolution (livePartIndices: the Setup's parts at the
 * object's placement) and there is no scene: a failed resolution leaves the record with no parts.
 *
 * This suite drives the real ServerObjectManager end to end (no source-text
 * pins): a mocked SetupModelRenderer is used to force each side of the behavior.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

async function makeSOM(setupModelRenderer: Record<string, unknown>) {
  const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
  const appearanceManager = { loadPaletteColors: () => null };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new ServerObjectManager(setupModelRenderer as any, appearanceManager as any);
}

/** A Setup with one part whose placement table throws when the manager resolves the parts (the part-resolution step, the one that can fail on a missing DAT asset). */
function brokenSetup(boom: Error): Record<string, unknown> {
  return { parts: [0x01000001], get placementFrames(): never { throw boom; }, defaultScale: [], parentIndex: [], lights: new Map(), spheres: [], cylSpheres: [], radius: 0, height: 0 };
}

function baseData(overrides: Record<string, unknown> = {}) {
  return {
    guid: 0x80007777, name: 'Test Mob', weenieClassId: 300, itemType: 0,
    position: null, setupId: 0x02000abc, motionTableId: 0, iconId: 0x06000001,
    physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
    validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0, velocityZ: 0,
    soundTableId: 0, objScale: 1.0, translucency: 0, defaultScript: 0,
    defaultScriptIntensity: 1.0, iconOverlayId: 0, iconUnderlayId: 0,
    ...overrides,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe('BUG.server-object-manager-mesh-catch-silent - part-resolution failures', () => {
  let warnSpy: import('vitest').MockInstance;
  beforeEach(() => { warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warnSpy.mockRestore(); });

  it('logs the error (guid + setupId) instead of swallowing it silently', async () => {
    const boom = new Error('missing DAT asset');
    const som = await makeSOM({ loadSetupModel: () => brokenSetup(boom) });

    const obj = som.createObject(baseData());

    expect(obj).not.toBeNull();
    expect(obj!.record?.geometry).toBe(false); // was `obj.mesh` null: no parts, so the record is not a drawable
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [msg, err] = warnSpy.mock.calls[0];
    expect(String(msg)).toContain('0x80007777');
    expect(String(msg)).toContain('0x2000abc');
    expect(err).toBe(boom);
  });

  it('a failed part resolution leaves the record not drawn (the former "nothing is added to the scene")', async () => {
    const som = await makeSOM({ loadSetupModel: () => brokenSetup(new Error('bad SetupModel')) });

    const obj = som.createObject(baseData());

    expect(obj!.record).toBeDefined();
    expect(obj!.record!.geometry).toBe(false);
    expect(obj!.record!.drawn).toBe(false);
  });

  it('a part-resolution throw does not prevent the ServerObject itself from being created/tracked', async () => {
    const som = await makeSOM({ loadSetupModel: () => brokenSetup(new Error('bad SetupModel')) });

    const obj = som.createObject(baseData({ guid: 0x80008888 }));

    expect(obj).not.toBeNull();
    expect(som.getObject(0x80008888)).toBe(obj);
  });
});

describe('BUG.server-object-manager-mesh-catch-silent - errors outside the part resolution are no longer swallowed', () => {
  it('an exception raised after the parts were resolved (the part-array cylinder reading the Setup) propagates instead of vanishing', async () => {
    const boom = new Error('setup corrupted');
    const setup = { parts: [0x01000001], placementFrames: new Map(), defaultScale: [], parentIndex: [], lights: new Map(), spheres: [], cylSpheres: [], get radius(): never { throw boom; }, height: 0 };
    const som = await makeSOM({ loadSetupModel: () => setup });

    expect(() => som.createObject(baseData())).toThrow(boom);
  });
});

describe('BUG.server-object-manager-mesh-catch-silent — happy path unaffected', () => {
  it('a successful part resolution still applies the scale and files the parts on the record', async () => {
    const { fakeSetup } = await import('./_harness/somFixture.js');
    const som = await makeSOM({ loadSetupModel: () => fakeSetup(2) });

    const obj = som.createObject(baseData({ objScale: 2.0, position: { landblock: 0xA9B40017, x: 10, y: 10, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 } })); // in the world (a position-less object is out of it, so not drawn)

    expect(obj).not.toBeNull();
    expect(obj!.record!.geometry).toBe(true);
    expect(obj!.record!.drawn).toBe(true);
    expect(obj!.record!.objScale).toBeCloseTo(2.0);
  });
});
