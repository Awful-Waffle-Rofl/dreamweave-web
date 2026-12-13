/**
 * acgl2 world particles (A4.4c): the emitters three.js simulates for statics, scenery, server objects and the player are DRAWN by acgl2.
 *
 * Every such emitter is a three.js `ParticleSystem` built by the script player (`PhysicsScriptPlayer.createParticleEmitter` -> `SpellEffects.spawnParticleEffect`) with a
 * parent frame source (the object or its part, at the hook's offset). The simulation (`@ac/world-geom` ParticleEmitterSim) and everything around it stays where it was:
 * the parent frame read, the clock, the emission, the caps, the degraded-out / view-freeze rule, StopParticle / DestroyParticle, the owner's hide and suspend, the rebuild
 * of an object's mesh (`rebindParent`), the second owner of nothing. What moves is the DRAW: while acgl2 draws the frame, each system is `adopt`ed by acgl2's world particle
 * manager (`Particles.adopt`: the same `sim` object, never stepped by acgl2) and its three.js meshes are hidden (`ParticleSystem.setExternalDraw`, which also stops three
 * laying the instances out), so the particles acgl2 draws are exactly the ones three's own layout would have written, and nothing is drawn twice.
 *
 * Hand-off is per frame and total: a frame three draws alone (acgl2 off, a lost context, an indoor view with no cell feed, the `?acgl2particles=0` knob) gives every
 * system back at once (`setExternalDraw(false)` re-lays the instances out), and the next acgl2 frame adopts them again, so nothing is dropped across a toggle. A system
 * acgl2 cannot draw (no hardware GfxObj model, a bare emitter with no parent frame, a sky-pass emitter, which has its own layers) is never adopted and three keeps drawing it.
 * A system acgl2's instance buffer cannot hold (`Particles.wasDropped`, past `MAX_INSTANCE_CAPACITY`) goes back to three too, for `HANDBACK_FRAMES` and then only when it fits again.
 *
 * Two retail-facing rules are therefore still three's: `ShouldDrawParticles` (including DreamWeave's view freeze) is decided by the system and handed over as `drawn`, and
 * a hidden owner (`system.object3D.visible`) is `drawn = false`. The lighting differs from three's as the other acgl2 draws do (README "Particles": sun and ambient only).
 */
