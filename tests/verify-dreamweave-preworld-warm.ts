/**
 * DreamWeave perf (renderer warm-up split, W2, `?preworldwarm=`): the pre-world warm job
 * (dreamweave/perf/PreWorldWarm.ts) and its door hint (FrontDoorHandoff.chosenIndoors).
 *
 * Everything is real except the clock, the schedulers and the GPU: the REAL installPreWorldWarm, a REAL
 * FrontDoorHandoff on a manual clock (Play, the release wait, the connect, the world, the return), a REAL
 * TerrainRenderer on fake region data and fake landblocks, a REAL three.js WebGLRenderer on the stub GL context
 * (tests/_harness/stubGl.ts, so program creation and link waits are three's own), and a REAL ProgramRetention.
 * The deps are the ones main.ts passes (keysReady, sky, marker, retainPrograms, gameStarted, tunnelOpen, software).
 *
 * (a) the switch; (b) textures upload in window D, one per slice, and only those still needing it;
 * (c) no program compile before keys-ready, then the sky, marker and one probe per base terrain material;
 * (d) the probe hits the program the real pool mesh draws with (programSignature, attributes, and no new program
 *     when the pool mesh itself is compiled afterwards); (e) retainNew; (f) the tunnel ends the round;
 * (g) the indoors hint; (h) blocked: software, lost context, hidden page; (i) render target restored, scene and
 *     materials untouched; (j) windows A and B, a return to the door re-runs, the readings.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { createStubRenderer } from './_harness/stubGl.js';
import { TerrainRenderer } from '../packages/renderer/src/terrain/TerrainRenderer.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import { BaseTerrainPool } from '../packages/renderer/src/terrain/BaseTerrainPool.js';
import { LandblockMesh, type LandblockData } from '../packages/renderer/src/terrain/LandblockMesh.js';
import type { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import type { TexMerge, TMTerrainDesc, RoadAlphaMap, TerrainAlphaMap } from '@ac/dat-parser/file-types/RegionDesc.js';
import { FrontDoorHandoff, type HandoffDoor } from '../packages/renderer/src/dreamweave/frontdoor/handoff.js';
import type { CharacterSlot, Session } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import type { CharacterSummary } from '../packages/renderer/src/dreamweave/select/summaries.js';
import { ProgramRetention, type RetainableProgram } from '../packages/renderer/src/scene/ProgramRetention.js';
import { programSignature, PARALLEL_COMPILE_EXT, WarmBatchRoot } from '../packages/renderer/src/scene/RendererWarmup.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import {
  installPreWorldWarm, compileUnitsOf, PRE_WORLD_WARM_POLL_MS, PRE_WORLD_WARM_MAX_DEFERS, PRE_WORLD_WARM_SLICE_MS,
  type PreWorldWarm, type PreWorldWarmDeps, type PreWorldDeadline,
} from '../packages/renderer/src/dreamweave/perf/PreWorldWarm.js';
import { perfSwitchOn, PRE_WORLD_WARM_DREAMWEAVE_DEFAULT } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

const GUID = 1342177282;
/** The rig's program units: the sky's 3 distinct drawables (a 4th shares a material), the marker's 1, 4 terrain probes. */
const SKY_UNITS = 3;
const MARKER_UNITS = 1;
const PROBES = 4;
const PROGRAM_UNITS = SKY_UNITS + MARKER_UNITS + PROBES;
const ticks = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setTimeout(r, 0)); };

// ---------------------------------------------------------------------------------------------------------
// Terrain: a real TerrainRenderer on fake region data (three terrain types, one water) and fake landblocks.
// ---------------------------------------------------------------------------------------------------------

/** Cached by gid, as TextureManager.getTexture is (the material maps and the blend base textures are one object). */
function stubTextures(): TextureManager {
  const cache = new Map<number, THREE.DataTexture>();
  return {
    getTexture: (gid: number) => {
      let t = cache.get(gid);
      if (!t) { t = new THREE.DataTexture(new Uint8Array([10, 20, 30, 255]), 1, 1, THREE.RGBAFormat); t.needsUpdate = true; cache.set(gid, t); }
      return t;
    },
    getRGBA: () => ({ data: new Uint8Array([0, 0, 0, 128]), width: 1, height: 1 }),
  } as unknown as TextureManager;
}

function texMerge(): TexMerge {
  const desc = (terrainType: number, texGID: number): TMTerrainDesc => ({ terrainType, terrainTex: { texGID } } as unknown as TMTerrainDesc);
  return {
    baseTexSize: 512,
    terrainDesc: [desc(1, 0x05000101), desc(2, 0x05000102), desc(0x10, 0x05000110), desc(0x20, 0x05000120)],
    landtexList: [],
    cornerTerrainMaps: [{ tCode: 8, tex: { texGID: 0x05000201, texTiling: 1 }, texGID: 0x05000201 }] as unknown as TerrainAlphaMap[],
    sideTerrainMaps: [],
    roadMaps: [{ rCode: 8, roadTexGID: 0x05000301 }] as unknown as RoadAlphaMap[],
  } as unknown as TexMerge;
}

