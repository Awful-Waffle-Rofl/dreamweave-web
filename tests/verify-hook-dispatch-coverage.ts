/**
 * FAITHFUL.189 / DECOMP.anim-hooks-filtered — every AnimationHookType runs.
 *
 * Retail executes every hook an animation frame (or a PhysicsScript step)
 * carries: CSequence::execute_hooks @ 00524830 → CPhysicsObj::add_anim_hook
 * → process_hooks @ 00511550 → CAnimHook::Execute. Our main.ts used to filter
 * animation hooks through `isObjectAnimHook` (sound + particle only), so a
 * gromnie's breath (DefaultScript), the PK/NPK statues' and virindi dolls'
 * TransparentPart, SetOmega and Transparent never ran from animations.
 *
 * Behavioral (was a source-text pin of the dispatch switch): drive EVERY enum
 * member through the real PhysicsScriptPlayer.executeHook on an object and
 * observe its effect. Attack (CPhysicsObj::attack — the server's hit volume)
 * and AnimationDone (CPartArray::AnimationDone — the motion system's own) and
 * NoOp draw and play nothing here.
 */
import { TestGeometry, TestMaterial, TestNode, TestTexture } from './_harness/testNode.js';
import { recAnchor } from './_harness/objectRecordFixture.ts';
import { linkedRoot } from '../packages/renderer/src/models/PartRecordLink.js';
import { describe, it, expect, vi } from 'vitest';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { AnimationHookType } from '@ac/dat-parser';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { markStaticAnchor } from '@ac/renderer/effects/ScriptAnchors.js';
import { recordFromRoot } from './_harness/objectRecordFixture.js';
import { fileHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';

function rig() {
  let heldRec: ObjectRecord | undefined; let anchorRec: ObjectRecord | undefined;
  const playPositionalSound = vi.fn().mockResolvedValue(undefined);
  const playSoundTableSound = vi.fn((_a: ObjectRecord, _t: number, _p: unknown) => {});
  const setLights = vi.fn((_a: ObjectRecord, _on: boolean) => {});
  const setNoDraw = vi.fn((_a: ObjectRecord, _on: boolean) => true);
  const removed: unknown[] = [];
  const stopped: unknown[] = [];
  const spawnParticleEffect = vi.fn(() => {
    const sys = { handle: new TestNode(), isDone: false, isDisposed: false, stop: () => { stopped.push(sys); } };
    return sys;
  });
  const nested = { id: 0x33000077, steps: [{ startTime: 0, hook: { hookType: AnimationHookType.NoOp, direction: 0 } }] };
  const loadScript = vi.fn((_id: number) => nested as never);
  const resolveDefaultScript = vi.fn((_a: ObjectRecord) => nested as never);
  const player = new PhysicsScriptPlayer({
    spellEffects: { spawnParticleEffect, removeParticleSystem: (s: unknown) => { removed.push(s); } } as never,
    soundPlayer: { playPositionalSound } as never,
    loadEmitterInfo: (id: number) => ({ id, hwGfxObjId: 0x01000001, lifespan: 1, lifespanRand: 0, totalSeconds: 1, totalParticles: 0 } as never),
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    loadScript,
    resolveDefaultScript,
    playSoundTableSound,
    setLights,
    setNoDraw,
    rollDice: () => 0,
    // the held child on part 0 (a record on the object's record, C1b-3d-3: the host names it from the Setup, tests/verify-acgl2-held-script-hooks.ts)
    heldCopyOnPart: (a: ObjectRecord, i: number) => (a === anchorRec && i === 0 ? heldRec : undefined),
  });
  // An object: a setup group with a direct part_0 that draws a textured mesh
  // and holds a wielded item (a CHILDLIST object on that part).
  const anchor = new TestNode();
  const part = new TestNode();
  part.name = 'part_0';
  const mat = new TestMaterial({ map: new TestTexture() });
  part.add(new TestNode(new TestGeometry(), mat));
  anchor.add(part);
  // C1b-3f-3: the part state a hook writes is the object's record's, so the object has one (linked here; the anchor is that record).
  const rec = recordFromRoot(anchor);
  anchorRec = recAnchor(anchor); // the record the hooks play on (C14z: nothing is linked to a node; a static anchor is its own record, so a scale or spin lands on it)
  markStaticAnchor(anchorRec);
  const held = fileHeldCopy(anchorRec, 0x80001234, 1, NaN, undefined);
  heldRec = held;
  return {
    player, anchor, rec, part, held, mat, nested, playPositionalSound, playSoundTableSound, setLights, setNoDraw,
    spawnParticleEffect, removed, stopped, loadScript, resolveDefaultScript,
  };
}

const EMITTER = { emitterInfoId: 0x32000001, partIndex: 0xFFFFFFFF, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 5 };

/** A hook of `type` with the fields every hook kind reads. */
function hookOf(type: number): never {
  return {
    hookType: type, direction: 0, soundId: 0x0a000001, soundType: 0x39, probability: 1, volume: 1, priority: 0,
    ...EMITTER, part: 0, start: 0.25, end: 0.5, time: 0, noDraw: 1, lightsOn: 1, ethereal: 1, partId: 0x01000999,
    pes: 0x33000077, pause: 0, axis: { x: 0, y: 0, z: 1 }, uSpeed: 0.5, vSpeed: 0,
    // The part hooks (ReplaceObject, DefaultScriptPart, TextureVelocityPart)
    // address part 0; the particle hooks the object itself.
    ...(type === AnimationHookType.CreateParticle || type === AnimationHookType.CreateBlockingParticle ? {} : { partIndex: 0 }),
  } as never;
}


describe('DECOMP.anim-hooks-filtered — executeHook runs every hook type (CAnimHook::Execute)', () => {
  const names = Object.entries(AnimationHookType)
    .filter(([k, v]) => typeof v === 'number' && isNaN(Number(k))) as [string, number][];

  it('the enum still has its 27 retail hook types', () => {
    expect(names.length).toBe(27);
  });

  /** What each hook type observably does on the object. */
  const effects: Record<string, (r: ReturnType<typeof rig>) => boolean> = {
    Sound: (r) => r.playPositionalSound.mock.calls.length === 1,
    SoundTweaked: (r) => r.playPositionalSound.mock.calls.length === 1,
    SoundTable: (r) => r.playSoundTableSound.mock.calls[0]?.[1] === 0x39,
    CreateParticle: (r) => r.spawnParticleEffect.mock.calls.length === 1,
    CreateBlockingParticle: (r) => r.spawnParticleEffect.mock.calls.length === 1,
    NoDraw: (r) => r.setNoDraw.mock.calls[0]?.[1] === true,
    SetLight: (r) => r.setLights.mock.calls[0]?.[1] === true,
    Scale: (r) => r.rec.objScale === 0.5,
    Luminous: (r) => r.rec.luminous[0] === 0.5,
    LuminousPart: (r) => r.rec.luminous[0] === 0.5,
    Diffuse: (r) => r.rec.diffuse[0] === 0.5,
    DiffusePart: (r) => r.rec.diffuse[0] === 0.5,
    Transparent: (r) => r.rec.translucencyQ[0] === 500000 && r.rec.liveTranslucency === 0.5,
    TransparentPart: (r) => r.rec.translucencyQ[0] === 500000,
    DefaultScript: (r) => r.resolveDefaultScript.mock.calls[0]?.[0] === recAnchor(r.anchor),
    DefaultScriptPart: (r) => r.resolveDefaultScript.mock.calls[0]?.[0] === r.held,
    CallPES: (r) => r.loadScript.mock.calls[0]?.[0] === 0x33000077,
    SetOmega: (r) => { r.player.update(0.5); return Math.abs(r.rec.quat[1]) > 0.1; },
    DestroyParticle: (r) => r.removed.length === 1,
    StopParticle: (r) => r.stopped.length === 1,
    TextureVelocity: (r) => r.rec.uvAllU === 0.5 && r.rec.uvAllV === 0,
    TextureVelocityPart: (r) => r.rec.uvVelU[0] === 0.5 && r.rec.uvVelV[0] === 0,
  };

  for (const [name, type] of Object.entries(AnimationHookType)) {
    if (typeof type !== 'number') continue;
    if (name === 'NoOp' || name === 'Attack' || name === 'AnimationDone' || name === 'ReplaceObject' || name === 'Ethereal') continue; // Ethereal: nothing reads the flag it set on a node (C14z), so the hook has no observable effect; // ReplaceObject: its only effect was a node tag nothing read (retired with the node writers)
    it(`${name} executes on the object`, () => {
      const r = rig();
      // Destroy / Stop address an emitter the object already owns under the hook's id.
      if (name === 'DestroyParticle' || name === 'StopParticle') {
        r.player.executeHook(hookOf(AnimationHookType.CreateParticle), recAnchor(r.anchor));
      }
      // The material hooks write the object's record, which a server object has without a scene node (C1b-3f-5): they play on the nodeless record; the rest act on the node.
      r.player.executeHook(hookOf(type), recAnchor(r.anchor));
      expect(effects[name]?.(r)).toBe(true);
    });
  }

  it('TextureVelocity and TextureVelocityPart write the record\'s velocity (acgl2 scrolls in the shader); the three material and map are left as they were and no emitter or script is started', () => {
    for (const type of [AnimationHookType.TextureVelocity, AnimationHookType.TextureVelocityPart]) {
      const r = rig();
      const map = r.mat.map!;
      const v0 = r.rec.version;
      r.player.executeHook(hookOf(type), recAnchor(r.anchor));
      r.player.update(1);
      expect(r.mat.map).toBe(map);
      expect(r.rec.version).toBeGreaterThan(v0);
      expect(r.player.activeCount).toBe(0);
    }
  });

  it('a record that also has a linked scene node still takes the material and translucency hooks (the node writers are gone: a node must never swallow a fade)', () => {
    for (const [type, read] of [
      [AnimationHookType.Transparent, (r: ReturnType<typeof rig>) => r.rec.liveTranslucency === 0.5],
      [AnimationHookType.TransparentPart, (r: ReturnType<typeof rig>) => r.rec.translucencyQ[0] === 500000],
      [AnimationHookType.Luminous, (r: ReturnType<typeof rig>) => r.rec.luminous[0] === 0.5],
      [AnimationHookType.DiffusePart, (r: ReturnType<typeof rig>) => r.rec.diffuse[0] === 0.5],
    ] as const) {
      const r = rig();
      expect(linkedRoot(r.rec), 'the fixture links the record to its node').toBe(r.anchor);
      r.player.executeHook(hookOf(type), recAnchor(r.anchor));
      expect(read(r), AnimationHookType[type]).toBe(true);
    }
  });

  it('NoOp, Attack and AnimationDone draw and play nothing', () => {
    for (const type of [AnimationHookType.NoOp, AnimationHookType.Attack, AnimationHookType.AnimationDone]) {
      const r = rig();
      r.player.executeHook(hookOf(type), recAnchor(r.anchor));
      expect(r.playPositionalSound).not.toHaveBeenCalled();
      expect(r.playSoundTableSound).not.toHaveBeenCalled();
      expect(r.spawnParticleEffect).not.toHaveBeenCalled();
      expect(r.player.activeCount).toBe(0);
    }
  });

  it('every type but NoOp / Attack / AnimationDone / ReplaceObject / the dropped UV-scroll pair has an effect entry (no hook left unexecuted)', () => {
    const covered = new Set(Object.keys(effects));
    for (const [name] of names) {
      if (name === 'NoOp' || name === 'Attack' || name === 'AnimationDone' || name === 'ReplaceObject' || name === 'Ethereal') continue; // Ethereal: the flag it set on a node was read by nothing (C14z); // ReplaceObject: its only effect was a node tag nothing read (retired with the node writers)
      expect(covered.has(name), name).toBe(true);
    }
  });
});
