/**
 * @ac/world-geom particleKinematics (C4.2, acgl2 M4 prep): the retail particle emitter simulation extracted from the three.js
 * ParticleSystem, so the acgl2 renderer draws particles from the same copy of the rules.
 *
 * The pinned digests in tests/_harness/worldGeomParticleGoldenValues.ts were recorded from the ORIGINAL ParticleSystem by
 * tools/wg-particle-golden-gen.ts at the pre-extraction commit (Math.random replaced by a seeded stream per case), never by the
 * code under test. A case is an emitter run through a scenario (see tests/_harness/worldGeomParticleGrids.ts): after every
 * update the live count, the emission counters, the stopped / done flags and every live particle's Float32 position, scale,
 * opacity and orientation are folded into a SHA-256.
 *
 *  - Hand-built emitters (every particle type 0..13 under four spawn / lifetime shapes) always run.
 *  - Real emitters (every particle type present in portal.dat, sampled, plus per-metre emitters) need the dat and skip without.
 * Each case is checked twice: through the renderer (ParticleSystem, which now calls the extracted simulation) and through the
 * pure ParticleEmitterSim, driven by this file from the same scenario with the same seeded stream.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { ParticleEmitterSim } from '@ac/world-geom/particleKinematics.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { heapGrowthBytes, leastGrowth } from './_harness/heapGrowth.js';
import * as G from './_harness/worldGeomParticleGrids.js';
import { constructionDraws, runRenderer, GOLDEN_CONSTRUCTION_DRAWS } from './_harness/worldGeomParticleRenderer.js';
import { REAL_PARTICLE_GOLDEN, SYNTH_PARTICLE_GOLDEN } from './_harness/worldGeomParticleGoldenValues.js';


/** The pure path: the simulation driven the way the renderer drives it, from the scenario's schedule. */
function runPure(emitterName: string, info: G.EmitterInfo, sc: G.Scenario): string {
  const rng = G.mulberry32(G.seedOf(`${emitterName}/${sc.name}`));
  for (let i = GOLDEN_CONSTRUCTION_DRAWS; i > 0; i--) rng(); // the original renderer's three.js UUID draws (see GOLDEN_CONSTRUCTION_DRAWS)
  const sim = new ParticleEmitterSim(info, rng, sc.framed ? G.HOOK_OFFSET : null);
  const setPose = (step: number): void => {
    const f = G.framePose(step);
    sim.setFrameQuat(...f.quat);
    sim.setFrameOrigin(...f.pos);
    sim.setFrameCell(G.CELL_THREE.x, G.CELL_THREE.y, G.CELL_THREE.z);
  };
  if (sc.framed) setPose(0);
  sim.burst();
  sim.updateOutputs();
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
  for (let step = 1; step <= sc.steps; step++) {
    sim.advance(sc.dt);
    if (sc.framed) {
      // The renderer refreshes the parent frame first; a vanished parent stops the emitter.
      if (step >= sc.goneAt) sim.loseParent(); else setPose(step);
    }
    if (sc.far(step)) sim.stepDegradedOut(sc.dt);
    else { sim.stepActive(); sim.updateOutputs(); }
    d.step(readout);
  }
  return d.result();
}

const tail = (v: string): string => v.slice(v.indexOf('|') + 1);

