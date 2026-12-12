/**
 * Fixtures for the @ac/world-geom particle kinematics golden test (tests/verify-world-geom-particle-kinematics.ts) and its
 * generator (tools/wg-particle-golden-gen.ts). Three-free on purpose: the pure-function side of the test drives the same
 * scenarios from this file, so the renderer path and the pure path are fed identical emitters, frames and clock steps.
 *
 * A case is one emitter (a ParticleEmitterInfo-shaped object) run through one scenario with one seeded random stream. What is
 * recorded is everything a renderer reads of the simulation after every update: the live count, the emission counters, the
 * stopped / done flags and, for every live particle, its position, scale, opacity and part-frame orientation (the Float32
 * values the renderer's instance writer reads), folded into a SHA-256, plus a short readable tail (final counters and the
 * peak live count, so a trivial run is visible in the golden).
 */
import { createHash } from 'node:crypto';
import type { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';

/** mulberry32: a 32-bit seeded stream in [0, 1). The old code draws from Math.random, so the generator swaps this in for it. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a of a case key: the seed of its random stream. */
export function seedOf(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/** Run `fn` with Math.random replaced by a seeded stream (restored afterwards). Only the renderer path needs this. */
export function withSeededRandom<T>(seed: number, fn: () => T): T {
  const orig = Math.random;
  Math.random = mulberry32(seed);
  try { return fn(); } finally { Math.random = orig; }
}

/** The emitter fields the simulation reads (a ParticleEmitterInfo satisfies it). */
export type EmitterInfo = Pick<ParticleEmitterInfo,
  'emitterType' | 'particleType' | 'birthrate' | 'maxParticles' | 'initialParticles' | 'totalParticles' | 'totalSeconds' | 'lifespan' | 'lifespanRand'
  | 'offsetDir' | 'minOffset' | 'maxOffset' | 'a' | 'minA' | 'maxA' | 'b' | 'minB' | 'maxB' | 'c' | 'minC' | 'maxC'
  | 'startScale' | 'finalScale' | 'scaleRand' | 'startTrans' | 'finalTrans' | 'transRand' | 'isParentLocal'>;

export interface EmitterCase { name: string; info: EmitterInfo }

const base = (): EmitterInfo => ({
  emitterType: 1, particleType: 2, birthrate: 0.05, maxParticles: 60, initialParticles: 5, totalParticles: 0, totalSeconds: 0,
  lifespan: 1.5, lifespanRand: 0.5,
  offsetDir: { x: 0, y: 0, z: 1 }, minOffset: 0.1, maxOffset: 0.6,
  a: { x: 1, y: 0.5, z: 2 }, minA: 0.5, maxA: 1.5,
  b: { x: 0.2, y: -1, z: 0.3 }, minB: 0.4, maxB: 1.1,
  c: { x: 0.7, y: 0.4, z: -0.9 }, minC: 0.3, maxC: 1.6,
  startScale: 0.5, finalScale: 2, scaleRand: 0.3, startTrans: 0.1, finalTrans: 0.9, transRand: 0.2, isParentLocal: 0,
});

/** Particle types 0 (Unknown, the default branch) .. 13 (the count sentinel, also the default branch). */
export const ALL_PARTICLE_TYPES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

/** Hand-built emitters: every particle type under four spawn / lifetime shapes. Always run (no dats). */
export function syntheticEmitters(): EmitterCase[] {
  const out: EmitterCase[] = [];
  for (const t of ALL_PARTICLE_TYPES) {
    const e = (variant: string, over: Partial<EmitterInfo>): void => { out.push({ name: `synth:t${t}:${variant}`, info: { ...base(), particleType: t, ...over } }); };
    // Persistent, per second, world frame.
    e('sec', {});
    // Persistent, per metre of parent travel, parent-local.
    e('meter-local', { emitterType: 2, birthrate: 0.1, isParentLocal: 1, initialParticles: 3 });
    // Bounded by count and time, no spread: a zero offsetDir, no randomness, a scale below the clamp, nothing fading.
    e('bounded', { totalParticles: 25, totalSeconds: 2.5, birthrate: 0.02, offsetDir: { x: 0, y: 0, z: 0 }, lifespanRand: 0, scaleRand: 0, transRand: 0, startScale: 0.01, finalScale: 20, startTrans: 0, finalTrans: 0, maxParticles: 40 });
    // Persistent, per second, parent-local, fast birth, a tilted offset axis, a very short life (kills and pool reuse).
    e('short-local', { isParentLocal: 1, birthrate: 0.01, lifespan: 0.2, lifespanRand: 0.3, offsetDir: { x: 0.6, y: -0.3, z: 0.74 }, maxParticles: 25, initialParticles: 25, maxOffset: 1.2 });
  }
  return out;
}

export interface Scenario {
  name: string;
  steps: number;
  dt: number;
  /** A parent frame rides the emitter (ParticleFrameSource) at HOOK_OFFSET, with a landblock cell origin. */
  framed: boolean;
  /** Update `step` (1-based) runs with the viewer beyond the emitter's degrade distance (the degraded-out branch). */
  far(step: number): boolean;
  /** From this update on the parent is gone. */
  goneAt: number;
}

export const SCENARIOS: Scenario[] = [
  { name: 'bare', steps: 90, dt: 1 / 30, framed: false, far: () => false, goneAt: Infinity },
  { name: 'bare-far', steps: 100, dt: 0.1, framed: false, far: (s) => (s >= 20 && s < 45) || (s >= 70 && s < 80), goneAt: Infinity },
  { name: 'framed', steps: 80, dt: 0.05, framed: true, far: () => false, goneAt: 60 },
  { name: 'framed-far', steps: 100, dt: 0.1, framed: true, far: (s) => (s >= 15 && s < 40) || s >= 80, goneAt: 90 },
];

/** The hook's offset (AC axes, the parent's local frame). */
export const HOOK_OFFSET = { x: 0.3, y: -0.2, z: 1.1 };
/** The landblock origin the frame is local to (three.js axes). */
export const CELL_THREE = { x: 576, y: 0, z: 960 };
/** Degrade distance of the system under test (the renderer path gets it from its degrade chain's maxDist). */
export const MAX_DEGRADE_DISTANCE = 30;
/** The viewer (three.js world axes): a few metres from the emitter, or 10 km away. A framed emitter stands in its landblock's cell. */
export function viewerFor(far: boolean, framed: boolean): { x: number; y: number; z: number } {
  const o = framed ? CELL_THREE : { x: 0, y: 0, z: 0 };
  return far ? { x: o.x + 10000, y: o.y, z: o.z } : { x: o.x + 2, y: o.y + 1, z: o.z };
}

/** The parent's world frame at update `step` (three.js axes): a path and a turn that change every step. */
export function framePose(step: number): { pos: [number, number, number]; quat: [number, number, number, number] } {
  const ang = 0.2 + 0.05 * step;
  const n = Math.hypot(0.3, 0.8, 0.5);
  const s = Math.sin(ang / 2) / n;
  return {
    pos: [1 + 0.07 * step, 0.5 + 0.2 * Math.sin(step * 0.3), -0.5 + 0.04 * step],
    quat: [0.3 * s, 0.8 * s, 0.5 * s, Math.cos(ang / 2)],
  };
}

/** What a renderer can read of a simulation. Both paths are adapted to it. */
export interface Readout {
  activeCount: number;
  totalEmitted: number;
  numParticles: number;
  stopped: boolean;
  done: boolean;
  /** Particle i's Float32 outputs: position (three.js axes) x y z, scale, opacity, orientation x y z w. */
  read(i: number, out: number[]): void;
}

export class Digest {
  private readonly h = createHash('sha256');
  private peak = 0;
  private last = '';
  step(r: Readout): void {
    const o: number[] = new Array(9).fill(0);
    let s = `${r.activeCount},${r.totalEmitted},${r.numParticles},${r.stopped ? 1 : 0}${r.done ? 1 : 0};`;
    for (let i = 0; i < r.activeCount; i++) {
      r.read(i, o);
      s += `${o[0]},${o[1]},${o[2]},${o[3]},${o[4]},${o[5]},${o[6]},${o[7]},${o[8]};`;
    }
    this.h.update(s);
    if (r.activeCount > this.peak) this.peak = r.activeCount;
    this.last = `a=${r.activeCount} e=${r.totalEmitted} n=${r.numParticles} s=${r.stopped ? 1 : 0} d=${r.done ? 1 : 0}`;
  }
  result(): string { return `${this.h.digest('hex')}|${this.last} peak=${this.peak}`; }
}

/** The key of a golden entry. */
export const caseKey = (emitter: string, scenario: string): string => `${emitter}/${scenario}`;

/**
 * Real emitters sampled from a portal.dat: per particle type, an even stride over the ids of that type (at most `perType`),
 * plus every per-metre emitter's first few, so each type and both spawn rules are covered by real data.
 */
export function sampleRealEmitters(all: Array<{ id: number; info: EmitterInfo }>, perType = 8, perMeter = 12): EmitterCase[] {
  const byType = new Map<number, Array<{ id: number; info: EmitterInfo }>>();
  for (const e of all) {
    const l = byType.get(e.info.particleType) ?? [];
    l.push(e);
    byType.set(e.info.particleType, l);
  }
  const picked = new Map<number, EmitterInfo>();
  for (const [, l] of [...byType.entries()].sort((x, y) => x[0] - y[0])) {
    l.sort((x, y) => x.id - y.id);
    const n = Math.min(perType, l.length);
    for (let k = 0; k < n; k++) picked.set(l[Math.floor((k * l.length) / n)].id, l[Math.floor((k * l.length) / n)].info);
  }
  let m = 0;
  for (const e of [...all].sort((x, y) => x.id - y.id)) {
    if (e.info.emitterType === 2 && !picked.has(e.id) && m++ < perMeter) picked.set(e.id, e.info);
  }
  return [...picked.entries()].sort((x, y) => x[0] - y[0]).map(([id, info]) => ({ name: `real:${id.toString(16).padStart(8, '0')}`, info }));
}
