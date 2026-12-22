/**
 * Distance rule P7, particles: whether an emitter is drawn and the level of each particle are decided from the CHARACTER (with a band), not the camera.
 *
 * The trigger was the owner's rule: turning in place must not change what is drawn, and the chase camera sits on a boom up to 10 m behind the character, so a decision keyed to the
 * camera is yaw dependent. Every test runs the real chain: `SpellEffects` / `ParticleSystem` (the emitter's degrade-distance freeze, which hands acgl2 `drawn`), the adopter, and acgl2's
 * `Particles.beginFrame` (the per-particle level), with the view the host writes (`ParticleView.anchor`, `FrameInput.anchorChar`). The world is tests/_harness/fxParticleWorld.ts:
 * levels at 20 m and 40 m, the emitter drawn out to 60 m.
 *
 *   1. a yaw sweep at a fixed character position, camera on a 2.9 m and a 10 m boom: the decision is the same at every yaw (with the anchor); without it the decisions move (positive control);
 *   2. a walk: jitter inside the gap gives no change; coming in / getting finer flips exactly where the plain rule does and never later; going out / coarser only past the threshold + 5 m;
 *   3. no anchor (Map View, before login) is today's plain rule, and an anchor that goes away returns to it at once.
 */
import { describe, expect, it } from 'vitest';
import { selectDegradeLevel } from '../packages/world-geom/src/degrade.js';
import { FX_GAP_M } from '../packages/world-geom/src/fxDistance.js';
import { Particles, particleHostOf, PIPE_MESH_ALPHA, type ModelLib, type ParticleFrameInput } from '../packages/acgl2/src/index.js';
import { DEG, EMITTER_MAX_M, HW, emitterInfo, particleWorld, type Decision } from './_harness/fxParticleWorld.ts';
import { addChain, addMesh, makeRec, matrix, rig } from './_harness/acgl2WorldRig.ts';

const E: [number, number, number] = [100, 3, 100];
const plainLevel = (d: number): number => selectDegradeLevel(DEG as never, d, 0, 0);
const same = (a: Decision, b: Decision): boolean => a.drawn === b.drawn && a.level === b.level;

/** The character `d` metres from the emitter along -x (same height), the camera `boom` behind it at `yawDeg` and 1.5 m up. */
function at(d: number, yawDeg = 0, boom = 2.9): { char: [number, number, number]; cam: [number, number, number] } {
  const char: [number, number, number] = [E[0] - d, E[1], E[2]];
  const yaw = (yawDeg * Math.PI) / 180;
  return { char, cam: [char[0] - Math.sin(yaw) * boom, char[1] + 1.5, char[2] - Math.cos(yaw) * boom] };
}

/** Sweep the yaw 0..355 in 5 degree steps with the character fixed `d` from the emitter; the distinct decisions seen. */
function sweep(d: number, boom: number, anchored: boolean): Decision[] {
  const w = particleWorld([E]);
  const seen: Decision[] = [];
  for (let yaw = 0; yaw < 360; yaw += 5) {
    const { char, cam } = at(d, yaw, boom);
    const got = w.step(anchored ? char : null, cam);
    if (!seen.some((s) => same(s, got))) seen.push(got);
  }
  return seen;
}

describe('particles: a yaw sweep at a fixed character position', () => {
  // Level edges 20 and 40, emitter edge 60 (out at 65): 21 and 41 are just past a level edge, 62 and 64 sit in the draw band.
  for (const d of [12, 19, 21, 24, 39, 41, 45, 58, 62, 64, 70]) {
    for (const boom of [2.9, 10]) {
      it(`character ${d} m from the emitter, camera on a ${boom} m boom: one decision at every yaw`, () => {
        const seen = sweep(d, boom, true);
        expect(seen, JSON.stringify(seen)).toHaveLength(1);
      });
    }
  }
  it('positive control: with no anchor (the camera measures) the same sweep changes the decision (a level edge and the emitter edge)', () => {
    expect(sweep(22, 10, false).length, 'level edge, camera on a 10 m boom').toBeGreaterThan(1);
    expect(sweep(60, 10, false).length, 'emitter edge, camera on a 10 m boom').toBeGreaterThan(1);
    expect(sweep(22, 2.9, false).length, 'level edge, camera on a 2.9 m boom').toBeGreaterThan(1);
  });
  it('the decision at the fixed character is the plain rule at its first frame: 62 m is out, 21 m is level 1, 12 m is level 0', () => {
    expect(sweep(62, 10, true)).toEqual([{ drawn: false, level: -1 }]);
    expect(sweep(21, 10, true)).toEqual([{ drawn: true, level: 1 }]);
    expect(sweep(12, 10, true)).toEqual([{ drawn: true, level: 0 }]);
  });
});

