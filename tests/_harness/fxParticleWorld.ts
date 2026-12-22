/**
 * A world for the distance rule P7 particle tests: adopted emitters (the real `SpellEffects` / `ParticleSystem`, which decides whether an emitter is drawn, and the real
 * `WorldParticleAdopter` handing that to acgl2's `Particles`, which picks each particle's degrade level) on the fake-GL rig, with a three-level degrade chain whose levels are three
 * different arena meshes (so the level a particle got is readable from the emitter's run counts).
 *
 * The chain: level 0 below 20 m, level 1 below 40 m, level 2 beyond; with the frame's degrade distance 0 and bias 0 these are the distances themselves. The emitter's own degrade
 * distance (get_max_degrade_distance: the second-to-last level's max_dist) is 60 m. Particle distance (the 2-D switch to the emitter's own distance) is out of reach, so every particle
 * reads its own distance unless a test asks otherwise.
 */
import { Particles, particleHostOf, PIPE_MESH_ALPHA, type ModelLib, type ParticleFrameInput } from '../../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import type { ParticleFrameSource, ParticleView } from '../../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx } from '../../packages/renderer/src/effects/ParticleGfx.js';
import { SpellEffects } from '../../packages/renderer/src/effects/SpellEffects.js';
import { WorldParticleAdopter } from '../../packages/renderer/src/dreamweave/acgl2/worldParticles.js';
import { addChain, addMesh, makeRec, rig } from './acgl2WorldRig.ts';

export const HW = 0x01000777;
export const BIG = 3.4028234663852886e38;
/** The degrade chain: 20 m / 40 m level edges, the emitter drawn out to 60 m. */
export const degrees = (max = 60, ideal1 = 40) => [
  { gfxObjId: 1, degradeMode: 1, minDist: 0, idealDist: 20, maxDist: 20 },
  { gfxObjId: 2, degradeMode: 1, minDist: 20, idealDist: ideal1, maxDist: max },
  { gfxObjId: 3, degradeMode: 1, minDist: ideal1, idealDist: BIG, maxDist: BIG },
];
export const DEG = degrees();
export const EMITTER_MAX_M = 60;

/** Still particles at the emitter, no randomness, and a long life so they stay. */
export function emitterInfo(over: Record<string, unknown> = {}): ParticleEmitterInfo {
  return {
    id: 0x32000001, emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 3, initialParticles: 3, totalParticles: 0, totalSeconds: 0, lifespan: 1e9, lifespanRand: 0,
    offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
    startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: HW, gfxObjId: 0,
    ...over,
  } as unknown as ParticleEmitterInfo;
}

export interface Decision { drawn: boolean; level: number }

export interface ParticleWorld {
  p: Particles;
  fx: SpellEffects;
  view: ParticleView;
  /** One frame: the character at `char` (null: no anchor, the camera measures), the camera at `cam`. Returns what emitter `which` got. */
  step(char: readonly [number, number, number] | null, cam: readonly [number, number, number], which?: number): Decision;
  /** `step` without the simulation's own update (the adopter's walk and acgl2's layout only): the part of a frame this feature changes, for the allocation probe. */
  lay(char: readonly [number, number, number] | null, cam: readonly [number, number, number]): void;
  /** The emitter's system (hide it with `handle.visible = false` for a frame). */
  system(which?: number): { visible: boolean };
  /** What the last frame decided (one emitter in the world). */
  decision(which?: number): Decision;
}

/** Emitters at the given render-axes positions (x, up, z), all still. */
export function particleWorld(emitters: ReadonlyArray<readonly [number, number, number]>, opts: { particleDistance2dSq?: number; info?: Record<string, unknown>; inLandCell?: boolean; maxDist?: number; ideal1?: number } = {}): ParticleWorld {
  const r = rig();
  const meshes = [0, 1, 2].map(() => addMesh(r, [PIPE_MESH_ALPHA]));
  const deg = degrees(opts.maxDist, opts.ideal1);
  const rec = makeRec(HW, [addChain(r, meshes, deg as never)]);
  const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: (id: number) => (id === HW ? rec : null), retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
  const p = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  const fx = new SpellEffects();
  const view: ParticleView = { viewer: { x: 0, y: 0, z: 0 } };
  fx.setParticleView(view);
  const adopter = new WorldParticleAdopter(fx);
  for (const e of emitters) {
    const src: ParticleFrameSource = {
      offset: { x: 0, y: 0, z: 0 },
      getFrame(pos, quat) { pos.x = e[0]; pos.y = e[1]; pos.z = e[2]; quat.x = 0; quat.y = 0; quat.z = 0; quat.w = 1; return true; }, // the renderer's axes (y up)
      inLandCell: () => opts.inLandCell === true,
    };
    fx.spawnParticleEffect(emitterInfo(opts.info), { x: 0, y: 0, z: 0 }, undefined, { gfx: { ...fallbackParticleGfx(1), degrades: deg as never } } as never, { frameSource: src });
  }
  const camPos = new Float64Array(3), charPos = new Float64Array(3);
  const pd = opts.particleDistance2dSq ?? 1e12;
  const decision = (which = 0): Decision => {
    const s = (p as unknown as { slots: Array<{ count: Int32Array }> }).slots[which];
    const drawn = p.stats.instances > 0; // read it with ONE emitter in the world: a skipped emitter's run counts are not cleared
    return { drawn, level: drawn ? s.count.findIndex((c) => c > 0) : -1 };
  };
  const frameIn: ParticleFrameInput = { cameraPos: camPos, degMul: 0, degradeDistance: 0, particleDistance2dSq: pd }; // one object, rewritten per frame: a literal per frame would be the harness's allocation
  const lay = (char: readonly [number, number, number] | null, cam: readonly [number, number, number]): void => {
    camPos[0] = cam[0]; camPos[1] = cam[1]; camPos[2] = cam[2];
    view.viewer.x = cam[0]; view.viewer.y = cam[1]; view.viewer.z = cam[2];
    if (char) { charPos[0] = char[0]; charPos[1] = char[1]; charPos[2] = char[2]; view.anchor = charPos; } else view.anchor = undefined;
    adopter.frame(p);
    frameIn.anchorChar = char ? charPos : undefined;
    p.beginFrame(frameIn);
  };
  const step: ParticleWorld['step'] = (char, cam, which = 0) => {
    // the host's order: the view is written, the simulation updates against it, then the adopter and acgl2 lay out
    camPos[0] = cam[0]; camPos[1] = cam[1]; camPos[2] = cam[2];
    view.viewer.x = cam[0]; view.viewer.y = cam[1]; view.viewer.z = cam[2];
    if (char) { charPos[0] = char[0]; charPos[1] = char[1]; charPos[2] = char[2]; view.anchor = charPos; } else view.anchor = undefined;
    fx.update(1 / 60);
    lay(char, cam);
    return decision(which);
  };
  // Warm up with no anchor and the viewer standing at each emitter in turn: the systems spawn their particles (a frozen emitter spawns none) and acgl2 adopts them and takes their first `drawn`.
  // The unanchored frames leave every band memory unknown, so the first anchored frame of a test is a first sight.
  for (const e of emitters) for (let i = 0; i < 4; i++) step(null, [e[0] - 5, e[1] + 1.5, e[2]]);
  const system = (which = 0): { visible: boolean } => (fx as unknown as { activeParticleSystems: Array<{ parent: { visible: boolean } }> }).activeParticleSystems[which].parent; // the owner node the adopter reads as `visible`
  return { p, fx, view, step, lay, decision, system };
}