const fid = (x: number, y: number) => TerrainManager.blockToFileId(x, y);
/** A block of one terrain type (no blends inside it), bumpy heights. */
function block(id: number, type: number): LandblockData {
  const heights: number[] = [];
  for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) heights.push((x * 37 + y * 11 + (id >>> 16) % 13) % 97);
  return { heights, terrain: new Array(81).fill(type << 2), landblockId: id };
}

/** The region built (as main.ts's world init does), and a manager whose update loads a 3x3 of alternating types. */
function terrain(scene: THREE.Scene): TerrainRenderer {
  const live = new Map<number, LandblockMesh>();
  const manager = {
    clear: () => {},
    getLoadedMeshes: () => live,
    getMesh: (id: number) => live.get(id),
    update: (wx: number, wz: number) => {
      const { blockX, blockY } = TerrainManager.worldToBlock(wx, wz);
      const loaded: number[] = [];
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const id = fid(blockX + dx, blockY + dy);
        if (!live.has(id)) { live.set(id, new LandblockMesh(block(id, (dx + dy) & 1 ? 2 : 1))); loaded.push(id); }
      }
      return { loaded, unloaded: [] };
    },
  } as unknown as TerrainManager;
  const tr = new TerrainRenderer(scene, manager);
  const tm = stubTextures();
  const merge = texMerge();
  tr.buildTerrainMaterials(merge.terrainDesc, tm, merge.baseTexSize);
  tr.buildTerrainBlendOverlays(merge, tm);
  tr.buildRoadOverlays(merge, tm);
  return tr;
}

// ---------------------------------------------------------------------------------------------------------
// The rig: the deps main.ts passes, a manual clock for the hand-off, queues for the idle slices and the watcher.
// ---------------------------------------------------------------------------------------------------------

class FakeDoor implements HandoffDoor {
  suspend() {}
  resume() {}
  async refresh() {}
  idle() { return Promise.resolve(); }
  dispose() {}
}

const summary = (indoors: boolean): CharacterSummary => ({
  guid: GUID, name: "Tal'mor", level: 20, heritage: 1, gender: 1, template: null, town: null, indoors, last_played_unix: null,
  offline_bonus: { enabled: false, multiplier: 0, seconds: 0 }, look: null,
});
const session = (indoors?: boolean): Session => ({
  username: 'lanternrunner', password: 'hunter2hunter2', accountName: 'lanternrunner', characters: [], slotCount: 11, likelyCreated: false,
  notice: null, summaries: indoors === undefined ? null : { enabled: true, characters: [summary(indoors)] },
});
const slot: CharacterSlot = { guid: GUID, name: "Tal'mor", deleted: false };

