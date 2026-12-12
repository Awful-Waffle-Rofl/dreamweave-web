/**
 * acgl2 particles (A4.4), the simulation side: the acgl2 `ParticleEmitter` (the host seam over the shared `@ac/world-geom` ParticleEmitterSim) driven through
 * the same scenarios as the three.js ParticleSystem is pinned with (tests/_harness/worldGeomParticleGrids.ts) must reproduce the SAME digests.
 *
 * The pinned values in tests/_harness/worldGeomParticleGoldenValues.ts were recorded from the ORIGINAL three.js ParticleSystem (tools/wg-particle-golden-gen.ts),
 * never from code under test: this test only reads them. A digest folds in, after every update, the live count, the counters, the stopped / done flags and
 * every live particle's Float32 position, scale, opacity and orientation. So equality here means the acgl2 path (frame read incl. the landblock cell, the
 * advance / refresh / step order, the degraded-out branch, a vanished parent) is the same simulation the three.js renderer runs today.
 *
 *  - Hand-built emitters (every particle type 0..13 under four spawn / lifetime shapes) always run.
 *  - Real emitters sampled from portal.dat need the dat (ACJS_DAT_DIR) and skip without.
 * Mutation probes (below) show the digest moves when the frame read or the update order is altered.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { ParticleEmitter, PARENT_GONE, PARENT_POSED, type ParentFrame, type ParentState } from '../packages/acgl2/src/particles/ParticleEmitter.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import * as G from './_harness/worldGeomParticleGrids.js';
import { REAL_PARTICLE_GOLDEN, SYNTH_PARTICLE_GOLDEN } from './_harness/worldGeomParticleGoldenValues.js';

/** The goldens were recorded with the three.js renderer's constructor taking 24 draws (its UUIDs) from the seeded stream ahead of the first emission. */
const CONSTRUCTION_DRAWS = 24;

type Hook = { frameShift?: boolean; skipRefresh?: boolean };

/** The acgl2 path: ParticleEmitter with a parent reader, the scenario's schedule. */
function runAcgl2(name: string, info: G.EmitterInfo, sc: G.Scenario, hook: Hook = {}): string {
  const rng = G.mulberry32(G.seedOf(`${name}/${sc.name}`));
  for (let i = CONSTRUCTION_DRAWS; i > 0; i--) rng();
  let step = 0;
  const parent = sc.framed
    ? (out: ParentFrame): ParentState => {
      if (step >= sc.goneAt) return PARENT_GONE;
      const f = G.framePose(hook.skipRefresh ? 0 : step);
      out.pos[0] = f.pos[0]; out.pos[1] = f.pos[1]; out.pos[2] = f.pos[2] + (hook.frameShift ? 0.001 : 0);
      out.quat[0] = f.quat[0]; out.quat[1] = f.quat[1]; out.quat[2] = f.quat[2]; out.quat[3] = f.quat[3];
      out.cell[0] = G.CELL_THREE.x; out.cell[1] = G.CELL_THREE.y; out.cell[2] = G.CELL_THREE.z;
      return PARENT_POSED;
    }
    : null;
  const e = new ParticleEmitter(info, rng, sc.framed ? G.HOOK_OFFSET : null, parent);
  e.start();
  const sim = e.sim;
  const d = new G.Digest();
  const readout: G.Readout = {
    get activeCount() { return sim.particles.length; },
    get totalEmitted() { return sim.totalEmitted; },
    get numParticles() { return sim.numParticles; },
    get stopped() { return sim.stopped; },
    get done() { return sim.isDone; },
    read(i, o) {
      o[0] = sim.positions[i * 3]; o[1] = sim.positions[i * 3 + 1]; o[2] = sim.positions[i * 3 + 2];
      o[3] = sim.scales[i]; o[4] = sim.alphas[i];
      o[5] = sim.quats[i * 4]; o[6] = sim.quats[i * 4 + 1]; o[7] = sim.quats[i * 4 + 2]; o[8] = sim.quats[i * 4 + 3];
    },
  };
  d.step(readout);
  for (step = 1; step <= sc.steps; step++) {
    e.update(sc.dt, !sc.far(step));
    d.step(readout);
  }
  return d.result();
}

describe('acgl2 ParticleEmitter - hand-built emitters reproduce the three.js goldens', () => {
  const cases = G.syntheticEmitters();
  for (const c of cases) {
    for (const sc of G.SCENARIOS) {
      const key = G.caseKey(c.name, sc.name);
      it(`${key}: matches the pinned digest`, () => {
        expect(runAcgl2(c.name, c.info, sc)).toBe(SYNTH_PARTICLE_GOLDEN[key]);
      });
    }
  }

  it('mutation probes: a shifted frame, a frame that is never refreshed, and a skipped draw each move the digest', () => {
    const c = cases.find((x) => x.name === 'synth:t4:short-local')!;
    const sc = G.SCENARIOS.find((x) => x.name === 'framed')!;
    const key = G.caseKey(c.name, sc.name);
    expect(runAcgl2(c.name, c.info, sc)).toBe(SYNTH_PARTICLE_GOLDEN[key]); // the control: unmutated is the golden
    expect(runAcgl2(c.name, c.info, sc, { frameShift: true })).not.toBe(SYNTH_PARTICLE_GOLDEN[key]);
    expect(runAcgl2(c.name, c.info, sc, { skipRefresh: true })).not.toBe(SYNTH_PARTICLE_GOLDEN[key]);
    // The far scenario takes the degraded-out branch: running it as a drawn emitter must differ from the pinned one.
    const far = G.SCENARIOS.find((x) => x.name === 'bare-far')!;
    const fk = G.caseKey(c.name, far.name);
    const near: G.Scenario = { ...far, far: () => false };
    expect(runAcgl2(c.name, c.info, far)).toBe(SYNTH_PARTICLE_GOLDEN[fk]);
    expect(runAcgl2(c.name, c.info, near)).not.toBe(SYNTH_PARTICLE_GOLDEN[fk]);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('acgl2 ParticleEmitter - real portal.dat emitters reproduce the three.js goldens', () => {
  let portal: DatDatabase;
  const ids = (): string[] => [...new Set(Object.keys(REAL_PARTICLE_GOLDEN).map((k) => k.slice(0, k.indexOf('/'))))];
  const load = (name: string): G.EmitterInfo => new ParticleEmitterInfo(new DatReader(portal.getFileData(parseInt(name.slice(5), 16))!));
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });

  it('every pinned real emitter matches in every scenario', () => {
    const names = ids();
    expect(names.length).toBeGreaterThan(30);
    expect(Object.keys(REAL_PARTICLE_GOLDEN).length).toBe(names.length * G.SCENARIOS.length);
    for (const n of names) {
      const info = load(n);
      for (const sc of G.SCENARIOS) {
        const key = G.caseKey(n, sc.name);
        expect(runAcgl2(n, info, sc), key).toBe(REAL_PARTICLE_GOLDEN[key]);
      }
    }
  });
});