describe('@ac/world-geom particleKinematics - hand-built emitters vs the pre-extraction ParticleSystem', () => {
  const cases = G.syntheticEmitters();
  const keys = cases.flatMap((c) => G.SCENARIOS.map((sc) => G.caseKey(c.name, sc.name)));

  it('the renderer path takes no more construction draws than the goldens were recorded with (the harness tops the stream up to 24)', () => {
    expect(constructionDraws(), 'the goldens were recorded with 24 construction draws (three.js UUIDs, drawn from the seeded stream ahead of the first emission); the ParticleSystem now takes fewer and runRenderer burns the difference - more than 24 means the constructor grew a three.js object').toBeLessThanOrEqual(GOLDEN_CONSTRUCTION_DRAWS);
  });

  it('pins every hand-built case (the golden table is complete)', () => {
    expect(keys.sort()).toEqual(Object.keys(SYNTH_PARTICLE_GOLDEN).sort());
    expect(new Set(cases.map((c) => c.info.particleType))).toEqual(new Set(G.ALL_PARTICLE_TYPES));
  });

  for (const c of cases) {
    for (const sc of G.SCENARIOS) {
      const key = G.caseKey(c.name, sc.name);
      it(`${key}: the renderer matches the old build`, () => {
        expect(runRenderer(c.name, c.info, sc)).toBe(SYNTH_PARTICLE_GOLDEN[key]);
      });
      it(`${key}: the pure simulation matches the old build`, () => {
        expect(runPure(c.name, c.info, sc)).toBe(SYNTH_PARTICLE_GOLDEN[key]);
      });
    }
  }

  it('positive controls: the scenarios reach the branches the simulation has', () => {
    const v = Object.entries(SYNTH_PARTICLE_GOLDEN);
    const tails = v.map(([, x]) => tail(x));
    expect(tails.filter((t) => !t.endsWith('peak=0')).length).toBeGreaterThan(v.length * 0.9); // particles live in nearly every case
    expect(tails.some((t) => / s=1 d=1 /.test(t))).toBe(true);                 // an emitter that stopped and ran dry
    expect(tails.some((t) => / s=1 d=0 /.test(t))).toBe(true);                 // one stopped with particles (or counted emissions) left
    // Emissions counted while degraded out: num_particles above the live count.
    const counted = tails.filter((t) => { const m = /a=(\d+) e=\d+ n=(\d+)/.exec(t)!; return Number(m[2]) > Number(m[1]); });
    expect(counted.length).toBeGreaterThan(0);
    expect(v.some(([k, x]) => k.endsWith('/framed') && /peak=[1-9]/.test(x))).toBe(true);
    // Different emitters give different digests: the hash is not constant.
    expect(new Set(v.map(([, x]) => x.slice(0, 64))).size).toBe(v.length);
  });

  it('a different random stream gives a different digest (the draws are consumed, and the seed matters)', () => {
    const c = cases.find((x) => x.name === 'synth:t5:sec')!;
    const sc = G.SCENARIOS[0];
    const sim = (seed: number): string => {
      const s = new ParticleEmitterSim(c.info, G.mulberry32(seed), null);
      s.burst(); s.updateOutputs();
      return Array.from(s.positions.slice(0, 15)).join(',');
    };
    expect(sim(1)).not.toBe(sim(2));
    expect(runPure(c.name, c.info, sc)).toBe(SYNTH_PARTICLE_GOLDEN[G.caseKey(c.name, sc.name)]);
  });

  it('draw order is part of the behaviour: one extra draw before an emission moves the digest', () => {
    // Mutation probe on the stream itself: skip the first draw of the seeded stream and the simulation must change.
    const c = cases.find((x) => x.name === 'synth:t4:sec')!;
    const sc = G.SCENARIOS[0];
    const skipFirst = (): (() => number) => { const r = G.mulberry32(G.seedOf(`${c.name}/${sc.name}`)); r(); return r; };
    const run = (rng: () => number): string => {
      const s = new ParticleEmitterSim(c.info, rng, null);
      s.burst(); s.updateOutputs();
      return Array.from(s.positions.slice(0, 15)).join(',') + '|' + Array.from(s.quats.slice(0, 20)).join(',');
    };
    expect(run(skipFirst())).not.toBe(run(G.mulberry32(G.seedOf(`${c.name}/${sc.name}`))));
  });

  it('the per-step calls (kill, emission check, outputs, degraded-out ageing) allocate nothing; the control that allocates reads high', () => {
    // A persistent emitter at its particle cap: stepActive checks the caps and kills nothing, updateOutputs lays out 20 live
    // particles of a GR type (the position, orientation, scale and opacity paths), stepDegradedOut freezes them. The emission
    // itself is left out: it draws from the injected rng, and V8 boxes a double a non-inlined rng returns (a few per emission).
    const info: G.EmitterInfo = { ...cases.find((x) => x.name === 'synth:t4:short-local')!.info, maxParticles: 20, initialParticles: 20, lifespan: 1e9, lifespanRand: 0 };
    const sim = new ParticleEmitterSim(info, () => Math.random(), G.HOOK_OFFSET);
    sim.setFrameQuat(0.1, 0.2, 0.3, Math.sqrt(1 - 0.14));
    sim.setFrameOrigin(1, 2, 3);
    sim.setFrameCell(576, 0, 960);
    sim.burst();
    expect(sim.particles.length).toBe(20);
    const step = (): void => { sim.advance(0.01); sim.stepActive(); sim.updateOutputs(); };
    const degraded = (): void => { sim.advance(0.01); sim.stepDegradedOut(0.01); };
    const g = leastGrowth(step, 200000);
    const gd = leastGrowth(degraded, 200000);
    const control = heapGrowthBytes(() => { (globalThis as { __sink?: unknown }).__sink = [sim.elapsedTime, 1, 2, 3, 4, 5, 6, 7]; step(); }, 200000);
    expect(control).toBeGreaterThan(1_000_000);
    expect(sim.particles.length).toBe(20);
    // Idle readings on sim (200000 calls, min of 3): tens of KB from the probe's own heap reads; a boxed double per particle is 64 MB.
    expect(g).toBeLessThan(1_048_576);
    expect(gd).toBeLessThan(1_048_576);
  });

  it('an emitting step stays under a per-step bound with the renderer\'s own rng closure', () => {
    // One emission per step (cap not reached, short lives), so every step kills, draws ~17 numbers and lays out. V8 boxes some of the
    // doubles the non-inlined rng closure returns: measured ~150 B per step on sim. 512 B per step is the bound; it catches a per-emission
    // object or array (hundreds of bytes more) without pretending the injected rng is free.
    const info: G.EmitterInfo = { ...cases.find((x) => x.name === 'synth:t4:short-local')!.info, maxParticles: 20, initialParticles: 20 };
    const sim = new ParticleEmitterSim(info, () => Math.random(), G.HOOK_OFFSET);
    sim.setFrameQuat(0.1, 0.2, 0.3, Math.sqrt(1 - 0.14));
    sim.setFrameOrigin(1, 2, 3);
    sim.setFrameCell(576, 0, 960);
    sim.burst();
    const frames = 200000;
    const g = leastGrowth(() => { sim.advance(0.01); sim.stepActive(); sim.updateOutputs(); }, frames);
    expect(sim.totalEmitted).toBeGreaterThan(frames);
    expect(g).toBeLessThan(frames * 512);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('@ac/world-geom particleKinematics - real portal.dat emitters vs the pre-extraction ParticleSystem', () => {
  let portal: DatDatabase;
  const ids = (): string[] => [...new Set(Object.keys(REAL_PARTICLE_GOLDEN).map((k) => k.slice(0, k.indexOf('/'))))];
  const load = (name: string): G.EmitterInfo => new ParticleEmitterInfo(new DatReader(portal.getFileData(parseInt(name.slice(5), 16))!));
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });

  it('the sample holds every particle type of the dat and both spawn rules', () => {
    const infos = ids().map((n) => load(n));
    expect(infos.length).toBeGreaterThanOrEqual(60);
    const types = new Set(infos.map((i) => i.particleType));
    // The dat holds particle types 1-9, 11 and 12 (none of 0, 10, 13); the hand-built set covers those.
    for (const t of [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12]) expect(types.has(t), `particle type ${t} in the real sample`).toBe(true);
    expect(infos.some((i) => i.emitterType === 2)).toBe(true);
    expect(Object.keys(REAL_PARTICLE_GOLDEN).length).toBe(ids().length * G.SCENARIOS.length);
  });

  it('the renderer matches the old build for every sampled emitter in every scenario', () => {
    for (const n of ids()) {
      const info = load(n);
      for (const sc of G.SCENARIOS) expect(runRenderer(n, info, sc), G.caseKey(n, sc.name)).toBe(REAL_PARTICLE_GOLDEN[G.caseKey(n, sc.name)]);
    }
  }, 600_000);

  it('the pure simulation matches the old build for every sampled emitter in every scenario', () => {
    for (const n of ids()) {
      const info = load(n);
      for (const sc of G.SCENARIOS) expect(runPure(n, info, sc), G.caseKey(n, sc.name)).toBe(REAL_PARTICLE_GOLDEN[G.caseKey(n, sc.name)]);
    }
  }, 600_000);

  it('positive controls: real emitters spawn, stop and fade', () => {
    const tails = Object.values(REAL_PARTICLE_GOLDEN).map(tail);
    expect(tails.filter((t) => !t.endsWith('peak=0')).length).toBeGreaterThan(tails.length / 2);
    expect(tails.some((t) => / s=1 d=1 /.test(t))).toBe(true);
  });
});
