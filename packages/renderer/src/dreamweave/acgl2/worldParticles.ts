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
 * A frame acgl2 does not draw (acgl2 off, a lost context, an indoor view with no cell feed) `release`s every adoption (acgl2's copies are destroyed), and the next acgl2 frame
 * adopts the systems again. A system acgl2 cannot draw (no hardware GfxObj model, a bare emitter with no parent frame, a sky-pass emitter, which has its own layers) is never
 * adopted and is absent. A system acgl2's instance buffer cannot hold (`Particles.wasDropped`, past `MAX_INSTANCE_CAPACITY`) is partly absent that frame: there is no three.js to hand it to.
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
}

/** Where the live systems come from (`SpellEffects`). */
export interface WorldParticleSource {
  forEachSystem(visit: (system: ParticleSystem, node: THREE.Object3D) => void): void;
}

interface Entry { system: ParticleSystem; h: number; seen: number }

export class WorldParticleAdopter {
  private manager: WorldParticleManager | null = null;
  /** The adopted systems, walked by index (a frame allocates nothing). */
  private readonly entries: Entry[] = [];
  private readonly bySystem = new Map<ParticleSystem, Entry>();
  /** Systems acgl2 cannot or will not draw: asked once per manager, three keeps them. Replaced whenever the manager changes or is released (a new manager may take what the last refused). */
  private declined = new WeakSet<ParticleSystem>();
  private epoch = 0;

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
    this.declined = new WeakSet<ParticleSystem>();
    this.manager = null;
  }

  /** Systems acgl2 holds a handle for (probes, tests). */
  get adoptedCount(): number { return this.entries.length; }

  private readonly visit = (system: ParticleSystem, node: THREE.Object3D): void => {
    const m = this.manager;
    if (m === null || system.isDisposed) return;
    let e = this.bySystem.get(system);
    if (e === undefined) {
      if (this.declined.has(system)) return;
      const src = system.adoptionSource;
      const h = src === null ? 0 : m.adopt(src.info, src.sim, system.inLandCell);
      if (h === 0) { this.declined.add(system); return; }
      e = { system, h, seen: 0 };
      this.entries.push(e);
      this.bySystem.set(system, e);
      system.setExternalDraw(true);
    }
    e.seen = this.epoch;
    // Drawn: its owner shows it (a hidden static, a suspended object) and the system's own rule (ShouldDrawParticles, the view freeze) has not degraded it out.
    m.setAdoptedDrawn(e.h, node.visible && !system.isDegradedOut, system.inLandCell);
  };
}
