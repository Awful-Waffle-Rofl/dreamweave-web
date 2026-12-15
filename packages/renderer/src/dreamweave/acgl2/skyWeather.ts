/**
 * acgl2 sky weather (A4.5b): the emitters of the sky's SETUP objects (rain and snow script carriers) are drawn by acgl2 while it draws the sky.
 *
 * Retail: a sky Setup object is a physics object in the sky cell (`GameSky::MakeObject @ 00506ee0`); its DefaultScript's CreateParticle hooks build emitters on it
 * (`CPhysicsObj::create_particle_emitter @ 0050f360`) and `GameSky::Draw @ 00506ff0` draws them with the sky: depth ALWAYS, no depth write, before the world or, for
 * `props & 1`, after it (and then only while the player is outside AND weather is enabled; acgl2's `drawSky` applies that gate to the after-world layer). acgl2 draws a
 * pass's emitters after that pass's sky objects; where retail draws a pass-0 emitter relative to the objects is NOT established (an emitter's parts go to the object's cell
 * list through `CPhysicsObj::AddPartToShadowCells @ 00510e00`, and where the before-sky cell's list is drawn was not traced). Its frame is `GameSky::UpdatePosition @ 00506dd0`: (0, 0, 0) of the viewer's landblock, or, for a weather object (`props & 4`),
 * the viewer's origin (z -120 unless `props & 8`); a particle keeps the position it was born at. That is `skyObjectFrameRaw`, and it is what this file feeds acgl2 for a
 * weather carrier (owner ruling 2026-12-13: weather follows retail). A NON-weather carrier (the always-on sky particle spawner, Setup 0x2000714, props 0) takes the DreamWeave
 * follow of the sky domes (owner ruling 2026-12-02) when `follow()` says so, exactly as acgl2's own sky objects (world-geom skyFrame.ts `placeIn`) and three's Setup anchors
 * (skyFollow.ts `followViewerFrame`) do: under the viewer horizontally, height 0. Left at the landblock corner it sat up to ~270 m off the viewer, and its big faint sheets
 * then crossed the view as a wide diagonal smear the reference build never drew.
 *
 * Three's script player keeps the scripts (the sounds, the thunder cycle, the StopParticle / DestroyParticle hooks); only the emitter is built here, through
 * `PhysicsScriptDeps.skyEmitterSink`, and three builds nothing for it. This class keeps each carrier's world matrix current for acgl2 and steps the two SKY layers.
 * STEP OWNER: this class steps only `target.skyParticles` (each layer once per frame, only while a carrier exists); it never calls the main manager's `update`, so the
 * world's particle feed stays the single owner of the world emitters' step and a later feed cannot double-step them.
 * When acgl2 cannot start the emitter at the moment it is created (before its first frame, while it is not drawing the sky, after `release`) the sink still takes it: the
 * emitter waits, with its anchor, info and offset, and `frame` starts it the first frame acgl2 draws the sky (a carrier starts its scripts once per window, so a declined
 * emitter would never come back, and three draws no particles). A `release` puts the emitters acgl2 held back to waiting the same way.
 */
import type { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import { skyObjectFrameRaw, type SkyObjectFrameRaw } from '@ac/world-geom';
import { ParticleNode, type ParticleSystem } from '../../effects/ParticleSystem.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { skyAnchorInfo } from '../../effects/SkyAnchors.js';

/** The slice of the acgl2 instance this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyWeatherTarget {
  startSkyParticle?(afterWorld: boolean, emitterInfo: number | ParticleEmitterInfo, matrix: ArrayLike<number>, offset: { x: number; y: number; z: number } | null): number;
  readonly particles?: { stop(h: number): boolean; destroy(h: number): boolean; emitterOf(h: number): unknown } | null;
  /** The two sky layers (before the world, after it): the only particle objects this class steps. */
  readonly skyParticles?: readonly { update(dt: number): void }[] | null;
}

/** The sky object a carrier follows: the script player's anchor for a SETUP sky object (a record of effects/SkyAnchors, whose `props` this file reads and whose `alive` says it is still in the sky). */
type SkyAnchorNode = ObjectRecord;

interface Carrier { anchor: SkyAnchorNode; matrix: Float64Array; props: number; handles: number[] }

