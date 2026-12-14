/**
 * Retail keeps the CPhysicsObj — and every CPhysicsPart — across an ObjDesc
 * change: CPhysicsObj::DoObjDescChanges @ 0050fa30 → CPartArray::
 * DoObjDescChanges @ 00519210 → SetPart @ 00518580 → CPhysicsPart::SetPart
 * @ 0050e700 swaps only a part's GfxObj, and a streamed DAT arriving late
 * changes nothing at all. Our client builds new part nodes in both cases, so
 * what a script left on the object has to follow them:
 *
 *  - FX.pending-emitter-orphaned-by-rebuild: an emitter still waiting for its
 *    streamed files when the object's mesh is rebuilt starts on the new mesh.
 *  - FX.player-transplant-kills-part-emitters: the local player's in-place
 *    part transplant (transplantPartChildren) keeps its part emitters, its
 *    parts' texture scroll and its cell-pass materials.
 *  - FX.part-script-state-lost-on-rebuild: per-part translucency, luminosity
 *    and diffusion survive both rebuild paths.
 *
 * Drives the real PhysicsScriptPlayer, ParticleSystem, ObjectTranslucency,
 * RetailLighting and transplantPartChildren.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { PhysicsScriptPlayer, PART_GFXOBJ_KEY } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ParticleSystem, type ParticleFrameSource } from '../packages/renderer/src/effects/ParticleSystem.js';
import { AnimationHookType, type AnimationHook } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { transplantPartChildren } from '../packages/renderer/src/models/PartTransplant.js';
import { setCellLighting, cellObjectBaseOf } from '../packages/renderer/src/models/RetailLighting.js';
import { setObjectTranslucency, setServerTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';
import { linkPartRecord } from '../packages/renderer/src/models/PartRecordLink.js';
import { refreshRecord } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { recordFromRoot } from './_harness/objectRecordFixture.js';
import { transferAnchorNodes } from './_harness/scriptAnchors.js';

/** An endless emitter: one particle per 1/6 s, 2 s lifespan (0x320002CD's shape). */
const ENDLESS = {
  id: 0x320002cd, emitterType: 1, particleType: 9, gfxObjId: 0, hwGfxObjId: 0x010016c8,
  birthrate: 1 / 6, maxParticles: 12, initialParticles: 0, totalParticles: 0, totalSeconds: 0,
  lifespan: 2, lifespanRand: 0, offsetDir: { x: 0, y: -1, z: 0 }, minOffset: 0, maxOffset: 0,
  a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0,
  c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0, startScale: 1, finalScale: 1, scaleRand: 0,
  startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0,
} as unknown as ParticleEmitterInfo;

function createParticle(partIndex: number): AnimationHook {
  return { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: ENDLESS.id, partIndex, offset: { origin: { x: 0, y: 0, z: 0 } }, emitterId: 0 } as unknown as AnimationHook;
}

/** A setup group whose `part_N` children each draw one lit, textured mesh. */
function setupGroup(indices: number[], x = 0, gfxObjId?: number): THREE.Group {
  const g = new THREE.Group();
  for (const i of indices) {
    const part = new THREE.Group(); part.name = `part_${i}`; part.position.set(x, 0, 0);
    if (gfxObjId !== undefined) part.userData[PART_GFXOBJ_KEY] = gfxObjId;
    part.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial({ map: new THREE.Texture() })));
    g.add(part);
  }
  return g;
}

function partMat(g: THREE.Object3D, i: number): THREE.MeshLambertMaterial {
  const part = g.children.find(c => c.name === `part_${i}`)!;
  return (part.children[0] as THREE.Mesh).material as THREE.MeshLambertMaterial;
}

