/**
 * DreamWeave perf (renderer warm-up split, W2, `?preworldwarm=`): warm what every arrival needs before the tunnel
 * opens, while the front door holds the screen (window D), during the release wait after Play (A) and in the
 * connect window (B), instead of inside the covered login warm.
 *
 * Units, one GPU unit per idle slice (a unit is the slice: one texture upload or one compile, never split or batched):
 *  1. Region textures (any window): renderer.initTexture on each texture of TerrainRenderer.regionWarmSet() that
 *     still needs its upload. Skipped once the door says the character Play was pressed on is indoors
 *     (FrontDoorHandoff.chosenIndoors); with no hint they upload anyway.
 *  2. Programs, only once `keysReady()` (main.ts sets its flag right after installEnhancedGraphics; by then the
 *     first frame has pinned DatLightBudget's point-light total, so the keys are the ones every later frame uses):
 *     the sky group and the quest-marker warm object again (their precompile ran under the pre-gfx key), then one
 *     probe mesh per base terrain material (TerrainRenderer.warmProbes). compileAsync against the scene with
 *     KHR_parallel_shader_compile, otherwise compile plus a link wait on each new program (as RendererWarmup's
 *     sliced job does). Each compile targets the canvas and restores the render target in a `finally`; the
 *     programs are then retained (ProgramRetention.retainNew runs only from render() otherwise).
 *
 * Nothing in the scene changes: textures and programs are created as the first draw would create them, the sky
 * and marker are compiled where they hang, and the probes are never attached.
 *
 * It runs while the tunnel is off and the game has not started, is skipped on a software GPU, waits while the
 * context is lost or the page is hidden, ends at the tunnel (or `stop()`, the Play path's onEnterWorld) and runs
 * again after each return to the door. A slow watcher timer notices keys-ready, the tunnel and a return.
 *
 * OFF BY DEFAULT (PRE_WORLD_WARM_DREAMWEAVE_DEFAULT in perfSwitch.ts): main.ts installs nothing with the switch off.
 */
import type * as THREE from 'three';
import { idleSchedule } from './HudPrewarm.js';
import { PARALLEL_COMPILE_EXT, type WarmupRenderer, type WarmupProgram } from '../../scene/RendererWarmup.js';
import type { HandoffPhase } from '../frontdoor/handoff.js';

/** Watcher period before the tunnel (keys-ready, a pending wait, the tunnel opening). */
export const PRE_WORLD_WARM_POLL_MS = 100;
/** Watcher period once the round has ended in the world (only a return to the door is looked for). */
export const PRE_WORLD_WARM_PARK_MS = 1000;

export type PreWorldWarmState = 'idle' | 'running' | 'waiting' | 'done' | 'stopped' | 'skipped' | 'failed';
/** D: the door is up (no Play yet); A: Play pressed, the release wait; B: the engine is connecting. */
export type PreWorldWindow = 'D' | 'A' | 'B';

/** `window.__ac.preWorldWarm`. Times are the page clock (performance.now) in ms. */
export interface PreWorldWarmReadings {
  state: PreWorldWarmState;
  /** The latest window the current round ran in (null before it first ran). */
  window: PreWorldWindow | null;
  texturesUploaded: number;
  /** renderer.info.programs length before the round's first compile unit, and after its latest one. */
  programsBefore: number | null;
  programsAfter: number | null;
  /** When the job first saw the keys-ready flag (watcher resolution), and the tunnel. */
  keysReadyAtMs: number | null;
  tunnelAtMs: number | null;
  /** Units left when the round ended by the tunnel or stop() (0 when it was done before the tunnel); null otherwise. */
  pendingAtTunnel: number | null;
  /** The work counters run across rounds (state, window, texturesUploaded, programs*, tunnelAtMs and pendingAtTunnel are the current round's). */
  maxSliceMs: number;
  workMs: number;
  slices: number;
  /** Rounds started (one per stay on the door). */
  rounds: number;
}

/** The renderer surface the job uses (a real THREE.WebGLRenderer in main.ts). */
export type PreWorldWarmRenderer = Pick<WarmupRenderer, 'compile' | 'compileAsync' | 'initTexture' | 'getRenderTarget' | 'setRenderTarget' | 'extensions' | 'info' | 'getContext'> & {
  /** three.js's per-object property store: a texture still needs its upload while `__version` lags its version. */
  readonly properties?: { get(o: object): unknown };
};