function rig(o: { khr?: boolean; software?: boolean; noDoor?: boolean; renderer?: 'none'; keysFlip?: boolean } = {}) {
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: o.khr ? [PARALLEL_COMPILE_EXT] : [] });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  scene.add(new THREE.DirectionalLight(0xffffff, 1));
  scene.add(new THREE.AmbientLight(0xffffff, 0.3));
  for (let i = 0; i < 3; i++) scene.add(new THREE.PointLight(0xffffff, 0, 10));
  const tr = terrain(scene);
  // The sky group and the quest-marker warm object hang in the scene, as main.ts adds them. The sky holds three
  // materials (one shared by two meshes) and a light of its own, which a compile rooted at the group would count twice.
  const sky = new THREE.Group();
  const skyLambert = applyRetailLighting(new THREE.MeshLambertMaterial({ color: 0x8899aa }), 'object');
  sky.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), skyLambert));
  sky.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x223344, transparent: true })));
  sky.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshPhongMaterial({ color: 0x445566 })));
  sky.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), skyLambert));
  sky.add(new THREE.PointLight(0xffffff, 0, 5));
  scene.add(sky);
  const marker = new THREE.Group();
  marker.add(new THREE.Mesh(new THREE.SphereGeometry(1), new THREE.MeshBasicMaterial({ color: 0xffcc00 })));
  scene.add(marker);

  // The hand-off on a manual clock.
  let hNow = 0;
  const hTimers: Array<{ fn: () => void; at: number }> = [];
  const handoff = new FrontDoorHandoff({ now: () => hNow, setTimer: (fn, ms) => { const t = { fn, at: hNow + ms }; hTimers.push(t); return t; }, clearTimer: (t) => { const i = hTimers.indexOf(t as never); if (i >= 0) hTimers.splice(i, 1); } });
  if (!o.noDoor) handoff.attach(new FakeDoor());

  const retention = new ProgramRetention(() => renderer.info.programs as unknown as RetainableProgram[]);
  const retainSpy = vi.fn(() => { retention.retainNew(); });
  const world = {
    keysReady: false, gameStarted: false, tunnel: false, software: o.software ?? false, hidden: false, lost: false,
    input: false, deadline: undefined as PreWorldDeadline | undefined,
  };
  // The context-loss probe main.ts's real renderer answers through getContext().
  const realGetContext = renderer.getContext.bind(renderer);
  (renderer as unknown as { getContext: () => unknown }).getContext = () => {
    const gl = realGetContext();
    return new Proxy(gl, { get: (t, p) => (p === 'isContextLost' ? () => world.lost : Reflect.get(t, p)) });
  };
  let clock = 0;
  const idle: Array<{ run: () => void; cancelled: boolean }> = [];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const deps: PreWorldWarmDeps = {
    renderer: o.renderer === 'none' ? null : renderer, scene, camera, terrain: tr, door: handoff,
    keysReady: () => world.keysReady, sky: () => sky, marker: () => marker,
    retainPrograms: retainSpy,
    gameStarted: () => world.gameStarted, tunnelOpen: () => world.tunnel, software: () => world.software,
    hidden: () => world.hidden, inputPending: () => world.input,
    now: () => clock,
    schedule: (run) => { const e = { run: () => run(world.deadline), cancelled: false }; idle.push(e); return () => { e.cancelled = true; }; },
    setTimer: (fn, ms) => { const e = { fn, ms, cancelled: false }; timers.push(e); return () => { e.cancelled = true; }; },
  };
  const initTexture = vi.spyOn(renderer, 'initTexture');
  /** What each compile was handed: the root's items (a WarmBatchRoot) and whether the root itself holds a light. */
  const compiled: Array<{ items: THREE.Object3D[]; rootLights: number; target: THREE.Object3D | null | undefined }> = [];
  const realCompile = renderer.compile.bind(renderer);
  const compile = vi.spyOn(renderer, 'compile').mockImplementation(((root: THREE.Object3D, cam: THREE.Camera, target?: THREE.Scene | null) => {
    let rootLights = 0;
    root.traverseVisible((x) => { if ((x as THREE.Light).isLight) rootLights++; });
    compiled.push({ items: root instanceof WarmBatchRoot ? [...root.items] : [root], rootLights, target });
    return realCompile(root, cam, target);
  }) as never);
  const compileAsync = vi.spyOn(renderer, 'compileAsync');
  /** keysReady; with keysFlip it also changes what the keys are, as the real flip does (the pinned light total, the gfx key). */
  const keys = () => {
    world.keysReady = true;
    if (!o.keysFlip) return;
    for (let i = 0; i < 2; i++) scene.add(new THREE.PointLight(0xffffff, 0, 10));
    for (const m of new Set(tr.warmProbes().map((p) => p.material as THREE.Material))) {
      const base = m.customProgramCacheKey.bind(m);
      m.customProgramCacheKey = () => `${base()}|gfx`;
      m.needsUpdate = true;
    }
  };
  const job: PreWorldWarm = installPreWorldWarm(deps);
  const r = {
    renderer, stub, scene, camera, tr, sky, marker, handoff, retention, retainSpy, world, job, idle, timers, initTexture, compile, compileAsync, compiled, keys,
    advance(ms: number) { clock += ms; },
    /** Run one pending idle slice (false when none). Each slice costs 1 ms of fake time. */
    slice(): boolean {
      const e = idle.shift();
      if (!e) return false;
      if (!e.cancelled) { e.run(); clock += 1; }
      return true;
    },
    slices(max = 500): number { let n = 0; while (n < max && r.slice()) n++; return n; },
    /** One watcher period: the pending watcher timer fires. */
    /** Timers still pending (not cancelled). */
    liveTimers(): number { return timers.filter((t) => !t.cancelled).length; },
    tick(): void {
      const live = timers.filter((t) => !t.cancelled);
      timers.length = 0;
      for (const t of live) { clock += t.ms; t.fn(); }
    },
    /** Slices and watcher ticks until nothing is left to run (bounded). */
    settle(rounds = 20): void { for (let i = 0; i < rounds; i++) { r.slices(); r.tick(); } r.slices(); },
    async play(indoors?: boolean) {
      handoff.onPlay(slot, session(indoors));
      void handoff.takeLogin();
      await ticks();
      for (const t of hTimers.splice(0)) t.fn();
      await ticks();
    },
    uploaded(t: THREE.Texture): boolean {
      return (renderer.properties.get(t) as { __version?: number }).__version === t.version;
    },
  };
  return r;
}

// ---------------------------------------------------------------------------------------------------------

describe('(a) the ?preworldwarm= switch', () => {
  const base = { search: '', dreamWeave: true, urlOverrides: false, dreamWeaveDefault: PRE_WORLD_WARM_DREAMWEAVE_DEFAULT };
  it('defaults off in both editions; =1 turns it on only where URL overrides are honoured; =0 is a kill switch', () => {
    expect(PRE_WORLD_WARM_DREAMWEAVE_DEFAULT).toBe(false);
    expect(perfSwitchOn('preworldwarm', base)).toBe(false);
    expect(perfSwitchOn('preworldwarm', { ...base, search: '?preworldwarm=1' })).toBe(false);
    expect(perfSwitchOn('preworldwarm', { ...base, search: '?preworldwarm=1', urlOverrides: true })).toBe(true);
    expect(perfSwitchOn('preworldwarm', { ...base, search: '?preworldwarm=0', urlOverrides: true, dreamWeaveDefault: true })).toBe(false);
    expect(perfSwitchOn('preworldwarm', { ...base, dreamWeave: false, dreamWeaveDefault: true })).toBe(false);
  });
});