describe('particles: a walk', () => {
  /** Walk the character from `from` to `to` m in `step` m steps, holding one frame per step. Returns the decision at each distance. */
  function walk(w: ReturnType<typeof particleWorld>, from: number, to: number, step: number, anchored = true): Array<{ d: number; got: Decision }> {
    const out: Array<{ d: number; got: Decision }> = [];
    const n = Math.round(Math.abs(to - from) / step);
    for (let i = 0; i <= n; i++) {
      const d = from + (to > from ? 1 : -1) * i * step;
      const { char, cam } = at(d, 37, 10);
      out.push({ d, got: w.step(anchored ? char : null, anchored ? cam : char) }); // the plain control measures from a camera standing on the character
    }
    return out;
  }
  const changes = (xs: Array<{ got: Decision }>): number => xs.reduce((n, x, i) => (i > 0 && !same(x.got, xs[i - 1].got) ? n + 1 : n), 0);

  it('going out: never coarser or drawn later than today, coarser only a gap past each level edge, out only a gap past the emitter edge', () => {
    const w = particleWorld([E]);
    const got = walk(w, 10, 70, 0.25);
    const first = (f: (g: Decision) => boolean): number => got.find((x) => f(x.got))!.d;
    for (const x of got) {
      const plain = x.d <= EMITTER_MAX_M;
      if (plain) expect(x.got.drawn, `drawn at ${x.d} (today draws)`).toBe(true);
      if (x.got.drawn) expect(x.got.level, `level at ${x.d}`).toBeLessThanOrEqual(plainLevel(x.d));
    }
    expect(first((g) => g.level >= 1)).toBeGreaterThanOrEqual(20 + FX_GAP_M); expect(first((g) => g.level >= 1)).toBeLessThanOrEqual(20 + FX_GAP_M + 0.25);
    expect(first((g) => g.level >= 2)).toBeGreaterThanOrEqual(40 + FX_GAP_M); expect(first((g) => g.level >= 2)).toBeLessThanOrEqual(40 + FX_GAP_M + 0.25);
    expect(first((g) => !g.drawn)).toBeGreaterThan(EMITTER_MAX_M + FX_GAP_M); expect(first((g) => !g.drawn)).toBeLessThanOrEqual(EMITTER_MAX_M + FX_GAP_M + 0.25);
  });

  it('coming in: the sequence is exactly the plain rule (a control world measuring from a camera on the character), so nothing appears or gets finer later than today', () => {
    const w = particleWorld([E]), ctl = particleWorld([E]);
    walk(w, 10, 70, 0.25); walk(ctl, 10, 70, 0.25, false); // both settled far out
    const a = walk(w, 70, 10, 0.25), b = walk(ctl, 70, 10, 0.25, false);
    expect(a.map((x) => x.got)).toEqual(b.map((x) => x.got));
    expect(a.find((x) => x.got.drawn)!.d).toBeLessThanOrEqual(EMITTER_MAX_M);
    expect(a.find((x) => x.got.drawn)!.d).toBeGreaterThan(EMITTER_MAX_M - 0.5);
    expect(changes(a)).toBe(3); // out -> level 2 -> 1 -> 0
  });

  it('jitter inside the gap: no change at a level edge (19 / 22 m) or at the emitter edge (59 / 63 m); the plain control flips every frame', () => {
    for (const [lo, hi, start] of [[19, 22, 19], [59, 63, 59]] as const) {
      const w = particleWorld([E]), ctl = particleWorld([E]);
      const a = [walk(w, start, start, 1)[0]];
      const c = [walk(ctl, start, start, 1, false)[0]];
      for (let i = 0; i < 100; i++) {
        const d = i % 2 === 0 ? hi : lo;
        a.push(walk(w, d, d, 1)[0]); c.push(walk(ctl, d, d, 1, false)[0]);
      }
      expect(changes(a), `anchored, ${lo}/${hi}`).toBe(0);
      expect(changes(c), `plain control, ${lo}/${hi}`).toBeGreaterThan(50);
    }
  });

  it('an emitter that spawns inside a band behaves as today: first seen at 62 m it is out, and it comes in at 60 m, not before', () => {
    const w = particleWorld([E]);
    expect(walk(w, 62, 62, 1)[0].got.drawn).toBe(false);
    expect(walk(w, 61, 61, 1)[0].got.drawn).toBe(false);
    expect(walk(w, 60, 60, 1)[0].got.drawn).toBe(true);
    expect(walk(w, 63, 63, 1)[0].got.drawn).toBe(true); // now held to 65
    expect(walk(w, 66, 66, 1)[0].got.drawn).toBe(false);
  });
});

