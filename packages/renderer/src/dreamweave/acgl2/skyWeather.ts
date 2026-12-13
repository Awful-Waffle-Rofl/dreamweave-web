/**
 * acgl2 sky weather (A4.5b): the emitters of the sky's SETUP objects (rain and snow script carriers) are drawn by acgl2 while it draws the sky.
 *
 * Retail: a sky Setup object is a physics object in the sky cell (`GameSky::MakeObject @ 00506ee0`); its DefaultScript's CreateParticle hooks build emitters on it
 * (`CPhysicsObj::create_particle_emitter @ 0050f360`) and `GameSky::Draw @ 00506ff0` draws them with the sky: depth ALWAYS, no depth write, before the world or, for
 * `props & 1`, after it (and then only while the player is outside AND weather is enabled; acgl2's `drawSky` applies that gate to the after-world layer). acgl2 draws a
 * pass's emitters after that pass's sky objects; where retail draws a pass-0 emitter relative to the objects is NOT established (an emitter's parts go to the object's cell
 * list through `CPhysicsObj::AddPartToShadowCells @ 00510e00`, and where the before-sky cell's list is drawn was not traced). Its frame is `GameSky::UpdatePosition @ 00506dd0`: (0, 0, 0) of the viewer's landblock, or, for a weather object (`props & 4`),
 * the viewer's origin (z -120 unless `props & 8`); a particle keeps the position it was born at. That is `skyObjectFrameRaw`, and it is what this file feeds acgl2: the
 * DreamWeave follow of the sky domes (owner ruling 2026-12-02) does not apply to weather in acgl2 (owner ruling 2026-12-13: weather follows retail).
 *
 * Three's script player keeps the scripts (the sounds, the thunder cycle, the StopParticle / DestroyParticle hooks); only the emitter is built here, through
 * `PhysicsScriptDeps.skyEmitterSink`, and three builds nothing for it. This class keeps each carrier's world matrix current for acgl2 and steps the two SKY layers.
 * STEP OWNER: this class steps only `target.skyParticles` (each layer once per frame, only while a carrier exists); it never calls the main manager's `update`, so the
 * world's particle feed stays the single owner of the world emitters' step and a later feed cannot double-step them.
 * When acgl2 is not drawing the sky at the moment an emitter is created (an Enhanced sky layer is on, `threeSky`, acgl2 off) the sink declines and three's own emitter is built.
 */
import type * as THREE from 'three';
import type { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import { skyObjectFrameRaw, type SkyObjectFrameRaw } from '@ac/world-geom';
import type { ParticleSystem } from '../../effects/ParticleSystem.js';

/** The slice of the acgl2 instance this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyWeatherTarget {
  startSkyParticle?(afterWorld: boolean, emitterInfo: number | ParticleEmitterInfo, matrix: ArrayLike<number>, offset: { x: number; y: number; z: number } | null): number;
  readonly particles?: { stop(h: number): boolean; destroy(h: number): boolean; emitterOf(h: number): unknown } | null;
  /** The two sky layers (before the world, after it): the only particle objects this class steps. */
  readonly skyParticles?: readonly { update(dt: number): void }[] | null;
}

interface Carrier { anchor: THREE.Object3D; matrix: Float64Array; props: number; handles: number[] }

const SCRATCH: SkyObjectFrameRaw = { cellX: 0, cellY: 0, cellZ: 0, localX: 0, localY: 0, localZ: 0 };

export class SkyWeatherEmitters {
  private target: SkyWeatherTarget | null = null;
  private active = false;
  private lastNowMs = -1;
  /** The sink's lookup by anchor; `list` is what `frame` walks (by index, so a frame allocates nothing). */
  private readonly byAnchor = new Map<THREE.Object3D, Carrier>();
  private readonly list: Carrier[] = [];

