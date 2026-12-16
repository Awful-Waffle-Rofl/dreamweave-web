/**
 * Default-animation statics (A4.3): a landblock static or scenery whose Setup has a DefaultAnimation (a windmill, a flag, a waterwheel, a flicker)
 * loops it, as it does in the retail client and in the three.js renderer.
 *
 * ---- Retail ---------------------------------------------------------------------------------------------------------------
 * - `CPartArray::InitDefaults @ 00518980` appends AnimData(default_anim_id, low 0, high -1, 30 fps) as the looping tail of the Setup's
 *   sequence, so a static starts on frame 0 (`CPhysicsObj::InitDefaults @ 005139d0` marks a STATIC object with a default animation 0x40000 and
 *   puts it on `CPhysics::AddStaticAnimatingObject`).
 * - `CPhysics::UseTime @ 00509950` runs `CPhysicsObj::animate_static_object @ 00513df0` for EVERY listed object each time its own quantum
 *   (MIN_QUANTUM, 1/30 s) has passed, drawn or not: nothing in the loop tests the view, the distance or the degrade level. There is no
 *   frozen-frame rule. The per-object gate is, in order (all against the object's own `update_time`):
 *     1. no cell (not yet in the world): nothing (acgl2: an object here is always in a block that is loaded);
 *     2. `dt <= 0.0002` (F_EPSILON): `update_time = now`, no step;
 *     3. `dt < MIN_QUANTUM` (1/30 s): nothing, `update_time` kept, so the time accumulates to the next quantum;
 *     4. `dt > 2.0` (HUGE_QUANTUM): `update_time = now`, no step;
 *     5. else `CPartArray::Update(dt)` (no root motion), `UpdatePartsInternal`, then `process_hooks`; `update_time = now`.
 *   Step 4 and the step itself are the shared `@ac/world-geom` stepper (`staticStepAllowed`, `StaticDefaultAnimation`); steps 2 and 3 are the
 *   pacing this layer adds around it. The (deleted) three.js driver stepped every frame; `minQuantum: 0` gives that
 *   behaviour (the golden tests compare acgl2 with the poses it gave, recorded, in that mode, and then in retail's paced mode against the same recorded frames).
 *   A retail static's `update_time` starts at `Timer::cur_time` when the object is created (`CPhysicsObj::InitObjectBegin @ 0050ff80`), so its
 *   first step is one quantum or more after creation; here the clock starts at the first `update` after `tryAdd` (at most one frame later).
 *
 * ---- What this layer does -------------------------------------------------------------------------------------------------
 * A held static is a DYNAMIC-band object (`DynamicParts`, A3.0), not a static row: its parts move, so their spheres and cell filing must follow
 * (a static row's sphere is fixed at load), and an unanimated static keeps its static rows and costs nothing per frame. `update(now)` steps
 * each object by retail's gate and poses it (`setObjectPose(h, entry, frames)`: a pose that changes no matrix writes nothing). The object is
 * posed once when it is added (frame 0), so it draws from the first frame. Picking and `markDrawn` are the band's.
 *
 * SetOmega (a windmill or a wheel that SPINS, rather than a pose that loops): the hook's axis is the object's angular velocity
 * (`SetOmegaHook::Execute @ 00526f30` -> `CPhysicsObj::set_omega @ 0050f6d0`), and each step the object's frame is rotated by it
 * (`Frame::grotate @ 005357a0`, called from `animate_static_object @ 00513df0` before `process_hooks`). The angle is |omega| per STEP with no
 * `* dt` (see `setSpin`), so a spin turns up to 30 |omega| radians a second (20 to 30 at typical frame rates: a step is the first `UseTime` at least 1/30 s after the last). This layer rotates the entry matrix's 3x3
 * (the position is unchanged) and re-poses the parts. The script player's per-static spin branch (#491) is gone (C3-z); this layer is the only spin of a looping static,
 * pinned against the decompiled arithmetic by `tests/verify-acgl2-static-anim-dat.ts`.
 *
 * Cell stabs (C3-an): an EnvCell static object is the same retail STATIC `CPhysicsObj` (`CEnvCell::init_static_objects @ 0052c350` -> `makeObject @ 00513970`), so it
 * loops the same way through the same stepper. `tryAddCell` holds one filed in its env cells' part lists (the owner and the cells its parts reach into, as a stab's static
 * parts are: the band's `cells` argument, handed with every pose); `removeCell` gives them back when the cell unloads. A cell stab belongs to its cell, never to a block slot
 * (`removeSlot` skips it), because a block that holds open cells keeps its slot while its objects come and go.
 *
 * TransparentPart (C3-z): the part-translucency pulse some statics carry (Setup 0x020011c3 and the cell stabs 0x020010e3 / e5 / e6, 0x020011b9 / b8 / c3: part 0 fades in and out over
 * the loop) is an FPHook of the object in retail; here a hook that fires starts a ramp, advanced every frame and written with `DynamicParts.setPartTranslucency` (see `advanceRamps`).
 *
 * Not held (`tryAdd` returns false; C3-z: the loader files the object at its Resting frame, since no three.js is left to draw it): an animation with a hook that restyles the
 * object in another way (TextureVelocity, Luminous, Diffuse, NoDraw, ReplaceObject, Scale ...), which no host implements on a static (none of the shipped dats' animated statics has one); an animation that is missing, empty or
 * unreadable; a full band. Sounds and a script anchor's particles of a held static are the host's StaticAnimationDriver's (it fires the animation's hooks on the static's record).
 */