import type * as THREE from 'three';
import type { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import type { ParticleEmitterSim } from '@ac/world-geom';
import type { ParticleSystem } from '../../effects/ParticleSystem.js';

/** The slice of acgl2's world particle manager this reads (checked by shape: the instance comes from a dynamic import). */
export interface WorldParticleManager {
  adopt(info: ParticleEmitterInfo, sim: ParticleEmitterSim, inLandCell: boolean): number;
  setAdoptedDrawn(h: number, drawn: boolean, inLandCell: boolean): boolean;
  destroy(h: number): boolean;
  /** True when the last layout dropped part of adopted emitter `h` for want of staging room (`Particles.wasDropped`). */
  wasDropped?(h: number): boolean;
  /** Whether `n` more instances fit beside last frame's layout (`Particles.roomFor`). */
  roomFor?(n: number): boolean;
}

/** Where the live systems come from (`SpellEffects`). */
export interface WorldParticleSource {
  forEachSystem(visit: (system: ParticleSystem, node: THREE.Object3D) => void): void;
}

interface Entry {
  system: ParticleSystem; h: number; seen: number;
  /** acgl2 could not lay this emitter out whole (its instance buffer is at the maximum): three draws it until `retryAt` (an epoch). */
  handedBack: boolean;
  retryAt: number;
  /** Frames of the current hand-back; doubles when a retry is dropped again soon after. */
  backoff: number;
  lastRetry: number;
}

/** First hand-back of a dropped emitter lasts this many acgl2 frames; each repeat within `SETTLED_FRAMES` of the last retry doubles it up to `MAX_BACKOFF`. */
export const HANDBACK_FRAMES = 120;
export const MAX_BACKOFF = 3600;
const SETTLED_FRAMES = 600;

export class WorldParticleAdopter {
  private manager: WorldParticleManager | null = null;
  /** The adopted systems, walked by index (a frame allocates nothing). */
  private readonly entries: Entry[] = [];
  private readonly bySystem = new Map<ParticleSystem, Entry>();
  /** Systems acgl2 cannot or will not draw: asked once per manager, three keeps them. Replaced whenever the manager changes or is released (a new manager may take what the last refused). */
  private declined = new WeakSet<ParticleSystem>();
  private epoch = 0;
  /** Instances this frame's new adoptions and retries have claimed against `roomFor` (last frame's layout does not know them yet). */
  private claimed = 0;

  constructor(private readonly source: WorldParticleSource) {}

  /**
   * Once per frame acgl2 draws, after three stepped its systems and before acgl2's `beginFrame`: adopt what is new, tell acgl2 which adopted emitters draw this frame,
   * and release the ones the source no longer holds. `manager` null (acgl2 has none) is `release()`.
   */
  frame(manager: WorldParticleManager | null): void {
    if (manager === null) { this.release(); return; }
    // A second `attachDats` swaps acgl2's manager and its handles die with the old one: the systems go back to three, then are adopted by the new one this frame.
    if (this.manager !== manager) { this.release(); this.manager = manager; }
    this.epoch++;
    this.claimed = 0;
    this.source.forEachSystem(this.visit);
    const list = this.entries;
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (e.seen === this.epoch) continue;
      // The source dropped it (done or disposed): acgl2's copy goes with it.
      manager.destroy(e.h);
      this.bySystem.delete(e.system);
      const last = list.length - 1;
      if (i !== last) list[i] = list[last];
      list.pop();
    }
  }

  /** Every system goes back to three's draw and acgl2's copies are destroyed (a frame three draws alone, the switch off, the knob). Cheap when nothing is adopted. */
  release(): void {
    const m = this.manager;
    const list = this.entries;
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (!e.system.isDisposed) e.system.setExternalDraw(false);
      m?.destroy(e.h);
    }
    list.length = 0;
    this.bySystem.clear();
    this.declined = new WeakSet<ParticleSystem>();
    this.manager = null;
  }

  /** `system`'s particles fit beside last frame's layout and what this frame has already claimed; claims them when they do. */
  private hasRoom(m: WorldParticleManager, system: ParticleSystem): boolean {
    if (m.roomFor === undefined) return true;
    const n = system.activeCount;
    if (!m.roomFor(this.claimed + n)) return false;
    this.claimed += n;
    return true;
  }

  private handBack(e: Entry, m: WorldParticleManager, system: ParticleSystem): void {
    e.backoff = this.epoch - e.lastRetry > SETTLED_FRAMES || e.backoff === 0 ? HANDBACK_FRAMES : Math.min(e.backoff * 2, MAX_BACKOFF);
    e.handedBack = true; e.retryAt = this.epoch + e.backoff;
    system.setExternalDraw(false);
    m.setAdoptedDrawn(e.h, false, system.inLandCell);
  }

  /** Systems acgl2 holds a handle for (probes, tests); the handed-back ones among them are `handedBackCount`, which three draws until their retry. */
  get adoptedCount(): number { return this.entries.length; }
  get handedBackCount(): number { let n = 0; for (let i = 0; i < this.entries.length; i++) if (this.entries[i].handedBack) n++; return n; }

  private readonly visit = (system: ParticleSystem, node: THREE.Object3D): void => {
    const m = this.manager;
    if (m === null || system.isDisposed) return;
    let e = this.bySystem.get(system);
    if (e === undefined) {
      if (this.declined.has(system)) return;
      const src = system.adoptionSource;
      const h = src === null ? 0 : m.adopt(src.info, src.sim, system.inLandCell);
      if (h === 0) { this.declined.add(system); return; }
      e = { system, h, seen: 0, handedBack: false, retryAt: 0, backoff: 0, lastRetry: -SETTLED_FRAMES };
      this.entries.push(e);
      this.bySystem.set(system, e);
      if (this.hasRoom(m, system)) system.setExternalDraw(true);
      else this.handBack(e, m, system);
    }
    e.seen = this.epoch;
    if (e.handedBack) {
      if (this.epoch < e.retryAt) return; // three's draw, until the retry
      if (!this.hasRoom(m, system)) { e.retryAt = this.epoch + e.backoff; return; } // still no room: asked again after another back-off, with no frame lost to a failed try
      e.handedBack = false; e.lastRetry = this.epoch;
      system.setExternalDraw(true);
    } else if (m.wasDropped !== undefined && m.wasDropped(e.h)) {
      // Its instances did not fit acgl2's buffer last frame (it drew none of them): three draws the whole emitter from now (it keeps simulating it), and acgl2 tries again
      // after a back-off that doubles while the drops keep coming, so a buffer that stays full does not flap the emitter between the two every frame.
      this.handBack(e, m, system);
      return;
    }
    // Drawn: its owner shows it (a hidden static, a suspended object) and the system's own rule (ShouldDrawParticles, the view freeze) has not degraded it out.
    m.setAdoptedDrawn(e.h, node.visible && !system.isDegradedOut, system.inLandCell);
  };
}