/** The part of FrontDoorHandoff the job reads. */
export interface PreWorldDoor {
  inCharge(): boolean;
  state(): HandoffPhase;
  holdsScreen(): boolean;
  chosenIndoors(): boolean | null;
}

/** The part of TerrainRenderer the job reads. */
export interface PreWorldTerrain {
  regionWarmSet(): THREE.Texture[];
  warmProbes(): THREE.Mesh[];
}

export interface PreWorldWarmDeps {
  /** Null (no WebGL): skipped. */
  renderer: PreWorldWarmRenderer | null;
  scene: THREE.Scene;
  camera: THREE.Camera;
  terrain: PreWorldTerrain;
  door: PreWorldDoor;
  /** main.ts's `preWorldKeysReady` (set right after installEnhancedGraphics). */
  keysReady: () => boolean;
  /** The sky objects group and the quest-marker warm object, read when the program units are queued. */
  sky: () => THREE.Object3D | null;
  marker: () => THREE.Object3D | null;
  /** sceneManager.programRetention.retainNew. */
  retainPrograms: () => void;
  gameStarted: () => boolean;
  /** The portal-space tunnel is not Off. */
  tunnelOpen: () => boolean;
  /** Software rendering (the capability probe). */
  software: () => boolean;
  /** The page is hidden (default: document.visibilityState). */
  hidden?: () => boolean;
  now?: () => number;
  schedule?: (run: (deadline?: { timeRemaining(): number }) => void) => () => void;
  /** One-shot timer for the watcher; returns a cancel function. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

type Unit = { kind: 'texture'; texture: THREE.Texture } | { kind: 'compile'; object: THREE.Object3D; probe: boolean };

function documentHidden(): boolean {
  const d = (globalThis as { document?: { visibilityState?: string } }).document;
  return d !== undefined && d.visibilityState !== undefined && d.visibilityState !== 'visible';
}

export class PreWorldWarm {
  private readonly deps: PreWorldWarmDeps;
  private readonly now: () => number;
  private readonly schedule: (run: (deadline?: { timeRemaining(): number }) => void) => () => void;
  private readonly setTimer: (fn: () => void, ms: number) => () => void;
  private state: PreWorldWarmState = 'idle';
  private win: PreWorldWindow | null = null;
  private texturesUploaded = 0;
  private programsBefore: number | null = null;
  private programsAfter: number | null = null;
  private keysReadyAtMs: number | null = null;
  private tunnelAtMs: number | null = null;
  private pendingAtTunnel: number | null = null;
  private maxSliceMs = 0;
  private workMs = 0;
  private slices = 0;
  private rounds = 0;
  /** This round's queue; the texture and program phases are queued once each. */
  private queue: Unit[] = [];
  private texturesQueued = false;
  private programsQueued = false;
  /** Since the round ended, the pre-world episode ended (tunnel, world, or the door handed over): a return re-runs. */
  private left = false;
  private stopped = false;
  private cancelSlice: (() => void) | null = null;
  private cancelWatch: (() => void) | null = null;

