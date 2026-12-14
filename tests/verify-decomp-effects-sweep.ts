/**
 * Decomp-diff sweep 2026-09-30, effects group (docs/decomp-diff-sweep-2026-09-30.md
 * E1–E10) — behavioral tests against the real PhysicsScriptPlayer,
 * ParticleSystem, SpellEffects, ObjectTranslucency and ServerObjectManager.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ParticleSystem } from '../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { setServerTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { recordFromRoot } from './_harness/objectRecordFixture.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';
import { dropHeldRecordsOf, fileHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

type Step = { t: number; hook: Record<string, unknown> };
const script = (id: number, steps: Step[]) =>
  ({ id, steps: steps.map((s) => ({ startTime: s.t, hook: { direction: 0, ...s.hook } })) }) as never;
const sound = (soundId: number) => ({ hookType: AnimationHookType.Sound, soundId });

function makePlayer(over: Record<string, unknown> = {}) {
  const sounds: number[] = [];
  const spawned: Array<{ object3D: THREE.Object3D; isDone: boolean; isDisposed: boolean; stop(): void }> = [];
  const player = new PhysicsScriptPlayer({
    spellEffects: {
      spawnParticleEffect: () => {
        const s = { object3D: new THREE.Object3D(), isDone: false, isDisposed: false, stop() { /* */ } };
        spawned.push(s);
        return s;
      },
      removeParticleSystem: (s: { isDisposed: boolean }) => { s.isDisposed = true; },
    } as never,
    soundPlayer: { playPositionalSound: vi.fn(async (id: number) => { sounds.push(id); }) } as never,
    loadEmitterInfo: (id: number) => ({ id, hwGfxObjId: 0x01000001, lifespan: 1, lifespanRand: 0, totalSeconds: 0, totalParticles: 0 } as never),
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    ...over,
  });
  return { player, sounds, spawned };
}

function emitterInfo(over: Partial<ParticleEmitterInfo>): ParticleEmitterInfo {
  return {
    id: 0x32000001, emitterType: 1, particleType: 1, gfxObjId: 0, hwGfxObjId: 0x01000001,
    birthrate: 0.1, maxParticles: 50, initialParticles: 0, totalParticles: 0, totalSeconds: 0,
    lifespan: 1, lifespanRand: 0, offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0,
    c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0, startScale: 1, finalScale: 1, scaleRand: 0,
    startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0,
    ...over,
  } as ParticleEmitterInfo;
}

describe('E2 DECOMP.scripts-not-queued — ScriptManager plays an object\'s scripts back to back', () => {
  it('a second script starts when the first one\'s length has run (AddScriptInternal @ 0051b310)', () => {
    const { player, sounds } = makePlayer();
    const obj = new THREE.Object3D();
    player.play(script(1, [{ t: 0, hook: sound(1) }, { t: 2, hook: sound(2) }]), scriptAnchor(obj));
    player.play(script(2, [{ t: 0, hook: sound(3) }, { t: 0.5, hook: sound(4) }]), scriptAnchor(obj));
    // Only the first script's t=0 hook has fired; the second waits.
    expect(sounds).toEqual([1]);
    expect(player.queuedScripts(scriptAnchor(obj))).toHaveLength(2);
    player.update(1.9);
    expect(sounds).toEqual([1]);
    player.update(0.1); // t = 2: the first ends, the second starts
    expect(sounds).toEqual([1, 2, 3]);
    player.update(0.5);
    expect(sounds).toEqual([1, 2, 3, 4]);
    expect(player.queuedScripts(scriptAnchor(obj))).toHaveLength(0);
  });

  it('a third script queues after the second (start = prev.start + prev.length), not after "now"', () => {
    const { player, sounds } = makePlayer();
    const obj = new THREE.Object3D();
    player.play(script(1, [{ t: 1, hook: sound(1) }]), scriptAnchor(obj));
    player.update(0.5);
    player.play(script(2, [{ t: 1, hook: sound(2) }]), scriptAnchor(obj)); // starts at 1
    player.play(script(3, [{ t: 1, hook: sound(3) }]), scriptAnchor(obj)); // starts at 2
    player.update(0.5); // t = 1
    expect(sounds).toEqual([1]);
    player.update(1.0); // t = 2
    expect(sounds).toEqual([1, 2]);
    player.update(1.0); // t = 3
    expect(sounds).toEqual([1, 2, 3]);
  });

  it('different objects run their scripts independently', () => {
    const { player, sounds } = makePlayer();
    const a = new THREE.Object3D();
    const b = new THREE.Object3D();
    player.play(script(1, [{ t: 1, hook: sound(1) }]), scriptAnchor(a));
    player.play(script(2, [{ t: 1, hook: sound(2) }]), scriptAnchor(b));
    player.update(1);
    expect(sounds.sort()).toEqual([1, 2]);
  });

  it('an idle object starts a new script now', () => {
    const { player, sounds } = makePlayer();
    const obj = new THREE.Object3D();
    player.play(script(1, [{ t: 0.5, hook: sound(1) }]), scriptAnchor(obj));
    player.update(10);
    player.play(script(2, [{ t: 0, hook: sound(2) }]), scriptAnchor(obj));
    expect(sounds).toEqual([1, 2]);
  });
});