describe('particles: the shared distance (beyond the particle distance every particle reads the emitter) is banded too', () => {
  // The switch is not visible in the level (the per-particle level band holds it), so this reads what `measure` decided for the emitter: 0 = the particle's own distance, 1 = the emitter's.
  // This reads a private field on purpose: a behaviour test cannot see the switch, because a particle's offset from its emitter is perpendicular to a random direction and the per-particle level band masks a one-level change. If `measure` is renamed, this helper is the one place to update.
  const shared = (w: ReturnType<typeof particleWorld>): number => (w.p as unknown as { mShared: number }).mShared;
  it('leaves the particles own distance only a gap past the particle distance (15 m: out at 20), and comes back exactly at it', () => {
    const w = particleWorld([E], { particleDistance2dSq: 15 * 15 });
    const seen: Array<[number, number]> = [];
    const go = (d: number): number => { const { char, cam } = at(d, 0, 10); w.step(char, cam); return shared(w); };
    for (let d = 5; d <= 30; d += 0.5) seen.push([d, go(d)]);
    const out = seen.find((x) => x[1] === 1)![0];
    expect(out).toBeGreaterThanOrEqual(15 + FX_GAP_M); expect(out).toBeLessThanOrEqual(15 + FX_GAP_M + 0.5);
    const back: Array<[number, number]> = [];
    for (let d = 30; d >= 5; d -= 0.5) back.push([d, go(d)]);
    const inAt = back.find((x) => x[1] === 0)![0];
    expect(inAt).toBeLessThan(15); expect(inAt).toBeGreaterThanOrEqual(14.5);
    // jitter between 16 and 19 m (inside the band) after coming in: no change
    go(10);
    for (let i = 0; i < 40; i++) expect(go(i % 2 ? 16 : 19)).toBe(0);
  });
  it('a plain control (no anchor) switches at the particle distance itself', () => {
    const w = particleWorld([E], { particleDistance2dSq: 15 * 15 });
    const go = (d: number): number => { const { char } = at(d, 0, 10); w.step(null, char); return shared(w); };
    expect(go(14.5)).toBe(0); expect(go(15.5)).toBe(1); expect(go(14.5)).toBe(0);
  });
});

describe('particles: no anchor is today, and an anchor that goes away returns to it at once', () => {
  it('without an anchor every decision is the plain rule on the camera distance', () => {
    const w = particleWorld([E]);
    for (const d of [5, 19.9, 20, 20.1, 24, 39.9, 40.1, 59.9, 60.1, 63, 70, 30, 10, 22, 62, 58]) {
      const { char } = at(d, 0, 10);
      const got = w.step(null, char);
      const plain = d <= EMITTER_MAX_M;
      expect(got.drawn, `drawn at ${d}`).toBe(plain);
      if (plain) expect(got.level, `level at ${d}`).toBe(plainLevel(d));
    }
  });
  it('Map View after a walk: the banded holds (level 1 at 22 m coming from 19, drawn at 62 m coming from 59) drop to the plain rule on the first anchorless frame', () => {
    const w = particleWorld([E]);
    let a = at(19, 0, 10); w.step(a.char, a.cam);
    a = at(22, 0, 10);
    expect(w.step(a.char, a.cam).level).toBe(0); // held finer than today's 1
    expect(w.step(null, a.char).level).toBe(1); // anchor gone: the plain level
    const w2 = particleWorld([E]);
    a = at(59, 0, 10); w2.step(a.char, a.cam);
    a = at(62, 0, 10);
    expect(w2.step(a.char, a.cam).drawn).toBe(true); // held in
    expect(w2.step(null, a.char).drawn).toBe(false);
  });
});