  constructor(deps: PreWorldWarmDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => performance.now());
    this.schedule = deps.schedule ?? idleSchedule;
    this.setTimer = deps.setTimer ?? ((fn, ms) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); });
  }

  get readings(): PreWorldWarmReadings {
    return {
      state: this.state, window: this.win, texturesUploaded: this.texturesUploaded,
      programsBefore: this.programsBefore, programsAfter: this.programsAfter,
      keysReadyAtMs: this.keysReadyAtMs, tunnelAtMs: this.tunnelAtMs, pendingAtTunnel: this.pendingAtTunnel,
      maxSliceMs: this.maxSliceMs, workMs: this.workMs, slices: this.slices, rounds: this.rounds,
    };
  }

  /** Begin: the first round starts now (when it can), and the watcher runs from here on. */
  start(): void {
    if (this.state !== 'idle' || this.stopped) return;
    if (!this.deps.renderer || this.deps.software()) { this.state = 'skipped'; return; }
    if (this.active()) this.startRound();
    else this.left = true;
    this.watch();
  }

  /** End the current round (the Play path's onEnterWorld); a return to the door starts another. */
  stop(): void { this.endRound(); }

  /** Stop for good (page teardown, tests). */
  dispose(): void {
    this.endRound();
    this.stopped = true;
    this.cancelWatch?.();
    this.cancelWatch = null;
  }

  // -- the round -------------------------------------------------------------------------------------------

  /** Pre-world: the tunnel is off and the game has not started. */
  private active(): boolean { return !this.deps.tunnelOpen() && !this.deps.gameStarted(); }

  /** Why a slice cannot do GPU work now: a software GPU (for good), a lost context or a hidden page (for now). */
  private blocked(): 'software' | 'lost' | 'hidden' | null {
    if (this.deps.software()) return 'software';
    if (this.deps.renderer?.getContext?.()?.isContextLost?.() === true) return 'lost';
    if ((this.deps.hidden ?? documentHidden)()) return 'hidden';
    return null;
  }

  private windowNow(): PreWorldWindow {
    const d = this.deps.door;
    if (!d.inCharge()) return this.deps.keysReady() ? 'B' : 'D';
    const phase = d.state();
    return phase === 'door' ? 'D' : phase === 'pending' ? 'A' : 'B';
  }

  private startRound(): void {
    this.rounds++;
    this.queue = [];
    this.texturesQueued = false;
    this.programsQueued = false;
    this.texturesUploaded = 0;
    this.programsBefore = null;
    this.programsAfter = null;
    this.tunnelAtMs = null;
    this.pendingAtTunnel = null;
    this.win = null;
    this.left = false;
    this.state = 'running';
    this.cancelSlice = this.schedule((d) => this.slice(d));
  }

  /** The round ends (tunnel, stop): what was left is counted; nothing runs until a return to the door. */
  private endRound(): void {
    if (this.state !== 'running' && this.state !== 'waiting') return;
    this.cancelSlice?.();
    this.cancelSlice = null;
    this.pendingAtTunnel = this.pendingCount();
    for (const u of this.queue) if (u.kind === 'compile' && u.probe) u.object.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
    this.queue = [];
    this.state = 'stopped';
  }

  /** Units left: the queue, plus the phases not queued yet (textures read now, the program units counted). */
  private pendingCount(): number {
    let n = this.queue.length;
    if (!this.texturesQueued && this.deps.door.chosenIndoors() !== true) n += this.texturesToUpload().length;
    if (!this.programsQueued) {
      const probes = this.deps.terrain.warmProbes();
      for (const p of probes) p.geometry.dispose();
      n += probes.length + (this.deps.sky()?.parent ? 1 : 0) + (this.deps.marker()?.parent ? 1 : 0);
    }
    return n;
  }

  private texturesToUpload(): THREE.Texture[] {
    const props = this.deps.renderer?.properties;
    return this.deps.terrain.regionWarmSet().filter((t) => {
      if (t.image == null || t.version <= 0) return false; // no pixels yet, or nothing to upload
      return !props || (props.get(t) as { __version?: number }).__version !== t.version;
    });
  }

  /** The next unit, 'wait' when the next phase cannot start yet, null when the round is done. */
  private nextUnit(): Unit | 'wait' | null {
    if (!this.texturesQueued) {
      const set = this.texturesToUpload();
      // Streamed DATs build the region late: wait for it, but not past keys-ready (no terrain then means none).
      if (set.length === 0 && this.deps.terrain.regionWarmSet().length === 0 && !this.deps.keysReady()) return 'wait';
      this.texturesQueued = true;
      for (const texture of set) this.queue.push({ kind: 'texture', texture });
    }
    // The indoors hint arrives at Play: the textures not uploaded by then are dropped.
    if (this.deps.door.chosenIndoors() === true) this.queue = this.queue.filter((u) => u.kind !== 'texture');
    if (this.queue.length > 0) return this.queue.shift()!;
    if (this.programsQueued) return null;
    if (!this.deps.keysReady()) return 'wait';
    this.programsQueued = true;
    const sky = this.deps.sky();
    const marker = this.deps.marker();
    if (sky) this.queue.push({ kind: 'compile', object: sky, probe: false });
    if (marker) this.queue.push({ kind: 'compile', object: marker, probe: false });
    for (const p of this.deps.terrain.warmProbes()) this.queue.push({ kind: 'compile', object: p, probe: true });
    return this.queue.shift() ?? null;
  }

  private slice(_deadline?: { timeRemaining(): number }): void {
    this.cancelSlice = null;
    if (this.state !== 'running') return;
    if (!this.active()) { this.noteTunnel(); this.endRound(); return; }
    const why = this.blocked();
    if (why === 'software') { this.endRound(); this.state = 'skipped'; return; }
    if (why !== null) { this.state = 'waiting'; return; } // the watcher resumes it
    this.noteKeys();
    this.win = this.windowNow();
    const t0 = this.now();
    let unit: Unit | 'wait' | null = null;
    try {
      unit = this.nextUnit();
      if (unit !== null && unit !== 'wait') this.run(unit);
    } catch (e) {
      console.warn('[AC] pre-world warm failed:', e);
      this.state = 'failed';
      this.queue = [];
    }
    const spent = this.now() - t0;
    if (unit !== 'wait') {
      this.workMs += spent;
      this.slices++;
      if (spent > this.maxSliceMs) this.maxSliceMs = spent;
    }
    if (this.state !== 'running') return;
    if (unit === null) { this.state = 'done'; this.pendingAtTunnel = null; return; }
    if (unit === 'wait') { this.state = 'waiting'; return; }
    this.cancelSlice = this.schedule((d) => this.slice(d));
  }

  private run(u: Unit): void {
    const r = this.deps.renderer!;
    if (u.kind === 'texture') {
      r.initTexture(u.texture);
      this.texturesUploaded++;
      return;
    }
    if (!u.probe && u.object.parent === null) return; // replaced since (a day-group rebuild)
    const programs = (): ReadonlyArray<WarmupProgram> => r.info.programs ?? [];
    if (this.programsBefore === null) this.programsBefore = programs().length;
    const known = new Set(programs());
    const prevTarget = r.getRenderTarget();
    try {
      r.setRenderTarget(null); // the canvas's program variant, as the cover warm compiles it
      if (r.extensions.has(PARALLEL_COMPILE_EXT)) {
        r.compileAsync(u.object, this.deps.camera, this.deps.scene).catch(() => { /* warm is best-effort */ });
      } else {
        r.compile(u.object, this.deps.camera, this.deps.scene);
        for (const p of programs()) if (!known.has(p)) p.getUniforms(); // its link wait lands in this slice
      }
    } finally {
      r.setRenderTarget(prevTarget);
      if (u.probe) (u.object as THREE.Mesh).geometry.dispose(); // never uploaded: compile builds programs only
    }
    this.deps.retainPrograms();
    this.programsAfter = programs().length;
  }

  private noteKeys(): void {
    if (this.keysReadyAtMs === null && this.deps.keysReady()) this.keysReadyAtMs = this.now();
  }

  private noteTunnel(): void {
    if (this.tunnelAtMs !== null || !this.deps.tunnelOpen()) return;
    this.tunnelAtMs = this.now();
    if (this.state === 'done') this.pendingAtTunnel = 0;
  }

  // -- the watcher -----------------------------------------------------------------------------------------

  private watch(): void {
    if (this.stopped) return;
    // In the world (or the tunnel) only a return to the door is looked for: a slower period.
    const parked = this.state !== 'running' && this.state !== 'waiting' && !this.active();
    this.cancelWatch = this.setTimer(() => this.tick(), parked ? PRE_WORLD_WARM_PARK_MS : PRE_WORLD_WARM_POLL_MS);
  }

  private tick(): void {
    this.cancelWatch = null;
    if (this.stopped || this.state === 'skipped') return;
    this.noteKeys();
    const active = this.active();
    if (!active) this.noteTunnel();
    if (this.state === 'running' || this.state === 'waiting') {
      if (!active) this.endRound();
      else if (this.state === 'waiting') {
        // Resume when whatever held it has cleared (keys, the region, the context or the page).
        this.state = 'running';
        this.cancelSlice = this.schedule((d) => this.slice(d));
      }
    } else {
      const door = this.deps.door;
      const onDoor = door.inCharge() ? door.holdsScreen() : true;
      if (!active || !onDoor) this.left = true;
      else if (this.left && this.state !== 'failed') this.startRound();
    }
    this.watch();
  }
}

/** main.ts's one call (guarded by isDreamWeave() && preWorldWarmOn()): the real clock, idle scheduler and timer. */
export function installPreWorldWarm(deps: PreWorldWarmDeps): PreWorldWarm {
  const job = new PreWorldWarm(deps);
  job.start();
  return job;
}
