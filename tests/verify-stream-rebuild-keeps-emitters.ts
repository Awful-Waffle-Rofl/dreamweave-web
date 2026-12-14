/**
 * STREAM.rebuild-kills-part-emitters — on playwebac.com (DAT streaming) the
 * Training Academy portal outside Holtburg West Outpost had no swirl: its
 * Setup 0x020001B3 plays 0x3300067A at creation, whose CreateParticle hook
 * starts the endless emitter 0x320002CD on part 0. With streaming the portal's
 * GfxObj 0x0100168B arrives after the first build, ServerObjectManager.
 * rebuildMesh swaps the mesh, and transferAnchor moved the emitter to the new
 * mesh but left its frame source on the OLD part_0 — out of the scene, so the
 * emitter read its parent as gone and stopped (done + disposed, 0 particles).
 * Whole-DAT loads build once and never showed it.
 *
 * Retail keeps the CPhysicsObj across an ObjDesc change (DoObjDescChanges
 * @ 0050fa30 swaps only the part array's parts), so the emitter follows its
 * part on the new parts. Drives the real ServerObjectManager rebuild path,
 * PhysicsScriptPlayer and ParticleSystem.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { attachHeldChild, destroyDrawnTree, WIELDED_PLACEMENT_KEY, WIELDED_SCALE_KEY, WIELDED_SETUP_KEY } from '../packages/renderer/src/models/WieldedItemVisual.js';
import { PhysicsScriptPlayer, makeEmitterFrameSource } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ParticleSystem, type ParticleFrameSource } from '../packages/renderer/src/effects/ParticleSystem.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';
import { transferAnchorNodes } from './_harness/scriptAnchors.js';

/** 0x320002CD's shape: endless (no total time / count), 1 particle per 1/6 s, 2 s lifespan. */
const PORTAL_SWIRL = {
  id: 0x320002cd, emitterType: 1, particleType: 9, gfxObjId: 0, hwGfxObjId: 0x010016c8,
  birthrate: 1 / 6, maxParticles: 12, initialParticles: 0, totalParticles: 0, totalSeconds: 0,
  lifespan: 2, lifespanRand: 0, offsetDir: { x: 0, y: -1, z: 0 }, minOffset: 0.1, maxOffset: 0.1,
  a: { x: 0, y: 0.2, z: 0 }, minA: 1, maxA: 1, b: { x: 0, y: 0, z: 0 }, minB: 1, maxB: 1,
  c: { x: 0, y: -0.5, z: 0 }, minC: 1, maxC: 1, startScale: 5, finalScale: 0.1, scaleRand: 0,
  startTrans: 1, finalTrans: 0.4, transRand: 0, isParentLocal: 0,
} as unknown as ParticleEmitterInfo;

const CREATION_SCRIPT = {
  id: 0x3300067a,
  steps: [{ startTime: 0, hook: { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x320002cd, partIndex: 0, offset: { origin: { x: 0, y: 0, z: 0.15 } }, emitterId: 0 } }],
};

/** A one-part portal mesh with its part 0 at `x` metres along THREE x. */
function portalMesh(x: number): THREE.Group {
  const g = new THREE.Group();
  const part = new THREE.Group(); part.name = 'part_0'; part.position.set(x, 0, 0);
  part.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial()));
  g.add(part);
  return g;
}

/**
 * The portal's Setup, as the emitter's part frame sees it (C5b: an object's emitter reads the record's part frame, which the host writes from the animation pose or, with
 * none, the Setup's placement): part 0 stands 3 m along x, where the rebuilt mesh has it.
 */
const PORTAL_SETUP = {
  parts: [0x010016c8], defaultScale: [], parentIndex: [-1], connectionPoints: new Map(),
  // a holding location at the origin of part 0 (a held copy of this same Setup hangs there: its pose is composed from the holder's records, C1b-3d-2)
  holdingLocations: new Map([[1, { partId: 0, frame: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } } }]]),
  placementFrames: new Map([[0, { frames: [{ origin: { x: 3, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }] }]]),
  radius: 1, height: 1, stepUpHeight: 0.1, stepDownHeight: 0.1, spheres: [], cylSpheres: [],
};