import { structuralMisses } from './MissGate.js';
import { StaticDefaultAnimation, staticStepAllowed } from '@ac/world-geom';
import { AnimationHookType, type AnimationHook } from '@ac/dat-parser/file-types/AnimationHook.js';
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { DynamicParts } from './DynamicParts.js';
import type { ObjectRec } from './ModelLib.js';

/** `MIN_QUANTUM` (CPhysics): 1/30 s, the shortest span `animate_static_object @ 00513df0` steps. */
export const MIN_QUANTUM = 1 / 30;
/** `F_EPSILON` as `animate_static_object @ 00513df0` compares it: a span this short or shorter only resets the clock. */
export const STATIC_EPSILON = 0.0002;

/**
 * Hook types whose effect is a motion or a look of the object itself that this layer does not apply: a static with one is not held (`tryAdd` returns false). SetOmega is NOT among them
 * (this layer spins the object itself), and neither is TransparentPart (this layer ramps the part's translucency: see `advanceRamps`). The shipped dats use no other restyling hook on an
 * animated static (a census of every landscape scenery, landblock static and cell stab Setup with a DefaultAnimation).
 */
const OBJECT_HOOKS = new Set<number>([
  AnimationHookType.ReplaceObject, AnimationHookType.Luminous, AnimationHookType.LuminousPart,
  AnimationHookType.Diffuse, AnimationHookType.DiffusePart, AnimationHookType.Scale, AnimationHookType.NoDraw, AnimationHookType.Transparent,
  AnimationHookType.TextureVelocity, AnimationHookType.TextureVelocityPart,
]);

/** True when `anim` carries a hook that moves or restyles the object (see `OBJECT_HOOKS`). */
export function animationNeedsHost(anim: Animation): boolean {
  for (const f of anim.partFrames) {
    const hooks = (f as { hooks?: ReadonlyArray<{ hookType: number }> }).hooks;
    if (hooks) for (let k = 0; k < hooks.length; k++) if (OBJECT_HOOKS.has(hooks[k].hookType)) return true;
  }
  return false;
}

/** Floats of one translucency ramp: [part, from, to, created, duration]. */
const RAMP_LEN = 5;
/** `FPHook` is only created for a ramp of at least this long (`CPhysicsObj::SetPartTranslucency` / `TransparentPartHook::Execute @ 00526cc0`); a shorter one applies its end value at once. */
const RAMP_EPSILON = STATIC_EPSILON;

/** Floats of a per-object spin record: [0..8] the per-step rotation (column-major 3x3, Y-up), [9..11] the omega it was built from, [12] 1 when spinning. */
const SPIN_LEN = 13;
/** `Frame::grotate @ 005357a0` ignores a vector whose square length is under F_EPSILON squared. */
const OMEGA_EPS2 = STATIC_EPSILON * STATIC_EPSILON;

