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
import { LandblockMesh, type LandblockData } from '../packages/renderer/src/terrain/LandblockMesh.js';
import type { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import type { TexMerge, TMTerrainDesc, RoadAlphaMap, TerrainAlphaMap } from '@ac/dat-parser/file-types/RegionDesc.js';
import { FrontDoorHandoff, type HandoffDoor } from '../packages/renderer/src/dreamweave/frontdoor/handoff.js';
import type { CharacterSlot, Session } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import type { CharacterSummary } from '../packages/renderer/src/dreamweave/select/summaries.js';
import { ProgramRetention, type RetainableProgram } from '../packages/renderer/src/scene/ProgramRetention.js';
import { programSignature, PARALLEL_COMPILE_EXT } from '../packages/renderer/src/scene/RendererWarmup.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import {
  installPreWorldWarm, PRE_WORLD_WARM_POLL_MS, PRE_WORLD_WARM_PARK_MS, type PreWorldWarm, type PreWorldWarmDeps,
} from '../packages/renderer/src/dreamweave/perf/PreWorldWarm.js';
import { perfSwitchOn, PRE_WORLD_WARM_DREAMWEAVE_DEFAULT } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

const GUID = 1342177282;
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

function rig(o: { khr?: boolean; software?: boolean; noDoor?: boolean; renderer?: 'none' } = {}) {
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: o.khr ? [PARALLEL_COMPILE_EXT] : [] });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  scene.add(new THREE.DirectionalLight(0xffffff, 1));
  scene.add(new THREE.AmbientLight(0xffffff, 0.3));
  for (let i = 0; i < 3; i++) scene.add(new THREE.PointLight(0xffffff, 0, 10));
  const tr = terrain(scene);
  // The sky group and the quest-marker warm object hang in the scene, as main.ts adds them.
  const sky = new THREE.Group();
  sky.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), applyRetailLighting(new THREE.MeshLambertMaterial({ color: 0x8899aa }), 'object')));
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
  const world = { keysReady: false, gameStarted: false, tunnel: false, software: o.software ?? false, hidden: false, lost: false };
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
    hidden: () => world.hidden,
    now: () => clock,
    schedule: (run) => { const e = { run: () => run(), cancelled: false }; idle.push(e); return () => { e.cancelled = true; }; },
    setTimer: (fn, ms) => { const e = { fn, ms, cancelled: false }; timers.push(e); return () => { e.cancelled = true; }; },
  };
  const initTexture = vi.spyOn(renderer, 'initTexture');
  const compile = vi.spyOn(renderer, 'compile');
  const compileAsync = vi.spyOn(renderer, 'compileAsync');
  const job: PreWorldWarm = installPreWorldWarm(deps);
  const r = {
    renderer, stub, scene, camera, tr, sky, marker, handoff, retention, retainSpy, world, job, idle, timers, initTexture, compile, compileAsync,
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

  it('keys-ready: the sky, the marker, then one probe per base terrain material, one compile per slice; then done', () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.tick(); // the watcher notices and resumes
    expect(r.job.readings.keysReadyAtMs).not.toBeNull();
    const before = r.compile.mock.calls.length;
    r.slice();
    expect(r.compile.mock.calls.length - before).toBe(1);
    expect(r.compile.mock.calls[before][0]).toBe(r.sky);
    r.slice();
    expect(r.compile.mock.calls[before + 1][0]).toBe(r.marker);
    r.settle();
    const probes = r.compile.mock.calls.slice(before + 2).map((c) => c[0] as THREE.Mesh);
    expect(probes).toHaveLength(4); // terrain types 1, 2, 0x10, 0x20 (no reduced-LOD materials yet)
    for (const [i, p] of probes.entries()) {
      expect(p.parent).toBeNull(); // never attached
      expect(r.compile.mock.calls[before + 2 + i][2]).toBe(r.scene); // the scene's lights key it
    }
    expect(r.stub.log.programsCreated).toBeGreaterThan(0);
    expect(r.job.readings.state).toBe('done');
    expect(r.job.readings.programsBefore).toBe(0);
    expect(r.job.readings.programsAfter).toBe(r.renderer.info.programs!.length);
  });

  it('without KHR_parallel_shader_compile each new program\'s link is waited for in its own slice', () => {
    const r = rig();
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.stub.log.linkWaits).toBe(r.stub.log.programsCreated);
  });

  it('with KHR_parallel_shader_compile it uses compileAsync and waits for no link', () => {
    const r = rig({ khr: true });
    r.settle();
    r.world.keysReady = true;
    r.tick();
    r.settle();
    expect(r.compile).toHaveBeenCalled(); // compileAsync's own synchronous half
    expect(r.compileAsync).toHaveBeenCalledTimes(2 + 4);
    expect(r.job.readings.state).toBe('done');
  });
});

describe('(d) the terrain probe hits the program the real pool mesh draws with', () => {
  it('programSignature and the geometry attributes match the base pool mesh of the same material', () => {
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
    expect(r.retainSpy).toHaveBeenCalledTimes(2 + 4);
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
    // 5 textures left, plus the program units not queued yet: sky, marker and 4 probes.
    expect(r.job.readings.pendingAtTunnel).toBe(set.length - 2 + 2 + 4);
    const calls = r.initTexture.mock.calls.length;
    r.world.keysReady = true;
    r.settle();
    expect(r.initTexture.mock.calls.length).toBe(calls);
    expect(r.compile).not.toHaveBeenCalled();
  });

  it('a tunnel while waiting for keys: the watcher ends the round; a round done first reads pendingAtTunnel 0', () => {
    const r = rig();
    r.settle();
    r.world.tunnel = true;
    r.tick();
    expect(r.job.readings.state).toBe('stopped');
    expect(r.job.readings.pendingAtTunnel).toBe(2 + 4);

    const d = rig();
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
    expect(r.compile).toHaveBeenCalledTimes(2 + 4);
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
    expect(r.timers.at(-1)?.ms).toBe(PRE_WORLD_WARM_PARK_MS); // parked in the world
    expect(r.job.readings.rounds).toBe(1);
    // Logout: the world is torn down and the door comes back.
    r.world.gameStarted = false;
    r.handoff.leaving();
    void r.handoff.takeLogin();
    expect(r.handoff.holdsScreen()).toBe(true);
    r.tick();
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
    expect(r.timers.at(-1)?.ms).toBe(PRE_WORLD_WARM_POLL_MS);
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
