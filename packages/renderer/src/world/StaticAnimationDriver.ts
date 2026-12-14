import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { AnimationHook } from '@ac/dat-parser/file-types/AnimationHook.js';
import { AnimationHookType } from '@ac/dat-parser/file-types/AnimationHook.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { HUGE_QUANTUM, StaticDefaultAnimation, staticStepAllowed } from '@ac/world-geom/staticAnimation.js';
import { writePartFrames } from './PartFrameWriter.js';
import type { StaticAnchorRecords } from './StaticAnchorRecords.js';

/**
 * SWEEP1006B.world-objects.dat-static-objects-dungeon-building -  DAT static objects loop their Setup's DefaultAnimation (C3-z: on a record, no scene graph).
 *
 * Retail (acclient-decompiled.annotated.c):
 *  - Every DAT static is built through CPhysicsObj::makeObject @ 00513970 (CEnvCell::init_static_objects @ 0052c350 for cell stabs, CLandBlock::init_static_objs @ 00530a40 for
 *    landblock objects, CLandBlock::get_land_scenes @ 00530460 for scenery) with InitObjectBegin(.., 0, 0), which sets state |= 1 (STATIC).
 *  - CPartArray::InitDefaults @ 00518980 appends the Setup's default_anim_id as AnimData(anim, low 0, high -1, 30 fps) - frame 0 at build time.
 *  - CPhysicsObj::InitDefaults @ 005139d0: a STATIC object with a default anim gets state |= 0x40000 and joins CPhysics::AddStaticAnimatingObject.
 *  - CPhysics::UseTime @ 00509950 calls animate_static_object @ 00513df0 on every listed object each quantum while it has a cell (drawn or not): CPartArray::Update(dt)
 *    (no root motion), the parts' frames, then process_hooks - the animation's hooks run on the object. A step longer than HUGE_QUANTUM (2 s) only resets the clock.
 *
 * What draws the loop is acgl2 (`StaticAnimations`, which holds landblock statics, scenery and cell stabs and poses them). What this driver keeps is the part of
 * `animate_static_object` acgl2 does not do: the animation's HOOKS (an ambient SoundTweaked or SoundTable, a CreateParticle) run on the static's record through the script player, and
 * the part frames a part-attached emitter rides are written to the record while an emitter wants them (`wantPartFrames`). Nothing here poses a mesh; there is no scene graph.
 *
 * Which statics run: one with a script anchor always (its emitters ride the record: hooks, and part frames while one wants them); one without an anchor only when its animation
 * has a sound hook (the one hook family that needs no node: it plays at the record's position), so the hookless majority of animated statics (windmills, flags: acgl2 steps them)
 * cost nothing here. Such a static gets a node-less record (`acquirePlain`) for as long as it runs.
 *
 * SetOmega is not forwarded: acgl2 spins the statics it holds (retail's per-step `Frame::grotate`, StaticAnimations), and the script player's omega branch is a mover's (per second).
 * TransparentPart is not forwarded either: acgl2 ramps the translucency of the part it draws (StaticAnimations), and the script player has no drawn part to write on a record.
 *
 * DreamWeave's animation LOD freeze (`?animlod=`) is gone with the meshes it froze: this driver has no pose to hold and retail has no such gate.
 */

/** CPhysicsObj::animate_static_object: a step longer than HUGE_QUANTUM resets the clock without advancing (@ac/world-geom staticAnimation.ts). */
export { HUGE_QUANTUM };

export interface StaticAnimationDriverDeps {
  /** The Animation (0x03...) for an id; null when it is not (yet) readable. */
  loadAnimation(animId: number): Animation | null;
  /** An animation hook fired on the static (PhysicsScriptPlayer.executeHook on its record). */
  onHook?(hook: AnimationHook, rec: ObjectRecord): void;
  /**
   * Streamed DATs: after loadAnimation returned null, a promise for the animation's arrival, or null when it will not arrive (absent from the DAT, or not streaming) -
   * the static then never animates.
   */
  animationPending?(animId: number): Promise<void> | null;
  /** A node-less record at `pose` ([px, py, pz, qx, qy, qz, qw, scale]) for a static with no script anchor (StaticAnchorRecords.acquirePlain), and its release. */
  acquirePlain?(pose: ArrayLike<number>, setup: Parameters<StaticAnchorRecords['acquirePlain']>[1]): ObjectRecord;
  releasePlain?(rec: ObjectRecord): void;
}

/** What a static asks the driver for. `anchor`: the record of its script anchor, or null. */
export interface StaticHostSpec {
  animId: number;
  anchor: ObjectRecord | null;
  /** [px, py, pz, qx, qy, qz, qw, scale] in the scene; copied. */
  pose: ArrayLike<number>;
  setup: Parameters<StaticAnchorRecords['acquirePlain']>[1];
}

interface Host {
  spec: StaticHostSpec;
  pose: Float64Array;
  /** The record the hooks run on: the anchor's, or the plain one made when the loop started. */
  rec: ObjectRecord | null;
  plain: boolean;
  anim: StaticDefaultAnimation | null;
  epoch: number;
  stamp: number;
  /** The arrival wait (streamed DATs). */
  wait: Promise<void> | null;
}