/**
 * `SetOmegaHook::Execute @ 00526f30` -> `CPhysicsObj::set_omega @ 0050f6d0` (copies the axis into m_omegaVector, object offset 0xf8). The
 * rotation `animate_static_object @ 00513df0` applies each step is `Frame::grotate(&m_position.frame, &m_omegaVector)`: an axis-angle
 * quaternion, axis = omega / |omega|, angle = |omega| (radians per STEP, NOT per second: the call passes the omega vector itself, no
 * `* dt` as `UpdatePhysicsInternal` has for a mover), composed in FRONT of the object's orientation (q' = fq * q). The AC quaternion
 * (x, y, z, w) is the Y-up world's (-x, -z, -y, w) (acFrame.ts), so the matrix built here is that quaternion's. Built once when the axis
 * changes; a step costs 27 multiplies.
 */
function setSpin(sp: Float64Array, ox: number, oy: number, oz: number): void {
  if (ox === sp[9] && oy === sp[10] && oz === sp[11]) return;
  sp[9] = ox; sp[10] = oy; sp[11] = oz;
  const len2 = ox * ox + oy * oy + oz * oz;
  if (!(len2 >= OMEGA_EPS2)) { sp[12] = 0; return; }
  const len = Math.sqrt(len2), half = len * 0.5, s = Math.sin(half) / len;
  const x = -(s * ox), y = -(s * oz), z = -(s * oy), w = Math.cos(half);
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  sp[0] = 1 - (yy + zz); sp[1] = xy + wz; sp[2] = xz - wy;
  sp[3] = xy - wz; sp[4] = 1 - (xx + zz); sp[5] = yz + wx;
  sp[6] = xz + wy; sp[7] = yz - wx; sp[8] = 1 - (xx + yy);
  sp[12] = 1;
}

/** Premultiply the object's 3x3 (columns 0, 1, 2 of the column-major `m`) by the per-step rotation; the translation is untouched. */
function spinEntry(m: Float64Array, sp: Float64Array): void {
  for (let c = 0; c < 12; c += 4) {
    const a = m[c], b = m[c + 1], d = m[c + 2];
    m[c] = sp[0] * a + sp[3] * b + sp[6] * d;
    m[c + 1] = sp[1] * a + sp[4] * b + sp[7] * d;
    m[c + 2] = sp[2] * a + sp[5] * b + sp[8] * d;
  }
}

/**
 * TransparentPartHook::Execute @ 00526cc0 -> CPhysicsObj::SetPartTranslucency @ 00511730 -> an FPHook on the object (`process_fp_hook @ 005135c0`, kind part translucency). Each frame
 * `CPhysicsObj::process_hooks @ 00511550` runs every FPHook of the object (`FPHook::Execute @ 0051baa0`): fraction = elapsed / duration (0 until time has passed, 1 once it is over),
 * value = from + (to - from) * fraction, handed to `CPhysicsPart::SetTranslucency @ 0050e670`; the hook is deleted once its fraction reaches 1. The three.js `PhysicsScriptPlayer`'s
 * `processHooks` was this arithmetic for a static too, until C3-z (the pulse of the part 0 of Setups 0x020011c3, 0x020010e3 and others rides a TransparentPart hook).
 * A new hook goes to the HEAD of the object's list (`addRamp`'s `unshift`), so a later one wins an overlap, as in the script player.
 * `list` is flat, RAMP_LEN floats a ramp, newest first. Returns the number of floats left.
 */
function advanceRamps(list: number[], now: number, dyn: DynamicParts, h: number): number {
  let w = 0;
  for (let i = 0; i < list.length; i += RAMP_LEN) {
    const created = list[i + 3], duration = list[i + 4];
    const elapsed = now - created;
    const frac = elapsed > 0 ? (elapsed < duration ? elapsed / duration : 1) : 0;
    dyn.setPartTranslucency(h, list[i], (list[i + 2] - list[i + 1]) * frac + list[i + 1]);
    if (frac !== 1) { for (let c = 0; c < RAMP_LEN; c++) list[w + c] = list[i + c]; w += RAMP_LEN; }
  }
  list.length = w;
  return w;
}

export interface StaticAnimationStats {
  /** Held objects now. */
  held: number;
  /** Held objects now that are cell stabs (filed in env-cell lists): a live count, unlike the cumulative `CellLoader` `animatedHeld`. */
  heldCells: number;
  /** Cumulative: steps that also applied a SetOmega spin (a subset of `stepped`). */
  spun: number;
  /** Cumulative: steps taken (a pose written), paced-out updates (less than a quantum), clock resets (dt <= epsilon or > HUGE_QUANTUM). */
  stepped: number;
  paced: number;
  resets: number;
  /** Cumulative refusals: the band had no run, the animation was missing or empty, a hook keeps it on three. */
  refused: number;
  noAnimation: number;
  needsHost: number;
  /** Cumulative: TransparentPart hooks that started a translucency ramp (or applied a short one's end value): the live evidence that a pulse ran. */
  ramped: number;
}