describe('(b) unit 1: region textures in window D', () => {
  it('TerrainRenderer.regionWarmSet is the region textures, each once, and creates nothing', () => {
    const tr = terrain(new THREE.Scene());
    const set = tr.regionWarmSet();
    // 4 base maps (types 1, 2, 0x10 and the road type 0x20 share no texture object), 1 corner alpha, 1 road alpha, the road base clone.
    expect(set).toHaveLength(7);
    expect(new Set(set).size).toBe(set.length);
    expect(tr.regionWarmSet()).toEqual(set);
  });

  it('uploads every region texture while the door holds the screen, one per slice, before any keys exist', () => {
    const r = rig();
    const set = r.tr.regionWarmSet();
    expect(r.job.readings.state).toBe('running');
    expect(r.idle).toHaveLength(1);
    expect(r.initTexture).not.toHaveBeenCalled(); // install itself does no work
    r.slice();
    expect(r.initTexture).toHaveBeenCalledTimes(1);
    r.settle();
    expect(r.initTexture).toHaveBeenCalledTimes(set.length);
    for (const t of set) expect(r.uploaded(t)).toBe(true);
    expect(r.job.readings).toMatchObject({ state: 'waiting', window: 'D', texturesUploaded: set.length, programsBefore: null });
    expect(r.job.readings.slices).toBe(set.length);
  });

  it('a texture already uploaded is not a unit', () => {
    const r = rig();
    const set = r.tr.regionWarmSet();
    r.renderer.initTexture(set[0]);
    r.initTexture.mockClear();
    r.settle();
    expect(r.initTexture).toHaveBeenCalledTimes(set.length - 1);
    expect(r.job.readings.texturesUploaded).toBe(set.length - 1);
  });
});

describe('(c) unit 2: programs only after keys-ready', () => {
  it('no program is created and nothing is compiled before keys-ready, however long the door stays up', () => {
    const r = rig();
    r.settle(50);
    expect(r.stub.log.programsCreated).toBe(0);
    expect(r.compile).not.toHaveBeenCalled();
    expect(r.compileAsync).not.toHaveBeenCalled();
    expect(r.job.readings.state).toBe('waiting');
    expect(r.job.readings.keysReadyAtMs).toBeNull();
  });

  it('keys-ready: the sky\'s drawables (one per distinct material), the marker, then one probe per base terrain material, one per slice; then done', () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.tick(); // the watcher notices and resumes
    expect(r.job.readings.keysReadyAtMs).not.toBeNull();
    const skyMeshes = r.sky.children.filter((c) => (c as THREE.Mesh).isMesh);
    r.slice();
    expect(r.compiled).toHaveLength(1);
    expect(r.compiled[0].items).toEqual([skyMeshes[0]]);
    r.settle();
    expect(r.compiled.map((c) => c.items.length)).toEqual(new Array(PROGRAM_UNITS).fill(1));
    expect(r.compiled.slice(0, SKY_UNITS).map((c) => c.items[0])).toEqual(skyMeshes.slice(0, 3)); // the 4th shares the 1st's material
    expect(r.compiled[SKY_UNITS].items[0].parent).toBe(r.marker);
    const probes = r.compiled.slice(SKY_UNITS + MARKER_UNITS).map((c) => c.items[0] as THREE.Mesh);
    expect(probes).toHaveLength(PROBES); // terrain types 1, 2, 0x10, 0x20 (no reduced-LOD materials yet)
    for (const p of probes) expect(p.parent).toBeNull(); // never attached
    for (const c of r.compiled) expect(c.target).toBe(r.scene); // the scene's lights key it
    expect(r.stub.log.programsCreated).toBeGreaterThan(0);
    expect(r.job.readings.state).toBe('done');
    expect(r.job.readings.programsBefore).toBe(0);
    expect(r.job.readings.programsAfter).toBe(r.renderer.info.programs!.length);
  });

  it('without KHR_parallel_shader_compile each new program\'s link is waited for, at most one link wait per slice', () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.tick();
    const perSlice: number[] = [];
    for (;;) {
      const w = r.stub.log.linkWaits;
      if (!r.slice()) break;
      perSlice.push(r.stub.log.linkWaits - w);
    }
    expect(r.job.readings.state).toBe('done');
    expect(Math.max(...perSlice)).toBeLessThanOrEqual(1);
    expect(perSlice.filter((n) => n === 1).length).toBeGreaterThanOrEqual(3); // the sky's three materials, one each
    expect(r.stub.log.linkWaits).toBe(r.stub.log.programsCreated);
  });

  it('each compile root carries no light of its own and holds only the unit\'s drawable (the sky\'s own light is not counted twice)', () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.compiled).toHaveLength(PROGRAM_UNITS);
    for (const c of r.compiled) {
      expect(c.rootLights).toBe(0);
      expect(c.items.every((x) => !(x as THREE.Light).isLight && (x as THREE.Mesh).isMesh)).toBe(true);
    }
  });

  it('with KHR_parallel_shader_compile it uses compileAsync and waits for no link', () => {
    const r = rig({ khr: true });
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.compile).toHaveBeenCalled(); // compileAsync's own synchronous half
    expect(r.compileAsync).toHaveBeenCalledTimes(PROGRAM_UNITS);
    expect(r.job.readings.state).toBe('done');
  });
});