describe('particles: an emitter acgl2 owns (no renderer system decides for it) takes the same rule in `shouldDraw`', () => {
  /** One acgl2-native emitter at E; a frame is beginFrame, the emitter's own step (ShouldDrawParticles, one frame late), beginFrame. Returns whether anything was laid out. */
  function native(): { frame(char: readonly [number, number, number] | null, cam: readonly [number, number, number]): boolean } {
    const r = rig();
    const meshes = [0, 1, 2].map(() => addMesh(r, [PIPE_MESH_ALPHA]));
    const rec = makeRec(HW, [addChain(r, meshes, DEG as never)]);
    const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: (id: number) => (id === HW ? rec : null), retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
    const p = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
    expect(p.start(emitterInfo(), { matrix: matrix(E[0], E[1], E[2]) }, -1, { x: 0, y: 0, z: 0 }, { rng: () => 0.5, inLandCell: false })).toBeGreaterThan(0);
    const camPos = new Float64Array(3), charPos = new Float64Array(3);
    const f: ParticleFrameInput = { cameraPos: camPos, degMul: 0, degradeDistance: 0, particleDistance2dSq: 1e12 };
    return {
      frame(char, cam) {
        camPos.set(cam);
        if (char) charPos.set(char);
        f.anchorChar = char ? charPos : undefined;
        p.beginFrame(f); p.step(0.02); p.beginFrame(f);
        return p.stats.instances > 0;
      },
    };
  }
  it('a yaw sweep: out at 62 m and 64 m, in at 58 m, the same at every yaw; the camera rule (control) changes it at 60 m', () => {
    for (const [d, want] of [[58, true], [62, false], [64, false]] as const) {
      const w = native();
      const seen = new Set<boolean>();
      for (let yaw = 0; yaw < 360; yaw += 5) { const { char, cam } = at(d, yaw, 10); seen.add(w.frame(char, cam)); }
      expect([...seen], `anchored at ${d}`).toEqual([want]);
    }
    const w = native();
    const seen = new Set<boolean>();
    for (let yaw = 0; yaw < 360; yaw += 5) seen.add(w.frame(null, at(60, yaw, 10).cam));
    expect(seen.size, 'control: the camera measures').toBe(2);
  });
  it('first seen inside the band it is out (as today); in at 60 m exactly; held to 65 m; out past it', () => {
    const w = native();
    const go = (d: number): boolean => { const { char, cam } = at(d, 0, 10); return w.frame(char, cam); };
    expect(go(62)).toBe(false);
    expect(go(61)).toBe(false);
    expect(go(60)).toBe(true);
    expect(go(63)).toBe(true);
    expect(go(65)).toBe(true);
    expect(go(66)).toBe(false);
    expect(go(63)).toBe(false); // out stays out inside the band
  });
});