/** A held copy of the portal Setup, stamped the way buildWieldedItemMesh stamps one (what the copy's record is composed from). */
function heldMesh(): THREE.Group {
  const g = portalMesh(0);
  g.userData[WIELDED_SETUP_KEY] = 0x020001b3; g.userData[WIELDED_SCALE_KEY] = 1; g.userData[WIELDED_PLACEMENT_KEY] = 0;
  return g;
}

function portalData() {
  return {
    guid: 0x7a5b400b, name: 'Holtburg West Training Academy Portal', weenieClassId: 4618, itemType: 0x10000, position: null,
    setupId: 0x020001b3, motionTableId: 0, iconId: 0, physicsState: 0x0c0c, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0, wielderId: 0,
    currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0,
    defaultScript: 0, defaultScriptIntensity: 0, iconOverlayId: 0, iconUnderlayId: 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe('a streamed GfxObj rebuild keeps the object\'s part emitters running', () => {
  it('the Training Academy portal swirl survives rebuildMesh and follows the new part_0', () => {
    const scene = new THREE.Scene();
    // First build: the GfxObj not resident yet (part at x=0); the rebuild has it (part at x=3).
    const builds = [portalMesh(0), portalMesh(3)];
    const som = new ServerObjectManager(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { createSetupMeshWithOverrides: () => builds.shift() ?? portalMesh(3), loadSetupModel: () => PORTAL_SETUP } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { loadPaletteColors: () => null } as any, scene);
    const systems: ParticleSystem[] = [];
    const player = new PhysicsScriptPlayer({
      spellEffects: {
        spawnParticleEffect: (info: ParticleEmitterInfo, _pos: unknown, _c: unknown, _s: unknown, _l: unknown, opts: { frameSource?: ParticleFrameSource }) => {
          const sys = new ParticleSystem(info, 0xffffff, undefined, opts.frameSource);
          systems.push(sys);
          return sys;
        },
        removeParticleSystem: (s: ParticleSystem) => s.dispose(),
      },
      soundPlayer: { playPositionalSound: () => Promise.resolve() },
      loadEmitterInfo: () => PORTAL_SWIRL,
      getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    som.onMeshReplaced = (obj, oldMesh) => {
      if (obj.mesh) transferAnchorNodes(player, oldMesh, obj.mesh);
      else player.stopForAnchor(scriptAnchor(oldMesh));
    };

    const obj = som.createObject(portalData())!;
    expect(obj.mesh!.parent).toBe(scene);
    player.play(CREATION_SCRIPT as never, scriptAnchor(obj.mesh!));
    expect(systems).toHaveLength(1);
    const swirl = systems[0];
    swirl.update(0.5);
    expect(swirl.activeCount).toBeGreaterThan(0);

    // The streamed GfxObj arrives: the mesh is rebuilt with real parts.
    const oldMesh = obj.mesh!;
    som.rebuildMesh(obj.guid);
    expect(obj.mesh).not.toBe(oldMesh);
    expect(oldMesh.parent).toBeNull();

    for (let i = 0; i < 30; i++) swirl.update(0.1);
    expect(swirl.isStopped).toBe(false);
    expect(swirl.isDone).toBe(false);
    expect(swirl.activeCount).toBeGreaterThan(0);
    // New particles are born on part 0 at the Setup's placement (x = 3), read from the object's record: the emitter holds the record, not the disposed node.
    const xs = [...Array(swirl.activeCount)].map((_, i) => swirl.positionAt(i).x);
    expect(Math.max(...xs)).toBeGreaterThan(2);
    expect(swirl.parentKind).toBe('record');
    expect(obj.record!.wantPartFrames).toBe(1);
    swirl.dispose();
    expect(obj.record!.wantPartFrames).toBe(0); // the claim goes with the emitter: an object with no part emitter costs nothing
  });

  it('a held copy\'s emitter follows the pose composed from the holder\'s record (C1b-3d-2), not the copy node: the record path, the claim on the COPY\'s record, no claim on the holder\'s', () => {
    const scene = new THREE.Scene();
    const som = new ServerObjectManager(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { createSetupMeshWithOverrides: () => portalMesh(0), loadSetupModel: () => PORTAL_SETUP } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { loadPaletteColors: () => null } as any, scene);
    const systems: ParticleSystem[] = [];
    const player = new PhysicsScriptPlayer({
      spellEffects: {
        spawnParticleEffect: (info: ParticleEmitterInfo, _pos: unknown, _c: unknown, _s: unknown, _l: unknown, opts: { frameSource?: ParticleFrameSource }) => {
          const sys = new ParticleSystem(info, 0xffffff, undefined, opts.frameSource);
          systems.push(sys);
          return sys;
        },
        removeParticleSystem: (s: ParticleSystem) => s.dispose(),
      },
      soundPlayer: { playPositionalSound: () => Promise.resolve() },
      loadEmitterInfo: () => PORTAL_SWIRL,
      getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const holder = som.createObject(portalData())!;
    holder.mesh!.position.set(10, 0, 0); holder.mesh!.updateMatrixWorld(true);
    holder.record!.pos[0] = 10; // the record is what the pose is composed from
    const copy = heldMesh(); copy.position.set(0, 0, 5);
    attachHeldChild(holder.mesh!, holder.mesh!.getObjectByName('part_0')!, copy, 1, 0x80000044);
    scene.updateMatrixWorld(true);
    expect(holder.record!.held).toHaveLength(1); // the copy has a record of its own
    player.play(CREATION_SCRIPT as never, scriptAnchor(copy));
    expect(systems).toHaveLength(1);
    const sys = systems[0];
    sys.update(0.5);
    expect(sys.parentKind).toBe('record');
    const rec = holder.record!.held[0];
    expect(rec.wantPartFrames).toBe(1); // the part emitter claims the copy's pose
    expect(holder.record!.wantPartFrames).toBe(0); // and nothing of the holder's
    // part 0 of the holder stands 3 m along x (PORTAL_SETUP) from the holder at x = 10, the hold is at its origin: the copy's record, composed on the emitter's start
    expect(rec.pos[0]).toBeCloseTo(13, 9);
    expect(rec.pos[2]).toBeCloseTo(0, 9); // the copy node's own z = 5 is never read
    const xs = [...Array(sys.activeCount)].map((_, i) => sys.positionAt(i).x);
    const zs = [...Array(sys.activeCount)].map((_, i) => sys.positionAt(i).z);
    expect(sys.activeCount).toBeGreaterThan(0);
    expect(Math.min(...xs)).toBeGreaterThan(12);
    expect(Math.max(...zs)).toBeLessThan(2);
    sys.dispose();
  });

  describe('a held copy the host could not compose has no place: the hooks that need one are skipped', () => {
    const NO_HOLD_SETUP = { ...PORTAL_SETUP, holdingLocations: new Map() };
    const SOUND_SCRIPT = {
      id: 0x3300067b,
      steps: [
        { startTime: 0, hook: { hookType: AnimationHookType.Sound, soundId: 0x0a000001 } },
        { startTime: 0, hook: { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: 0x320002cd, partIndex: 0, offset: { origin: { x: 0, y: 0, z: 0.15 } }, emitterId: 0 } },
      ],
    };
    const run = (setup: unknown) => {
      const scene = new THREE.Scene();
      const som = new ServerObjectManager(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { createSetupMeshWithOverrides: () => portalMesh(0), loadSetupModel: () => setup } as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { loadPaletteColors: () => null } as any, scene);
      const sounds: Array<{ x: number; y: number; z: number }> = [];
      const systems: ParticleSystem[] = [];
      const player = new PhysicsScriptPlayer({
        spellEffects: {
          spawnParticleEffect: (info: ParticleEmitterInfo, _pos: unknown, _c: unknown, _s: unknown, _l: unknown, opts: { frameSource?: ParticleFrameSource }) => {
            const sys = new ParticleSystem(info, 0xffffff, undefined, opts.frameSource);
            systems.push(sys);
            return sys;
          },
          removeParticleSystem: (s: ParticleSystem) => s.dispose(),
        },
        soundPlayer: { playPositionalSound: (_id: number, at: { x: number; y: number; z: number }) => { sounds.push(at); return Promise.resolve(); } },
        loadEmitterInfo: () => PORTAL_SWIRL,
        getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      const holder = som.createObject(portalData())!;
      holder.record!.pos[0] = 10;
      const copy = heldMesh();
      attachHeldChild(holder.mesh!, holder.mesh!.getObjectByName('part_0')!, copy, 1, 0x80000046);
      scene.updateMatrixWorld(true);
      player.play(SOUND_SCRIPT as never, scriptAnchor(copy));
      player.update(0.1);
      return { sounds, systems, rec: holder.record!.held[0] };
    };

    it('control: a copy the host composes plays its Sound at the composed place (the holder\'s part 0, 3 m along x) and starts its emitter', () => {
      const { sounds, systems, rec } = run(PORTAL_SETUP);
      expect(rec.partFrameStamp).toBeGreaterThan(0);
      expect(sounds).toHaveLength(1);
      expect(sounds[0].x).toBeCloseTo(13, 9);
      expect(systems).toHaveLength(1);
    });

    it('no holding location: no composed pose, so no Sound at the record\'s reset (0, 0, 0) and no emitter', () => {
      const { sounds, systems, rec } = run(NO_HOLD_SETUP);
      expect(rec.partFrameStamp).toBe(0);
      expect(sounds).toHaveLength(0);
      expect(systems).toHaveLength(0);
    });
  });

  it('a record emitter ends with its object: the record goes back to the pool, so no emitter keeps a dangling parent', () => {
    const scene = new THREE.Scene();
    const som = new ServerObjectManager(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { createSetupMeshWithOverrides: () => portalMesh(0), loadSetupModel: () => PORTAL_SETUP } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { loadPaletteColors: () => null } as any, scene);
    const systems: ParticleSystem[] = [];
    const player = new PhysicsScriptPlayer({
      spellEffects: {
        spawnParticleEffect: (info: ParticleEmitterInfo, _pos: unknown, _c: unknown, _s: unknown, _l: unknown, opts: { frameSource?: ParticleFrameSource }) => {
          const sys = new ParticleSystem(info, 0xffffff, undefined, opts.frameSource);
          systems.push(sys);
          return sys;
        },
        removeParticleSystem: (s: ParticleSystem) => s.dispose(),
      },
      soundPlayer: { playPositionalSound: () => Promise.resolve() },
      loadEmitterInfo: () => PORTAL_SWIRL,
      getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const obj = som.createObject(portalData())!;
    player.play(CREATION_SCRIPT as never, scriptAnchor(obj.mesh!));
    const swirl = systems[0];
    swirl.update(0.5);
    expect(swirl.isStopped).toBe(false);
    som.deleteObject(obj.guid);
    swirl.update(0.1);
    expect(swirl.isStopped).toBe(true); // the parent is gone: the emitter stops
  });

  it('rebind re-resolves the hook\'s part on the new mesh, even when the first build fell back to the object root', () => {
    const scene = new THREE.Scene();
    const first = new THREE.Group(); // no part_2 yet → emitterParentNode fell back to the root
    scene.add(first);
    const src = makeEmitterFrameSource(first, { x: 0, y: 0, z: 0 }, 2);
    const sys = new ParticleSystem({ ...PORTAL_SWIRL, initialParticles: 1 } as ParticleEmitterInfo, 0xffffff, undefined, src);
    const rebuilt = new THREE.Group();
    const part2 = new THREE.Group(); part2.name = 'part_2'; part2.position.set(0, 0, 7); rebuilt.add(part2);
    scene.remove(first); scene.add(rebuilt);
    sys.rebindParent(first, rebuilt);
    sys.update(0.2);
    expect(sys.isStopped).toBe(false);
    const pos = new THREE.Vector3(); const quat = new THREE.Quaternion();
    expect(src.getFrame(pos, quat)).toBe(true);
    expect(pos.z).toBeCloseTo(7, 5);
    sys.dispose();
  });

  it('an emitter born before its parent joined the scene stops once the parent leaves it (login bubbles left behind by a teardown)', () => {
    // The local player's Hidden script starts on its model before the model is
    // added to the scene; a world teardown before UnHide removed the model and
    // the bubbles stayed where the player had stood (Coldeve, 2026-10-12).
    const scene = new THREE.Scene();
    const mesh = portalMesh(0);
    const src = makeEmitterFrameSource(mesh.children[0], { x: 0, y: 0, z: 0 }, 0);
    const sys = new ParticleSystem(PORTAL_SWIRL, 0xffffff, undefined, src);
    const pos = new THREE.Vector3(); const quat = new THREE.Quaternion();
    expect(src.getFrame(pos, quat)).toBe(true); // a bare frame before placement
    sys.update(0.5);
    expect(sys.isStopped).toBe(false);
    scene.add(mesh);
    sys.update(0.5);
    expect(sys.isStopped).toBe(false);
    expect(sys.activeCount).toBeGreaterThan(0);
    scene.remove(mesh);
    expect(src.getFrame(pos, quat)).toBe(false);
    sys.update(0.1);
    expect(sys.isStopped).toBe(true);
    sys.dispose();
  });

  it('a frame never placed in a scene stays a bare frame', () => {
    const node = new THREE.Group(); node.position.set(1, 2, 3);
    const src = makeEmitterFrameSource(node, { x: 0, y: 0, z: 0 });
    const pos = new THREE.Vector3(); const quat = new THREE.Quaternion();
    for (let i = 0; i < 3; i++) expect(src.getFrame(pos, quat)).toBe(true);
    expect(pos.x).toBeCloseTo(1, 5);
  });

  it('a parent that really despawned (no rebuild) still stops its emitter', () => {
    const scene = new THREE.Scene();
    const mesh = portalMesh(0); scene.add(mesh);
    const sys = new ParticleSystem(PORTAL_SWIRL, 0xffffff, undefined, makeEmitterFrameSource(mesh.children[0], { x: 0, y: 0, z: 0 }, 0));
    sys.update(0.5);
    scene.remove(mesh);
    sys.update(0.1);
    expect(sys.isStopped).toBe(true);
    sys.dispose();
  });
});

/** C1b-3b review F1 + F3: a held copy's script is found by the copy's OWN record, which must outlive its holder's rebuild and be stopped before it is pooled. */
describe('a held copy\'s DefaultScript and its holder\'s rebuild', () => {
  const HELD_GUID = 0x80000045;
  const descEvent = () => ({
    guid: 0x7a5b400b, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], visualDescSequence: 1,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  function heldRig() {
    const scene = new THREE.Scene();
    /** Set after the holder is built: the NEXT rebuild names its part differently, so no part matches the copy's part name. */
    const rebuild = { renamePart: false };
    const som = new ServerObjectManager(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { createSetupMeshWithOverrides: () => { const m = portalMesh(0); if (rebuild.renamePart) m.getObjectByName('part_0')!.name = 'part_other'; return m; }, loadSetupModel: () => PORTAL_SETUP } as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { loadPaletteColors: () => null } as any, scene);
    const systems: ParticleSystem[] = [];
    const player = new PhysicsScriptPlayer({
      spellEffects: {
        spawnParticleEffect: (info: ParticleEmitterInfo, _pos: unknown, _c: unknown, _s: unknown, _l: unknown, opts: { frameSource?: ParticleFrameSource }) => {
          const sys = new ParticleSystem(info, 0xffffff, undefined, opts.frameSource);
          systems.push(sys);
          return sys;
        },
        removeParticleSystem: (s: ParticleSystem) => s.dispose(),
      },
      soundPlayer: { playPositionalSound: () => Promise.resolve() },
      loadEmitterInfo: () => PORTAL_SWIRL,
      getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const holder = som.createObject(portalData())!;
    scene.updateMatrixWorld(true);
    const copy = heldMesh();
    attachHeldChild(holder.mesh!, holder.mesh!.getObjectByName('part_0')!, copy, 1, HELD_GUID);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tables = (): Map<unknown, Set<unknown>> => (player as any).objectSystems;
    return { som, player, systems, holder, copy, tables, rebuild };
  }

  it('F1: an ObjDesc rebuild of the holder keeps the copy\'s record (same instance, same epoch) and its looping emitter', () => {
    const { som, player, systems, holder, copy, tables } = heldRig();
    const rec = scriptAnchor(copy);
    expect(rec.heldGuid).toBe(HELD_GUID);
    player.play(CREATION_SCRIPT as never, rec);
    expect(systems).toHaveLength(1);
    const epoch = rec.epoch;
    player.update(0.1);
    som.updateAppearance(descEvent());
    expect(holder.mesh!.getObjectByName('wielded_1')).toBe(copy); // back on the rebuilt part
    expect(scriptAnchor(copy)).toBe(rec);
    expect(rec.epoch).toBe(epoch);
    expect(holder.record!.held).toEqual([rec]);
    player.update(0.1);
    systems[0].update(0.1);
    expect(systems[0].isStopped).toBe(false);
    expect(tables().get(rec)?.size).toBe(1);
    expect(systems).toHaveLength(1); // nothing was restarted either
  });

  it('F3: re-wielding the same guid stops the old copy\'s script at once, before any update, and the new copy (handed the same pooled record) carries none of it', () => {
    const { player, systems, holder, copy, tables } = heldRig();
    const rec = scriptAnchor(copy);
    player.play(CREATION_SCRIPT as never, rec);
    expect(tables().get(rec)?.size).toBe(1);
    const release = { stop: (n: THREE.Object3D) => player.stopForNode(n) };
    const replacement = heldMesh();
    for (const prior of attachHeldChild(holder.mesh!, holder.mesh!.getObjectByName('part_0')!, replacement, 1, HELD_GUID, release)) destroyDrawnTree(prior, release);
    expect(tables().get(rec)).toBeUndefined(); // no objectSystems entry right after attach + destroy, with no update in between
    expect(systems[0].isDisposed).toBe(true); // removeParticleSystem ran (the rig disposes), not a later sweep
    expect(holder.record!.held).toHaveLength(1);
    // remove -> stop -> drop is the order: the pool is LIFO, so the new copy is handed the very record the old copy had, and a script left running would write into it.
    const fresh = scriptAnchor(replacement);
    expect(fresh).toBe(rec);
    expect(fresh.heldGuid).toBe(HELD_GUID);
    expect(tables().get(fresh)).toBeUndefined();
    expect(player.queuedScripts(fresh)).toHaveLength(0);
    player.update(0.1);
    expect(tables().get(fresh)).toBeUndefined();
    expect(systems).toHaveLength(1); // nothing the old script did after the swap
  });

  it('N1: a copy orphaned by a rebuild (no part left to hold it) is stopped by onHeldCopyReleased BEFORE its record is dropped, so nothing is left in the player table', () => {
    const { som, player, systems, holder, copy, tables, rebuild } = heldRig();
    const rec = scriptAnchor(copy);
    player.play(CREATION_SCRIPT as never, rec);
    expect(tables().get(rec)?.size).toBe(1);
    som.onHeldCopyReleased = (c) => player.stopForNode(c);
    rebuild.renamePart = true;
    som.updateAppearance(descEvent());
    expect(holder.mesh!.getObjectByName('wielded_1')).toBeUndefined(); // the copy found no part and went with the old parts
    expect(tables().get(rec)).toBeUndefined(); // no update ran: the stop came through the release callback, not a later sweep
    expect(systems[0].isDisposed).toBe(true);
    expect(holder.record!.held).toHaveLength(0);
  });
});