export class StaticAnimations {
  private readonly clockBuf = new Float64Array(1);
  readonly stats: StaticAnimationStats = { held: 0, heldCells: 0, spun: 0, stepped: 0, paced: 0, resets: 0, refused: 0, noAnimation: 0, needsHost: 0, ramped: 0 };
  /** Bumped whenever the held set changes: a host that caches "is this object held" re-asks when it moves. */
  version = 0;
  private n = 0;
  private cap = 16;
  private handle = new Int32Array(this.cap);
  private slot = new Int32Array(this.cap);
  private setup = new Int32Array(this.cap);
  /** The env cell that owns the object (a cell stab, `tryAddCell`; the full id), 0 for a landscape static (owned by `slot`). */
  private cellOf = new Uint32Array(this.cap);
  /** A cell stab's filing: the env cell ids (`id | 0`, the owner first, then the cells its parts reach into) handed to the band with every pose; null for a landscape static. */
  private cellsOf: Array<Int32Array | null> = [];
  /** Each object's world matrix (its own array, so a pose call allocates nothing). */
  private entries: Float64Array[] = [];
  /** Each object's `update_time` (NaN = not started: the first update records the clock). */
  private upd = new Float64Array(this.cap).fill(NaN);
  private anim: StaticDefaultAnimation[] = [];
  /** The quantum of the step in hand, handed to the stepper as a typed-array element (a double argument is boxed, 16 B a call). */
  private readonly dtBuf = new Float64Array(1);
  /** Each object's spin record (see SPIN_LEN); the SetOmega hook writes it, `update` reads it. */
  private spin: Float64Array[] = [];
  /** Each object's translucency ramps (see `advanceRamps`); empty for an object with no TransparentPart hook live. */
  private ramps: number[][] = [];
  /** The clock of the step in hand: a ramp a hook starts is created at it. */
  private stepNow = 0;
  private readonly animCache = new Map<number, Animation | null>();

  /**
   * `loadAnimation(id)`: the Animation 0x03.. (null when not readable). `minQuantum`: retail's `MIN_QUANTUM` (default), or 0 for the
   * three.js driver's every-frame stepping (tests, an A/B).
   */
  constructor(
    private readonly dyn: DynamicParts,
    private readonly loadAnimation: (id: number) => Animation | null,
    readonly minQuantum: number = MIN_QUANTUM,
  ) {}

  /** The Animation for an id, read once (a miss is remembered too). */
  private animationOf(id: number): Animation | null {
    let a = this.animCache.get(id);
    if (a === undefined) { const m = structuralMisses(); try { a = this.loadAnimation(id); } catch { a = null; } if (structuralMisses() === m) this.animCache.set(id, a); } // an Animation still on its way (streaming) is not cached as absent
    return a;
  }

  /**
   * Hold a static: it becomes a dynamic-band object at `entry` (its world matrix, block origin included, copied) posed on frame 0 of `animId`.
   * `blockSlot` ties it to its landblock (`removeSlot`). False = not held (the caller leaves it to three.js); see the header.
   */
  tryAdd(blockSlot: number, setupId: number, animId: number, rec: ObjectRec, entry: ArrayLike<number>): boolean {
    return this.hold(blockSlot, 0, null, setupId, animId, rec, entry);
  }

  /**
   * Hold a CELL STAB (an EnvCell static object, `CEnvCell::init_static_objects @ 0052c350`: the same STATIC `CPhysicsObj` as a landblock static, so the same loop). The object is
   * filed in the env cells' part lists, as a stab's static parts are: `cells` = the owner cell first, then every cell its parts reach into (full ids; `CellLoader`'s spill). It lives
   * as long as its cell does (`removeCell`), not as long as the block's terrain or objects. Same refusals as `tryAdd`.
   */
  tryAddCell(cellId: number, cells: ArrayLike<number>, setupId: number, animId: number, rec: ObjectRec, entry: ArrayLike<number>): boolean {
    const filing = new Int32Array(cells.length);
    for (let c = 0; c < cells.length; c++) filing[c] = cells[c] | 0;
    return this.hold(-1, cellId >>> 0, filing, setupId, animId, rec, entry);
  }