describe('(d) the terrain probe hits the program the real pool mesh draws with', () => {
  // The probe carries the pool mesh's own material object, so the material half of programSignature matches by
  // construction; what this pins is the OBJECT half (object kind, attributes) and the object flags. Whether the keys
  // the probe compiles under are the arrival's keys is the keys-flip case below.
  it('the probe matches the base pool mesh of the same material on every object-derived program input', () => {
    const scene = new THREE.Scene();
    const tr = terrain(scene);
    tr.update(0x40 * 192 + 96, 0x40 * 192 + 96);
    const pool = tr.baseTerrainPool.meshes;
    expect(pool.length).toBe(2); // types 1 and 2
    const probes = tr.warmProbes();
    for (const mesh of pool) {
      const probe = probes.find((p) => p.material === mesh.material);
      expect(probe).toBeDefined();
      expect(programSignature(probe!, probe!.material as THREE.Material)).toBe(programSignature(mesh, mesh.material as THREE.Material));
      expect(Object.keys(probe!.geometry.attributes).sort()).toEqual(Object.keys(mesh.geometry.attributes).sort());
      expect(probe!.geometry.getIndex()).not.toBeNull();
      expect([probe!.renderOrder, probe!.frustumCulled]).toEqual([mesh.renderOrder, mesh.frustumCulled]);
    }
  });

  it('after the job, compiling the real pool meshes creates no program and sets up no material again', () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.job.readings.state).toBe('done');
    r.tr.update(0x40 * 192 + 96, 0x40 * 192 + 96);
    const created = r.stub.log.programsCreated;
    const programs = r.renderer.info.programs!.length;
    for (const mesh of r.tr.baseTerrainPool.meshes) {
      const props = r.renderer.properties.get(mesh.material as THREE.Material) as { currentProgram?: unknown };
      expect(props.currentProgram).toBeDefined(); // the real material's per-material setup already ran
      r.renderer.compile(mesh, r.camera, r.scene);
    }
    expect(r.stub.log.programsCreated).toBe(created);
    expect(r.renderer.info.programs!.length).toBe(programs);
  });

  it('keys flip at keys-ready (more point lights, a gfx cache-key suffix): after the job the pool meshes still create no program', () => {
    const r = rig({ keysFlip: true });
    r.settle();
    r.keys();
    r.tick();
    r.settle();
    expect(r.job.readings.state).toBe('done');
    r.tr.update(0x40 * 192 + 96, 0x40 * 192 + 96);
    const created = r.stub.log.programsCreated;
    for (const mesh of r.tr.baseTerrainPool.meshes) r.renderer.compile(mesh, r.camera, r.scene);
    expect(r.stub.log.programsCreated).toBe(created);
  });

  it('control for the flip: programs compiled under the old keys miss once the keys flip', () => {
    const r = rig({ keysFlip: true });
    r.job.dispose();
    r.tr.update(0x40 * 192 + 96, 0x40 * 192 + 96);
    for (const mesh of r.tr.baseTerrainPool.meshes) r.renderer.compile(mesh, r.camera, r.scene);
    r.keys();
    const created = r.stub.log.programsCreated;
    for (const mesh of r.tr.baseTerrainPool.meshes) r.renderer.compile(mesh, r.camera, r.scene);
    expect(r.stub.log.programsCreated).toBeGreaterThan(created);
  });

  it('control: without the job, the same compile of the pool meshes does create programs', () => {
    const r = rig();
    r.job.dispose();
    r.tr.update(0x40 * 192 + 96, 0x40 * 192 + 96);
    for (const mesh of r.tr.baseTerrainPool.meshes) r.renderer.compile(mesh, r.camera, r.scene);
    expect(r.stub.log.programsCreated).toBeGreaterThan(0);
  });
});

describe('(e) retention', () => {
  it('retainNew runs after each compile unit, so every program the job built is held', () => {
    const r = rig();
    r.settle();
    expect(r.retainSpy).not.toHaveBeenCalled();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.retainSpy).toHaveBeenCalledTimes(PROGRAM_UNITS);
    expect(r.retention.size).toBe(r.renderer.info.programs!.length);
    for (const p of r.renderer.info.programs as unknown as RetainableProgram[]) expect(p.usedTimes).toBeGreaterThanOrEqual(2);
  });
});

