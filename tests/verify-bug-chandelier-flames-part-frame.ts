/**
 * BUG.chandelier-flames-detached (2026-12-06). The Viamont Staging Area chandeliers (Setup 0x02000b50, EnvCell
 * 0x00580369) drew no flames on their candles; a ring of flames hung about 1.8 m too low.
 *
 * The Setup's one part rests 1.77 m above the object origin (Resting placement 0x65), and its DefaultScript
 * 0x33000bb5 puts six CreateParticle hooks on part 0, each 1.33 m below the part. A batched (instanced) static plays
 * that script on a transform-only anchor with no `part_N` node, so PhysicsScriptPlayer.emitterParentNode fell back to
 * the anchor and the part's placement was lost. recordAnchorParts keeps it as a dormant part the emitter materializes.
 *
 * These pin the world position the particle system RECEIVES (the spawn point and the frame source it follows), not the
 * records the fix writes.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import * as THREE from 'three';
import { existsSync } from 'node:fs';
import { PhysicsScriptPlayer } from '@ac/renderer/effects/PhysicsScriptPlayer.js';
import { recordAnchorParts } from '@ac/renderer/models/SetupModelRenderer.js';
import { elidedPartIndices, partOrMaterialize } from '@ac/renderer/models/ElidedParts.js';
import { STATIC_SCRIPT_KEY } from '@ac/renderer/world/StaticScriptDriver.js';
import { AnimationHookType } from '@ac/dat-parser';
import type { PhysicsScript, ParticleEmitterInfo } from '@ac/dat-parser';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';

const EMITTER: Partial<ParticleEmitterInfo> = {
  id: 0x32000020, emitterType: 1, particleType: 9, gfxObjId: 0, hwGfxObjId: 0x0100162D,
  birthrate: 0.1, maxParticles: 8, initialParticles: 4, totalParticles: 0, totalSeconds: 0, lifespan: 1, lifespanRand: 0,
};

interface Spawn { start: { x: number; y: number; z: number }; world: THREE.Vector3 }

/** A player whose particle spawns are recorded: the spawn point it is given and where its frame source puts the emitter. */
function rig() {
  const spawns: Spawn[] = [];
  const spawnParticleEffect = vi.fn((_info: unknown, start: { x: number; y: number; z: number }, _c: unknown, _s: unknown, _l: unknown, opts: { frameSource?: { offset: { x: number; y: number; z: number }; getFrame(p: THREE.Vector3, q: THREE.Quaternion): boolean } }) => {
    const fs = opts.frameSource!;
    const pos = new THREE.Vector3(), quat = new THREE.Quaternion();
    expect(fs.getFrame(pos, quat)).toBe(true);
    // ParticleFrameSource: the offset is in the node's local frame, AC axes (x, y, z) -> three (x, z, y).
    const world = new THREE.Vector3(fs.offset.x, fs.offset.z, fs.offset.y).applyQuaternion(quat).add(pos);
    spawns.push({ start: { ...start }, world });
    return { stop() {}, isStopped: false, isDone: false, isDisposed: false, object3D: { visible: true }, rebindParent() {} } as never;
  });
  const player = new PhysicsScriptPlayer({
    spellEffects: { spawnParticleEffect, removeParticleSystem: vi.fn() } as never,
    soundPlayer: { playPositionalSound: vi.fn().mockResolvedValue(undefined) } as never,
    loadEmitterInfo: () => EMITTER as never,
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    resolveEmitterSprite: () => ({ map: { isTexture: true }, additive: true, sizeScale: 1 }) as never,
  } as never);
  return { player, spawns };
}

const identity = { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };
const createOn = (partIndex: number, x: number, y: number, z: number) => ({
  startTime: 0,
  hook: { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: EMITTER.id, partIndex, emitterId: 0,
    offset: { origin: { x, y, z }, orientation: { w: 1, x: 0, y: 0, z: 0 } } },
});
const scriptOf = (steps: ReturnType<typeof createOn>[]) => ({ id: 0x33000001, steps }) as unknown as PhysicsScript;