describe('E3 DECOMP.callpes-random-pause — CallPES waits RollDice(0, pause) on the object clock', () => {
  it('uses Random::RollDice(0, pause), not the full pause, and no wall-clock timer', () => {
    vi.useFakeTimers();
    try {
      const nested = script(9, [{ t: 0, hook: sound(9) }]);
      const rollDice = vi.fn(() => 0.25);
      const { player, sounds } = makePlayer({ loadScript: () => nested, rollDice });
      const obj = new THREE.Object3D();
      player.play(script(1, [{ t: 0, hook: { hookType: AnimationHookType.CallPES, pes: 9, pause: 2.7 } }]), scriptAnchor(obj));
      expect(rollDice).toHaveBeenCalledWith(0, 2.7);
      vi.advanceTimersByTime(10_000); // wall-clock time does nothing
      expect(sounds).toEqual([]);
      player.update(0.25);
      expect(sounds).toEqual([9]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a pending CallPES freezes while the object is out of the world, and plays nothing there', () => {
    const nested = script(9, [{ t: 0, hook: sound(9) }]);
    const { player, sounds } = makePlayer({ loadScript: () => nested, rollDice: (_a: number, m: number) => m });
    const obj = new THREE.Object3D();
    player.play(script(1, [{ t: 0, hook: { hookType: AnimationHookType.CallPES, pes: 9, pause: 1 } }]), scriptAnchor(obj));
    player.update(0.5);
    player.setAnchorSuspended(scriptAnchor(obj), true);
    player.update(5);
    expect(sounds).toEqual([]);
    player.setAnchorSuspended(scriptAnchor(obj), false);
    player.update(0.4);
    expect(sounds).toEqual([]);
    player.update(0.1);
    expect(sounds).toEqual([9]);
  });
});

describe('E4 DECOMP.transparent-tween-clobbers — a fade is the part\'s record value, clamped to the server floor (C1b-3f-3: no material is written)', () => {
  function object() {
    const root = new THREE.Group();
    const part = new THREE.Group();
    part.name = 'part_0';
    const mat = new THREE.MeshBasicMaterial({ opacity: 0.5, transparent: true });
    part.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
    root.add(part);
    return { root, part, mat, rec: recordFromRoot(root) };
  }

  it('an UnHide fade (1 → 0) runs the part from no-draw through its translucency back to the default', () => {
    const { player } = makePlayer();
    const { root, mat, rec } = object();
    player.play(script(1, [{ t: 0, hook: { hookType: AnimationHookType.Transparent, start: 1, end: 0, time: 1 } }]), scriptAnchor(root));
    // SWEEP1006 part no-draw — the part's no-draw bit (CPhysicsPart draw_state bit 1) in its slot; neither the mesh nor the material is touched.
    expect(rec.partHidden[0]).toBe(1);
    expect((root.children[0].children[0] as THREE.Mesh).visible).toBe(true);
    player.update(0.5);
    // SetTranslucencySimple's alpha (1 − t) is what acgl2 draws the part with: the slot holds t.
    expect([rec.partHidden[0], rec.translucencyQ[0]]).toEqual([0, 500000]);
    player.update(0.5);
    expect([rec.partHidden[0], rec.translucencyQ[0]]).toEqual([0, 0]);
    expect([mat.opacity, mat.transparent, mat.visible]).toEqual([0.5, true, true]); // the surface keeps its own alpha: nothing was written
  });

  it('a fade never goes below the server\'s translucency (SetTranslucencyInternal clamps to translucencyOriginal)', () => {
    const { player } = makePlayer();
    const { root, rec } = object();
    setServerTranslucency(root, 0.4); // the PhysicsDesc Translucency
    expect(rec.translucencyQ[0]).toBe(400000);
    player.play(script(1, [{ t: 0, hook: { hookType: AnimationHookType.Transparent, start: 1, end: 0, time: 1 } }]), scriptAnchor(root));
    player.update(1);
    expect(rec.translucencyQ[0]).toBe(400000);
    expect(rec.liveTranslucency).toBeCloseTo(0.4, 6);
  });

  it('object translucency reaches the object\'s own parts only, never a wielded item', () => {
    const { player } = makePlayer();
    const { root, part, rec } = object();
    const held = new THREE.Group();
    held.userData.wieldedGuid = 0x80000001;
    const heldMat = new THREE.MeshBasicMaterial();
    held.add(new THREE.Mesh(new THREE.BufferGeometry(), heldMat));
    part.add(held);
    player.executeHook({ hookType: AnimationHookType.Transparent, direction: 0, start: 0.5, end: 0.5, time: 0 } as never, scriptAnchor(root));
    expect(rec.translucencyQ[0]).toBe(500000);
    expect(rec.partCount).toBe(1); // no slot for the held item's part
    expect(heldMat.opacity).toBe(1);
  });
});


describe('E1 DECOMP.anim-hooks-filtered — the part hooks target the object\'s own parts; DefaultScript[Part] use play_default_script', () => {
  /** An owner with part_0 holding a wielded item that has its own part_1, and the owner's part_1. */
  function owner() {
    const root = new THREE.Group();
    const p0 = new THREE.Group(); p0.name = 'part_0';
    const held = new THREE.Group(); held.userData.wieldedGuid = 0x80000002;
    const heldP1 = new THREE.Group(); heldP1.name = 'part_1';
    const heldMat = new THREE.MeshBasicMaterial();
    heldP1.add(new THREE.Mesh(new THREE.BufferGeometry(), heldMat));
    held.add(heldP1); p0.add(held);
    const p1 = new THREE.Group(); p1.name = 'part_1';
    const ownMat = new THREE.MeshBasicMaterial();
    p1.add(new THREE.Mesh(new THREE.BufferGeometry(), ownMat));
    root.add(p0, p1);
    return { root, held, heldMat, ownMat: () => (p1.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial, rec: recordFromRoot(root) };
  }

  it('TransparentPart 1 fades the owner\'s part_1, not the wielded item\'s part_1 (found first depth-first)', () => {
    const { player } = makePlayer();
    const o = owner();
    player.executeHook({ hookType: AnimationHookType.TransparentPart, direction: 0, part: 1, start: 0.5, end: 0.5, time: 0 } as never, scriptAnchor(o.root));
    expect([o.rec.translucencyQ[1], o.rec.translucencyQ[0]]).toEqual([500000, 0]);
    expect(o.heldMat.opacity).toBe(1);
  });

  it('DefaultScript plays the object\'s own play_default_script; DefaultScriptPart plays the held child\'s, on the child', () => {
    const o = owner();
    const ownScript = script(0x33000001, [{ t: 0, hook: sound(1) }]);
    const childScript = script(0x33000002, [{ t: 0, hook: sound(2) }]);
    // The held child is a record on the owner's record (C1b-3d-3); the host names the one held on a part from the owner's Setup (tests/verify-acgl2-held-script-hooks.ts).
    const child = fileHeldCopy(scriptAnchor(o.root), 0x80000002, 1, NaN, undefined);
    child.partFrameStamp = 1; // the host has composed its pose (this test runs no host): a hook that needs a place is skipped on a copy with none
    const resolveDefaultScript = vi.fn((a: ObjectRecord) => (a === scriptAnchor(o.root) ? ownScript : a === child ? childScript : null));
    const { player, sounds } = makePlayer({ resolveDefaultScript, heldCopyOnPart: (a: ObjectRecord, i: number) => (a === scriptAnchor(o.root) && i === 0 ? child : undefined) });
    player.executeHook({ hookType: AnimationHookType.DefaultScript, direction: 0 } as never, scriptAnchor(o.root));
    player.executeHook({ hookType: AnimationHookType.DefaultScriptPart, direction: 0, partIndex: 0 } as never, scriptAnchor(o.root));
    expect(sounds).toEqual([1, 2]);
    expect(player.queuedScripts(child)).toHaveLength(0);
    // A part with nothing held plays nothing.
    player.executeHook({ hookType: AnimationHookType.DefaultScriptPart, direction: 0, partIndex: 1 } as never, scriptAnchor(o.root));
    expect(resolveDefaultScript).toHaveBeenCalledTimes(2);
    dropHeldRecordsOf(scriptAnchor(o.root));
  });
});

describe('ServerObjectManager.objectForRecord — the object behind a hook anchor', () => {
  it('resolves an object record, the local player\'s own record and a wielded item\'s held copy record (its own, never the holder\'s)', () => {
    const scene = new THREE.Scene();
    const smr = { createSetupMeshWithOverrides: () => new THREE.Group(), loadSetupModel: () => null };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const som = new ServerObjectManager(smr as any, { loadPaletteColors: () => null } as any, scene);
    const data = (guid: number) => ({
      guid, name: 'x', weenieClassId: 1, itemType: 0, position: null, setupId: 0x02000001,
      motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
      basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
      wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
      maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
      velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
      defaultScriptIntensity: 0, iconOverlayId: 0, iconUnderlayId: 0,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const a = som.createObject(data(0x50000011))!;
    const item = som.createObject(data(0x50000012))!;
    expect(som.objectForRecord(a.record!)).toBe(a);
    expect(som.objectForRecord(item.record!)).toBe(item);
    // A held copy's record carries the ITEM's guid: it resolves to the item's object, not to the holder `a`.
    const heldCopy = new ObjectRecord();
    heldCopy.heldGuid = 0x50000012;
    expect(som.objectForRecord(heldCopy)).toBe(item);
    // A record of no object (a loose anchor, a pooled record) has none, even when it carries a live object's guid.
    const stranger = new ObjectRecord();
    stranger.guid = 0x50000011;
    expect(som.objectForRecord(stranger)).toBeUndefined();
    expect(som.objectForRecord(new ObjectRecord())).toBeUndefined();
  });
});