describe('(f) the tunnel ends the round', () => {
  it('a tunnel mid-round: stopped at the next slice, the rest counted, nothing more runs', () => {
    const r = rig();
    r.slice();
    r.slice();
    const set = r.tr.regionWarmSet();
    r.world.tunnel = true;
    r.slice();
    expect(r.job.readings.state).toBe('stopped');
    expect(r.job.readings.tunnelAtMs).not.toBeNull();
    // 5 textures left, plus the program units not queued yet: the sky's 3, the marker's 1 and 4 probes.
    expect(r.job.readings.pendingAtTunnel).toBe(set.length - 2 + PROGRAM_UNITS);
    const calls = r.initTexture.mock.calls.length;
    r.world.keysReady = true;
    r.settle();
    expect(r.initTexture.mock.calls.length).toBe(calls);
    expect(r.compile).not.toHaveBeenCalled();
  });

  it('a tunnel while waiting for keys: the watcher ends the round; a round done first (in B) reads pendingAtTunnel 0', async () => {
    const r = rig();
    r.settle();
    r.world.tunnel = true;
    r.tick();
    expect(r.job.readings.state).toBe('stopped');
    expect(r.job.readings.pendingAtTunnel).toBe(PROGRAM_UNITS);

    const d = rig();
    await d.play(); // keys are set only after Play (window B), where the round ends before the world
    d.settle();
    d.world.keysReady = true;
    d.tick();
    d.settle();
    expect(d.job.readings.state).toBe('done');
    expect(d.job.readings.pendingAtTunnel).toBeNull();
    d.world.tunnel = true;
    d.tick();
    expect(d.job.readings.pendingAtTunnel).toBe(0);
    expect(d.job.readings.tunnelAtMs).not.toBeNull();
  });

  it('stop() (onEnterWorld) ends the round at once', () => {
    const r = rig();
    r.slice();
    r.job.stop();
    expect(r.job.readings.state).toBe('stopped');
    expect(r.idle.every((e) => e.cancelled)).toBe(true);
  });
});

describe('(g) the door\'s indoors hint', () => {
  it('FrontDoorHandoff.chosenIndoors: null before Play and with no summary, the card\'s value after Play, null again back on the door', async () => {
    const r = rig();
    expect(r.handoff.chosenIndoors()).toBeNull();
    await r.play(true);
    expect(r.handoff.chosenIndoors()).toBe(true);
    const n = rig();
    await n.play();
    expect(n.handoff.chosenIndoors()).toBeNull();
    const o = rig();
    await o.play(false);
    expect(o.handoff.chosenIndoors()).toBe(false);
    r.handoff.leaving();
    void r.handoff.takeLogin();
    expect(r.handoff.chosenIndoors()).toBeNull();
  });

  it('Play on an indoors character before the textures ran: no texture uploads, the programs still warm', async () => {
    const r = rig();
    await r.play(true);
    r.settle();
    expect(r.initTexture).not.toHaveBeenCalled();
    expect(r.job.readings.texturesUploaded).toBe(0);
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.job.readings.state).toBe('done');
    expect(r.compile).toHaveBeenCalledTimes(PROGRAM_UNITS);
  });

  it('an indoors hint mid-way drops the textures not uploaded yet', async () => {
    const r = rig();
    r.slice();
    r.slice();
    await r.play(true);
    r.settle();
    expect(r.initTexture).toHaveBeenCalledTimes(2);
  });

  it('an outdoor hint, or no summary: every texture uploads', async () => {
    for (const hint of [false, undefined]) {
      const r = rig();
      await r.play(hint);
      r.settle();
      expect(r.job.readings.texturesUploaded).toBe(r.tr.regionWarmSet().length);
    }
  });
});

describe('(h) blocked: software GPU, lost context, hidden page', () => {
  it('a software GPU at install: skipped, nothing scheduled or watched', () => {
    const r = rig({ software: true });
    expect(r.job.readings.state).toBe('skipped');
    expect(r.idle).toHaveLength(0);
    expect(r.timers).toHaveLength(0);
  });

  it('no renderer: skipped', () => {
    expect(rig({ renderer: 'none' }).job.readings.state).toBe('skipped');
  });

  it('software reported after install: the next slice skips for good', () => {
    const r = rig();
    r.world.software = true;
    r.slice();
    expect(r.job.readings.state).toBe('skipped');
    r.settle();
    expect(r.initTexture).not.toHaveBeenCalled();
  });

  it('a hidden page waits without work, and resumes when visible', () => {
    const r = rig();
    r.world.hidden = true;
    r.settle();
    expect(r.initTexture).not.toHaveBeenCalled();
    expect(r.job.readings.state).toBe('waiting');
    r.world.hidden = false;
    r.settle();
    expect(r.job.readings.texturesUploaded).toBe(r.tr.regionWarmSet().length);
  });

  it('a lost context waits without work, and resumes once restored', () => {
    const r = rig();
    r.world.lost = true;
    r.world.keysReady = true;
    r.settle();
    expect(r.initTexture).not.toHaveBeenCalled();
    expect(r.compile).not.toHaveBeenCalled();
    r.world.lost = false;
    r.settle();
    expect(r.job.readings.state).toBe('done');
  });
});

