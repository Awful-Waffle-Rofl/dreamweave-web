/**
 * DreamWeave perf (renderer warm-up split, W2, `?preworldwarm=`): warm what every arrival needs before the tunnel
 * opens, while the front door holds the screen (window D), during the release wait after Play (A) and in the
 * connect window (B), instead of inside the covered login warm.
 *
 * Units, at most one per idle slice (a unit is one texture upload, or one compile of one drawable, never batched):
 *  1. Region textures (any window): renderer.initTexture on each texture of TerrainRenderer.regionWarmSet() that
 *     still needs its upload. Skipped once the door says the character Play was pressed on is indoors
 *     (FrontDoorHandoff.chosenIndoors); with no hint they upload anyway.
 *  2. Programs, only once `keysReady()` (main.ts sets its flag right after installEnhancedGraphics; by then the
 *     first frame has pinned DatLightBudget's point-light total, so the keys are the ones every later frame uses):
 *     the sky group's and the quest-marker warm object's drawables again, one per distinct material and object kind
 *     (their precompile ran under the pre-gfx key), then one probe mesh per base terrain material
 *     (TerrainRenderer.warmProbes). Each unit compiles through a RendererWarmup WarmBatchRoot holding just that
 *     drawable, against the scene (its lights, gathered once: the root holds none of its own): compileAsync with
 *     KHR_parallel_shader_compile, otherwise compile plus a link wait on each new program (as RendererWarmup's
 *     sliced job does). Each compile targets the canvas and restores the render target in a `finally`; the
 *     programs are then retained (ProgramRetention.retainNew runs only from render() otherwise).
 *
 * A slice runs its unit only when the unit's kind, at its running cost estimate, fits in the idle deadline and no
 * input is pending (the door's forms are live in window D); a deadline that timed out, or PRE_WORLD_WARM_MAX_DEFERS
 * deferrals in a row, run it anyway, so it cannot starve.
 *
 * Nothing in the scene changes: textures and programs are created as the first draw would create them, the sky
 * and marker drawables are compiled where they hang (never adopted), and the probes are never attached.
 *
 * It runs while the tunnel is off and the game has not started, is skipped on a software GPU, waits while the
 * context is lost or the page is hidden, ends at the tunnel (or `stop()`, the Play path's onEnterWorld) and runs
 * again after each return to the door (FrontDoorHandoff.onPhase). A watcher timer runs only while it has something
 * to notice: keys-ready or a block clearing while waiting, the tunnel after a round ended before the world, and the
 * page becoming pre-world again after a return to the door.
 *
 * OFF BY DEFAULT (PRE_WORLD_WARM_DREAMWEAVE_DEFAULT in perfSwitch.ts): main.ts installs nothing with the switch off.
 */
import type * as THREE from 'three';
import { idleSchedule } from './HudPrewarm.js';
import { PARALLEL_COMPILE_EXT, WarmBatchRoot, uploadKind, type WarmupRenderer, type WarmupProgram } from '../../scene/RendererWarmup.js';
import type { HandoffPhase } from '../frontdoor/handoff.js';

/** Watcher period (keys-ready, a cleared block, the tunnel, a return becoming pre-world). */
export const PRE_WORLD_WARM_POLL_MS = 250;
/** The cost (ms) a unit kind is assumed to have before one has been measured: a slice needs this much idle time. */
export const PRE_WORLD_WARM_SLICE_MS = 8;
/** Consecutive deferrals (short idle deadline, pending input) after which the next unit runs anyway. */
export const PRE_WORLD_WARM_MAX_DEFERS = 8;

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

/** An idle deadline (requestIdleCallback's IdleDeadline; absent on the setTimeout fallback). */
export interface PreWorldDeadline { timeRemaining(): number; didTimeout?: boolean }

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
  /** Called on every hand-off phase change; returns an unsubscribe function. */
  onPhase(fn: (phase: HandoffPhase) => void): () => void;
}