/** Hook types acgl2's StaticAnimations applies to the static it draws (a spin, a part's translucency ramp): not forwarded to the host's hook handler. */
const ACGL2_OWNED = new Set<number>([AnimationHookType.SetOmega, AnimationHookType.TransparentPart]);

/** Hooks that need no node: a sound plays at the record's position. */
const SOUND_HOOKS = new Set<number>([AnimationHookType.Sound, AnimationHookType.SoundTweaked, AnimationHookType.SoundTable]);

function hasSoundHook(anim: Animation): boolean {
  for (const f of anim.partFrames) {
    const hooks = (f as { hooks?: ReadonlyArray<{ hookType: number }> }).hooks;
    if (hooks) for (let k = 0; k < hooks.length; k++) if (SOUND_HOOKS.has(hooks[k].hookType)) return true;
  }
  return false;
}

export class StaticAnimationDriver {
  private readonly hosts = new Map<number, Host>();
  /** Hosts whose animation arrived: started on the next update. */
  private readonly arrived = new Set<number>();
  private nextId = 1;

  constructor(private readonly deps: StaticAnimationDriverDeps) {}

  /** Number of statics whose animation is looping here. */
  get count(): number { let n = 0; for (const h of this.hosts.values()) if (h.anim) n++; return n; }

  /** Whether `rec` is a record one of this driver's looping statics runs its hooks on. */
  isAnimating(rec: ObjectRecord): boolean { for (const h of this.hosts.values()) if (h.anim && h.rec === rec) return true; return false; }

  /**
   * Write the part frames the static of record `rec` stands at NOW (`anim.pose()`: the last step's) to the record: the publisher an emitter that starts on a part calls
   * (`requestPartFrames` -> `StaticAnchorRecords.installPublisher`), because its first read comes before the next animation step, and the frames are otherwise written
   * only after an emitter already wants them. False when no looping static runs on `rec`.
   */
  publish(rec: ObjectRecord): boolean {
    for (const h of this.hosts.values()) {
      if (h.rec !== rec || !h.anim || rec.epoch !== h.epoch) continue;
      writePartFrames(rec, h.anim.pose(), null, ++h.stamp);
      return true;
    }
    return false;
  }

  /** A static entered the world: its DefaultAnimation starts at frame 0 (now, or when the file arrives). Returns the handle for `remove`. */
  add(spec: StaticHostSpec): number {
    const id = this.nextId++;
    const host: Host = { spec, pose: Float64Array.from(spec.pose as ArrayLike<number>), rec: spec.anchor, plain: false, anim: null, epoch: 0, stamp: 0, wait: null };
    this.hosts.set(id, host);
    this.start(id, host);
    return id;
  }

  /** A static is leaving the world: it stops animating and a record made for it goes back. */
  remove(id: number): void {
    const host = this.hosts.get(id);
    if (!host) return;
    this.hosts.delete(id);
    this.arrived.delete(id);
    host.wait = null;
    if (host.plain && host.rec) this.deps.releasePlain?.(host.rec);
  }

  /** Per frame (CPhysics::UseTime): advance every looping static; hooks fire during the step. */
  update(dt: number): void {
    if (this.arrived.size > 0) {
      const list = [...this.arrived];
      this.arrived.clear();
      for (const id of list) { const h = this.hosts.get(id); if (h && !h.anim) this.start(id, h); }
    }
    if (this.hosts.size === 0 || !staticStepAllowed(dt)) return;
    for (const host of this.hosts.values()) {
      const rec = host.rec;
      if (!host.anim || !rec) continue;
      if (rec.epoch !== host.epoch) { host.anim = null; continue; } // the record went back to its store: the static is gone
      const frames = host.anim.step(dt);
      if (rec.wantPartFrames > 0) writePartFrames(rec, frames, null, ++host.stamp);
    }
  }

  private start(id: number, host: Host): void {
    const animId = host.spec.animId;
    let anim: Animation | null = null;
    try { anim = this.deps.loadAnimation(animId); } catch { anim = null; }
    if (!anim) {
      // A streamed miss waits for the file however long it takes; a file that will not arrive (absent, or a failed fetch) is given up.
      let wait: Promise<void> | null = null;
      try { wait = this.deps.animationPending?.(animId) ?? null; } catch { wait = null; }
      if (!wait) return;
      host.wait = wait;
      wait.then(() => {
        if (host.wait !== wait || !this.hosts.has(id)) return;
        host.wait = null;
        this.arrived.add(id);
      }, () => { if (host.wait === wait) host.wait = null; });
      return;
    }
    if (anim.numFrames === 0) return;
    let rec = host.rec;
    if (!rec) {
      // No script anchor: only a sound hook has anything to do on a node-less record.
      if (!hasSoundHook(anim) || !this.deps.acquirePlain) return;
      rec = this.deps.acquirePlain(host.pose, host.spec.setup);
      host.rec = rec;
      host.plain = true;
    }
    const target = rec;
    // CPartArray::InitDefaults: AnimData(default_anim_id, low 0, high -1, 30 fps), looping.
    const onHook = this.deps.onHook;
    host.anim = new StaticDefaultAnimation(anim, onHook ? (hook) => { if (!ACGL2_OWNED.has(hook.hookType)) onHook(hook, target); } : undefined);
    host.epoch = rec.epoch;
  }
}
