/**
 * DreamWeave perf (perf-lab lead 2, `?offscreenobjects=`, default on in DreamWeave): a server object that cannot add a
 * pixel to this frame skips the per-frame work that only drawing needs.
 *
 * Once per frame, after the camera is final and before DegradeLod.updateParts, `decide` tests every server object's
 * root ONCE: a sphere about the root's origin (the largest distance from the origin to any part's bounding sphere,
 * measured while the object was drawn, kept as a running maximum, scaled by the root's scale, then grown by
 * MARGIN_FRACTION and MARGIN_M for animation reach) against the world camera's frustum. An object whose sphere is
 * outside it, and that no exemption keeps, is SUPPRESSED for the frame:
 *   - the world draw does not see it: `beforeDraw` hides the root with a quiet write (no accessor side effect, see
 *     scene/HiddenSubtreeMatrixSkip.ts setVisibleQuiet) just before SceneManager.render, and `afterDraw` shows it again
 *     right after, so no code outside the draw ever reads `visible === false` for it. Inside the draw that hide is what
 *     saves the work: the hidden-subtree skip updates the root's own matrices and leaves its descendants (no matrix
 *     walk), three's projectObject stops at the root (no descent, no per-mesh frustum test), and the object batch's
 *     pre-draw walk meets none of its parts (its instances are hidden, never drawn at a stale pose);
 *   - DegradeLod.updateParts leaves its parts at their last level (it reads isOffscreenSuppressed like its draw gate);
 *   - picking skips it (a ray through the screen cannot meet geometry outside the frustum; its part matrices are stale).
 * The animation is NOT skipped here (offscreenAnim.ts, `?offscreenanimhz=`, caps its step rate on top of this verdict, with the skipped
 * time carried): hooks, sounds, emitter spawns and root motion need the sequence, and every local
 * transform staying current keeps getWorldPosition / updateWorldMatrix(true, ...) exact for the readers that compose
 * from locals (held-item range checks, emitter anchors, beam and missile ends, nametags, combat text).
 *
 * Catch-up: the frame an object stops being suppressed (`wake`), `onWake` runs first (offscreenAnim.ts: an off-screen creature steps at
 * a capped rate and takes the step it owes there), then its subtree is brought up to date at once (a forced update, which also clears
 * the hidden-subtree skip's stale mark) before DegradeLod or anything else reads it.
 *
 * Reach while suppressed: a suppressed root is measured again too (its turn every REMEASURE_FRAMES, at most
 * SUPPRESSED_MEASURE_BUDGET such roots per decide, out of the same MEASURE_BUDGET), without waking it. A pose or held item
 * that reaches further while the object is off screen (a lunge, a death pose, a longer weapon of the same shape) grows its
 * sphere within REMEASURE_FRAMES, and the object is drawn again once that sphere meets the view.
 *
 * Exemptions (the object is drawn as before): anything holding a light (three gathers lights in projectObject, so a
 * hidden carrier would put its light out), and any root whose light lives OUTSIDE its subtree (`holdsLight`: the
 * scene-level ObjectLightCarrier of a LightingOn object, a glowing wielded weapon; offscreenLightKeep.ts); any node below
 * the root with its own updateMatrixWorld (a guard only: no such node sits under a server root today, since the
 * ObjectLightCarrier is a scene child and server-object emitters are world-space scene children, SpellEffects.ts); a root
 * whose subtree changed size since it was measured (a wielded item: it is measured again); every non-creature while the sun
 * shadow pass is expected to draw (they may cast in the far cascade); and a creature inside a conservative copy of the
 * near shadow cascade's caster volume (creature parts cast only there, shadows/casters.ts). The shadow pass calls
 * `shadowPass` with the volume it actually fitted, before any caster draws: it wakes any creature the conservative copy
 * missed and, when decide expected no pass (the gate turned on this frame), every non-creature, so no cascade is ever
 * drawn with a caster missing. Nothing is hidden at all while the indoor view is up (it draws the scene several times
 * with top-level children toggled; decide then does no suppression work at all) or when the camera moved between
 * `decide` and the draw.
 *
 * Per-frame cost: no allocation (the object source is walked with forEach and a callback made once); measuring is
 * capped at MEASURE_BUDGET roots per frame (a spawn burst or a camera turn spreads over frames, the unmeasured roots are
 * simply drawn), and the light / self-updating-node scan of an off-screen root is cached and redone only when the
 * root's two top levels change shape (parts, held items, emitters and root-held lights attach there) or on its
 * staggered RESCAN_FRAMES turn.
 */