describe('(i) nothing visible changes', () => {
  it('each compile targets the canvas and restores the render target, also when compile throws', () => {
    const r = rig();
    const rt = new THREE.WebGLRenderTarget(4, 4);
    r.renderer.setRenderTarget(rt);
    const targets: Array<THREE.WebGLRenderTarget | null> = [];
    r.compile.mockImplementation(function (this: THREE.WebGLRenderer) { targets.push(r.renderer.getRenderTarget()); return new Set(); } as never);
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.slice();
    expect(targets).toEqual([null]);
    expect(r.renderer.getRenderTarget()).toBe(rt);
    r.compile.mockImplementation((() => { throw new Error('compile boom'); }) as never);
    r.slice();
    expect(r.renderer.getRenderTarget()).toBe(rt);
    expect(r.job.readings.state).toBe('failed');
  });

  it('the scene graph, its lights and the real materials are unchanged', () => {
    const r = rig();
    const children = [...r.scene.children];
    const lights = r.scene.children.filter((c) => (c as THREE.Light).isLight).map((l) => [(l as THREE.Light).intensity, l.visible]);
    const mats = [...new Set(r.tr.warmProbes().map((p) => p.material as THREE.Material))];
    const versions = mats.map((m) => m.version);
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.scene.children).toEqual(children);
    expect(r.scene.children.filter((c) => (c as THREE.Light).isLight).map((l) => [(l as THREE.Light).intensity, l.visible])).toEqual(lights);
    expect(mats.map((m) => m.version)).toEqual(versions);
    expect(r.sky.parent).toBe(r.scene);
    expect(r.marker.parent).toBe(r.scene);
  });
});

describe('(j) windows, the return to the door, readings', () => {
  it('window D on the door, A after Play (the release wait), B once the engine connects', async () => {
    const r = rig();
    r.slice();
    expect(r.job.readings.window).toBe('D');
    r.handoff.onPlay(slot, session());
    r.slice();
    expect(r.job.readings.window).toBe('A');
    void r.handoff.takeLogin();
    await ticks();
    expect(r.handoff.state()).toBe('connecting');
    r.slice();
    expect(r.job.readings.window).toBe('B');
  });

  it('a return to the door after the world runs another round (textures re-checked, programs again)', async () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    await r.play();
    r.job.stop();
    r.handoff.characterList([{ id: String(GUID), name: "Tal'mor", deleteTime: 0 }], { resuming: false });
    r.world.tunnel = true;
    r.tick();
    r.handoff.worldEntered();
    r.world.gameStarted = true;
    r.world.tunnel = false;
    r.tick();
    expect(r.liveTimers()).toBe(0); // nothing polls in the world
    expect(r.job.readings.rounds).toBe(1);
    // Logout: the world is torn down and the door comes back; the hand-off's phase change starts the round.
    r.world.gameStarted = false;
    r.handoff.leaving();
    void r.handoff.takeLogin();
    expect(r.handoff.holdsScreen()).toBe(true);
    expect(r.job.readings.rounds).toBe(2);
    expect(r.job.readings.state).toBe('running');
    r.settle();
    expect(r.job.readings.state).toBe('done');
  });

  it('a failed enter back to the door (no tunnel) also re-runs', async () => {
    const r = rig();
    await r.play();
    r.job.stop();
    r.tick(); // the door does not hold the screen: the episode has left
    r.handoff.leaving('refused');
    void r.handoff.takeLogin();
    r.tick();
    expect(r.job.readings.rounds).toBe(2);
  });

  it('no re-run while still on the door after a round finished', () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    for (let i = 0; i < 10; i++) r.tick();
    expect(r.job.readings.rounds).toBe(1);
    expect(r.liveTimers()).toBe(0); // done on the door: nothing polls until the hand-off's phase changes
  });

  it('without a door (a URL login) it still warms, window D until keys-ready and B after', () => {
    const r = rig({ noDoor: true });
    r.slice();
    expect(r.job.readings.window).toBe('D');
    r.world.keysReady = true;
    r.settle();
    expect(r.job.readings.window).toBe('B');
    expect(r.job.readings.state).toBe('done');
  });

  it('the readings object has exactly the documented fields', () => {
    expect(Object.keys(rig().job.readings).sort()).toEqual([
      'keysReadyAtMs', 'maxSliceMs', 'pendingAtTunnel', 'programsAfter', 'programsBefore', 'rounds', 'slices', 'state',
      'texturesUploaded', 'tunnelAtMs', 'window', 'workMs',
    ]);
  });
});