describe('particles: in a land cell (beyond 50 m the cell centre\'s 2-D distance replaces the 3-D one)', () => {
  // The emitter stands in the corner of its 24 m cell (centre 108, 108); the emitter is drawn out to 45 m (so the 50 m cell cut matters), the character on the cell's centre row.
  const EC: [number, number, number] = [96.5, 3, 96.5];
  const MAXD = 45;
  const world = () => particleWorld([EC], { inLandCell: true, maxDist: MAXD });
  /** side -1: the character west of the emitter (the cell centre is FARTHER than the emitter), +1: east (the cell centre is nearer). */
  const atC = (d: number, side: 1 | -1, yawDeg = 0, boom = 10): { char: [number, number, number]; cam: [number, number, number] } => {
    const char: [number, number, number] = [EC[0] + side * d, EC[1], 108];
    const y = (yawDeg * Math.PI) / 180;
    return { char, cam: [char[0] - Math.sin(y) * boom, char[1] + 1.5, char[2] - Math.cos(y) * boom] };
  };
  const sweepC = (d: number, side: 1 | -1, boom: number, anchored: boolean): Decision[] => {
    const w = world(); const seen: Decision[] = [];
    for (let yaw = 0; yaw < 360; yaw += 5) {
      const { char, cam } = atC(d, side, yaw, boom);
      const got = w.step(anchored ? char : null, anchored ? cam : cam);
      if (!seen.some((x) => same(x, got))) seen.push(got);
    }
    return seen;
  };

  it('a yaw sweep: one decision at every yaw on both sides of the cell, either boom, around the 45 m edge and the 50 / 55 m cell cut; the camera rule moves it (positive control)', () => {
    for (const side of [-1, 1] as const) for (const boom of [2.9, 10]) for (const d of [20, 36, 38.5, 39, 41, 43.5, 45, 50, 56, 62]) {
      expect(sweepC(d, side, boom, true), `side ${side} d ${d} boom ${boom}`).toHaveLength(1);
    }
    expect(sweepC(39, -1, 10, false).length, 'control').toBeGreaterThan(1);
  });

  it('a walk out and back on either side, the emitter drawn to 45 m, to 60 m (reaches the cell cut) or to 70 m with a level edge at 60 m (between the cell centre\'s distance and the 3-D one): everything the plain rule draws is drawn, and no level is coarser than the plain rule\'s', () => {
    for (const cfg of [{ maxDist: 45 }, { maxDist: 60 }, { maxDist: 70, ideal1: 60 }]) for (const side of [-1, 1] as const) {
      const maxDist = cfg.maxDist;
      const w = particleWorld([EC], { inLandCell: true, ...cfg }), ctl = particleWorld([EC], { inLandCell: true, ...cfg });
      const path: number[] = [];
      for (let d = 20; d <= 90; d += 0.25) path.push(d);
      for (let d = 90; d >= 20; d -= 0.25) path.push(d);
      let anchoredOnly = 0;
      for (const d of path) {
        const a = atC(d, side), b = atC(d, side);
        const got = w.step(a.char, a.cam), plain = ctl.step(null, b.char);
        if (plain.drawn) { expect(got.drawn, `max ${maxDist} side ${side} d ${d}: drawn today`).toBe(true); expect(got.level, `max ${maxDist} side ${side} d ${d}: level`).toBeLessThanOrEqual(plain.level); }
        if (got.drawn && !plain.drawn) anchoredOnly++;
      }
      expect(anchoredOnly, `max ${maxDist} side ${side}: the band keeps something in`).toBeGreaterThan(0);
    }
  });

  it('the reviewer\'s case: 3-D 66 m but the cell centre 53 m away (east side, drawn to 60 m): the plain rule draws it, so the banded one draws it, in the band and out of it', () => {
    // east side, d = 64.5: cell centre 53 m, 3-D 65.5 m. Walking out from inside, the held cell measure used the 3-D one and dropped it at 60 + 5.
    const w = particleWorld([EC], { inLandCell: true, maxDist: 60 }), ctl = particleWorld([EC], { inLandCell: true, maxDist: 60 });
    let last: Decision = { drawn: false, level: -1 };
    for (let d = 50; d <= 64.5; d += 0.5) { const a = atC(d, 1); last = w.step(a.char, a.cam); ctl.step(null, a.char); }
    const plain = ctl.decision();
    expect(plain.drawn, 'the plain rule draws it').toBe(true);
    expect(last.drawn).toBe(true);
  });

  it('jitter across the 50 m cell cut (49.5 / 50.5 m from the cell centre): no change; the plain rule flips every frame (control)', () => {
    const w = world(), ctl = world();
    const run = (world: ReturnType<typeof particleWorld>, anchored: boolean): number => {
      let flips = 0, last: Decision | null = null;
      for (let i = 0; i < 100; i++) {
        const { char, cam } = atC(i % 2 ? 39 : 38, -1);
        const got = world.step(anchored ? char : null, anchored ? cam : char);
        if (i > 1 && last && !same(last, got)) flips++;
        last = got;
      }
      return flips;
    };
    expect(run(w, true)).toBe(0);
    expect(run(ctl, false)).toBeGreaterThan(50);
  });

  it('first seen inside the cell band, the decision is the plain rule\'s (a fresh world at each distance)', () => {
    for (const side of [-1, 1] as const) for (let d = 36; d <= 66; d += 0.5) {
      const { char, cam } = atC(d, side);
      expect(world().step(char, cam), `side ${side} d ${d}`).toEqual(world().step(null, char));
    }
  });

  it('an emitter whose layout was skipped (its owner hid it for a frame) is a first sight again: held in at 59 m, hidden, back at 62 m of a 60 m limit it is out; without the hide it stays held in', () => {
    const run = (hide: boolean): boolean => {
      const w = particleWorld([E]);
      let a = at(59, 0, 10); w.step(a.char, a.cam);
      if (hide) { w.system().visible = false; w.step(a.char, a.cam); w.system().visible = true; }
      a = at(62, 0, 10);
      return w.step(a.char, a.cam).drawn;
    };
    expect(run(false)).toBe(true);
    expect(run(true)).toBe(false);
  });
});
