/**
 * FAITHFUL.177 — PhysicsScriptPlayer runtime tests.
 *
 * Pins the lifecycle invariants:
 *   1) t=0 hooks fire synchronously inside play() so the caller can rely on
 *      "immediate" effects (e.g. sound-on-spawn) without an update() tick.
 *   2) Hooks at later startTimes fire when update() advances elapsed time past
 *      their threshold — and never twice.
 *   3) Sound hooks dispatch to SoundPlayer.playPositionalSound with the
 *      anchor's world position.
 *   4) CreateParticle hooks resolve the emitterInfoId via the loader and
 *      dispatch to SpellEffects.spawnParticleEffect.
 *   5) Scripts auto-dispose when elapsed exceeds the duration AND all steps
 *      have fired.
 *   6) stopForAnchor() cancels in-flight scripts targeting that anchor.
 *
 * Reference: packages/renderer/src/effects/PhysicsScriptPlayer.ts
 */
import { TestNode, Vec3 } from './_harness/testNode.js';
import { describe, it, expect, vi } from 'vitest';
import { PhysicsScriptPlayer } from '@ac/renderer/effects/PhysicsScriptPlayer.js';
import { AnimationHookType } from '@ac/dat-parser';
import type { PhysicsScript } from '@ac/dat-parser';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';
import { recordFromRoot } from './_harness/objectRecordFixture.js';

/** Build a minimal PhysicsScript instance with synthetic steps for unit testing. */
function makeScript(id: number, steps: Array<{ t: number; hook: object | null }>): PhysicsScript {
  // The type is structural — TS class instances are duck-typed by the player.
  return { id, steps: steps.map(s => ({ startTime: s.t, hook: s.hook as never })) } as never;
}

/** Build a stub SpellEffects with spawnParticleEffect tracked via vi.fn(). */
function makeFakeDeps() {
  const spawnParticleEffect = vi.fn();
  const playPositionalSound = vi.fn().mockResolvedValue(undefined);
  const spellEffects = { spawnParticleEffect } as never;
  const soundPlayer = { playPositionalSound } as never;
  const loadEmitterInfo = vi.fn((id: number) => (
    id === 0xDEADBEEF ? null : ({ id, hwGfxObjId: 0x01000001, lifespan: 1, lifespanRand: 0 } as never)
  ));
  const loadScript = vi.fn();
  const getListenerPos = () => ({ x: 0, y: 0, z: 0 });
  const resolveDefaultScript = vi.fn();
  return { spellEffects, soundPlayer, loadEmitterInfo, loadScript, resolveDefaultScript, getListenerPos, spawnParticleEffect, playPositionalSound };
}