/** What the script player holds for a sky emitter: acgl2's handle `h` (0 while the emitter waits for acgl2), and what restarts it. */
interface SkyHandle {
  h: number;
  readonly anchor: SkyAnchorNode;
  readonly info: ParticleEmitterInfo;
  readonly offset: { x: number; y: number; z: number };
  carrier: Carrier | null;
  /** Stopped, destroyed, or acgl2 built nothing for it: it is never (re)started. */
  ended: boolean;
  disposed: boolean;
}

const SCRATCH: SkyObjectFrameRaw = { cellX: 0, cellY: 0, cellZ: 0, localX: 0, localY: 0, localZ: 0 };

export class SkyWeatherEmitters {
  /**
   * `follow`: the DreamWeave edition's smooth-follow sky; a non-weather carrier then sits under the viewer (see the header). Required, with no default, so the host cannot drop it:
   * main.ts passes `skyFollowEdition` (skySource.ts), the one switch the sky input's `follow` reads too.
   */
  constructor(private readonly follow: () => boolean) {}

  private target: SkyWeatherTarget | null = null;
  private active = false;
  private lastNowMs = -1;
  /** The viewer of the last `frame` (a carrier made between frames is framed from it). */
  private readonly camera = new Float64Array(3);
  /** The sink's lookup by anchor; `list` is what `frame` walks (by index, so a frame allocates nothing). */
  private readonly byAnchor = new Map<SkyAnchorNode, Carrier>();
  private readonly list: Carrier[] = [];

  /** The emitters waiting for acgl2 (see the header): started by `frame` when acgl2 draws the sky. */
  private readonly pending: SkyHandle[] = [];
  /** The started emitters by acgl2 handle (what `release` puts back to waiting). */
  private readonly byHandle = new Map<number, SkyHandle>();

  /** The script player's `skyEmitterSink`: the emitter goes to acgl2 now, or waits for it; null only when acgl2 builds nothing for it (three's emitter is no better off). */
  readonly sink = (anchor: SkyAnchorNode, info: ParticleEmitterInfo, offset: { x: number; y: number; z: number }): ParticleSystem | null => {
    const sh: SkyHandle = { h: 0, anchor, info, offset: { x: offset.x, y: offset.y, z: offset.z }, carrier: null, ended: false, disposed: false };
    if (this.canStart()) {
      if (!this.start(sh)) return null;
    } else {
      this.pending.push(sh);
    }
    return this.handleFor(sh);
  };

  private canStart(): boolean {
    const t = this.target;
    return !!t && this.active && !!t.startSkyParticle && !!t.particles;
  }

