/**
 * The renderer path of the @ac/world-geom particle kinematics golden: one emitter case through one scenario, driven through
 * the real ParticleSystem (three.js side, fallback sprite) with Math.random replaced by the case's seeded stream.
 * Shared by the generator (tools/wg-particle-golden-gen.ts) and the test (tests/verify-world-geom-particle-kinematics.ts).
 */
import * as THREE from 'three';
import { ParticleSystem, type ParticleFrameSource } from '../../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx } from '../../packages/renderer/src/effects/ParticleGfx.js';
import type { ParticleEmitterInfo } from '../../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import {
  CELL_THREE, Digest, HOOK_OFFSET, MAX_DEGRADE_DISTANCE, framePose, seedOf, viewerFor, withSeededRandom,
  syntheticEmitters, type EmitterInfo, type Scenario,
} from './worldGeomParticleGrids.js';

/**
 * The goldens were recorded from the ORIGINAL ParticleSystem, whose construction drew this many numbers from the seeded stream (three.js UUIDs of its materials, meshes, geometry
 * and groups) before the first emission. The ParticleSystem no longer builds those (C5a), so `runRenderer` burns the difference first: the simulation then sees the same stream.
 */
export const GOLDEN_CONSTRUCTION_DRAWS = 24;
let topUp: number | null = null;

export function runRenderer(emitterName: string, info: EmitterInfo, sc: Scenario): string {
  topUp ??= GOLDEN_CONSTRUCTION_DRAWS - constructionDraws();
  const burn = topUp;
  return withSeededRandom(seedOf(`${emitterName}/${sc.name}`), () => {
    for (let i = burn; i > 0; i--) Math.random();
    let step = 0;
    const frame: ParticleFrameSource | undefined = sc.framed ? {
      getFrame(pos, quat) {
        if (step >= sc.goneAt) return false;
        const f = framePose(step);
        pos.x = f.pos[0]; pos.y = f.pos[1]; pos.z = f.pos[2];
        quat.x = f.quat[0]; quat.y = f.quat[1]; quat.z = f.quat[2]; quat.w = f.quat[3];
        return true;
      },
      offset: HOOK_OFFSET,
      cellOrigin(out) { out.x = CELL_THREE.x; out.y = CELL_THREE.y; out.z = CELL_THREE.z; },
    } : undefined;
    const gfx = fallbackParticleGfx(1);
    gfx.degrades = [{ ...gfx.degrades[0], maxDist: MAX_DEGRADE_DISTANCE }];
    const sys = new ParticleSystem(info as ParticleEmitterInfo, 0xffffff, { gfx }, frame);
    const view = sc.name.endsWith('far');
    const d = new Digest();
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const readout = {
      get activeCount() { return sys.activeCount; },
      get totalEmitted() { return sys.totalEmittedCount; },
      get numParticles() { return sys.numParticles; },
      get stopped() { return sys.isStopped; },
      get done() { return sys.isDone; },
      read(i: number, o: number[]) {
        sys.positionAt(i, p); sys.orientationAt(i, q);
        o[0] = p.x; o[1] = p.y; o[2] = p.z; o[3] = sys.scaleAt(i); o[4] = sys.alphaAt(i);
        o[5] = q.x; o[6] = q.y; o[7] = q.z; o[8] = q.w;
      },
    };
    d.step(readout);
    for (step = 1; step <= sc.steps; step++) {
      const far = sc.far(step);
      if (view) { const v = viewerFor(far, sc.framed); sys.setView({ viewer: new THREE.Vector3(v.x, v.y, v.z) }); }
      sys.update(sc.dt);
      if (view && sys.isDegradedOut !== far) throw new Error(`${emitterName}/${sc.name} step ${step}: degraded-out ${sys.isDegradedOut}, scheduled ${far}`);
      d.step(readout);
    }
    sys.dispose();
    return d.result();
  });
}

/**
 * How many random draws constructing a ParticleSystem (and its fallback sprite geometry) takes BEFORE its first emission: three.js generates a UUID for each
 * geometry and group it builds, from Math.random, so in the renderer path they sit in front of the sim's draws on the same seeded stream. Measured with
 * a counting stub and no initial burst, so it is the count for any emitter (the draws are independent of the emitter's data). `runRenderer` tops it up to
 * GOLDEN_CONSTRUCTION_DRAWS; the pure path burns GOLDEN_CONSTRUCTION_DRAWS.
 */
export function constructionDraws(): number {
  const orig = Math.random;
  let n = 0;
  Math.random = () => { n++; return 0.5; };
  try {
    const info = { ...syntheticEmitters()[0].info, initialParticles: 0 };
    const gfx = fallbackParticleGfx(1);
    new ParticleSystem(info as ParticleEmitterInfo, 0xffffff, { gfx }).dispose();
  } finally { Math.random = orig; }
  return n;
}