  private hold(blockSlot: number, cellId: number, filing: Int32Array | null, setupId: number, animId: number, rec: ObjectRec, entry: ArrayLike<number>): boolean {
    const anim = this.animationOf(animId);
    if (!anim || anim.numFrames === 0) { this.stats.noAnimation++; return false; }
    if (animationNeedsHost(anim)) { this.stats.needsHost++; return false; }
    const h = this.dyn.addObject(rec);
    if (h < 0) { this.stats.refused++; return false; }
    // An env-cell part has no land cell: `CObjCell::GetViewerDistance` is 0 in a cell, so a cell stab is always at its finest level (a static stab gets that from PART_CELL).
    // ...and it casts no shadow: a static cell part's caster bits are 0 (`World.addPart` with PART_CELL), so the band row's are zeroed too (`setObjectCharacter` is never called on these handles).
    if (filing) { this.dyn.setObjectNoDegrade(h, true); this.dyn.setObjectNoCast(h); }
    if (this.n === this.cap) this.grow();
    const k = this.n++;
    this.handle[k] = h; this.slot[k] = blockSlot; this.setup[k] = setupId | 0; this.upd[k] = NaN; this.cellOf[k] = cellId;
    this.cellsOf[k] = filing;
    const own = new Float64Array(16);
    for (let c = 0; c < 16; c++) own[c] = entry[c];
    this.entries[k] = own;
    const sp = new Float64Array(SPIN_LEN);
    this.spin[k] = sp;
    const rs: number[] = [];
    this.ramps[k] = rs;
    const dyn = this.dyn;
    const sda = new StaticDefaultAnimation(anim, (hook: AnimationHook) => {
      if (hook.hookType === AnimationHookType.SetOmega) { const ax = (hook as { axis: { x: number; y: number; z: number } }).axis; setSpin(sp, ax.x, ax.y, ax.z); }
      else if (hook.hookType === AnimationHookType.TransparentPart) {
        const d = hook as { part: number; start: number; end: number; time: number };
        // `addRamp` of the script player: a ramp of at least F_EPSILON is an FPHook at the head of the list, a shorter one applies its end value at once.
        this.stats.ramped++;
        if (d.time >= RAMP_EPSILON) rs.unshift(d.part, d.start, d.end, this.stepNow, d.time);
        else dyn.setPartTranslucency(h, d.part, d.end);
      }
    });
    this.anim[k] = sda;
    this.dyn.setObjectPose(h, own, sda.pose(), filing, filing ? filing.length : 0);
    this.stats.held = this.n; this.stats.heldCells = this.countCells(); this.version++;
    return true;
  }

  private grow(): void {
    const cap = this.cap * 2;
    const h = new Int32Array(cap); h.set(this.handle); this.handle = h;
    const s = new Int32Array(cap); s.set(this.slot); this.slot = s;
    const u = new Int32Array(cap); u.set(this.setup); this.setup = u;
    const c = new Uint32Array(cap); c.set(this.cellOf); this.cellOf = c;
    const t = new Float64Array(cap).fill(NaN); t.set(this.upd); this.upd = t;
    this.cap = cap;
  }

  /** A landblock's objects went away: drop every LANDSCAPE static held for `blockSlot` (frees their band rows). A cell stab is not the block's: its cell owns it (`removeCell`). */
  removeSlot(blockSlot: number): void {
    let k = 0;
    while (k < this.n) {
      if (this.slot[k] !== blockSlot || this.cellOf[k] !== 0) { k++; continue; }
      this.drop(k);
    }
  }

  /** Env cell `cellId` was unloaded (or undone): drop every stab held for it. */
  removeCell(cellId: number): void {
    const id = cellId >>> 0;
    if (id === 0) return;
    let k = 0;
    while (k < this.n) {
      if (this.cellOf[k] !== id) { k++; continue; }
      this.drop(k);
    }
  }

  /** Free held object `k` (swap-remove). */
  private countCells(): number { let c = 0; for (let k = 0; k < this.n; k++) if (this.cellOf[k] !== 0) c++; return c; }

