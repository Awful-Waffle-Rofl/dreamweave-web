/**
 * acgl2 world particles (A4.4c): the emitters three.js simulates for statics, scenery, server objects and the player are DRAWN by acgl2, and by nothing else.
 *
 * Every such emitter is a `ParticleSystem` built by the script player (`PhysicsScriptPlayer.createParticleEmitter` -> `SpellEffects.spawnParticleEffect`) with a
 * parent frame source (the object or its part, at the hook's offset). A `ParticleSystem` is the simulation (`@ac/world-geom` ParticleEmitterSim) and the retail gates
 * around it: the parent frame read, the clock, the emission, the caps, the degraded-out / view-freeze rule, StopParticle / DestroyParticle, the owner's hide and
 * suspend, the rebuild of an object's mesh (`rebindParent`). It builds no meshes or materials (C5a deleted three's draw half), so there is nothing for three to draw
 * and nothing to hand back. Each system is `adopt`ed by acgl2's world particle manager (`Particles.adopt`: the same `sim` object, never stepped by acgl2) and acgl2 lays
 * the particles out from the same `sim` arrays.
 *
 * A frame acgl2 does not draw (acgl2 off, a lost context, an indoor view with no cell feed) `release`s every adoption (acgl2's copies are destroyed), and the next acgl2 frame
 * adopts the systems again. A system acgl2 cannot draw (no hardware GfxObj model, a bare emitter with no parent frame, a sky-pass emitter, which has its own layers) is never
 * adopted and is absent. A system acgl2's instance buffer cannot hold (`Particles.wasDropped`, past `MAX_INSTANCE_CAPACITY`) is partly absent that frame.
 *
 * Two retail-facing rules are therefore still the system's: `ShouldDrawParticles` (including DreamWeave's view freeze) is decided by the system and handed over as `drawn`, and
 * a hidden owner (`system.handle.visible`) is `drawn = false`. The lighting differs from the pre-acgl2 client's as the other acgl2 draws do (README "Particles": sun and ambient only).
 */
import type { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import type { ParticleEmitterSim } from '@ac/world-geom';
import type { ParticleNode, ParticleSystem } from '../../effects/ParticleSystem.js';
import { effectsFrozenCheapOn } from '../perf/frozenEmitters.js';

/** The slice of acgl2's world particle manager this reads (checked by shape: the instance comes from a dynamic import). */
export interface WorldParticleManager {
  adopt(info: ParticleEmitterInfo, sim: ParticleEmitterSim, inLandCell: boolean): number;
  setAdoptedDrawn(h: number, drawn: boolean, inLandCell: boolean, ownerCell?: number): boolean;
  destroy(h: number): boolean;
}

/** Where the live systems come from (`SpellEffects`). */
export interface WorldParticleSource {
  forEachSystem(visit: (system: ParticleSystem, node: ParticleNode) => void): void;
}

/** `drawn`: the last word acgl2 was given for this handle. `owner` / `gen`: the adopter and manager generation the entry belongs to (it is cached on the system). */
interface Entry { system: ParticleSystem; h: number; seen: number; drawn: boolean; owner: WorldParticleAdopter; gen: number }

export class WorldParticleAdopter {
  private manager: WorldParticleManager | null = null;
  /** The adopted systems, walked by index (a frame allocates nothing). */
  private readonly entries: Entry[] = [];
  private readonly bySystem = new Map<ParticleSystem, Entry>();
  /** Systems acgl2 cannot or will not draw: asked once per manager, they stay absent. Replaced whenever the manager changes or is released (a new manager may take what the last refused). */
  private declined = new WeakSet<ParticleSystem>();
  private epoch = 0;
  private gen = 0;
  /** The frozen-cost switch, read once a frame. */
  private cheap = false;

  constructor(private readonly source: WorldParticleSource) {}

  /**
   * Once per frame acgl2 draws, after three stepped its systems and before acgl2's `beginFrame`: adopt what is new, tell acgl2 which adopted emitters draw this frame,
   * and release the ones the source no longer holds. `manager` null (acgl2 has none) is `release()`.
   */
  frame(manager: WorldParticleManager | null): void {
    if (manager === null) { this.release(); return; }
    // A second `attachDats` swaps acgl2's manager and its handles die with the old one: the old copies are dropped, then the systems are adopted by the new one this frame.
    if (this.manager !== manager) { this.release(); this.manager = manager; }
    this.epoch++;
    this.cheap = effectsFrozenCheapOn();
    this.source.forEachSystem(this.visit);
    const list = this.entries;
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (e.seen === this.epoch) continue;
      // The source dropped it (done or disposed): acgl2's copy goes with it.
      manager.destroy(e.h);
      this.bySystem.delete(e.system);
      e.system.drawEntry = null;
      const last = list.length - 1;
      if (i !== last) list[i] = list[last];
      list.pop();
    }
  }

  /** acgl2's copies are destroyed (a frame acgl2 does not draw, the switch off, a failure). Cheap when nothing is adopted. */
  release(): void {
    const m = this.manager;
    const list = this.entries;
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      m?.destroy(e.h);
    }
    list.length = 0;
    this.bySystem.clear();
    this.gen++;
    this.declined = new WeakSet<ParticleSystem>();
    this.manager = null;
  }

  /** Systems acgl2 holds a handle for (probes, tests). */
  get adoptedCount(): number { return this.entries.length; }

  private readonly visit = (system: ParticleSystem, node: ParticleNode): void => {
    const m = this.manager;
    if (m === null || system.isDisposed) return;
    // The entry kept on the system saves the lookup below, once per emitter per frame.
    const held = system.drawEntry as Entry | null | undefined;
    if (this.cheap && held && held.owner === this && held.gen === this.gen) { this.tell(m, held, system, node); return; }
    let e = this.bySystem.get(system);
    if (e === undefined) {
      if (this.declined.has(system)) return;
      const src = system.adoptionSource;
      const h = src === null ? 0 : m.adopt(src.info, src.sim, system.inLandCell);
      if (h === 0) { this.declined.add(system); return; }
      e = { system, h, seen: 0, drawn: false, owner: this, gen: this.gen };
      this.entries.push(e);
      this.bySystem.set(system, e);
    }
    system.drawEntry = e;
    this.tell(m, e, system, node);
  };

  private tell(m: WorldParticleManager, e: Entry, system: ParticleSystem, node: ParticleNode): void {
    e.seen = this.epoch;
    // Frozen cost: a degraded-out emitter acgl2 already holds as not drawn needs no new word (acgl2 reads the cell flags of drawn emitters only).
    if (this.cheap && !e.drawn && system.isDegradedOut) return;
    // Drawn: its owner shows it (a hidden static, a suspended object) and the system's own rule (ShouldDrawParticles, the view freeze) has not degraded it out.
    const drawn = node.visible && !system.isDegradedOut;
    e.drawn = drawn;
    m.setAdoptedDrawn(e.h, drawn, system.inLandCell, system.passCellId);
  }
}