function makePlayer(emitterPending?: (id: number) => Promise<void> | null) {
  const systems: ParticleSystem[] = [];
  const player = new PhysicsScriptPlayer({
    spellEffects: {
      spawnParticleEffect: (info: ParticleEmitterInfo, _p: unknown, _c: unknown, _s: unknown, _l: unknown, opts: { frameSource?: ParticleFrameSource }) => {
        const sys = new ParticleSystem(info, 0xffffff, undefined, opts.frameSource);
        systems.push(sys);
        return sys;
      },
      removeParticleSystem: (s: ParticleSystem) => s.dispose(),
    },
    soundPlayer: { playPositionalSound: () => Promise.resolve() },
    loadEmitterInfo: () => ENDLESS,
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    emitterPending,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  return { player, systems };
}

const flush = () => new Promise<void>(r => setTimeout(r, 0));
const maxX = (sys: ParticleSystem) => Math.max(...[...Array(sys.activeCount)].map((_, i) => sys.positionAt(i).x));

describe('FX.pending-emitter-orphaned-by-rebuild', () => {
  it('an emitter whose streamed files land after the mesh was rebuilt starts on the new mesh', async () => {
    const scene = new THREE.Scene();
    let arrive!: () => void;
    const { player, systems } = makePlayer(() => new Promise<void>(r => { arrive = r; }));
    const oldMesh = setupGroup([0], 0); scene.add(oldMesh);
    player.executeHook(createParticle(0), scriptAnchor(oldMesh));
    expect(systems).toHaveLength(0); // waiting for its files

    // ServerObjectManager.updateAppearance: the old mesh leaves, the new one is drawn.
    const newMesh = setupGroup([0], 4); scene.add(newMesh);
    scene.remove(oldMesh);
    transferAnchorNodes(player, oldMesh, newMesh);
    // A second rebuild before the files land: forwarding is followed through.
    const newest = setupGroup([0], 6); scene.add(newest);
    scene.remove(newMesh);
    transferAnchorNodes(player, newMesh, newest);

    arrive();
    await flush();
    expect(systems).toHaveLength(1);
    const sys = systems[0];
    for (let i = 0; i < 10; i++) sys.update(0.1);
    expect(sys.isStopped).toBe(false);
    expect(sys.activeCount).toBeGreaterThan(0);
    expect(maxX(sys)).toBeCloseTo(6, 3);
    expect(player.emittersFor(scriptAnchor(newest))).toBeDefined();
    sys.dispose();
  });
});

describe('FX.player-transplant-kills-part-emitters', () => {
  it('an emitter on part_12 keeps emitting at the transplanted part', () => {
    const scene = new THREE.Scene();
    const { player, systems } = makePlayer();
    const group = setupGroup([0, 12]); scene.add(group);
    player.executeHook(createParticle(12), scriptAnchor(group));
    expect(systems).toHaveLength(1);
    const sys = systems[0];
    sys.update(0.5);

    const pairs = transplantPartChildren(group, setupGroup([0, 12]));
    player.transferParts(scriptAnchor(group), pairs);
    // The next animation frame moves the new part.
    group.children.find(c => c.name === 'part_12')!.position.x = 5;
    for (let i = 0; i < 30; i++) sys.update(0.1);
    expect(sys.isStopped).toBe(false);
    expect(sys.isDone).toBe(false);
    expect(sys.activeCount).toBeGreaterThan(0);
    expect(maxX(sys)).toBeCloseTo(5, 3);
    sys.dispose();
  });

  it('an emitter whose part was not built yet (rode the object root) moves onto the part_N the transplant brings', () => {
    const scene = new THREE.Scene();
    const { player, systems } = makePlayer();
    const group = setupGroup([0]); scene.add(group); // part_12 missing (streamed GfxObj not resident)
    player.executeHook(createParticle(12), scriptAnchor(group));
    expect(systems).toHaveLength(1);
    const sys = systems[0];
    player.transferParts(scriptAnchor(group), transplantPartChildren(group, setupGroup([0, 12])));
    group.children.find(c => c.name === 'part_12')!.position.x = 5;
    for (let i = 0; i < 30; i++) sys.update(0.1);
    expect(sys.isStopped).toBe(false);
    expect(sys.activeCount).toBeGreaterThan(0);
    expect(maxX(sys)).toBeCloseTo(5, 3);
    sys.dispose();
  });

  it("the part's texture scroll writes to the new part, and the old one is let go", () => {
    const scene = new THREE.Scene();
    const { player } = makePlayer();
    const group = setupGroup([0, 3], 0, 0x0100abcd); scene.add(group);
    player.executeHook({ hookType: AnimationHookType.TextureVelocityPart, direction: 0, partIndex: 3, uSpeed: 0.25, vSpeed: 0 } as unknown as AnimationHook, scriptAnchor(group));
    const oldPart = group.children.find(c => c.name === 'part_3')!;
    player.transferParts(scriptAnchor(group), transplantPartChildren(group, setupGroup([0, 3], 0, 0x0100abcd)));
    const newPart = group.children.find(c => c.name === 'part_3')!;
    expect(newPart).not.toBe(oldPart);
    player.update(1);
    expect(partMat(group, 3).map!.offset.x).toBeCloseTo(0.25, 5);
    const oldMat = (oldPart.children[0] as THREE.Mesh).material as THREE.MeshLambertMaterial;
    expect(oldMat.map!.offset.x).toBe(0);
    expect(player.gfxVelocityOf(newPart)).toMatchObject({ u: 0.25 });
  });

  it('new parts of a player inside a cell draw with the cell-pass materials', () => {
    const group = setupGroup([0, 1]);
    setCellLighting(group, true);
    expect(cellObjectBaseOf(partMat(group, 0))).not.toBe(partMat(group, 0));
    transplantPartChildren(group, setupGroup([0, 1]));
    for (const i of [0, 1]) {
      const mat = partMat(group, i);
      expect(cellObjectBaseOf(mat)).not.toBe(mat); // a cellobject variant
    }
    // The frame loop's per-frame call (unchanged flag) is still a no-op afterwards.
    setCellLighting(group, true);
    expect(cellObjectBaseOf(partMat(group, 0))).not.toBe(partMat(group, 0));
  });
});

describe('FX.part-script-state-lost-on-rebuild', () => {
  // C1b-3f-3: a part's translucency, no-draw, luminosity and diffusion are its slot in the object's record, not the node's: a rebuild swaps the nodes and the slot stays.
  const partHook = (hookType: AnimationHookType, part: number, end: number) =>
    ({ hookType, direction: 0, part, start: end, end, time: 0 }) as unknown as AnimationHook;

  it('a streamed rebuild (transferAnchor) keeps per-part translucency, luminosity and diffusion', () => {
    const scene = new THREE.Scene();
    const { player } = makePlayer();
    const oldMesh = setupGroup([0, 1, 2]); scene.add(oldMesh);
    const rec = recordFromRoot(oldMesh);
    player.executeHook(partHook(AnimationHookType.TransparentPart, 0, 0.5), scriptAnchor(oldMesh));
    player.executeHook(partHook(AnimationHookType.TransparentPart, 2, 1), scriptAnchor(oldMesh));
    player.executeHook(partHook(AnimationHookType.LuminousPart, 1, 0.8), scriptAnchor(oldMesh));
    player.executeHook(partHook(AnimationHookType.DiffusePart, 1, 0.3), scriptAnchor(oldMesh));
    const newMesh = setupGroup([0, 1, 2]); scene.add(newMesh);
    scene.remove(oldMesh);
    linkPartRecord(newMesh, rec); refreshRecord(newMesh); // what the host does for the rebuilt mesh: the same record, the new nodes filed
    transferAnchorNodes(player, oldMesh, newMesh);
    expect(rec.translucencyQ[0]).toBe(500000);
    expect(rec.partHidden[2]).toBe(1);
    expect(rec.luminous[1]).toBeCloseTo(0.8, 6);
    expect(rec.diffuse[1]).toBeCloseTo(0.3, 6);
    // Untouched part stays as authored.
    expect([rec.translucencyQ[1], rec.partHidden[1], rec.luminous[2], rec.diffuse[2]]).toEqual([0, 0, NaN, NaN]);
    expect(partMat(newMesh, 0).opacity).toBe(1); // no material was written
  });

  it('a part hidden before its streamed GfxObj arrived (no meshes yet) stays hidden on the rebuild', () => {
    const scene = new THREE.Scene();
    const { player } = makePlayer();
    const oldMesh = new THREE.Group(); const empty = new THREE.Group(); empty.name = 'part_0'; oldMesh.add(empty); scene.add(oldMesh);
    const rec = recordFromRoot(oldMesh);
    player.executeHook(partHook(AnimationHookType.TransparentPart, 0, 1), scriptAnchor(oldMesh));
    const newMesh = setupGroup([0]); scene.add(newMesh);
    scene.remove(oldMesh);
    linkPartRecord(newMesh, rec); refreshRecord(newMesh);
    transferAnchorNodes(player, oldMesh, newMesh);
    expect(rec.partHidden[0]).toBe(1);
  });

  it('the player part transplant keeps the script values too', () => {
    const scene = new THREE.Scene();
    const { player } = makePlayer();
    const group = setupGroup([0, 1]); scene.add(group);
    const rec = recordFromRoot(group);
    player.executeHook(partHook(AnimationHookType.TransparentPart, 0, 0.25), scriptAnchor(group));
    player.executeHook({ hookType: AnimationHookType.Luminous, direction: 0, start: 0.6, end: 0.6, time: 0 } as unknown as AnimationHook, scriptAnchor(group));
    player.transferParts(scriptAnchor(group), transplantPartChildren(group, setupGroup([0, 1])));
    refreshRecord(group); // the host files the transplanted parts (main.ts transplantOwnLook)
    expect(rec.translucencyQ[0]).toBe(250000);
    expect(rec.luminous[0]).toBeCloseTo(0.6, 6);
    expect(rec.luminous[1]).toBeCloseTo(0.6, 6);
    expect(rec.translucencyQ[1]).toBe(0);
  });

  // FX.player-transplant-drops-translucency - CPhysicsObj::DoObjDescChanges
  // @ 0050fa30 sets max(translucency, translucencyOriginal) on every part again.
  it("the player part transplant re-applies the object's translucency to the new parts", () => {
    const scene = new THREE.Scene();
    const { player } = makePlayer();
    const group = setupGroup([0, 1]); scene.add(group);
    const rec = recordFromRoot(group);
    setObjectTranslucency(group, 0.4); // a portal / login fade in progress
    player.transferParts(scriptAnchor(group), transplantPartChildren(group, setupGroup([0, 1])));
    for (const i of [0, 1]) expect(rec.translucencyQ[i]).toBe(400000);
    // The server floor (translucencyOriginal) holds too.
    const g2 = setupGroup([0]); scene.add(g2);
    const rec2 = recordFromRoot(g2);
    setServerTranslucency(g2, 0.7);
    player.transferParts(scriptAnchor(g2), transplantPartChildren(g2, setupGroup([0])));
    expect(rec2.translucencyQ[0]).toBe(700000);
    expect(rec2.translucencyOriginal).toBeCloseTo(0.7, 6);
  });
});