describe('(k) idle deadline and pending input (the door\'s forms are live in window D)', () => {
  it('a short idle deadline defers the unit; a timed-out one runs it', () => {
    const r = rig();
    r.world.deadline = { timeRemaining: () => 0.1, didTimeout: false };
    r.slice();
    expect(r.initTexture).not.toHaveBeenCalled();
    expect(r.idle.filter((e) => !e.cancelled)).toHaveLength(1); // rescheduled
    r.world.deadline = { timeRemaining: () => 0.1, didTimeout: true };
    r.slice();
    expect(r.initTexture).toHaveBeenCalledTimes(1);
  });

  it('a kind never measured needs the full slice budget; once measured, its estimate decides', () => {
    const r = rig();
    r.world.deadline = { timeRemaining: () => PRE_WORLD_WARM_SLICE_MS - 0.5, didTimeout: false };
    r.slice();
    expect(r.initTexture).not.toHaveBeenCalled();
    r.world.deadline = { timeRemaining: () => PRE_WORLD_WARM_SLICE_MS, didTimeout: false };
    r.slice();
    expect(r.initTexture).toHaveBeenCalledTimes(1);
    // The rig's units cost 0 ms of its clock, so the texture estimate is now 0: any grant fits.
    r.world.deadline = { timeRemaining: () => 0.1, didTimeout: false };
    r.slice();
    expect(r.initTexture).toHaveBeenCalledTimes(2);
  });

  it('cannot starve: after PRE_WORLD_WARM_MAX_DEFERS deferrals in a row the next unit runs', () => {
    const r = rig();
    r.world.deadline = { timeRemaining: () => 0, didTimeout: false };
    for (let i = 0; i < PRE_WORLD_WARM_MAX_DEFERS; i++) r.slice();
    expect(r.initTexture).not.toHaveBeenCalled();
    r.slice();
    expect(r.initTexture).toHaveBeenCalledTimes(1);
  });

  it('pending input defers the unit, and the same bound applies', () => {
    const r = rig();
    r.world.input = true;
    for (let i = 0; i < PRE_WORLD_WARM_MAX_DEFERS; i++) r.slice();
    expect(r.initTexture).not.toHaveBeenCalled();
    r.slice();
    expect(r.initTexture).toHaveBeenCalledTimes(1);
    r.world.input = false;
    r.slice();
    expect(r.initTexture).toHaveBeenCalledTimes(2);
  });
});

describe('(l) the watcher polls only while it has something to notice', () => {
  it('waiting for keys: one timer at PRE_WORLD_WARM_POLL_MS', () => {
    const r = rig();
    r.settle();
    expect(r.job.readings.state).toBe('waiting');
    expect(r.liveTimers()).toBe(1);
    expect(r.timers.filter((t) => !t.cancelled)[0].ms).toBe(PRE_WORLD_WARM_POLL_MS);
    expect(PRE_WORLD_WARM_POLL_MS).toBe(250);
  });

  it('failed: nothing polls', () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.compile.mockImplementation((() => { throw new Error('boom'); }) as never);
    r.tick();
    r.settle();
    expect(r.job.readings.state).toBe('failed');
    expect(r.liveTimers()).toBe(0);
    r.job.stop(); // onEnterWorld still calls stop(): it must not start a watcher on a failed job
    expect(r.liveTimers()).toBe(0);
  });

  it('done in window B: it polls until the tunnel is seen, then stops', async () => {
    const r = rig();
    await r.play();
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.job.readings.state).toBe('done');
    expect(r.liveTimers()).toBe(1);
    r.world.tunnel = true;
    r.tick();
    expect(r.job.readings.tunnelAtMs).not.toBeNull();
    expect(r.job.readings.pendingAtTunnel).toBe(0);
    expect(r.liveTimers()).toBe(0);
  });
});

describe('(n) FrontDoorHandoff.onPhase', () => {
  it('announces each phase change once, after it happened; unsubscribe stops it', async () => {
    const r = rig();
    const seen: string[] = [];
    const off = r.handoff.onPhase((p) => seen.push(`${p}:${r.handoff.state()}`));
    await r.play();
    r.handoff.characterList([{ id: String(GUID), name: "Tal'mor", deleteTime: 0 }], { resuming: false });
    r.handoff.worldEntered();
    off();
    r.handoff.leaving();
    void r.handoff.takeLogin();
    expect(seen).toEqual(['pending:pending', 'connecting:connecting', 'entering:entering', 'world:world']);
  });

  it('Play (door -> pending) after a round finished on the door starts no new round; only a return to the door does', async () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.job.readings.state).toBe('done');
    await r.play();
    expect(r.job.readings.rounds).toBe(1);
  });
});

describe('(o) compileUnitsOf', () => {
  it('two meshes sharing a material but differing in colour itemSize (vertexAlphas) are two units; same itemSize is one', () => {
    const scene = new THREE.Scene();
    const g = new THREE.Group();
    scene.add(g);
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true });
    const geo = (size: number) => { const b = new THREE.PlaneGeometry(1, 1); b.setAttribute('color', new THREE.BufferAttribute(new Float32Array(4 * size), size)); return b; };
    g.add(new THREE.Mesh(geo(3), mat), new THREE.Mesh(geo(4), mat), new THREE.Mesh(geo(3), mat));
    expect(compileUnitsOf(g)).toHaveLength(2);
    expect(programSignature(g.children[0], mat)).not.toBe(programSignature(g.children[1], mat));
  });
});

describe('(m) warmProbeCount', () => {
  it('equals the number of probes warmProbes builds, and builds none', () => {
    const tr = terrain(new THREE.Scene());
    const spy = vi.spyOn(BaseTerrainPool, 'probeMesh');
    expect(tr.warmProbeCount()).toBe(PROBES);
    expect(spy).not.toHaveBeenCalled();
    expect(tr.warmProbes()).toHaveLength(tr.warmProbeCount());
    spy.mockRestore();
  });
});