import * as THREE from 'three';
import { pagePerfSwitch } from './perfSwitch.js';

/** DreamWeave default (perf-lab lead 2). `?offscreenobjects=0` turns it off on every build. */
export const OFFSCREEN_OBJECTS_DREAMWEAVE_DEFAULT = true;
const offscreenPage: () => boolean = pagePerfSwitch('offscreenobjects', OFFSCREEN_OBJECTS_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setOffscreenObjectsOverride(on: boolean | null): void { override = on; }
export function offscreenObjectsOverride(): boolean | null { return override; }
export function offscreenObjectsOn(): boolean { return override ?? offscreenPage(); }

/** Grow the measured radius by this fraction, then by MARGIN_M, for animation reach between measurements. */
export const MARGIN_FRACTION = 0.25;
export const MARGIN_M = 1.0;
/** A drawn object's reach is measured again every this many frames (the radius only grows). */
export const REMEASURE_FRAMES = 30;
/** At most this many roots are measured per decide (each is a forced subtree walk). */
export const MEASURE_BUDGET = 12;
/** Of MEASURE_BUDGET, at most this many may be suppressed roots (measured without waking them). */
export const SUPPRESSED_MEASURE_BUDGET = 2;
/** An off-screen root's cached light / self-updating-node scan is redone at least this often (staggered per root). */
export const RESCAN_FRAMES = 30;
/** Extra room (m) around the conservative near-caster volume: snapping, plus the basis turning between frames. */
export const CASTER_SLACK_M = 1.0;
/** Per metre of the volume's length: the sun basis may turn this much (rad, about 2 deg) between the record and the draw. */
export const CASTER_ANGLE_SLACK = 0.035;

const SUPPRESSED: unique symbol = Symbol('dwOffscreenSuppressed');
const HIDDEN: unique symbol = Symbol('dwOffscreenHidden');
type Root = THREE.Object3D & { [SUPPRESSED]?: boolean; [HIDDEN]?: boolean };

/** True while `o` is a server-object root this frame's decide suppressed. */
export function isOffscreenSuppressed(o: THREE.Object3D): boolean { return (o as Root)[SUPPRESSED] === true; }

/**
 * True while `o` is hidden by `beforeDraw` (for this draw only, because it is off screen): readers of `visible` that must treat
 * the object as still in the world (its lights: effects/ObjectLights.ts, dreamweave/gfx/lights/weaponLights.ts) test this. A
 * hide by anything else reads false here.
 */
export function isOffscreenHidden(o: THREE.Object3D): boolean { return (o as Root)[HIDDEN] === true; }

/** ItemType Creature (shadows/casters.ts uses the same constant). */
const TYPE_CREATURE = 0x10;

export interface OffscreenCandidate { readonly mesh: THREE.Object3D | null; readonly itemType: number }
/** The server objects: walked once per decide with forEach (a Map or an array; no iterator is made). */
export interface OffscreenObjectSource { forEach(visit: (c: OffscreenCandidate) => void): void }

/** Why an object that was tested was kept (drawn as before). */
export type KeepReason = 'inView' | 'light' | 'override' | 'grew' | 'unmeasured' | 'shadow' | 'indoor' | 'camera';
const KEEP_REASONS: readonly KeepReason[] = ['inView', 'light', 'override', 'grew', 'unmeasured', 'shadow', 'indoor', 'camera'];

/**
 * The near cascade's caster volume: the slice sphere's centre (world), the unit direction toward the sun, the sphere
 * radius and how far the shadow camera reaches toward the sun past it. `centerDepth` is the slice centre's view depth
 * (decide re-derives the centre from this frame's camera).
 */
export interface NearCasterVolume {
  center: THREE.Vector3;
  sun: THREE.Vector3;
  radius: number;
  pullback: number;
  centerDepth: number;
}

/** The quiet visibility write and the subtree refresh (scene/HiddenSubtreeMatrixSkip.ts); plain writes when absent. */
export interface OffscreenHooks {
  setVisibleQuiet(o: THREE.Object3D, v: boolean): void;
  refreshSubtree(o: THREE.Object3D): void;
}
const plainHooks: OffscreenHooks = {
  setVisibleQuiet: (o, v) => { o.visible = v; },
  refreshSubtree: (o) => { o.updateMatrixWorld(true); },
};

export interface OffscreenOptions {
  scene: THREE.Scene;
  objects: () => OffscreenObjectSource | null | undefined;
  /** Roots never suppressed (the local player's model). */
  excluded?: (root: THREE.Object3D) => boolean;
  hooks?: OffscreenHooks;
  /**
   * Whether the sun shadow pass is expected to draw this frame (main.ts: the effect is on and last frame's gate was open). A
   * wrong "no" is corrected by `shadowPass` before any caster draws; a wrong "yes" only keeps objects drawn.
   */
  sunShadows?: () => boolean;
  /** The near cascade's volume as the shadow pass last fitted it (null: never fitted). */
  casterVolume?: () => NearCasterVolume | null;
  /** A root whose light lives outside its subtree (offscreenLightKeep.ts): never suppressed. */
  holdsLight?: (root: THREE.Object3D) => boolean;
  /** Whether the shadow pass's safety net (`shadowPass`, through live.ts nearCasterHook) is still installed; false turns the feature off (`fail`). */
  shadowNetLive?: () => boolean;
  /**
   * A suppressed root is being woken (it is about to be drawn): called after it is shown and before its subtree is refreshed, so the owner
   * can bring the root's animation up to date first (offscreenAnim.ts: an off-screen creature steps at a lower rate and owes the time it skipped).
   * A throw is logged and ignored: the wake itself must finish.
   */
  onWake?: (root: THREE.Object3D) => void;
  /**
   * Dungeon viewers (dreamweave/perf/unreachedCells.ts): the env cells (low 16 bits) the portal flood from the CAMERA's cell reaches this frame, called once per
   * decide; null when there is no answer (outdoors, a cell's data not loaded, the camera outside every cell, the switch off). With an answer, a root standing in an
   * env cell OUTSIDE the set is suppressed even when it is inside the frustum: retail draws a cell's contents only when the cell is reached (the PVS alone, which
   * is all the dungeon draw applies, keeps the rooms behind a wall). The same exemptions as the frustum rule apply (light, shadow, grown, unmeasured).
   */
  floodCells?: (camera: THREE.Camera) => ReadonlySet<number> | null;
  /** The env cell (low 16 bits) a candidate root stands in; 0 when none (outdoors, unknown): such a root is never judged by `floodCells`. */
  cellOf?: (root: THREE.Object3D) => number;
}

interface RootState {
  /** Reach from the root's origin, in the root's own units (world / root scale), -1 until measured. */
  radius: number;
  measuredAt: number;
  /** Node count below the root (itself included) when measured. */
  nodes: number;
  /** The decide frame that last met this root. */
  met: number;
  /** ItemType Creature, as last met. */
  creature: boolean;
  /** The cached scan (node count, or SCAN_LIGHT / SCAN_OVERRIDE), the shape signature it was taken at, and its stagger. */
  scan: number;
  scanSig: number;
  phase: number;
}

/** Counters since the last read (acDebug.setOffscreenObjects). */
export interface OffscreenStats {
  frames: number;
  tested: number;
  skipped: number;
  woken: number;
  shadowWakes: number;
  /** Roots measured (forced subtree walks) and full subtree scans run. */
  measured: number;
  scans: number;
  /** Of `skipped`, the roots suppressed because their env cell is not reached by the flood (they were inside the frustum). */
  unreached: number;
  kept: Record<KeepReason, number>;
}

function newStats(): OffscreenStats {
  const kept = {} as Record<KeepReason, number>;
  for (const r of KEEP_REASONS) kept[r] = 0;
  return { frames: 0, tested: 0, skipped: 0, woken: 0, shadowWakes: 0, measured: 0, scans: 0, unreached: 0, kept };
}

const _sphere = new THREE.Sphere();
const _proj = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _rootT = new THREE.Vector3();

export class OffscreenObjects {
  private readonly hooks: OffscreenHooks;
  private readonly state = new WeakMap<THREE.Object3D, RootState>();
  /** Roots suppressed by the last decide (and the previous decide's list, reused). */
  private suppressed: Root[] = [];
  private previous: Root[] = [];
  /** Roots beforeDraw hid (shown again by afterDraw). */
  private readonly hidden: Root[] = [];
  private readonly frustum = new THREE.Frustum();
  /** The camera decide tested against (projection x view), compared again at the draw. */
  private readonly decidedWith = new Float64Array(16);
  private decidedValid = false;
  private frame = 0;
  private stats = newStats();
  /** The indoor view was up at the last draw: decide suppresses nothing until a draw without it. */
  private indoor = false;
  /** decide's shadow expectation this frame (shadowPass wakes the non-creatures when it was wrong). */
  private decidedShadows = false;
  private nextPhase = 0;
  private budget = 0;
  private suppressedBudget = 0;
  /** Set by `fail`: the feature is off for the page's life (its shadow safety net is gone). */
  private failed = false;
  /** decide's per-frame inputs, read by the visit callback. */
  private visitShadows = false;
  private visitVolume: NearCasterVolume | null = null;
  /** decide's flood answer for this frame (null: judge by the frustum alone). */
  private visitFlood: ReadonlySet<number> | null = null;
  /** This frame's counts (tests, diagnostics). */
  lastTested = 0;
  lastSkipped = 0;
  lastMeasured = 0;
  lastScans = 0;

  constructor(private readonly opts: OffscreenOptions) {
    this.hooks = opts.hooks ?? plainHooks;
  }

  /** How many roots the last decide suppressed. */
  get suppressedCount(): number { return this.suppressed.length; }

  /** Read and reset the counters. */
  readStats(): OffscreenStats {
    const s = this.stats;
    this.stats = newStats();
    return s;
  }

  /** Test every server object against `camera` (the world camera, final for this frame). */
  decide(camera: THREE.Camera): void {
    this.frame++;
    this.lastTested = 0;
    this.lastSkipped = 0;
    this.lastMeasured = 0;
    this.lastScans = 0;
    this.decidedValid = false;
    this.decidedShadows = false;
    if (this.hidden.length > 0) this.afterDraw(); // a draw that never reached afterDraw (it threw)
    if (!this.failed && this.opts.shadowNetLive && !this.opts.shadowNetLive()) this.fail(new Error('the near-caster hook is gone'));
    if (this.failed || !offscreenObjectsOn()) { this.wakeAll(); this.clearPrevious(); return; }
    // The indoor view draws the scene several times with top-level children toggled: no suppression work at all.
    if (this.indoor) { this.wakeAll('indoor'); this.clearPrevious(); return; }
    const scene = this.opts.scene;
    // Root positions are read as world positions: only valid under an identity scene.
    if (!isIdentity(scene.matrixWorld) || scene.matrixAutoUpdate && !isIdentityTRS(scene)) { this.wakeAll(); this.clearPrevious(); return; }
    this.stats.frames++;
    camera.updateMatrixWorld();
    _proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(_proj, camera.coordinateSystem, (camera as { reversedDepth?: boolean }).reversedDepth === true);
    for (let i = 0; i < 16; i++) this.decidedWith[i] = _proj.elements[i];
    this.decidedValid = true;
    const shadows = this.opts.sunShadows?.() === true;
    const volume = shadows ? this.opts.casterVolume?.() ?? null : null;
    if (shadows && volume) {
      // This frame's slice centre: the camera moved since the pass recorded it.
      const e = camera.matrixWorld.elements;
      _fwd.set(-e[8], -e[9], -e[10]).normalize();
      _w.set(e[12], e[13], e[14]).addScaledVector(_fwd, volume.centerDepth);
    }
    this.decidedShadows = shadows;
    this.visitShadows = shadows;
    this.visitVolume = volume;
    this.visitFlood = this.opts.floodCells && this.opts.cellOf ? this.opts.floodCells(camera) : null;
    this.budget = MEASURE_BUDGET;
    this.suppressedBudget = SUPPRESSED_MEASURE_BUDGET;

    const prev = this.suppressed;
    this.suppressed = this.previous;
    this.suppressed.length = 0;
    this.previous = prev;
    this.opts.objects()?.forEach(this.visit);
    this.visitVolume = null;
    this.visitFlood = null;
    this.clearPrevious();
  }

  /** Suppressed by the previous decide and not met by this one (removed from the object list): clear the mark. */
  private clearPrevious(): void {
    const prev = this.previous;
    for (let i = 0; i < prev.length; i++) {
      const r = prev[i];
      if (r[SUPPRESSED] && this.state.get(r)?.met !== this.frame) r[SUPPRESSED] = false;
    }
    prev.length = 0;
  }

  /** decide's per-object test (made once: forEach takes it without a closure per frame). */
  private readonly visit = (c: OffscreenCandidate): void => {
    const root = c.mesh as Root | null;
    if (!root) return;
    const scene = this.opts.scene;
    if (root.parent !== scene || !root.visible || this.opts.excluded?.(root)) {
      // Not a candidate: never left suppressed (a hidden root is refreshed by the hidden-subtree skip when shown).
      if (root[SUPPRESSED]) root[SUPPRESSED] = false;
      return;
    }
    this.lastTested++;
    const st = this.stats;
    st.tested++;
    let rs = this.state.get(root);
    if (!rs) {
      rs = { radius: -1, measuredAt: -1, nodes: 0, met: 0, creature: false, scan: 0, scanSig: -1, phase: this.nextPhase++ % RESCAN_FRAMES };
      this.state.set(root, rs);
    }
    rs.met = this.frame;
    rs.creature = (c.itemType & TYPE_CREATURE) !== 0;
    if ((rs.measuredAt < 0 || this.frame - rs.measuredAt >= REMEASURE_FRAMES) && this.budget > 0) {
      // A suppressed root is measured too (its reach may have grown off screen), from a smaller share, and stays suppressed;
      // one whose shape changed is left to the 'grew' keep below (drawn, then measured).
      if (!root[SUPPRESSED]) this.measure(root, rs);
      else if (this.suppressedBudget > 0 && shapeSignature(root) === rs.scanSig) { this.suppressedBudget--; this.measure(root, rs); }
    }
    if (rs.measuredAt < 0) { this.keep(root, 'unmeasured'); return; }
    const scale = maxScale(root);
    _sphere.center.copy(root.position);
    _sphere.radius = rs.radius * scale * (1 + MARGIN_FRACTION) + MARGIN_M;
    // A root in an env cell the flood does not reach is suppressed whether or not it is inside the frustum (the PVS-only dungeon draw keeps it).
    const flood = this.visitFlood;
    let cell = 0;
    const unreached = flood !== null && (cell = this.opts.cellOf!(root) & 0xffff) >= 0x100 && !flood.has(cell);
    if (!unreached && this.frustum.intersectsSphere(_sphere)) { this.keep(root, 'inView'); return; }
    if (this.opts.holdsLight?.(root) === true) { this.keep(root, 'light'); return; }
    const sig = shapeSignature(root);
    if (sig !== rs.scanSig || (this.frame + rs.phase) % RESCAN_FRAMES === 0) {
      rs.scan = scanSubtree(root);
      rs.scanSig = sig;
      this.lastScans++;
      st.scans++;
    }
    const scan = rs.scan;
    if (scan === SCAN_LIGHT) { this.keep(root, 'light'); return; }
    if (scan === SCAN_OVERRIDE) { this.keep(root, 'override'); return; }
    if (scan !== rs.nodes) {
      // The subtree changed (a wielded item, a rebuilt part): drawn, and measured again as soon as the budget allows.
      this.keep(root, 'grew');
      if (this.budget > 0) this.measure(root, rs);
      return;
    }
    if (this.visitShadows) {
      if (!rs.creature) { this.keep(root, 'shadow'); return; }
      const volume = this.visitVolume;
      if (!volume || inCasterVolume(_sphere, _w, volume, CASTER_SLACK_M + (volume.radius + volume.pullback) * CASTER_ANGLE_SLACK)) {
        this.keep(root, 'shadow');
        return;
      }
    }
    root[SUPPRESSED] = true;
    this.suppressed.push(root);
    this.lastSkipped++;
    st.skipped++;
    if (unreached && this.frustum.intersectsSphere(_sphere)) st.unreached++;
  };

  /**
   * Just before the world draw: hide the suppressed roots for the draw only. Nothing is hidden (every suppressed root
   * is woken instead) while the indoor view is up or when the camera is not the one decide tested.
   */
  beforeDraw(camera: THREE.Camera, indoorView: boolean): void {
    this.indoor = indoorView;
    if (this.suppressed.length === 0) return;
    if (indoorView) { this.wakeAll('indoor'); return; }
    if (!this.decidedValid || !sameCamera(camera, this.decidedWith)) { this.wakeAll('camera'); return; }
    for (let i = 0; i < this.suppressed.length; i++) {
      const r = this.suppressed[i];
      if (!r.visible) continue;
      this.hooks.setVisibleQuiet(r, false);
      r[HIDDEN] = true;
      this.hidden.push(r);
    }
  }

  /** Right after the world draw (also when it threw): show what beforeDraw hid. */
  afterDraw(): void {
    for (let i = 0; i < this.hidden.length; i++) { const r = this.hidden[i]; r[HIDDEN] = false; this.hooks.setVisibleQuiet(r, true); }
    this.hidden.length = 0;
  }

  /** The world draw with the suppressed roots hidden for it only (main.ts): `afterDraw` runs whatever `render` throws. */
  draw(camera: THREE.Camera, indoorView: boolean, render: () => void): void {
    this.beforeDraw(camera, indoorView);
    try { render(); } finally { this.afterDraw(); }
  }

  /**
   * The shadow pass, right after it fitted the near cascade and before any caster draws (shadows/pass.ts recordNear, through
   * live.ts nearCasterHook). Wakes every suppressed creature inside the volume it fitted, and, when decide did not expect the
   * pass this frame (the gate opened since), every suppressed non-creature too (they may cast in either cascade). Returns
   * how many woke.
   */
  shadowPass(volume: NearCasterVolume, slack: number): number {
    let n = 0;
    if (!this.decidedShadows) {
      for (let i = this.suppressed.length - 1; i >= 0; i--) {
        const r = this.suppressed[i];
        if (this.state.get(r)?.creature === true) continue;
        this.suppressed.splice(i, 1);
        this.wake(r, false);
        this.stats.shadowWakes++;
        n++;
      }
      this.decidedShadows = true;
    }
    return n + this.wakeInCasterVolume(volume, slack);
  }

  /**
   * The shadow pass, with the near volume it fitted this frame: wake every suppressed creature inside it (the
   * conservative copy decide used missed it, e.g. the sun basis jumped). Returns how many woke.
   */
  wakeInCasterVolume(volume: NearCasterVolume, slack: number): number {
    let n = 0;
    for (let i = this.suppressed.length - 1; i >= 0; i--) {
      const r = this.suppressed[i];
      const rs = this.state.get(r);
      _sphere.center.copy(r.position);
      _sphere.radius = (rs ? rs.radius : 0) * maxScale(r) * (1 + MARGIN_FRACTION) + MARGIN_M;
      if (!inCasterVolume(_sphere, volume.center, volume, slack)) continue;
      this.suppressed.splice(i, 1);
      this.wake(r, false);
      this.stats.shadowWakes++;
      n++;
    }
    return n;
  }

  /**
   * Turn the feature off for the page's life: its shadow safety net failed (main.ts wiring, offscreenWiring.ts), so nothing a
   * shadow pass could need may stay suppressed. Wakes everything now; logs once.
   */
  fail(err: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.wakeAll();
    console.error('[dw] offscreen objects: shadow safety net failed; off for this page', err);
  }

  /** True once `fail` ran. */
  get hasFailed(): boolean { return this.failed; }

  /** Wake every suppressed root (switch off, indoor view, camera changed). */
  wakeAll(reason?: KeepReason): void {
    for (let i = 0; i < this.suppressed.length; i++) {
      this.wake(this.suppressed[i]);
      if (reason) this.stats.kept[reason]++;
    }
    this.suppressed.length = 0;
  }

  private keep(root: Root, reason: KeepReason): void {
    this.stats.kept[reason]++;
    if (root[SUPPRESSED]) this.wake(root);
  }

  /**
   * Stop suppressing `root`: show it if the draw hid it, then bring its subtree up to date now. `onWake` runs first, except for a wake the shadow
   * pass makes (`flush` false): that runs inside the shadow render, where the owed animation step would fire hooks (sounds, particle spawns, scene
   * edits) mid-render. The creature is no longer suppressed, so the next frame's ordinary step takes its owed time with that frame's, before
   * anything but its shadow has drawn it; the shadow shows a pose up to one interval stale.
   */
  private wake(root: Root, flush = true): void {
    root[SUPPRESSED] = false;
    const h = this.hidden.indexOf(root);
    if (h >= 0) { this.hidden.splice(h, 1); root[HIDDEN] = false; this.hooks.setVisibleQuiet(root, true); }
    if (flush && this.opts.onWake) {
      try { this.opts.onWake(root); } catch (err) { console.error('[dw] offscreen objects: onWake failed', err); }
    }
    this.hooks.refreshSubtree(root);
    this.stats.woken++;
  }

  /**
   * The reach from the root's origin to the far side of every mesh's bounding sphere, from world matrices refreshed
   * first (a new object has never been walked; one drawn last frame holds last frame's pose). Kept as a running maximum,
   * in root units. Runs for each object once every REMEASURE_FRAMES frames, suppressed or not (budgets permitting). A suppressed
   * root stays suppressed: the forced update leaves its matrices current, and the next draw's hidden-subtree skip marks it stale
   * again.
   */
  private measure(root: Root, rs: RootState): void {
    this.budget--;
    this.lastMeasured++;
    this.stats.measured++;
    this.hooks.refreshSubtree(root);
    _rootT.setFromMatrixPosition(root.matrixWorld);
    let reach = 0;
    let nodes = 0;
    let flag = 0;
    const stack = measureStack;
    stack.length = 0;
    stack.push(root);
    while (stack.length > 0) {
      const o = stack.pop()!;
      nodes++;
      if (o !== root && flag === 0) {
        if ((o as THREE.Light).isLight) flag = SCAN_LIGHT;
        else if (o.updateMatrixWorld !== baseUpdateMatrixWorld) flag = SCAN_OVERRIDE; // a guard: no such node under a server root today
      }
      const c = o.children;
      for (let i = 0; i < c.length; i++) stack.push(c[i]);
      const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
      if (!g || !(o as THREE.Mesh).isMesh && !(o as THREE.Points).isPoints && !(o as THREE.Line).isLine) continue;
      if (!g.boundingSphere) g.computeBoundingSphere();
      const bs = g.boundingSphere;
      if (!bs) continue;
      _v.copy(bs.center).applyMatrix4(o.matrixWorld);
      const r = _v.distanceTo(_rootT) + bs.radius * o.matrixWorld.getMaxScaleOnAxis();
      if (r > reach) reach = r;
    }
    const scale = maxScale(root);
    const local = scale > 1e-9 ? reach / scale : reach;
    rs.radius = Math.max(rs.radius, local);
    rs.measuredAt = this.frame;
    rs.nodes = nodes;
    // The walk was a full scan too: the cached scan is this one.
    rs.scan = flag !== 0 ? flag : nodes;
    rs.scanSig = shapeSignature(root);
  }
}

const SCAN_LIGHT = -1;
const SCAN_OVERRIDE = -2;
const baseUpdateMatrixWorld = THREE.Object3D.prototype.updateMatrixWorld;

/** Node count below `root` (itself included), or SCAN_LIGHT / SCAN_OVERRIDE at the first light / self-updating node. */
function scanSubtree(root: THREE.Object3D): number {
  let n = 1;
  const stack: THREE.Object3D[] = scanStack;
  stack.length = 0;
  const kids = root.children;
  for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
  while (stack.length > 0) {
    const o = stack.pop()!;
    n++;
    if ((o as THREE.Light).isLight) { stack.length = 0; return SCAN_LIGHT; }
    if (o.updateMatrixWorld !== baseUpdateMatrixWorld) { stack.length = 0; return SCAN_OVERRIDE; }
    const c = o.children;
    for (let i = 0; i < c.length; i++) stack.push(c[i]);
  }
  return n;
}
const scanStack: THREE.Object3D[] = [];
const measureStack: THREE.Object3D[] = [];

/**
 * The shape of a root's two top levels: its child count and each child's child count, position-weighted. Parts, held items
 * (under a part), emitters (on the root or a named part) and root-held lights all attach there, so a change to any of them
 * changes it; anything deeper is caught by the staggered rescan.
 */
function shapeSignature(root: THREE.Object3D): number {
  const kids = root.children;
  let sig = kids.length;
  for (let i = 0; i < kids.length; i++) sig = (sig * 31 + kids[i].children.length + i) | 0;
  return sig;
}

function maxScale(o: THREE.Object3D): number {
  const s = o.scale;
  return Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
}

function isIdentity(m: THREE.Matrix4): boolean {
  const e = m.elements;
  for (let i = 0; i < 16; i++) if (e[i] !== (i % 5 === 0 ? 1 : 0)) return false;
  return true;
}

function isIdentityTRS(o: THREE.Object3D): boolean {
  const p = o.position, q = o.quaternion, s = o.scale;
  return p.x === 0 && p.y === 0 && p.z === 0 && q.x === 0 && q.y === 0 && q.z === 0 && q.w === 1 && s.x === 1 && s.y === 1 && s.z === 1;
}

function sameCamera(camera: THREE.Camera, with16: Float64Array): boolean {
  camera.updateMatrixWorld();
  _proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const e = _proj.elements;
  for (let i = 0; i < 16; i++) if (e[i] !== with16[i]) return false;
  return true;
}

/**
 * Whether `sphere` can reach the near cascade's caster box: within `radius * sqrt 2` (the box's half-diagonal across
 * the sun) of the line through `center` along the sun, and from `radius` below the centre to `radius + pullback`
 * toward the sun, each grown by the sphere's radius and `slack`.
 */
export function inCasterVolume(sphere: THREE.Sphere, center: THREE.Vector3, v: NearCasterVolume, slack: number): boolean {
  _v.subVectors(sphere.center, center);
  const along = _v.dot(v.sun);
  const grow = sphere.radius + slack;
  if (along < -(v.radius + grow) || along > v.radius + v.pullback + grow) return false;
  const lat2 = Math.max(0, _v.lengthSq() - along * along);
  const lat = v.radius * Math.SQRT2 + grow;
  return lat2 <= lat * lat;
}
