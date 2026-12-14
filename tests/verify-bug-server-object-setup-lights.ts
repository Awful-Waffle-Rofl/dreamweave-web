/**
 * BUG.server-object-setup-lights - server objects' Setup LightInfo lights (the Flame Bolt projectile setup 0x0200040D's white light, torches, glowing items).
 *
 * Retail (decompiled acclient, reference/client-eol):
 *  - CPartArray::InitLights @ 00518c00 builds one LIGHTOBJ per Setup LightInfo; the owner's PhysicsState Static bit marks it static.
 *  - The lights exist while PhysicsState LightingOn (0x800) is set: CPhysicsObj::set_state @ 00514dd0 -> InitLights / DestroyLights on the bit's edge
 *    (constructor default state 0x00400c08 includes 0x800).
 *
 * Ours (C1b-3f-4): the lights are acgl2's (`ServerObjects.collectLights`, tests/verify-acgl2-object-lights.ts pins where they are, which list and when). The host's part is
 * small: note whether the object's Setup has any LightInfo (`setupHasLights`, at create and on a mesh rebuild) and keep the PhysicsState the feed passes to acgl2, which keeps a lit
 * object that no cull draws in its cell (`keepLit`, tests/verify-acgl2-object-feed.ts). The three PointLights and their light carrier are deleted.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { PhysicsState } from '@ac/shared';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { carriesLights } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.js';
import type { LightInfo } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { openDat } from './_harness/dat.js';

const PORTAL = resolve(__dirname, '..', 'dat/client_portal.dat');
const hasDat = existsSync(PORTAL);

function light(over: Partial<LightInfo> = {}): LightInfo {
  return {
    viewerSpaceLocation: { origin: { x: 0.5, y: 1, z: 2 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
    color: 0xffc89664, intensity: 3, falloff: 8, coneAngle: 0, ...over,
  } as LightInfo;
}

describe('ServerObjectManager - the host notes what acgl2 needs of an object that carries Setup lights', () => {
  function makeSom(setup: { lights: Map<number, LightInfo> }) {
    const smr = {
      createSetupMeshWithOverrides: () => new THREE.Group(),
      loadSetupModel: () => setup,
    };
    const scene = new THREE.Scene();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { som: new ServerObjectManager(smr as any, { loadPaletteColors: () => null } as any, scene), scene };
  }
  const base = (over: Record<string, unknown> = {}) => ({
    guid: 0x80000001, name: 'Torch', weenieClassId: 1, itemType: 0, setupId: 0x02000001,
    position: { landblock: 0x01030105, x: 10, y: 10, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
    motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
    wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
    maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
    velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
    defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0, ...over,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);

  it('a Setup with LightInfo and LightingOn carries lights; a SetState without LightingOn does not, and the next edge restores it (CPhysicsObj::set_state)', () => {
    const { som } = makeSom({ lights: new Map([[0, light()]]) });
    const obj = som.createObject(base({ physicsState: PhysicsState.LightingOn }))!;
    expect(obj.setupHasLights).toBe(true);
    expect(carriesLights(obj, obj.physicsState)).toBe(true);
    som.setPhysicsState(obj.guid, PhysicsState.Gravity);
    expect(carriesLights(obj, obj.physicsState)).toBe(false);
    som.setPhysicsState(obj.guid, PhysicsState.Gravity | PhysicsState.LightingOn);
    expect(carriesLights(obj, obj.physicsState)).toBe(true);
  });

  it('an object without LightingOn never carries lights, and a Setup with no LightInfo never does either', () => {
    const lit = makeSom({ lights: new Map([[0, light()]]) });
    expect((() => { const g = lit.som.createObject(base({ physicsState: PhysicsState.Gravity }))!; return carriesLights(g, g.physicsState); })()).toBe(false);
    const plain = makeSom({ lights: new Map() });
    const obj = plain.som.createObject(base({ physicsState: PhysicsState.LightingOn }))!;
    expect([obj.setupHasLights, carriesLights(obj, obj.physicsState)]).toEqual([false, false]);
  });

  it('an appearance rebuild keeps the note (on the new mesh) and the object scale', () => {
    const { som } = makeSom({ lights: new Map([[0, light()]]) });
    const obj = som.createObject(base({ physicsState: PhysicsState.LightingOn, objScale: 1.5 }))!;
    const old = obj.mesh!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    som.updateAppearance({ guid: obj.guid, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], visualDescSequence: 1 } as any);
    expect(obj.mesh).not.toBe(old);
    expect(carriesLights(obj, obj.physicsState)).toBe(true);
    expect(obj.mesh!.scale.x).toBeCloseTo(1.5, 6);
  });
});

describe.skipIf(!hasDat)('DAT ground truth — the Flame Bolt projectile setup 0x0200040D (needs DAT)', () => {
  let setup: { lights: Map<number, LightInfo> };
  beforeAll(async () => {
    const { DatDatabase } = await import('../packages/dat-parser/src/DatDatabase.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { SetupModel } = await import('../packages/dat-parser/src/file-types/SetupModel.js');
    const db = openDat(PORTAL);
    setup = new SetupModel(new DatReader(db.getFileData(0x0200040D)!)) as never;
  });

  it('has one white light (intensity 100, falloff 8) at the object origin', () => {
    expect(setup.lights.size).toBe(1);
    const info = [...setup.lights.values()][0];
    expect(info.color >>> 0).toBe(0xffffffff);
    expect(info.intensity).toBe(100);
    expect(info.falloff).toBe(8);
  });
});