/** The part of TerrainRenderer the job reads. */
export interface PreWorldTerrain {
  regionWarmSet(): THREE.Texture[];
  warmProbes(): THREE.Mesh[];
  warmProbeCount(): number;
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
  /** The browser has input waiting (default: navigator.scheduling.isInputPending). */
  inputPending?: () => boolean;
  now?: () => number;
  schedule?: (run: (deadline?: PreWorldDeadline) => void) => () => void;
  /** One-shot timer for the watcher; returns a cancel function. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

type Unit = { kind: 'texture'; texture: THREE.Texture } | { kind: 'compile'; object: THREE.Object3D; probe: boolean };
type UnitKind = Unit['kind'];

function documentHidden(): boolean {
  const d = (globalThis as { document?: { visibilityState?: string } }).document;
  return d !== undefined && d.visibilityState !== undefined && d.visibilityState !== 'visible';
}

function browserInputPending(): boolean {
  return (globalThis as { navigator?: { scheduling?: { isInputPending?: () => boolean } } })
    .navigator?.scheduling?.isInputPending?.() === true;
}

function isDrawable(o: THREE.Object3D): boolean {
  const d = o as THREE.Object3D & { isMesh?: boolean; isPoints?: boolean; isLine?: boolean; isSprite?: boolean; material?: unknown };
  return !!(d.isMesh || d.isPoints || d.isLine || d.isSprite) && !!d.material;
}

/**
 * The drawables under `root` worth one compile unit each: one per distinct (materials, object kind), so a unit
 * builds at most one new program (a drawable with several materials can still build one per material).
 */
export function compileUnitsOf(root: THREE.Object3D | null): THREE.Object3D[] {
  if (!root || root.parent === null) return [];
  const out: THREE.Object3D[] = [];
  const seen = new Set<string>();
  root.traverse((o) => {
    if (!isDrawable(o)) return;
    const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[];
    // The colour attribute's itemSize keys vertexColors / vertexAlphas (a 4-component colour is its own program).
    const colors = (o as THREE.Mesh).geometry?.attributes.color?.itemSize ?? 0;
    const key = `${(Array.isArray(mat) ? mat : [mat]).map((m) => m.uuid).join(',')}|${uploadKind(o)}|${colors}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(o);
  });
  return out;
}

/** True while `o` still hangs under `root`. */
function attachedTo(o: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p === root) return true;
  return false;
}

export class PreWorldWarm {
  private readonly deps: PreWorldWarmDeps;
  private readonly now: () => number;
  private readonly schedule: (run: (deadline?: PreWorldDeadline) => void) => () => void;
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
  /** Running cost estimate per unit kind, ms (a decaying average, as HudPrewarm keeps per step class). */
  private readonly estimate: Partial<Record<UnitKind, number>> = {};
  /** Slices in a row that deferred their unit (short deadline, pending input). */
  private defers = 0;
  /** A return to the door was seen while the page was not pre-world yet: the watcher starts the round once it is. */
  private rearm = false;
  private stopped = false;
  private readonly root = new WarmBatchRoot();
  private cancelSlice: (() => void) | null = null;
  private cancelWatch: (() => void) | null = null;
  private unsubscribe: (() => void) | null = null;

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

  /** Begin: the first round starts now (when it can); a return to the door starts the next. */
  start(): void {
    if (this.state !== 'idle' || this.stopped) return;
    if (!this.deps.renderer || this.deps.software()) { this.state = 'skipped'; return; }
    this.unsubscribe = this.deps.door.onPhase((phase) => { if (phase === 'door') this.phaseChanged(); });
    if (this.active()) this.startRound();
    else { this.rearm = true; this.watch(); }
  }

  /** End the current round (the Play path's onEnterWorld); a return to the door starts another. */
  stop(): void { this.endRound(); this.watch(); }

  /** Stop for good (page teardown, tests). */
  dispose(): void {
    this.endRound();
    this.stopped = true;
    this.cancelWatch?.();
    this.cancelWatch = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // -- the round -------------------------------------------------------------------------------------------

  /** Pre-world: the tunnel is off and the game has not started. */
  private active(): boolean { return !this.deps.tunnelOpen() && !this.deps.gameStarted(); }

  private ended(): boolean { return this.state === 'idle' || this.state === 'done' || this.state === 'stopped'; }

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

  /** The door came back (phase 'door': a logout, a failed enter): a new round, now or once the page is pre-world again. */
  private phaseChanged(): void {
    if (this.stopped || !this.ended() || !this.deps.door.holdsScreen()) return;
    if (this.active()) this.startRound();
    else { this.rearm = true; this.watch(); }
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
    this.rearm = false;
    this.defers = 0;
    this.state = 'running';
    this.cancelSlice = this.schedule((d) => this.slice(d));
  }

  /** The round ends (tunnel, stop): what was left is counted; nothing runs until a return to the door. */
  private endRound(): void {
    if (this.state !== 'running' && this.state !== 'waiting') return;
    this.cancelSlice?.();
    this.cancelSlice = null;
    this.pendingAtTunnel = this.pendingCount();
    for (const u of this.queue) if (u.kind === 'compile' && u.probe) (u.object as THREE.Mesh).geometry.dispose();
    this.queue = [];
    this.state = 'stopped';
  }

  /** Units left: the queue, plus the phases not queued yet (textures read now, the program units counted). */
  private pendingCount(): number {
    let n = this.queue.length;
    if (!this.texturesQueued && this.deps.door.chosenIndoors() !== true) n += this.texturesToUpload().length;
    if (!this.programsQueued) {
      n += compileUnitsOf(this.deps.sky()).length + compileUnitsOf(this.deps.marker()).length + this.deps.terrain.warmProbeCount();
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
    for (const o of compileUnitsOf(this.deps.sky())) this.queue.push({ kind: 'compile', object: o, probe: false });
    for (const o of compileUnitsOf(this.deps.marker())) this.queue.push({ kind: 'compile', object: o, probe: false });
    // Only the base materials that exist now. A terrain material built later (a streamed region) is not probed here,
    // and one whose Enhanced water patch is applied after this compile gets its patched program at its first draw
    // (W2 deviation F4; M1 counts the terrain programs still created after the warm).
    for (const p of this.deps.terrain.warmProbes()) this.queue.push({ kind: 'compile', object: p, probe: true });
    return this.queue.shift() ?? null;
  }

  /**
   * Run `u` now? Not while input waits or when the idle deadline leaves less than the kind's estimate (a kind never
   * measured needs PRE_WORLD_WARM_SLICE_MS); a timed-out deadline, no deadline (the setTimeout fallback) and
   * PRE_WORLD_WARM_MAX_DEFERS deferrals in a row run it regardless.
   */
  private fits(kind: UnitKind, deadline?: PreWorldDeadline): boolean {
    if (this.defers >= PRE_WORLD_WARM_MAX_DEFERS) return true;
    if ((this.deps.inputPending ?? browserInputPending)()) return false;
    if (!deadline || deadline.didTimeout) return true;
    return deadline.timeRemaining() >= (this.estimate[kind] ?? PRE_WORLD_WARM_SLICE_MS);
  }

  private slice(deadline?: PreWorldDeadline): void {
    this.cancelSlice = null;
    if (this.state !== 'running') return;
    if (!this.active()) { this.noteTunnel(); this.endRound(); this.watch(); return; }
    const why = this.blocked();
    if (why === 'software') { this.endRound(); this.state = 'skipped'; return; }
    if (why !== null) { this.state = 'waiting'; this.watch(); return; } // the watcher resumes it
    this.noteKeys();
    this.win = this.windowNow();
    let unit: Unit | 'wait' | null = null;
    try {
      unit = this.nextUnit();
      if (unit !== null && unit !== 'wait') {
        if (!this.fits(unit.kind, deadline)) {
          this.queue.unshift(unit); // its turn comes back next slice
          this.defers++;
          this.cancelSlice = this.schedule((d) => this.slice(d));
          return;
        }
        this.defers = 0;
        const t0 = this.now();
        this.run(unit);
        const spent = this.now() - t0;
        const prev = this.estimate[unit.kind];
        this.estimate[unit.kind] = prev === undefined ? spent : 0.7 * prev + 0.3 * spent;
        this.workMs += spent;
        this.slices++;
        if (spent > this.maxSliceMs) this.maxSliceMs = spent;
      }
    } catch (e) {
      console.warn('[AC] pre-world warm failed:', e);
      this.state = 'failed';
      this.queue = [];
    }
    if (this.state !== 'running') return;
    if (unit === null) { this.state = 'done'; this.pendingAtTunnel = null; this.watch(); return; }
    if (unit === 'wait') { this.state = 'waiting'; this.watch(); return; }
    this.cancelSlice = this.schedule((d) => this.slice(d));
  }

  private run(u: Unit): void {
    const r = this.deps.renderer!;
    if (u.kind === 'texture') {
      r.initTexture(u.texture);
      this.texturesUploaded++;
      return;
    }
    if (!u.probe && !attachedTo(u.object, this.deps.scene)) return; // replaced since (a day-group rebuild)
    const programs = (): ReadonlyArray<WarmupProgram> => r.info.programs ?? [];
    if (this.programsBefore === null) this.programsBefore = programs().length;
    const known = new Set(programs());
    const prevTarget = r.getRenderTarget();
    // A root holding just this drawable and no lights: compile(root, camera, scene) gathers the scene's lights once.
    this.root.items = [u.object];
    try {
      r.setRenderTarget(null); // the canvas's program variant, as the cover warm compiles it
      if (r.extensions.has(PARALLEL_COMPILE_EXT)) {
        r.compileAsync(this.root, this.deps.camera, this.deps.scene).catch(() => { /* warm is best-effort */ });
      } else {
        r.compile(this.root, this.deps.camera, this.deps.scene);
        for (const p of programs()) if (!known.has(p)) p.getUniforms(); // its link wait lands in this slice
      }
    } finally {
      this.root.items = [];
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

  /**
   * Whether there is anything to poll for: a waiting round (keys, a block clearing, the tunnel), a round that ended
   * before the world whose tunnel has not been seen yet (outside the door: B, after Play), or a return to the door
   * waiting for the page to be pre-world again. Otherwise nothing polls (done on the door, in the world, failed,
   * skipped); a return to the door arrives through onPhase.
   */
  private watchNeeded(): boolean {
    if (this.stopped) return false;
    if (this.state === 'waiting') return true;
    if (!this.ended()) return false;
    if (this.rearm) return true;
    const door = this.deps.door;
    const onDoor = door.inCharge() && door.holdsScreen();
    return this.rounds > 0 && this.tunnelAtMs === null && this.active() && !onDoor;
  }

  private watch(): void {
    if (this.cancelWatch || !this.watchNeeded()) return;
    this.cancelWatch = this.setTimer(() => this.tick(), PRE_WORLD_WARM_POLL_MS);
  }

  private tick(): void {
    this.cancelWatch = null;
    if (this.stopped) return;
    this.noteKeys();
    const active = this.active();
    if (!active) this.noteTunnel();
    if (this.state === 'waiting') {
      if (!active) this.endRound();
      else {
        // Resume when whatever held it has cleared (keys, the region, the context or the page).
        this.state = 'running';
        this.cancelSlice = this.schedule((d) => this.slice(d));
      }
    } else if (this.rearm && this.ended() && active && (!this.deps.door.inCharge() || this.deps.door.holdsScreen())) {
      this.startRound();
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