  /** Start `sh` in acgl2 on its carrier; false when acgl2 built none (no hardware GfxObj). Needs `canStart()`. */
  private start(sh: SkyHandle): boolean {
    const t = this.target!;
    const anchorInfo = skyAnchorInfo(sh.anchor);
    if (anchorInfo === undefined || !anchorInfo.alive) { sh.ended = true; return false; } // the anchor was released (its day group was rebuilt) while this emitter waited: it has no carrier to ride
    const props = anchorInfo.props >>> 0;
    let c = this.byAnchor.get(sh.anchor);
    if (!c) {
      c = { anchor: sh.anchor, matrix: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), props, handles: [] };
      // Framed before the emitter starts: its initial burst (InitEnd) reads this matrix, and an identity one would put those particles at the world origin, kilometres off.
      this.place(c, this.camera, this.follow());
      this.byAnchor.set(sh.anchor, c); this.list.push(c);
    }
    const h = t.startSkyParticle!((props & 1) !== 0, sh.info, c.matrix, sh.offset);
    if (h === 0) { sh.ended = true; return false; }
    sh.h = h;
    sh.carrier = c;
    c.handles.push(h);
    this.byHandle.set(h, sh);
    return true;
  }

  /** Once per acgl2 frame, before `beginFrame`: the carriers' retail frames from the camera, then acgl2's particle step. `skyDrawn` = acgl2 draws the sky objects this frame. */
  frame(target: SkyWeatherTarget, camera: ArrayLike<number>, nowMs: number, skyDrawn: boolean): void {
    this.target = target;
    this.active = skyDrawn;
    this.camera[0] = camera[0]; this.camera[1] = camera[1]; this.camera[2] = camera[2];
    const dt = this.lastNowMs < 0 ? 0 : Math.max(0, (nowMs - this.lastNowMs) * 0.001);
    this.lastNowMs = nowMs;
    if (this.pending.length > 0 && this.canStart()) this.startPending();
    const live = target.particles;
    const list = this.list;
    const follow = list.length > 0 && this.follow();
    // Backwards, so a swap-remove puts an already-visited carrier into the freed slot.
    for (let i = list.length - 1; i >= 0; i--) {
      const c = list[i];
      if (skyAnchorInfo(c.anchor)?.alive !== true && c.handles.length === 0) { this.removeCarrier(i); continue; }
      this.place(c, camera, follow);
      const hs = c.handles;
      if (live) for (let j = hs.length - 1; j >= 0; j--) if (live.emitterOf(hs[j]) === undefined) { this.byHandle.delete(hs[j]); removeAt(hs, j); }
    }
    const layers = target.skyParticles;
    if (layers && list.length > 0 && dt > 0) for (let i = 0; i < layers.length; i++) layers[i].update(dt);
  }

  /** The carrier's frame for a viewer at `camera`: the DreamWeave follow for a non-weather carrier (world-geom skyFrame.ts `placeIn`), else the retail frame. */
  private place(c: Carrier, camera: ArrayLike<number>, follow: boolean): void {
    if (follow && (c.props & 0x4) === 0) { c.matrix[12] = camera[0]; c.matrix[13] = 0; c.matrix[14] = camera[2]; return; }
    const f = skyObjectFrameRaw(c.props, camera[0], camera[1], camera[2], SCRATCH);
    c.matrix[12] = f.cellX + f.localX; c.matrix[13] = f.cellY + f.localY; c.matrix[14] = f.cellZ + f.localZ;
  }

  private removeCarrier(i: number): void {
    const list = this.list;
    this.byAnchor.delete(list[i].anchor);
    removeAt(list, i);
  }

  /** The waiting emitters start (oldest first); one acgl2 builds nothing for ends. */
  private startPending(): void {
    const q = this.pending.splice(0, this.pending.length);
    for (const sh of q) if (!sh.ended && !sh.disposed) this.start(sh);
  }

  /** acgl2 is off or failed: the emitters it held are gone with it. The ones still running wait for the next frames, started again (a carrier starts its scripts once per window). */
  release(): void {
    const t = this.target;
    for (const c of this.list) {
      const hs = c.handles;
      for (let j = 0; j < hs.length; j++) {
        const sh = this.byHandle.get(hs[j]);
        if (!sh || sh.ended || sh.disposed || !t?.particles || t.particles.emitterOf(hs[j]) === undefined) continue;
        sh.h = 0; sh.carrier = null; this.pending.push(sh);
      }
    }
    this.byHandle.clear();
    this.target = null;
    this.active = false;
    this.lastNowMs = -1;
    this.byAnchor.clear();
    this.list.length = 0;
  }

  /** The carriers the host keeps a matrix for (tests). */
  get carrierCount(): number { return this.list.length; }

  private handleFor(sh: SkyHandle): ParticleSystem {
    const owner = this;
    const node = new ParticleNode();
    const handle = {
      get acgl2Handle(): number { return sh.h; },
      stop(): void {
        if (sh.h !== 0) owner.target?.particles?.stop(sh.h);
        else owner.endPending(sh); // it never started: no particle was ever born, so a stop is an end
        sh.ended = true;
      },
      get isDone(): boolean { return sh.disposed || sh.ended && sh.h === 0 || (sh.h !== 0 && (!owner.target?.particles || owner.target.particles.emitterOf(sh.h) === undefined)); },
      get isDisposed(): boolean { return sh.disposed; },
      handle: node,
      rebindParent(): void { /* a sky carrier is never rebuilt */ },
      releaseAcgl2(): void {
        if (sh.disposed) return;
        sh.disposed = true;
        if (sh.h !== 0) { owner.byHandle.delete(sh.h); if (sh.carrier) removeValue(sh.carrier.handles, sh.h); owner.target?.particles?.destroy(sh.h); } else owner.endPending(sh);
      },
    };
    return handle as unknown as ParticleSystem;
  }

  private endPending(sh: SkyHandle): void {
    const i = this.pending.indexOf(sh);
    if (i >= 0) removeAt(this.pending, i);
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