  private drop(k: number): void {
    this.dyn.removeObject(this.handle[k]);
    const last = --this.n;
    if (k !== last) {
      this.handle[k] = this.handle[last]; this.slot[k] = this.slot[last]; this.setup[k] = this.setup[last]; this.upd[k] = this.upd[last]; this.cellOf[k] = this.cellOf[last];
      this.cellsOf[k] = this.cellsOf[last];
      this.entries[k] = this.entries[last];
      this.anim[k] = this.anim[last]; this.spin[k] = this.spin[last]; this.ramps[k] = this.ramps[last];
    }
    this.anim.length = last; this.entries.length = last; this.spin.length = last; this.cellsOf.length = last; this.ramps.length = last;
    this.stats.held = this.n; this.stats.heldCells = this.countCells(); this.version++;
  }

  /**
   * `CPhysics::UseTime @ 00509950`: every held static, by `animate_static_object @ 00513df0`'s gate (see the header), whether or not it was drawn.
   * `now` is a clock in seconds that only has to be monotonic (retail's `Timer::cur_time`). Allocates nothing once warm.
   */
  update(now: number): void {
    this.clockBuf[0] = now;
    this.updateFrom(this.clockBuf, 0);
  }

  /**
   * `update` with the clock read from a typed-array slot (`buf[i]`): a per-frame caller passes the clock this way because a double argument to a call V8 did not
   * inline is boxed (16 B a frame, measured by `tests/verify-acgl2-cell-stab-anim.ts`: 16.02 B a frame through `Acgl2.updateStatics(nowSec)`, 0 B through this), the same
   * rule as `dtBuf`. Allocates nothing once warm.
   */
  updateFrom(buf: Float64Array, i: number): void {
    const now = buf[i];
    const dyn = this.dyn, st = this.stats, floor = this.minQuantum > 0 ? STATIC_EPSILON : 0, quantum = this.minQuantum;
    for (let k = 0, n = this.n; k < n; k++) {
      // process_hooks runs every frame of the object, ahead of the quantum gate below: a ramp in flight moves between steps.
      const rs = this.ramps[k];
      if (rs.length > 0) this.runRamps(k, rs, now);
      const last = this.upd[k];
      if (last !== last) { this.upd[k] = now; continue; } // NaN: the clock starts
      const dt = now - last;
      if (!(dt > floor)) { this.upd[k] = now; st.resets++; continue; }
      if (dt < quantum) { st.paced++; continue; }
      this.upd[k] = now;
      if (!staticStepAllowed(dt)) { st.resets++; continue; }
      // animate_static_object order: CPartArray::Update (hooks queued), grotate with the omega already set, process_hooks last - so a hook
      // this step fires spins from the NEXT step on. The spin first, then the step (whose hooks may change it).
      const sp = this.spin[k];
      if (sp[12] > 0) { spinEntry(this.entries[k], sp); st.spun++; }
      this.dtBuf[0] = dt;
      const filing = this.cellsOf[k];
      this.stepNow = now;
      dyn.setObjectPose(this.handle[k], this.entries[k], this.anim[k].stepFrom(this.dtBuf, 0), filing, filing ? filing.length : 0);
      st.stepped++;
      if (rs.length > 0) this.runRamps(k, rs, now); // a hook of this step shows its first value this frame (a ramp's fraction is 0 at its own instant)
    }
  }

  private runRamps(k: number, rs: number[], now: number): void {
    advanceRamps(rs, now, this.dyn, this.handle[k]);
  }

  /** Whether the static of Setup `setupId` at world (x, y, z) (Y up, block origin included: the three.js object's position) is held. For the host's hide rule. */
  holds(setupId: number, x: number, y: number, z: number): boolean {
    const id = setupId | 0;
    for (let k = 0; k < this.n; k++) {
      if (this.setup[k] !== id) continue;
      const e = this.entries[k];
      if (Math.abs(e[12] - x) < 1e-4 && Math.abs(e[13] - y) < 1e-4 && Math.abs(e[14] - z) < 1e-4) return true;
    }
    return false;
  }

  /** The band handle of held object `k` (0 .. held - 1), for tests and diagnostics; -1 out of range. */
  handleAt(k: number): number { return k >= 0 && k < this.n ? this.handle[k] : -1; }
  /** The Setup id of held object `k`. */
  setupAt(k: number): number { return k >= 0 && k < this.n ? this.setup[k] : -1; }
}