  /** The script player's `skyEmitterSink`: the emitter goes to acgl2 while acgl2 is drawing the sky, else null (three builds its own). */
  readonly sink = (anchor: THREE.Object3D, info: ParticleEmitterInfo, offset: { x: number; y: number; z: number }): ParticleSystem | null => {
    const t = this.target;
    if (!t || !this.active || !t.startSkyParticle || !t.particles) return null;
    const props = Number(anchor.userData.skyProps ?? 0) >>> 0;
    let c = this.byAnchor.get(anchor);
    if (!c) { c = { anchor, matrix: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), props, handles: [] }; this.byAnchor.set(anchor, c); this.list.push(c); }
    const h = t.startSkyParticle((props & 1) !== 0, info, c.matrix, offset);
    if (h === 0) return null; // acgl2 builds none (no hardware GfxObj): three's emitter is no better off, but it stays the one answer
    c.handles.push(h);
    return this.handleFor(h, c);
  };

  /** Once per acgl2 frame, before `beginFrame`: the carriers' retail frames from the camera, then acgl2's particle step. `skyDrawn` = acgl2 draws the sky objects this frame. */
  frame(target: SkyWeatherTarget, camera: ArrayLike<number>, nowMs: number, skyDrawn: boolean): void {
    this.target = target;
    this.active = skyDrawn;
    const dt = this.lastNowMs < 0 ? 0 : Math.max(0, (nowMs - this.lastNowMs) * 0.001);
    this.lastNowMs = nowMs;
    const live = target.particles;
    const list = this.list;
    // Backwards, so a swap-remove puts an already-visited carrier into the freed slot.
    for (let i = list.length - 1; i >= 0; i--) {
      const c = list[i];
      if (!c.anchor.parent && c.handles.length === 0) { this.removeCarrier(i); continue; }
      const f = skyObjectFrameRaw(c.props, camera[0], camera[1], camera[2], SCRATCH);
      c.matrix[12] = f.cellX + f.localX; c.matrix[13] = f.cellY + f.localY; c.matrix[14] = f.cellZ + f.localZ;
      const hs = c.handles;
      if (live) for (let j = hs.length - 1; j >= 0; j--) if (live.emitterOf(hs[j]) === undefined) removeAt(hs, j);
    }
    const layers = target.skyParticles;
    if (layers && list.length > 0 && dt > 0) for (let i = 0; i < layers.length; i++) layers[i].update(dt);
  }

  private removeCarrier(i: number): void {
    const list = this.list;
    this.byAnchor.delete(list[i].anchor);
    removeAt(list, i);
  }

  /** acgl2 is off or failed: the emitters it held are gone with it, and the sink declines until the next frame. */
  release(): void {
    this.target = null;
    this.active = false;
    this.lastNowMs = -1;
    this.byAnchor.clear();
    this.list.length = 0;
  }

  /** The carriers the host keeps a matrix for (tests). */
  get carrierCount(): number { return this.list.length; }

  private handleFor(h: number, c: Carrier): ParticleSystem {
    const owner = this;
    let disposed = false;
    const object3D = { visible: true, parent: null as unknown };
    const handle = {
      acgl2Handle: h,
      stop(): void { owner.target?.particles?.stop(h); },
      get isDone(): boolean { return disposed || !owner.target?.particles || owner.target.particles.emitterOf(h) === undefined; },
      get isDisposed(): boolean { return disposed; },
      object3D,
      rebindParent(): void { /* a sky carrier is never rebuilt */ },
      releaseAcgl2(): void { if (disposed) return; disposed = true; removeValue(c.handles, h); owner.target?.particles?.destroy(h); },
    };
    return handle as unknown as ParticleSystem;
  }
}

/** Swap-remove: the last element takes slot `i` (order is not kept; nothing here depends on it). */
function removeAt<T>(a: T[], i: number): void {
  const last = a.length - 1;
  if (i !== last) a[i] = a[last];
  a.pop();
}

function removeValue(a: number[], v: number): void {
  const i = a.indexOf(v);
  if (i >= 0) removeAt(a, i);
}