/** Hand-built Setup shaped like 0x02000b50 (one part resting 1.77 m up) plus a second part at the origin. */
const setup = {
  parts: [0x01000001, 0x01000002],
  parentIndex: [] as number[],
  defaultScale: [] as { x: number; y: number; z: number }[],
  placementFrames: new Map([
    [0, { frames: [identity, identity] }],
    [0x65, { frames: [{ origin: { x: 0, y: 0, z: 1.77 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, identity] }],
  ]),
} as never;

describe('BUG.chandelier-flames-detached: a part-attached emitter on a transform-only anchor rides the part placement', () => {
  it('the spawn point and the followed frame sit at part placement + hook offset, not at the anchor origin', () => {
    const { player, spawns } = rig();
    const scene = new THREE.Scene();
    const anchor = new THREE.Object3D();
    anchor.position.set(10, 20, 30);
    scene.add(anchor);
    recordAnchorParts(anchor, setup);
    player.playInternal(scriptOf([createOn(0, 0.72, 0.03, -1.33)]), scriptAnchor(anchor));
    expect(spawns).toHaveLength(1);
    // AC (0.72, 0.03, 1.77 - 1.33) -> three (x, z, y) on an anchor at (10, 20, 30).
    expect(spawns[0].world.toArray()).toEqual([10.72, 20 + 1.77 - 1.33, 30.03].map(v => expect.closeTo(v, 5)));
    expect(spawns[0].start.y).toBeCloseTo(20 + 1.77 - 1.33, 5);
    expect(spawns[0].start.x).toBeCloseTo(10.72, 5);
  });

  it('a part at the origin and a whole-object hook keep the anchor frame (no node, no cost)', () => {
    const { player, spawns } = rig();
    const scene = new THREE.Scene();
    const anchor = new THREE.Object3D();
    anchor.position.set(1, 2, 3);
    scene.add(anchor);
    expect(recordAnchorParts(anchor, setup)).toBe(1); // part 1 sits at the origin: nothing recorded for it
    expect(elidedPartIndices(anchor)).toEqual([0]);
    player.playInternal(scriptOf([createOn(1, 0, 0, 0.5), createOn(0xffffffff, 0, 0, 0.5)]), scriptAnchor(anchor));
    expect(spawns.map(s => s.world.y)).toEqual([expect.closeTo(2.5, 5), expect.closeTo(2.5, 5)]);
    expect(anchor.children).toHaveLength(0);
  });

  it('an anchor that is turned follows its part: the offset rotates with the object', () => {
    const { player, spawns } = rig();
    const scene = new THREE.Scene();
    const anchor = new THREE.Object3D();
    anchor.rotation.y = Math.PI / 2; // a quarter turn about up
    scene.add(anchor);
    recordAnchorParts(anchor, setup);
    player.playInternal(scriptOf([createOn(0, 1, 0, -1.33)]), scriptAnchor(anchor));
    // AC x (three x) 1 m turned a quarter about Y lands on three -z; height unchanged by the turn.
    expect(spawns[0].world.x).toBeCloseTo(0, 5);
    expect(spawns[0].world.z).toBeCloseTo(-1, 5);
    expect(spawns[0].world.y).toBeCloseTo(1.77 - 1.33, 5);
  });

  it('a rotated part turns the hook offset with it, a scaled part keeps its scale on the node (orientation and scale are pinned)', () => {
    const c = Math.SQRT1_2;
    const turned = { // AC: part 0 at (0.5, 0, 1) turned 90 degrees about AC z; part 1 at (0, 2, 0), default scale (2, 3, 4)
      parts: [0x01000001, 0x01000002], parentIndex: [] as number[],
      defaultScale: [{ x: 1, y: 1, z: 1 }, { x: 2, y: 3, z: 4 }],
      placementFrames: new Map([[0x65, { frames: [
        { origin: { x: 0.5, y: 0, z: 1 }, orientation: { w: c, x: 0, y: 0, z: c } },
        { origin: { x: 0, y: 2, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
      ] }]]),
    } as never;
    const { player, spawns } = rig();
    const scene = new THREE.Scene();
    const anchor = new THREE.Object3D();
    anchor.position.set(10, 20, 30);
    anchor.rotation.y = 0.5; // the object itself is turned too
    scene.add(anchor);
    recordAnchorParts(anchor, turned);
    player.playInternal(scriptOf([createOn(0, 1, 0, 0), createOn(1, 0, 0, 1)]), scriptAnchor(anchor));
    // Hook 0: AC offset (1,0,0) turned 90 about z is AC (0,1,0); plus the part's (0.5,0,1) -> AC (0.5, 1, 1) -> three (0.5, 1, 1).
    // Hook 1: part 1 at AC (0,2,0) + offset (0,0,1) -> AC (0, 2, 1) -> three (0, 1, 2). Scale never moves an emitter.
    const toWorld = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z).applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.5).add(new THREE.Vector3(10, 20, 30));
    for (const [i, local] of [[0, new THREE.Vector3(0.5, 1, 1)], [1, new THREE.Vector3(0, 1, 2)]] as const) {
      const want = toWorld(local.x, local.y, local.z);
      expect(spawns[i].world.distanceTo(want)).toBeLessThan(1e-5);
      expect(new THREE.Vector3(spawns[i].start.x, spawns[i].start.y, spawns[i].start.z).distanceTo(want)).toBeLessThan(1e-5);
    }
    // The nodes the emitters ride carry the placement the per-object mesh would pose (swap y/z, negate the vector part, scale y/z swapped).
    const p0 = partOrMaterialize(anchor, 0)!, p1 = partOrMaterialize(anchor, 1)!;
    expect(p0.quaternion.toArray()).toEqual([expect.closeTo(0, 6), expect.closeTo(-c, 6), expect.closeTo(0, 6), expect.closeTo(c, 6)]);
    expect(p1.scale.toArray()).toEqual([2, 4, 3]);
    expect(p0.scale.toArray()).toEqual([1, 1, 1]);
  });
});

const datPresent = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const CELL_ID = 0x00580369;
const CHANDELIER = 0x02000b50;
const CHANDELIER_SCRIPT = 0x33000bb5;

describe.skipIf(!datPresent)('BUG.chandelier-flames-detached: the real Viamont chandelier through EnvCellRenderer (needs DAT files)', () => {
  const found: { anchors: THREE.Object3D[]; stabZ: number; spawns: Spawn[]; offsets: { x: number; y: number; z: number }[]; stabOrigin: { x: number; y: number } } = {
    anchors: [], stabZ: 0, spawns: [], offsets: [], stabOrigin: { x: 0, y: 0 },
  };

  beforeAll(async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { SceneryInstancer } = await import('../packages/renderer/src/terrain/SceneryInstancer.js');
    const { PhysicsScript: PS } = await import('@ac/dat-parser');
    const { DatReader } = await import('@ac/dat-parser/DatReader.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const materialFactory = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const modelRenderer = new ModelRenderer(portalDb, materialFactory);
    const setupRenderer = new SetupModelRenderer(portalDb, modelRenderer);
    const ecr = new EnvCellRenderer(portalDb, cellDb, materialFactory, setupRenderer, modelRenderer);
    ecr.setInstancer(new SceneryInstancer(modelRenderer, setupRenderer)); // the batched path the player's client takes
    const stab = ecr.loadEnvCell(CELL_ID)!.staticObjects.find(s => s.id === CHANDELIER)!;
    found.stabZ = stab.frame.origin.z;
    found.stabOrigin = { x: stab.frame.origin.x, y: stab.frame.origin.y };
    const group = ecr.createCellMesh(CELL_ID)!;
    const scene = new THREE.Scene();
    scene.add(group);
    scene.updateMatrixWorld(true);
    group.traverse(o => { if (o.userData[STATIC_SCRIPT_KEY] === CHANDELIER_SCRIPT && o.userData.setupId === CHANDELIER) found.anchors.push(o); });
    const script = PS.read(new DatReader(portalDb.getFileData(CHANDELIER_SCRIPT)!));
    found.offsets = script.steps.map(s => (s.hook as unknown as { offset: { origin: { x: number; y: number; z: number } } }).offset.origin);
    const { player, spawns } = rig();
    for (const a of found.anchors) player.playInternal(script, scriptAnchor(a));
    found.spawns = spawns;
  }, 120_000);

  it('the cell has a chandelier anchor on the batched path, with its candle flames above the object origin', () => {
    expect(found.anchors).toHaveLength(1);
    expect(found.offsets).toHaveLength(6);
    expect(found.spawns).toHaveLength(6);
  });

  it('every candle emitter sits at the part placement (+1.77 m) plus its hook offset, in the world', () => {
    for (let i = 0; i < 6; i++) {
      const off = found.offsets[i];
      // The stab is not turned (identity orientation in the DAT), so AC axes map straight to world axes.
      expect(found.spawns[i].world.y).toBeCloseTo(found.stabZ + 1.77 + off.z, 3);
      expect(found.spawns[i].world.x).toBeCloseTo(((CELL_ID >>> 24) & 0xff) * 192 + found.stabOrigin.x + off.x, 3);
      expect(found.spawns[i].world.z).toBeCloseTo(((CELL_ID >>> 16) & 0xff) * 192 + found.stabOrigin.y + off.y, 3);
      expect(found.spawns[i].start.y).toBeCloseTo(found.spawns[i].world.y, 3);
    }
  });
});

describe.skipIf(!datPresent)('BUG.chandelier-flames-detached: the anchor path matches the per-object mesh on the real dat (needs DAT files)', () => {
  type Dat = {
    setups: { id: number; setup: import('@ac/dat-parser').SetupModel }[];
    renderer: import('../packages/renderer/src/models/SetupModelRenderer.js').SetupModelRenderer;
    script(id: number): PhysicsScript;
  };
  let dat: Dat;

  beforeAll(async () => {
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { PhysicsScript: PS } = await import('@ac/dat-parser');
    const { SetupModel } = await import('@ac/dat-parser/file-types/SetupModel.js');
    const { DatReader } = await import('@ac/dat-parser/DatReader.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const renderer = new SetupModelRenderer(portalDb, new ModelRenderer(portalDb, new MaterialFactory(portalDb, new TextureManager(portalDb))));
    const setups: Dat['setups'] = [];
    for (const id of portalDb.listFileIds(0x02)) {
      const setup = renderer.loadSetupModel(id);
      // The anchor path exists only for a scripted Setup with no DefaultAnimation (those build per object).
      if (setup && setup.defaultScript && !setup.defaultAnimation && setup.parts.length > 0) setups.push({ id, setup });
    }
    dat = { setups, renderer, script: (id) => PS.read(new DatReader(portalDb.getFileData(id)!)) };
  }, 120_000);

  const near = (a: ArrayLike<number>, b: ArrayLike<number>) => { for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 1e-5) return false; return true; };

  it('every part node an emitter would ride has the position, quaternion and scale createSetupMesh gives part_N (sample: 300 scripted Setups plus every scaled one)', () => {
    const scaled = dat.setups.filter(s => s.setup.defaultScale.some(v => v.x !== 1 || v.y !== 1 || v.z !== 1));
    const sample = [...new Set([...dat.setups.slice(0, 300), ...scaled])];
    expect(scaled.length).toBeGreaterThan(10); // the scale path is in the sample, not just identity parts
    let compared = 0, rotated = 0;
    const bad: string[] = [];
    for (const { id, setup } of sample) {
      const mesh = dat.renderer.createSetupMesh(id);
      const anchor = new THREE.Object3D();
      recordAnchorParts(anchor, setup);
      for (let n = 0; n < setup.parts.length; n++) {
        const real = mesh?.children.find(c => c.name === `part_${n}`);
        if (!real) continue; // a part with no drawable mesh has nothing to compare against
        const node = partOrMaterialize(anchor, n);
        if (!node) {
          // Not recorded: the part rests at the object origin, so the anchor itself is the right frame.
          if (!near(real.position.toArray(), [0, 0, 0]) || !near(real.quaternion.toArray(), [0, 0, 0, 1])) bad.push(`${id.toString(16)} part ${n} unrecorded but placed`);
          continue;
        }
        compared++;
        if (Math.abs(real.quaternion.w - 1) > 1e-6) rotated++;
        if (!near(node.position.toArray(), real.position.toArray()) || !near(node.quaternion.toArray(), real.quaternion.toArray()) || !near(node.scale.toArray(), real.scale.toArray())) bad.push(`${id.toString(16)} part ${n}`);
      }
    }
    expect(bad).toEqual([]);
    expect(compared).toBeGreaterThan(200);
    expect(rotated).toBeGreaterThan(50); // rotated parts are the common case, and they are in the sample
  }, 120_000);

  // Wall torches and braziers: the classic ones (0x020001e5, 0x020001eb, 0x0200026d, 0x02000624) rest at the object origin, so
  // the fix leaves them exactly where they were. Others carry the flame on a part that rests off the origin, so the flame
  // MOVES with the fix to that part (0x020001b3 1.41 m up, 0x02000081 1.77 m up, the candelabra 0x02000b8d, lamp 0x02000372),
  // which is where a per-object (server-object) copy of the same Setup draws it: retail's ParticleEmitter::UpdateParticles
  // @ 0051d180 (acclient-decompiled.c:270062) follows `parent->part_array->parts[part_index]->pos` for a part-attached emitter.
  const UNCHANGED = [0x020001e5, 0x020001eb, 0x0200026d, 0x02000624];
  const MOVED = [0x020001b3, 0x02000081, 0x02000b8d, 0x02000372, 0x02000b50];

  it.each([...UNCHANGED, ...MOVED].map(id => [id.toString(16), id] as const))('Setup 0x%s: the emitter world positions through a batched anchor equal those through a per-object mesh', (_hex, id) => {
    const setup = dat.renderer.loadSetupModel(id)!;
    const script = dat.script(setup.defaultScript);
    const place = (o: THREE.Object3D) => { o.position.set(7, 3, -4); o.rotation.set(0.1, 0.9, 0); o.scale.set(1, 1, 1); };
    const run = (make: () => THREE.Object3D) => {
      const { player, spawns } = rig();
      const scene = new THREE.Scene();
      const o = make();
      place(o);
      scene.add(o);
      player.playInternal(script, scriptAnchor(o));
      return spawns;
    };
    const perObject = run(() => dat.renderer.createSetupMesh(id)!);
    const batched = run(() => { const a = new THREE.Object3D(); recordAnchorParts(a, setup); return a; });
    const bare = run(() => new THREE.Object3D()); // what the anchor path drew before the fix
    expect(batched.length).toBe(perObject.length);
    expect(batched.length).toBeGreaterThan(0);
    for (let i = 0; i < batched.length; i++) {
      expect(batched[i].world.distanceTo(perObject[i].world)).toBeLessThan(1e-4);
      expect(batched[i].start.y).toBeCloseTo(perObject[i].start.y, 4);
    }
    const moved = Math.max(...batched.map((b, i) => b.world.distanceTo(bare[i].world)));
    if (UNCHANGED.includes(id)) expect(moved).toBeLessThan(1e-4); // the classic torch/brazier does not move
    else expect(moved).toBeGreaterThan(0.2); // the flame rides its part: the move the fix makes
  });
});