describe('PhysicsScriptPlayer.play — synchronous t=0 dispatch', () => {
  it('fires Sound hooks at t=0 synchronously before update() is called', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    anchor.position.set(10, 20, 30);
    const script = makeScript(0x33000001, [
      { t: 0, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A000042 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(deps.playPositionalSound).toHaveBeenCalledTimes(1);
    const callArgs = deps.playPositionalSound.mock.calls[0];
    expect(callArgs[0]).toBe(0x0A000042);
    expect(callArgs[1]).toEqual({ x: 10, y: 20, z: 30 });
    expect(player.activeCount).toBe(0); // single-step at t=0 → done immediately
  });

  it('fires CreateParticle hooks at t=0 with resolved emitter info', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    anchor.position.set(5, 5, 5);
    const script = makeScript(0x33000002, [
      {
        t: 0,
        hook: {
          hookType: AnimationHookType.CreateParticle,
          direction: 0,
          emitterInfoId: 0x32000001,
          partIndex: 0,
          offset: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
          emitterId: 1,
        },
      },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(deps.loadEmitterInfo).toHaveBeenCalledWith(0x32000001);
    expect(deps.spawnParticleEffect).toHaveBeenCalledTimes(1);
    expect(deps.spawnParticleEffect.mock.calls[0][1]).toEqual({ x: 5, y: 5, z: 5 });
  });

  it('skips CreateParticle hooks when the emitter info is missing', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000003, [
      {
        t: 0,
        hook: {
          hookType: AnimationHookType.CreateParticle,
          direction: 0,
          emitterInfoId: 0xDEADBEEF,
          partIndex: 0,
          offset: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
          emitterId: 1,
        },
      },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(deps.spawnParticleEffect).not.toHaveBeenCalled();
  });
});

describe('PhysicsScriptPlayer.update — time-based dispatch', () => {
  it('fires later hooks when elapsed time crosses their startTime', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000010, [
      { t: 0.5, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A000001 } },
      { t: 1.5, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A000002 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(deps.playPositionalSound).not.toHaveBeenCalled();
    expect(player.activeCount).toBe(1);

    player.update(0.25);
    expect(deps.playPositionalSound).not.toHaveBeenCalled();

    player.update(0.5); // elapsed=0.75, crosses 0.5
    expect(deps.playPositionalSound).toHaveBeenCalledTimes(1);
    expect(deps.playPositionalSound.mock.calls[0][0]).toBe(0x0A000001);

    player.update(1.0); // elapsed=1.75, crosses 1.5
    expect(deps.playPositionalSound).toHaveBeenCalledTimes(2);
    expect(deps.playPositionalSound.mock.calls[1][0]).toBe(0x0A000002);

    // Script duration is 1.5; elapsed past that AND all steps fired → disposed.
    expect(player.activeCount).toBe(0);
  });

  it('does not double-fire hooks across multiple update() ticks', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000011, [
      { t: 0.1, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A000003 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    player.update(1.0);
    player.update(1.0);
    player.update(1.0);
    expect(deps.playPositionalSound).toHaveBeenCalledTimes(1);
  });
});

describe('PhysicsScriptPlayer.stopForAnchor — cancellation', () => {
  it('removes only the scripts targeting that anchor', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const a = new TestNode();
    const b = new TestNode();
    const longScript = makeScript(0x33000020, [
      { t: 10, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A000099 } },
    ]);
    player.play(longScript, scriptAnchor(a));
    player.play(longScript, scriptAnchor(b));
    expect(player.activeCount).toBe(2);

    player.stopForAnchor(scriptAnchor(a));
    expect(player.activeCount).toBe(1);

    // The remaining b-anchored script still fires its hook.
    player.update(15);
    expect(deps.playPositionalSound).toHaveBeenCalledTimes(1);
    expect(deps.playPositionalSound.mock.calls[0][1]).toEqual(a === b ? { x: 0, y: 0, z: 0 } : { x: 0, y: 0, z: 0 });
  });
});

describe('PhysicsScriptPlayer — NoDraw hook', () => {
  it('toggles anchor.visible when the NoDraw hook fires', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    expect(anchor.visible).toBe(true);
    const script = makeScript(0x33000030, [
      { t: 0, hook: { hookType: AnimationHookType.NoDraw, direction: 0, noDraw: 1 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(anchor.visible).toBe(false);
  });
});

describe('PhysicsScriptPlayer — tween hooks (Scale / Luminous / Diffuse / Transparent)', () => {
  it('Scale hook interpolates anchor.scale from current to end over time', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    anchor.scale.setScalar(1.0);
    const script = makeScript(0x33000060, [
      { t: 0, hook: { hookType: AnimationHookType.Scale, direction: 0, end: 2.0, time: 1.0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    // immediately at t=0 — scale unchanged
    expect(anchor.scale.x).toBeCloseTo(1.0);
    player.update(0.5);
    // halfway — should be 1.5
    expect(anchor.scale.x).toBeCloseTo(1.5, 1);
    player.update(0.5);
    // done — should be 2.0
    expect(anchor.scale.x).toBeCloseTo(2.0, 4);
    expect(player.activeCount).toBe(0);
  });

  it('Scale hook reports every value it writes to the host (the setScale dep), so the host can keep the object\'s record in step', () => {
    const setScale = vi.fn();
    const player = new PhysicsScriptPlayer({ ...makeFakeDeps(), setScale });
    const anchor = new TestNode();
    const script = makeScript(0x33000061, [
      { t: 0, hook: { hookType: AnimationHookType.Scale, direction: 0, end: 2.0, time: 1.0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    player.update(0.5);
    player.update(0.5);
    expect(setScale).toHaveBeenCalled();
    const values = setScale.mock.calls.map((c) => c[1] as number);
    for (const c of setScale.mock.calls) expect(c[0]).toBe(scriptAnchor(anchor));
    expect(values).toEqual([...values].sort((x, y) => x - y)); // a ramp up: each report is no lower than the last
    expect(new Set(values).size).toBeGreaterThan(1); // it ramped, it did not report one value
    expect(setScale.mock.calls.at(-1)![1]).toBeCloseTo(2.0, 4);
    expect(anchor.scale.x).toBeCloseTo(2.0, 4);
  });

  // CPhysicsPart::SetLuminosity → CMaterial::SetLuminositySimple: the value IS the part's luminosity. The slot in the object's record holds it (C1b-3f-3: no material is written).
  it('Luminous hook interpolates the luminosity of every part in the object\'s record', async () => {
    const { TestMaterial: MeshLambertMaterial, TestNode: Mesh, TestGeometry: BufferGeometry } = await import('./_harness/testNode.js');
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const mat = new MeshLambertMaterial();
    const part = new TestNode(); part.name = 'part_0';
    part.add(new Mesh(new BufferGeometry(), mat));
    anchor.add(part);
    const rec = recordFromRoot(anchor);
    const script = makeScript(0x33000061, [
      { t: 0, hook: { hookType: AnimationHookType.Luminous, direction: 0, start: 0, end: 2.0, time: 1.0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(rec.luminous[0]).toBeCloseTo(0);
    player.update(0.5);
    expect(rec.luminous[0]).toBeCloseTo(1.0, 1);
    player.update(0.5);
    expect(rec.luminous[0]).toBeCloseTo(2.0, 4);
    expect(mat.emissive.r).toBe(0); // the material is not written
  });

  it('Transparent hook tweens TRANSLUCENCY (CPhysicsObj::SetTranslucency2 @ 0050fb50): 1 → 0 fades in', async () => {
    const { TestMaterial: MeshBasicMaterial, TestNode: Mesh, TestGeometry: BufferGeometry } = await import('./_harness/testNode.js');
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const mat = new MeshBasicMaterial();
    const mesh = new Mesh(new BufferGeometry(), mat);
    const part = new TestNode(); part.name = 'part_0'; part.add(mesh); anchor.add(part);
    const rec = recordFromRoot(anchor);
    const script = makeScript(0x33000062, [
      { t: 0, hook: { hookType: AnimationHookType.Transparent, direction: 0, start: 1.0, end: 0.0, time: 2.0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    // Translucency 1.0 = invisible: CPhysicsPart::SetTranslucency sets the part's no-draw bit (SWEEP1006 part no-draw): the part's slot says so, and neither the mesh nor the material is touched.
    expect(rec.partHidden[0]).toBe(1);
    expect(mesh.visible).toBe(true);
    expect(mat.visible).toBe(true);
    player.update(1.0);
    expect(rec.partHidden[0]).toBe(0);
    expect(rec.translucencyQ[0]).toBeGreaterThan(400000);
    expect(rec.translucencyQ[0]).toBeLessThan(600000);
    expect(rec.liveTranslucency).toBeCloseTo(0.5, 1);
    player.update(1.0);
    // BUG.transparent-hook-inverted — ends SOLID (the Create fade-in), not invisible.
    expect([rec.translucencyQ[0], rec.partHidden[0]]).toEqual([0, 0]);
    expect([mat.opacity, mat.transparent]).toEqual([1, false]);
  });
});

describe('PhysicsScriptPlayer — SoundTweaked (probability-gated)', () => {
  it('fires the sound when probability is 1.0', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000080, [
      {
        t: 0,
        hook: {
          hookType: AnimationHookType.SoundTweaked,
          direction: 0,
          soundId: 0x0A000077,
          priority: 1,
          probability: 1.0,
          volume: 1.0,
        },
      },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(deps.playPositionalSound).toHaveBeenCalledTimes(1);
    expect(deps.playPositionalSound.mock.calls[0][0]).toBe(0x0A000077);
  });

  it('skips the sound when probability is 0.0', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000081, [
      {
        t: 0,
        hook: {
          hookType: AnimationHookType.SoundTweaked,
          direction: 0,
          soundId: 0x0A000077,
          priority: 1,
          probability: 0.0,
          volume: 1.0,
        },
      },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(deps.playPositionalSound).not.toHaveBeenCalled();
  });
});

describe('PhysicsScriptPlayer — Ethereal/ReplaceObject/CallPES/SetOmega', () => {
  it('Ethereal hook sets userData.ethereal flag on anchor', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000070, [
      { t: 0, hook: { hookType: AnimationHookType.Ethereal, direction: 0, ethereal: 1 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(anchor.userData.ethereal).toBe(true);
  });

  it('Ethereal hook with ethereal=0 sets flag to false', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000071, [
      { t: 0, hook: { hookType: AnimationHookType.Ethereal, direction: 0, ethereal: 0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(anchor.userData.ethereal).toBe(false);
  });

  it('ReplaceObject hook tags a named part with replacePartId', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const part = new TestNode();
    part.name = 'part_3';
    anchor.add(part);
    const script = makeScript(0x33000072, [
      { t: 0, hook: { hookType: AnimationHookType.ReplaceObject, direction: 0, partIndex: 3, partId: 0x01000abc } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(part.userData.replacePartId).toBe(0x01000abc);
  });

  it('CallPES with pause=0 invokes the nested script synchronously', () => {
    const deps = makeFakeDeps();
    const nestedSound = vi.fn();
    deps.loadScript = vi.fn(() => makeScript(0x33000099, [
      {
        t: 0,
        hook: {
          hookType: AnimationHookType.Sound,
          direction: 0,
          soundId: 0x0A0000aa,
        },
      },
    ]));
    deps.playPositionalSound = nestedSound as never;
    const player = new PhysicsScriptPlayer({ ...deps, soundPlayer: { playPositionalSound: nestedSound.mockResolvedValue(undefined) } as never });
    const anchor = new TestNode();
    const script = makeScript(0x33000073, [
      { t: 0, hook: { hookType: AnimationHookType.CallPES, direction: 0, pes: 0x33000099, pause: 0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(deps.loadScript).toHaveBeenCalledWith(0x33000099);
    expect(nestedSound).toHaveBeenCalled();
  });

  it('SetOmega hook stashes axis on anchor.userData.omega', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000074, [
      { t: 0, hook: { hookType: AnimationHookType.SetOmega, direction: 0, axis: { x: 0, y: 1, z: 0 } } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(anchor.userData.omega).toEqual({ x: 0, y: 1, z: 0 });
  });

  it('CallPES with pause>0 plays the nested script after RollDice(0, pause) on the object clock (CallPES @ 00511af0)', () => {
    const deps = makeFakeDeps();
    const nestedSound = vi.fn().mockResolvedValue(undefined);
    deps.loadScript = vi.fn(() => makeScript(0x330000a0, [
      { t: 0, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A0000ab } },
    ]));
    const rollDice = vi.fn((_min: number, max: number) => max * 0.5);
    const player = new PhysicsScriptPlayer({ ...deps, rollDice, soundPlayer: { playPositionalSound: nestedSound } as never });
    const anchor = new TestNode();
    const script = makeScript(0x33000075, [
      { t: 0, hook: { hookType: AnimationHookType.CallPES, direction: 0, pes: 0x330000a0, pause: 2 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(rollDice).toHaveBeenCalledWith(0, 2);
    expect(nestedSound).not.toHaveBeenCalled();
    player.update(0.9);
    expect(nestedSound).not.toHaveBeenCalled();
    player.update(0.1); // the rolled 1.0 s has passed
    expect(nestedSound).toHaveBeenCalledTimes(1);
  });

  it('stopForAnchor cancels a pending CallPES so the nested script never fires', () => {
    const deps = makeFakeDeps();
    const nestedSound = vi.fn().mockResolvedValue(undefined);
    deps.loadScript = vi.fn(() => makeScript(0x330000a1, [
      { t: 0, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A0000ac } },
    ]));
    const player = new PhysicsScriptPlayer({ ...deps, rollDice: (_a, max) => max, soundPlayer: { playPositionalSound: nestedSound } as never });
    const anchor = new TestNode();
    const script = makeScript(0x33000076, [
      { t: 0, hook: { hookType: AnimationHookType.CallPES, direction: 0, pes: 0x330000a1, pause: 2 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    player.stopForAnchor(scriptAnchor(anchor));
    player.update(5);
    expect(nestedSound).not.toHaveBeenCalled();
  });
});

describe('PhysicsScriptPlayer — per-part tween hooks (LuminousPart / DiffusePart / TransparentPart)', () => {
  const twoParts = async (n0: number, n1: number) => {
    const { TestMaterial: MeshBasicMaterial, TestNode: Mesh, TestGeometry: BufferGeometry } = await import('./_harness/testNode.js');
    const anchor = new TestNode();
    const mk = (n: number) => { const p = new TestNode(); p.name = `part_${n}`; p.add(new Mesh(new BufferGeometry(), new MeshBasicMaterial())); anchor.add(p); return p; };
    const p0 = mk(n0), p1 = mk(n1);
    return { anchor, p0, p1, rec: recordFromRoot(anchor) };
  };

  it('LuminousPart interpolates the luminosity only on the named part\'s slot', async () => {
    const { anchor, rec } = await twoParts(0, 2);
    const player = new PhysicsScriptPlayer(makeFakeDeps());
    const script = makeScript(0x33000095, [
      { t: 0, hook: { hookType: AnimationHookType.LuminousPart, direction: 0, part: 2, start: 0, end: 2.0, time: 1.0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(rec.luminous[0]).toBeNaN();
    expect(rec.luminous[2]).toBeCloseTo(0);
    player.update(0.5);
    expect(rec.luminous[0]).toBeNaN(); // unaffected
    expect(rec.luminous[2]).toBeCloseTo(1.0, 1);
    player.update(0.5);
    expect(rec.luminous[2]).toBeCloseTo(2.0, 4);
  });

  it('DiffusePart scales the diffusion only on the named part\'s slot', async () => {
    const { anchor, rec } = await twoParts(0, 1);
    const player = new PhysicsScriptPlayer(makeFakeDeps());
    const script = makeScript(0x33000096, [
      { t: 0, hook: { hookType: AnimationHookType.DiffusePart, direction: 0, part: 1, start: 1.0, end: 0.5, time: 1.0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(rec.diffuse[0]).toBeNaN();
    expect(rec.diffuse[1]).toBeCloseTo(1.0);
    player.update(1.0);
    expect(rec.diffuse[0]).toBeNaN(); // unaffected
    expect(rec.diffuse[1]).toBeCloseTo(0.5, 4);
  });

  it('TransparentPart tweens translucency on the named part\'s slot only', async () => {
    const { anchor, p0, rec } = await twoParts(5, 0);
    const player = new PhysicsScriptPlayer(makeFakeDeps());
    const script = makeScript(0x33000097, [
      { t: 0, hook: { hookType: AnimationHookType.TransparentPart, direction: 0, part: 5, start: 1.0, end: 0.0, time: 1.0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    // Translucency 1 → 0: the named part fades in from invisible (its no-draw bit); others untouched.
    expect([rec.partHidden[5], rec.partHidden[0]]).toEqual([1, 0]);
    expect(p0.children[0].visible).toBe(true);
    player.update(0.5);
    expect(rec.partHidden[5]).toBe(0);
    expect(rec.translucencyQ[5]).toBeGreaterThan(400000);
    expect(rec.translucencyQ[5]).toBeLessThan(600000);
    expect(rec.translucencyQ[0]).toBe(0);
    player.update(0.5);
    expect([rec.translucencyQ[5], rec.translucencyQ[0]]).toEqual([0, 0]);
  });
});

describe('PhysicsScriptPlayer — DefaultScript / DefaultScriptPart', () => {
  it('DefaultScript plays the object\'s play_default_script (resolveDefaultScript: PhysicsDesc script via its table)', () => {
    const deps = makeFakeDeps();
    const nestedSound = vi.fn().mockResolvedValue(undefined);
    deps.resolveDefaultScript = vi.fn(() => makeScript(0x33000abc, [
      { t: 0, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A000123 } },
    ]));
    const player = new PhysicsScriptPlayer({
      ...deps,
      soundPlayer: { playPositionalSound: nestedSound } as never,
    });
    const anchor = new TestNode();
    anchor.userData.setupId = 0x02000081;
    const script = makeScript(0x33000200, [
      { t: 0, hook: { hookType: AnimationHookType.DefaultScript, direction: 0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(deps.resolveDefaultScript).toHaveBeenCalledWith(scriptAnchor(anchor));
    expect(nestedSound).toHaveBeenCalled();
  });

  it('DefaultScript no-ops when the object has no default script', () => {
    const deps = makeFakeDeps();
    deps.resolveDefaultScript = vi.fn(() => null);
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000201, [
      { t: 0, hook: { hookType: AnimationHookType.DefaultScript, direction: 0 } },
    ]);
    expect(() => player.play(script, scriptAnchor(anchor))).not.toThrow();
  });
});

describe('PhysicsScriptPlayer — SetLight (SetLightHook::Execute → CPhysicsObj::set_lights)', () => {
  // BUG.setlight-hook-emissive-only — the hook switches the OBJECT's lights
  // (LightingOn + InitLights / DestroyLights), never its materials.
  it('SetLight lightsOn=1 asks the object to build its lights and leaves emissive alone', async () => {
    const { TestMaterial: MeshStandardMaterial, TestNode: Mesh, TestGeometry: BufferGeometry } = await import('./_harness/testNode.js');
    const setLights = vi.fn();
    const player = new PhysicsScriptPlayer({ ...makeFakeDeps(), setLights });
    const anchor = new TestNode();
    const mat = new MeshStandardMaterial({ emissive: 0xff8000 });
    mat.emissiveIntensity = 0;
    anchor.add(new Mesh(new BufferGeometry(), mat));
    const script = makeScript(0x33000500, [
      { t: 0, hook: { hookType: AnimationHookType.SetLight, direction: 0, lightsOn: 1 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(anchor.userData.lit).toBe(true);
    expect(setLights).toHaveBeenCalledWith(scriptAnchor(anchor), true);
    expect(mat.emissiveIntensity).toBe(0);
  });

  it('SetLight lightsOn=0 asks the object to destroy its lights', async () => {
    const { TestMaterial: MeshStandardMaterial, TestNode: Mesh, TestGeometry: BufferGeometry } = await import('./_harness/testNode.js');
    const setLights = vi.fn();
    const player = new PhysicsScriptPlayer({ ...makeFakeDeps(), setLights });
    const anchor = new TestNode();
    const mat = new MeshStandardMaterial({ emissive: 0xff8000 });
    mat.emissiveIntensity = 1.0;
    anchor.add(new Mesh(new BufferGeometry(), mat));
    const script = makeScript(0x33000501, [
      { t: 0, hook: { hookType: AnimationHookType.SetLight, direction: 0, lightsOn: 0 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(anchor.userData.lit).toBe(false);
    expect(setLights).toHaveBeenCalledWith(scriptAnchor(anchor), false);
    expect(mat.emissiveIntensity).toBe(1.0);
  });
});

describe('PhysicsScriptPlayer — continuous effects (SetOmega rotation)', () => {
  it('SetOmega rotates the anchor over time on update(dt)', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    // omega.z = π/2 rad/sec around AC Z (= our Y) → 90° per second.
    const script = makeScript(0x33000400, [
      { t: 0, hook: { hookType: AnimationHookType.SetOmega, direction: 0, axis: { x: 0, y: 0, z: Math.PI / 2 } } },
    ]);
    const startQuatY = anchor.quaternion.y;
    player.play(script, scriptAnchor(anchor));
    expect(startQuatY).toBe(0);
    // Tick 1 second — anchor should have rotated ~90°.
    player.update(1.0);
    // sin(π/4) for half-angle → quat.y ≈ 0.707
    expect(Math.abs(anchor.quaternion.y)).toBeGreaterThan(0.5);
  });

  it('SetOmega with zero axis stops an existing rotation', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    player.play(makeScript(0x33000401, [
      { t: 0, hook: { hookType: AnimationHookType.SetOmega, direction: 0, axis: { x: 0, y: 0, z: 1 } } },
    ]), scriptAnchor(anchor));
    player.update(0.5);
    const snapY = anchor.quaternion.y;
    expect(snapY).not.toBe(0);
    // Now stop with zero axis.
    player.play(makeScript(0x33000402, [
      { t: 0, hook: { hookType: AnimationHookType.SetOmega, direction: 0, axis: { x: 0, y: 0, z: 0 } } },
    ]), scriptAnchor(anchor));
    player.update(0.5);
    // After stopping, the quaternion should be unchanged (no further rotation).
    expect(anchor.quaternion.y).toBeCloseTo(snapY, 4);
  });

  it('stopForAnchor clears continuous omega + texture-velocity', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    player.play(makeScript(0x33000420, [
      { t: 0, hook: { hookType: AnimationHookType.SetOmega, direction: 0, axis: { x: 0, y: 0, z: 1 } } },
      { t: 0, hook: { hookType: AnimationHookType.TextureVelocity, direction: 0, uSpeed: 1.0, vSpeed: 0.0 } },
    ]), scriptAnchor(anchor));
    player.update(0.5);
    const beforeY = anchor.quaternion.y;
    player.stopForAnchor(scriptAnchor(anchor));
    player.update(1.0);
    // After stopForAnchor, no further rotation
    expect(anchor.quaternion.y).toBeCloseTo(beforeY, 4);
  });
});

describe('PhysicsScriptPlayer — TextureVelocity / TextureVelocityPart write the record (acgl2 scrolls in the shader; the feed hands the velocity to the draw side)', () => {
  const rigRec = () => {
    const anchor = new TestNode();
    for (let i = 0; i < 2; i++) { const part = new TestNode(); part.name = `part_${i}`; anchor.add(part); }
    return { anchor, rec: recordFromRoot(anchor) };
  };
  const slot = (rec: { uvVelU: Float32Array; uvVelV: Float32Array; uvAllU: number; uvAllV: number }, i: number): [number, number] => (i < rec.uvVelU.length ? [rec.uvVelU[i], rec.uvVelV[i]] : [rec.uvAllU, rec.uvAllV]);

  it('TextureVelocity SETS every part (read through the record: slots and parts built later)', () => {
    const { anchor, rec } = rigRec();
    const player = new PhysicsScriptPlayer(makeFakeDeps());
    player.play(makeScript(0x33000300, [{ t: 0, hook: { hookType: AnimationHookType.TextureVelocity, direction: 0, uSpeed: 0.5, vSpeed: -0.25 } }]), scriptAnchor(anchor));
    expect(slot(rec, 0)).toEqual([0.5, -0.25]);
    expect(slot(rec, 1)).toEqual([0.5, -0.25]);
    expect(slot(rec, 7)).toEqual([0.5, -0.25]); // a part built after the hook
  });

  it('TextureVelocityPart sets one part only and, after a whole-object hook, replaces that part\'s value (SET, never add)', () => {
    const { anchor, rec } = rigRec();
    const player = new PhysicsScriptPlayer(makeFakeDeps());
    player.play(makeScript(0x33000301, [
      { t: 0, hook: { hookType: AnimationHookType.TextureVelocity, direction: 0, uSpeed: 0.5, vSpeed: 0 } },
      { t: 0, hook: { hookType: AnimationHookType.TextureVelocityPart, direction: 0, partIndex: 0, uSpeed: 1.0, vSpeed: 0.5 } },
    ]), scriptAnchor(anchor));
    expect(slot(rec, 0)).toEqual([1.0, 0.5]);
    expect(slot(rec, 1)).toEqual([0.5, 0]);
    expect(slot(rec, 5)).toEqual([0.5, 0]);
  });

  it('a later whole-object (0, 0) removes every velocity, per-part ones included, and a part hook alone leaves the others unscrolled', () => {
    const { anchor, rec } = rigRec();
    const player = new PhysicsScriptPlayer(makeFakeDeps());
    player.play(makeScript(0x33000302, [{ t: 0, hook: { hookType: AnimationHookType.TextureVelocityPart, direction: 0, partIndex: 1, uSpeed: 0.1, vSpeed: 0.1 } }]), scriptAnchor(anchor));
    expect(slot(rec, 0)).toEqual([0, 0]);
    expect(Math.fround(slot(rec, 1)[0])).toBe(Math.fround(0.1));
    player.play(makeScript(0x33000303, [{ t: 0, hook: { hookType: AnimationHookType.TextureVelocity, direction: 0, uSpeed: 0, vSpeed: 0 } }]), scriptAnchor(anchor));
    expect([slot(rec, 0), slot(rec, 1), slot(rec, 9)]).toEqual([[0, 0], [0, 0], [0, 0]]);
  });

  it('control: a script without the hooks leaves the record\'s velocity alone and the version still', () => {
    const { anchor, rec } = rigRec();
    const v = rec.version;
    new PhysicsScriptPlayer(makeFakeDeps()).play(makeScript(0x33000304, [{ t: 0, hook: { hookType: AnimationHookType.SetOmega, direction: 0, axis: { x: 0, y: 0, z: 1 } } }]), scriptAnchor(anchor));
    expect(slot(rec, 0)).toEqual([0, 0]);
    expect(rec.version).toBe(v);
  });
});

describe('PhysicsScriptPlayer — DestroyParticle / StopParticle address the emitter by hook id', () => {
  /** Deps whose spawnParticleEffect hands back a stoppable fake system. */
  function depsWithSystems() {
    const deps = makeFakeDeps();
    const systems: Array<{ stop: ReturnType<typeof vi.fn>; handle: TestNode }> = [];
    deps.spawnParticleEffect.mockImplementation(() => {
      const sys = { stop: vi.fn(), handle: new TestNode() };
      systems.push(sys);
      return sys;
    });
    const removeParticleSystem = vi.fn();
    (deps.spellEffects as unknown as { removeParticleSystem: typeof removeParticleSystem }).removeParticleSystem = removeParticleSystem;
    return { deps, systems, removeParticleSystem };
  }
  const create = (emitterId: number) => ({
    hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x32000109, partIndex: 0xFFFFFFFF,
    offset: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, emitterId,
  });

  it('StopParticle stops only the emitter holding that id (StopParticleEmitter @ 0051b7b0)', () => {
    const { deps, systems } = depsWithSystems();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    player.executeHook(create(19) as never, scriptAnchor(anchor));
    player.executeHook(create(20) as never, scriptAnchor(anchor));
    player.executeHook({ hookType: AnimationHookType.StopParticle, direction: 0, emitterId: 19 } as never, scriptAnchor(anchor));
    expect(systems[0].stop).toHaveBeenCalledTimes(1);
    expect(systems[1].stop).not.toHaveBeenCalled();
    // An unknown id is a no-op.
    player.executeHook({ hookType: AnimationHookType.StopParticle, direction: 0, emitterId: 99 } as never, scriptAnchor(anchor));
  });

  it('DestroyParticle removes the emitter and its particles at once (DestroyParticleEmitter @ 0051b770)', () => {
    const { deps, systems, removeParticleSystem } = depsWithSystems();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    player.executeHook(create(7) as never, scriptAnchor(anchor));
    player.executeHook({ hookType: AnimationHookType.DestroyParticle, direction: 0, emitterId: 7 } as never, scriptAnchor(anchor));
    expect(removeParticleSystem).toHaveBeenCalledWith(systems[0]);
    expect(player.emittersFor(scriptAnchor(anchor)).size).toBe(0);
  });

  it('a CreateParticle reusing a live id replaces that emitter (CreateParticleEmitter @ 0051b6c0)', () => {
    const { deps, systems, removeParticleSystem } = depsWithSystems();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    player.executeHook(create(1) as never, scriptAnchor(anchor));
    player.executeHook(create(1) as never, scriptAnchor(anchor));
    expect(removeParticleSystem).toHaveBeenCalledWith(systems[0]);
    expect(player.emittersFor(scriptAnchor(anchor)).get(1)).toBe(systems[1]);
  });

  it('an emitter without a hardware GfxObj is never created (ParticleEmitter::SetInfo @ 0051ce90)', () => {
    const { deps } = depsWithSystems();
    deps.loadEmitterInfo.mockImplementation((id: number) => ({ id, hwGfxObjId: 0, gfxObjId: 0x01000001, lifespan: 1, lifespanRand: 0 }) as never);
    const player = new PhysicsScriptPlayer(deps);
    player.executeHook(create(3) as never, scriptAnchor(new TestNode()));
    expect(deps.spawnParticleEffect).not.toHaveBeenCalled();
  });
});

describe('PhysicsScriptPlayer.play — empty / single-step scripts', () => {
  it('no-ops for scripts with zero steps', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    const anchor = new TestNode();
    const script = makeScript(0x33000040, []);
    player.play(script, scriptAnchor(anchor));
    expect(player.activeCount).toBe(0);
    expect(deps.playPositionalSound).not.toHaveBeenCalled();
  });

  it('uses the anchor world position (not local) for sound + particle dispatch', () => {
    const deps = makeFakeDeps();
    const player = new PhysicsScriptPlayer(deps);
    // Build a parent-child chain so anchor's worldPosition != localPosition.
    const parent = new TestNode();
    parent.position.set(100, 200, 300);
    const anchor = new TestNode();
    anchor.position.set(1, 2, 3);
    parent.add(anchor);
    // Crucial: invoke updateMatrixWorld so getWorldPosition returns the composed value.
    parent.updateMatrixWorld(true);
    expect(anchor.getWorldPosition(new Vec3())).toEqual(new Vec3(101, 202, 303));
    const script = makeScript(0x33000050, [
      { t: 0, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A000050 } },
    ]);
    player.play(script, scriptAnchor(anchor));
    expect(deps.playPositionalSound.mock.calls[0][1]).toEqual({ x: 101, y: 202, z: 303 });
  });
});
