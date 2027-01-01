/**
 * Falling rain drops, the roof cover (acgl2 rain/RainCover.ts, shaders/rain.ts): the map's transforms against the drops', what covers, when the map is drawn again, what fails and how, and that
 * the sun shadow of the same frame is untouched. The fake GL rasterises nothing, so the stored depth of a roof is worked out from the uploaded map matrix and fed to the shipped GLSL helpers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PART_BUILDING, PIPE_MESH_OPAQUE, PIPE_SHADOW, PIPE_SHADOW_CLIP, REC_INTS, SURF_CLIP, SURF_NO_CAST, SURF_OPAQUE, partCasterBits } from '../packages/acgl2/src/index.js';
import { RainCover } from '../packages/acgl2/src/rain/RainCover.js';
import { PART_SCENERY } from '../packages/acgl2/src/world/PartFlags.js';
import { RAIN_BOX_M, RAIN_COVER_SIDE_M, RAIN_DEFAULTS, type RainInput } from '../packages/acgl2/src/rain/contract.js';
import { linkQueueFor } from '../packages/acgl2/src/gl/LinkQueue.js';
import { RAIN_COVER_UNIT, TEX_UNIT_MARKER } from '../packages/acgl2/src/gl/Units.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { GLSL_RAIN_COVERED, GLSL_RAIN_COVER_ST, rainCoverSt, rainCovered, rainProgramSources, rainVertex } from '../packages/acgl2/src/shaders/rain.js';
import type { FakeCall } from './_harness/acgl2FakeGl.ts';
import { rainRig } from './_harness/acgl2RainRig.ts';
import { addChain, addMesh, blockId, frame, makeRec, matrix } from './_harness/acgl2WorldRig.ts';
import { glslFunction } from './_harness/glslEval.ts';

type V3 = [number, number, number];
const NEAR: V3 = [100, 50, 100];
const FAR: V3 = [40123.4, 61.2, 31987.6];
const DEPTH_RANGE_M = 130;
/** Surface slots of the test meshes, and their caster class. */
const OPAQUE = 100, CLIP = 101, GLASS = 102;

/** The rain rig with a world that classifies casters, the block of `cam`, and frames taken from there. */
function scene(cam: V3 = NEAR, fakeOpts: Parameters<typeof rainRig>[0] = {}) {
  const t = rainRig(fakeOpts);
  const r = t.r;
  const classOf = (slot: number): number => (slot === CLIP ? SURF_CLIP : slot === GLASS ? SURF_NO_CAST : SURF_OPAQUE);
  const store = r.w.store as { casterBits?: (c: number, ch: boolean) => number; batchCaster?: (row: number) => number };
  store.casterBits = (chain, character) => {
    const m = r.meshes[r.chains[chain]!.levelMesh[0]!]!;
    return partCasterBits(m.batchEnd - m.batchStart, (k: number) => classOf(r.batches.slot[m.batchStart + k]!), m.radius, character);
  };
  store.batchCaster = (row) => classOf(r.batches.slot[row]!);
  const id = blockId(Math.floor(cam[0] / 192), Math.floor(cam[2] / 192));
  const slot = r.w.addBlock(id);
  const chain = (radius: number, surface = OPAQUE): number => addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius, slotBase: surface })]);
  /** A static part at `offset` metres from the camera's start. */
  const part = (c: number, offset: V3, flags = 0): number => {
    const p: V3 = [cam[0] + offset[0], cam[1] + offset[1], cam[2] + offset[2]];
    return r.w.addPart(slot, c, matrix(...p), p[0], p[1], p[2], flags);
  };
  let time = 10;
  const now = { at: cam.slice() as V3 };
  /** One frame with the camera at `now.at`; `extra.rain` defaults to the shipped drops. */
  const run = (extra: Parameters<typeof t.run>[0] & { wait?: number } = {}) => {
    const { wait, ...over } = extra;
    time += wait ?? 0.016;
    const from = r.fake.log.length;
    const out = t.run({ ...frame(now.at), timeSec: time, rain: RAIN_DEFAULTS, ...over });
    return { ...out, calls: r.fake.log.slice(from) };
  };
  /** Run until the program has linked and the drops draw. */
  const linked = (extra: Parameters<typeof run>[0] = {}) => { run(extra); return run(extra); };
  const cover = (): RainCover | null => (r.a as unknown as { cover: RainCover | null }).cover;
  return { t, r, id, slot, chain, part, run, linked, now, cover };
}

const named = (calls: readonly FakeCall[], method: string, name: string): ArrayLike<number>[] =>
  calls.filter((c) => c.name === method && (c.args[0] as { name?: string } | null)?.name === name).map((c) => c.args[method === 'uniformMatrix4fv' ? 2 : 1] as ArrayLike<number>);
const lightVP = (calls: readonly FakeCall[]): ArrayLike<number>[] => named(calls, 'uniformMatrix4fv', 'u_lightVP');
const coverAt = (calls: readonly FakeCall[]): ArrayLike<number> => named(calls, 'uniform3fv', 'u_rainCoverAt').at(-1)!;
const shear = (calls: readonly FakeCall[]): ArrayLike<number> => named(calls, 'uniform3fv', 'u_rainCoverShear').at(-1)!;

/** Where the caster program puts a camera-relative point: the map coordinate and depth, both 0..1 across the map. */
function inMap(m: ArrayLike<number>, p: V3): { st: [number, number]; depth: number } {
  const clip = [0, 1, 2].map((row) => m[row]! * p[0] + m[4 + row]! * p[1] + m[8 + row]! * p[2] + m[12 + row]!);
  return { st: [clip[0]! * 0.5 + 0.5, clip[1]! * 0.5 + 0.5], depth: clip[2]! * 0.5 + 0.5 };
}
const glslSt = glslFunction(GLSL_RAIN_COVER_ST);
const glslCovered = glslFunction(GLSL_RAIN_COVERED);
/** The vertex stage's answer for a drop at camera-relative `p` over a map whose texel at `st` holds `stored(st)`. */
function dropCovered(calls: readonly FakeCall[], p: V3, stored: (st: readonly number[]) => number): boolean {
  const at = coverAt(calls), k = shear(calls);
  const st = glslSt(p, [k[0]!, k[1]!], [at[0]!, at[1]!]) as number[];
  const depth = at[2]! - p[1] / DEPTH_RANGE_M;
  const got = glslCovered(st, depth, stored(st)) === 1;
  expect(rainCovered(rainCoverSt(p, k, at), depth, stored(st))).toBe(got);
  return got;
}

const wind = (windX: number, windZ: number): RainInput => ({ ...RAIN_DEFAULTS, windX, windZ });

afterEach(() => { vi.restoreAllMocks(); });

describe('the map and the drops agree', () => {
  for (const cam of [NEAR, FAR]) for (const [wx, wz] of [[2, 1.5], [0, 0], [-6, 3]] as const) {
    it(`a roof point and the drop path through it land on the same spot: wind (${wx}, ${wz}), camera at ${cam[0]}`, () => {
      const s = scene(cam);
      s.part(s.chain(6), [3, 4, -6], PART_BUILDING);
      s.linked({ rain: wind(wx, wz) });
      const got = s.run({ rain: { ...wind(wx, wz), cover: 2 } });
      const m = lightVP(got.calls).at(-1)!;
      for (let k = 12; k < 15; k++) expect(Math.abs(m[k]!), 'no absolute coordinate reaches float32').toBeLessThan(2);
      const roof: V3 = [3.7, 4, -6.2];
      const r = inMap(m, roof);
      for (const below of [0, 3, 9]) {
        const p: V3 = [roof[0] + (wx / 9) * below, roof[1] - below, roof[2] + (wz / 9) * below];
        const st = rainCoverSt(p, shear(got.calls), coverAt(got.calls));
        expect(Math.abs(st[0] - r.st[0]) * RAIN_COVER_SIDE_M).toBeLessThan(0.01);
        expect(Math.abs(st[1] - r.st[1]) * RAIN_COVER_SIDE_M).toBeLessThan(0.01);
        expect((coverAt(got.calls)[2]! - p[1] / DEPTH_RANGE_M - r.depth) * DEPTH_RANGE_M).toBeCloseTo(below, 2);
      }
    });
  }

  it('every drop of the box is inside the map, at every yaw and with the camera up to 6 m off the drawn centre on every axis', () => {
    const s = scene();
    s.linked();
    const pass = (s.r.a as unknown as { rain: { centre: Float32Array; coverAt: Float32Array; coverShear: Float32Array } }).rain;
    const viewOf = (cam: V3, yaw: number, pitch: number): Float64Array => {
      const f: V3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
      const r: V3 = [-Math.cos(yaw), 0, Math.sin(yaw)];
      const u: V3 = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
      const dot = (a: V3): number => a[0] * cam[0] + a[1] * cam[1] + a[2] * cam[2];
      return new Float64Array([r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, -dot(r), -dot(u), dot(f), 1]);
    };
    const offsets = [-6, 0, 6]; // half a step and the hold: as far as a drawn centre is kept
    let worst = 0, checked = 0, low = 1, high = 0;
    for (const dx of offsets) for (const dy of offsets) for (const dz of offsets) for (let deg = 0; deg < 360; deg += 10) {
      const cam: V3 = [NEAR[0] + dx, NEAR[1] + dy, NEAR[2] + dz];
      const pitch = ((deg / 10) % 3 - 1) * 1.4;
      s.r.a.beginFrame(s.t.frameWith({ ...frame(cam), view: viewOf(cam, (deg * Math.PI) / 180, pitch), rain: RAIN_DEFAULTS }));
      expect(pass.coverShear[2]).toBe(1);
      for (let corner = 0; corner < 8; corner++) {
        const p = [0, 1, 2].map((k) => pass.centre[k]! + ((corner >> k & 1) - 0.5) * RAIN_BOX_M[k]!);
        const st = rainCoverSt(p, pass.coverShear, pass.coverAt);
        const depth = pass.coverAt[2]! - p[1]! / DEPTH_RANGE_M;
        low = Math.min(low, depth); high = Math.max(high, depth);
        worst = Math.max(worst, Math.abs(st[0] - 0.5), Math.abs(st[1] - 0.5));
        checked++;
      }
    }
    expect(checked).toBe(27 * 36 * 8);
    expect(s.r.a.rainStats!.coverDraws).toBe(1); // the one map drawn at the start served every pose: the camera really was off its centre
    expect(low).toBeGreaterThan(0);
    expect(high).toBeLessThan(1); // and every drop is within the map's height range
    expect(worst).toBeLessThan(0.5);
    expect(worst).toBeGreaterThan(0.4); // the corners do come near the edge: a smaller map would fail
  });

  it('the map stays fixed in the world while the camera moves inside its step', () => {
    const s = scene();
    s.part(s.chain(6), [3, 4, -6], PART_BUILDING);
    const [wx, wz] = [2, 1.5];
    const first = lightVP(s.linked().calls).at(-1)!;
    const map = Array.from(first);
    const roof: V3 = [3.7, 4, -6.2]; // from the camera of the drawing
    const r = inMap(map, roof);
    const move: V3 = [3, 3, 3];
    s.now.at = [NEAR[0] + move[0], NEAR[1] + move[1], NEAR[2] + move[2]];
    const got = s.run();
    expect(s.r.a.rainStats!.coverDraws).toBe(1);
    expect(lightVP(got.calls)).toHaveLength(0);
    for (const below of [0, 3, 9]) {
      const p: V3 = [roof[0] + (wx / 9) * below - move[0], roof[1] - below - move[1], roof[2] + (wz / 9) * below - move[2]];
      const st = rainCoverSt(p, shear(got.calls), coverAt(got.calls));
      expect(Math.abs(st[0] - r.st[0]) * RAIN_COVER_SIDE_M).toBeLessThan(0.01);
      expect(Math.abs(st[1] - r.st[1]) * RAIN_COVER_SIDE_M).toBeLessThan(0.01);
      expect((coverAt(got.calls)[2]! - p[1] / DEPTH_RANGE_M - r.depth) * DEPTH_RANGE_M).toBeCloseTo(below, 2);
    }
  });
});

describe('the caster program', () => {
  it('with the foliage sway on and linked, u_lightVP goes to the program the shadow pipeline draws with', () => {
    const s = scene();
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    s.linked();
    const a = s.r.a as unknown as { standardPipelines(): ReadonlyArray<{ program: { name: string; handle: unknown } }>; programs: { get(name: string): { handle: unknown } } };
    for (let i = 0; i < 4 && a.standardPipelines()[PIPE_SHADOW]!.program.name !== 'shadowSway'; i++) s.run({ sway: true });
    const caster = a.standardPipelines()[PIPE_SHADOW]!.program;
    expect(caster.name).toBe('shadowSway');
    expect(caster.handle).not.toBe(a.programs.get('shadow').handle);
    const from = s.r.fake.log.length;
    s.r.a.beginFrame(s.t.frameWith({ ...frame(s.now.at), sway: true, rain: { ...RAIN_DEFAULTS, cover: 2 } })); // beginFrame alone: every draw in it is the cover's
    let current: unknown = null, uploads = 0, draws = 0;
    s.r.fake.log.forEach((c, i) => {
      if (c.name === 'useProgram') current = c.args[0];
      if (i < from) return;
      if (c.name === 'uniformMatrix4fv' && (c.args[0] as { name: string }).name === 'u_lightVP') {
        uploads++;
        expect((c.args[0] as { program: unknown }).program).toBe(caster.handle);
        expect(current).toBe(caster.handle);
      }
      if (c.name === 'drawElements') { draws++; expect(current).toBe(caster.handle); }
    });
    expect(uploads).toBe(1);
    expect(draws).toBeGreaterThan(0);
  });
});

describe('what is covered', () => {
  it('under a 4 x 4 m roof 3 m up, with the edge on the windward side; not above it or beside it', () => {
    const s = scene();
    s.part(s.chain(3), [4, 1.4, 0], PART_BUILDING);
    s.linked();
    const got = s.run({ rain: { ...RAIN_DEFAULTS, cover: 2 } });
    const m = lightVP(got.calls).at(-1)!;
    const ground = -1.6, roofY = ground + 3; // camera-relative
    const corners = [[2, -2], [6, -2], [2, 2], [6, 2]].map(([x, z]) => inMap(m, [x!, roofY, z!]));
    const roofDepth = corners[0]!.depth;
    const lo = [0, 1].map((k) => Math.min(...corners.map((c) => c.st[k]!))), hi = [0, 1].map((k) => Math.max(...corners.map((c) => c.st[k]!)));
    const stored = (st: readonly number[]): number => (st[0]! >= lo[0]! && st[0]! <= hi[0]! && st[1]! >= lo[1]! && st[1]! <= hi[1]! ? roofDepth : 1);
    const at = (x: number, y: number, z: number): boolean => dropCovered(got.calls, [x, y, z], stored);
    const kx = 2 / 9, kz = 1.5 / 9, h = 3; // the wind blows toward +x and +z, so the dry patch lies that way of the roof
    expect(at(4, ground, 0)).toBe(true);
    expect(at(4, roofY + 1, 0)).toBe(false); // above the roof
    expect(at(4, ground, 4)).toBe(false); // beside it
    expect(at(2 + h * kx / 2, ground, 0)).toBe(false); // under the windward edge: wet
    expect(at(2 + h * kx + 0.1, ground, 0)).toBe(true);
    expect(at(6 + h * kx - 0.1, ground, 0)).toBe(true); // past the leeward edge: dry
    expect(at(6 + h * kx + 0.1, ground, 0)).toBe(false);
    expect(at(4, ground, -2 + h * kz / 2)).toBe(false);
    expect(at(4, ground, 2 + h * kz - 0.1)).toBe(true);
    expect(at(4, ground, 2 + h * kz + 0.1)).toBe(false);
  });

  it('outside the map, over an empty texel and within the slack nothing is covered', () => {
    for (const [st, depth, stored, want] of [
      [[0.5, 0.5], 0.6, 0.5, true], [[0.5, 0.5], 0.5002, 0.5, false], [[-0.01, 0.5], 0.6, 0.5, false], [[0.5, 1], 0.6, 0.5, false],
      [[1, 0.5], 0.6, 0.5, false], [[0.5, -0.01], 0.6, 0.5, false], [[0.5, 0.5], 1.01, 1, false],
    ] as const) {
      expect(glslCovered([...st], depth, stored) === 1, `${st} ${depth} ${stored}`).toBe(want);
      expect(rainCovered(st, depth, stored)).toBe(want);
    }
  });

  it('the vertex stage reads the texel of the drop and culls on the answer', () => {
    const v = rainVertex();
    for (const text of [
      'uniform highp sampler2D u_rainCover;', 'vec2 st = rainCoverSt(head, u_rainCoverShear.xy, u_rainCoverAt.xy);',
      'float stored = texelFetch(u_rainCover, ivec2(clamp(st, 0.0, 0.99999) * 512.0), 0).r;', 'if (rainCovered(st, u_rainCoverAt.z - head.y / 130.0, stored)) {',
    ]) expect(v).toContain(text);
  });
});

describe('what covers', () => {
  it('buildings and static parts of 1 m and more; not scenery, server objects, small or clear parts or parts outside the box; clip surfaces through the clip pipeline', () => {
    const s = scene();
    const building = s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    const metre = s.part(s.chain(1), [-8, 0, 0]);
    const clip = s.part(s.chain(3, CLIP), [0, 0, 8]);
    s.part(s.chain(3), [0, 0, -8], PART_SCENERY);
    s.part(s.chain(0.5), [12, 0, 12]);
    s.part(s.chain(3, GLASS), [-12, 0, 12]);
    s.part(s.chain(3), [100, 0, 0]);
    const h = s.r.w.dyn!.addObject(makeRec(70, [s.chain(3)]));
    expect(s.r.w.dyn!.setObjectPose(h, matrix(NEAR[0] + 4, NEAR[1], NEAR[2] + 4))).toBe(true);
    const creature = s.r.w.dyn!.addObject(makeRec(71, [s.chain(3)]));
    s.r.w.dyn!.setObjectPose(creature, matrix(NEAR[0] - 4, NEAR[1], NEAR[2] + 4));
    s.r.w.dyn!.setObjectCharacter(creature, true);
    // Positive control: the server object is a far-cascade caster, so only the cover's own rule leaves it out.
    const listed: number[] = [];
    s.r.w.casters.begin(1);
    for (let i = s.r.w.casters.next(); i >= 0; i = s.r.w.casters.next()) listed.push(i);
    expect(listed.some((i) => i < s.r.w.dynCap)).toBe(true);
    s.linked();
    const c = s.cover()!;
    const recs = Array.from({ length: c.count }, (_, k) => [c.list[k * REC_INTS], c.list[k * REC_INTS + 2]]);
    expect(recs).toEqual([[PIPE_SHADOW, building], [PIPE_SHADOW, metre], [PIPE_SHADOW_CLIP, clip]]);
    expect(s.r.a.rainStats).toMatchObject({ coverRecords: 3, coverDraws: 1 });
  });
});

describe('when the map is drawn again', () => {
  const draws = (s: ReturnType<typeof scene>): number => s.r.a.rainStats!.coverDraws;

  it('not while the camera stays in its step; once on crossing it, in x, y or z; and on a change of wind', () => {
    const s = scene();
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    s.linked();
    for (let i = 0; i < 5; i++) s.run();
    expect(draws(s)).toBe(1);
    s.now.at[0] = 104.9; s.run();
    expect(draws(s)).toBe(1);
    s.now.at[0] = 106.1; s.run(); s.run();
    expect(draws(s)).toBe(2);
    s.now.at[1] = 56.1; s.run(); s.run();
    expect(draws(s)).toBe(3);
    s.now.at[2] = 93.9; s.run(); s.run();
    expect(draws(s)).toBe(4);
    s.run({ rain: wind(3, 1.5) }); s.run({ rain: wind(3, 1.5) });
    expect(draws(s)).toBe(5);
    s.run({ rain: { ...wind(3, 1.5), fallMps: 6 } });
    expect(draws(s)).toBe(6);
  });

  it('not while the camera rocks across a step line, in x, y or z; once when it is more than 1 m past the line', () => {
    const s = scene();
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    s.linked();
    let expected = 1;
    expect(draws(s)).toBe(expected);
    for (const axis of [0, 1, 2]) {
      const line = NEAR[axis]! + 5;
      for (let i = 0; i < 10; i++) { s.now.at[axis] = line + (i % 2 === 0 ? -0.5 : 0.5); s.run(); }
      expect(draws(s), `rocking, axis ${axis}`).toBe(expected);
      s.now.at[axis] = line + 1.1; s.run(); s.run();
      expect(draws(s), `past the hold, axis ${axis}`).toBe(++expected);
      s.now.at[axis] = line - 0.5; s.run(); // back over the line: the new centre is held in turn
      expect(draws(s), `back, axis ${axis}`).toBe(expected);
      s.now.at[axis] = NEAR[axis]! + 10 - 6.1; s.run(); s.run(); // and let go of downward too
      expect(draws(s), `down past the hold, axis ${axis}`).toBe(++expected);
    }
  });

  it('once after a static part is added or freed, no sooner than 250 ms after the last drawing', () => {
    const s = scene();
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    const c = s.chain(3);
    s.linked();
    s.part(c, [-8, 0, 0]);
    s.run({ wait: 0.1 });
    expect(draws(s)).toBe(1);
    s.run({ wait: 0.2 });
    expect(draws(s)).toBe(2);
    expect(s.r.a.rainStats!.coverRecords).toBe(2);
    for (let i = 0; i < 20; i++) s.run({ wait: 0.1 });
    expect(draws(s)).toBe(2);
    s.r.w.clearObjects(s.slot);
    s.run({ wait: 0.3 });
    expect(draws(s)).toBe(3);
    expect(s.r.a.rainStats!.coverRecords).toBe(0);
  });

  it('not for scenery, small parts or server objects coming and going', () => {
    const s = scene();
    s.linked();
    s.part(s.chain(3), [8, 0, 0], PART_SCENERY);
    s.part(s.chain(0.5), [-8, 0, 0]);
    const h = s.r.w.dyn!.addObject(makeRec(70, [s.chain(3)]));
    s.r.w.dyn!.setObjectPose(h, matrix(NEAR[0], NEAR[1], NEAR[2] + 4));
    s.run({ wait: 1 });
    s.r.w.dyn!.removeObject(h);
    s.run({ wait: 1 });
    expect(draws(s)).toBe(1);
  });

  it('never in a group with no rain, with rain off or indoors, and every frame with cover 2', () => {
    const s = scene();
    const build = vi.spyOn(RainCover.prototype, 'build');
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    const made = s.r.fake.created('framebuffer').length;
    s.t.input.dayGroup = 1;
    s.linked(); s.run();
    expect(s.r.fake.created('framebuffer')).toHaveLength(made);
    s.t.input.dayGroup = 0;
    s.run();
    expect(build).toHaveBeenCalledTimes(1);
    const idle = (): void => { s.now.at[0] += 20; s.run(); s.run(); expect(build).toHaveBeenCalledTimes(1); };
    s.t.input.dayGroup = 1; idle();
    s.t.input.dayGroup = 0; s.t.input.playerOutside = false; idle();
    s.t.input.playerOutside = true;
    s.now.at[0] += 20; s.run({ rain: null }); s.run({ rain: null });
    expect(build).toHaveBeenCalledTimes(1);
    s.linked(); // positive control: back outside with drops, the map is drawn
    expect(build).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 3; i++) s.run({ rain: { ...RAIN_DEFAULTS, cover: 2 } });
    expect(build).toHaveBeenCalledTimes(5);
  });
});

describe('without a map the drops draw uncovered', () => {
  const warned = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
  const uncovered = (s: ReturnType<typeof scene>, extra: Parameters<ReturnType<typeof scene>['run']>[0] = {}): void => {
    for (let i = 0; i < 4; i++) {
      const got = s.run(extra);
      expect(got.drops).toEqual([6000]);
      expect(shear(got.calls)[2]).toBe(0);
    }
    expect(s.r.a.health.ok).toBe(true);
    expect(s.r.a.rainFailure).toBeNull();
  };

  it('cover 0: no map is made', () => {
    const w = warned();
    const s = scene();
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    const made = s.r.fake.created('framebuffer').length;
    s.linked({ rain: { ...RAIN_DEFAULTS, cover: 0 } });
    uncovered(s, { rain: { ...RAIN_DEFAULTS, cover: 0 } });
    expect(s.r.fake.created('framebuffer')).toHaveLength(made);
    expect(w).not.toHaveBeenCalled();
  });

  it('an incomplete framebuffer: one warning, one try, nothing left behind', () => {
    const w = warned();
    let refuse = false;
    const s = scene(NEAR, { framebufferStatus: () => (refuse ? 0 : 0x8cd5) });
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    s.run();
    refuse = true;
    const made = s.r.fake.created('framebuffer').length, gone = s.r.fake.deleted('framebuffer').length;
    s.run();
    uncovered(s);
    expect(s.r.fake.created('framebuffer')).toHaveLength(made + 1);
    expect(s.r.fake.deleted('framebuffer')).toHaveLength(gone + 1);
    expect(w).toHaveBeenCalledTimes(1);
  });

  it('a context lost before its event: no warning, nothing latched, and the map is made later', () => {
    const w = warned();
    let asked = 0, refuse = false;
    const s = scene(NEAR, { framebufferStatus: () => { asked++; return refuse ? 0 : 0x8cd5; } });
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    s.linked({ rain: { ...RAIN_DEFAULTS, cover: 0 } }); // the drops draw and no map has been asked for
    const made = s.r.fake.created('framebuffer').length, gone = s.r.fake.deleted('framebuffer').length, textures = s.r.fake.deleted('texture').length;
    const before = asked;
    refuse = true; s.r.fake.setOptions({ contextLost: true });
    s.run(); s.run();
    expect(asked - before).toBe(2); // tried again on the next frame
    expect(s.r.fake.created('framebuffer')).toHaveLength(made + 2);
    expect(s.r.fake.deleted('framebuffer')).toHaveLength(gone + 2);
    expect(s.r.fake.deleted('texture')).toHaveLength(textures + 2);
    refuse = false; s.r.fake.setOptions({ contextLost: false });
    s.run();
    expect(s.r.a.rainStats).toMatchObject({ coverDraws: 1 });
    s.r.a.restoreContext();
    expect(s.r.a.finishPrograms()).toBeNull();
    s.linked(); s.run();
    expect(s.r.a.rainStats).toMatchObject({ coverDraws: 1, coverRecords: 1 });
    expect(w).not.toHaveBeenCalled();
  });

  it('a program link in flight: no framebuffer made and no status asked, and the map comes after it', () => {
    let asked = 0;
    const s = scene(NEAR, { framebufferStatus: () => { asked++; return 0x8cd5; } });
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    const without = { ...RAIN_DEFAULTS, cover: 0 } as const;
    s.linked({ rain: without });
    const pending: Array<() => void> = [];
    const queue = linkQueueFor(s.r.fake.gl, { parallel: false, timers: { now: () => 0, set: (fn) => { pending.push(fn); return pending.length; }, clear: () => {} } });
    queue.submit({
      name: 'land', linked: () => {}, abandon: () => {},
      issue: () => { const gl = s.r.fake.gl, p = gl.createProgram()!; gl.linkProgram(p); },
    });
    pending.shift()!();
    expect(queue.inFlight).toBe(true);
    const made = s.r.fake.created('framebuffer').length, before = asked;
    for (let i = 0; i < 3; i++) expect(s.run().drops).toEqual([6000]);
    expect(s.r.fake.created('framebuffer')).toHaveLength(made);
    expect(asked).toBe(before);
    queue.reset();
    expect(queue.inFlight).toBe(false);
    s.run();
    expect(s.r.fake.created('framebuffer')).toHaveLength(made + 1);
    expect(s.r.a.rainStats).toMatchObject({ coverDraws: 1 });
  });

  it('a throw: one warning, and the drops stay', () => {
    const w = warned();
    const s = scene();
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    const build = vi.spyOn(RainCover.prototype, 'build').mockImplementation(() => { throw new Error('boom'); });
    s.linked();
    uncovered(s);
    expect(build).toHaveBeenCalledTimes(1);
    expect(w).toHaveBeenCalledTimes(1);
    expect(String(w.mock.calls[0]![1])).toContain('boom');
  });
});

describe('the sun shadow in the same frame', () => {
  it('keeps its records, its u_lightVP upload and its draw calls', () => {
    const MAP = new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, -0.5, 0, -0.5, 1]);
    const shot = (rain: RainInput | null) => {
      const s = scene();
      s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
      s.part(s.chain(3, CLIP), [0, 0, 8]);
      s.part(s.chain(3), [0, 0, -8], PART_SCENERY);
      s.run({ rain }); s.run({ rain });
      return [0, 1].map(() => {
        s.now.at[0] = s.now.at[0] === 100 ? 107 : 100; // the cover draws again in both of the frames compared
        s.r.a.beginFrame(s.t.frameWith({ ...frame(s.now.at), rain }));
        const from = s.r.fake.log.length;
        const records = s.r.a.drawShadowCasters(1024, MAP);
        const calls = s.r.fake.log.slice(from);
        const sp = (s.r.a as unknown as { shadowPass: { list: Int32Array; count: number } }).shadowPass;
        return {
          records, list: Array.from(sp.list.subarray(0, sp.count * REC_INTS)), lightVP: lightVP(calls).map((m) => Array.from(m)),
          draws: calls.filter((c) => c.name.startsWith('draw') && c.name !== 'drawBuffers').map((c) => [c.name, ...c.args]),
          covers: rain ? s.r.a.rainStats!.coverDraws : 0,
        };
      });
    };
    const off = shot(null), on = shot(RAIN_DEFAULTS);
    expect(on.map((x) => x.covers)).toEqual([2, 3]);
    for (let i = 0; i < 2; i++) {
      expect(off[i]!.records).toBeGreaterThan(0);
      expect(off[i]!.lightVP).toHaveLength(1);
      const { covers: _a, ...a } = off[i]!, { covers: _b, ...b } = on[i]!;
      expect(b).toEqual(a);
    }
  });
});

describe('the map\'s GL objects', () => {
  it('rain off and on, and context loss and restore: released and made again, and no old object is bound', () => {
    const s = scene();
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    s.linked();
    const held = () => s.cover() as unknown as { tex: unknown; fb: unknown };
    const first = { ...held() };
    expect(first.tex).not.toBeNull();
    s.run({ rain: null });
    expect(s.cover()).toBeNull();
    expect(s.r.fake.deleted('framebuffer')).toContain(first.fb);
    expect(s.r.fake.deleted('texture')).toContain(first.tex);
    const from = s.r.fake.log.length;
    s.linked();
    const second = { ...held() };
    expect(second.fb).not.toBe(first.fb);
    expect(second.tex).not.toBe(first.tex);
    s.r.a.restoreContext();
    expect(s.cover()).toBeNull();
    expect(s.r.a.finishPrograms()).toBeNull();
    const restored = s.r.fake.log.length;
    s.linked(); s.run();
    expect(held().fb).not.toBe(second.fb);
    expect(held().tex).not.toBe(second.tex);
    expect(s.r.a.rainStats).toMatchObject({ coverDraws: 1, coverRecords: 1 });
    const bound = (at: number): unknown[] => s.r.fake.log.slice(at).filter((c) => /^(bindTexture|bindFramebuffer|framebufferTexture2D)$/.test(c.name)).flatMap((c) => c.args);
    for (const old of [first.tex, first.fb]) expect(bound(from)).not.toContain(old);
    for (const old of [first.tex, first.fb, second.tex, second.fb]) expect(bound(restored)).not.toContain(old);
    expect(bound(restored)).toContain(held().tex); // positive control: the log does see the binds
  });
});

describe('the shared texture unit', () => {
  it('no program samples both the cover map and the markers, and no sampler object is bound on the unit', () => {
    expect(RAIN_COVER_UNIT).toBe(TEX_UNIT_MARKER);
    const all = [...programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true }), ...rainProgramSources()];
    const texts = all.map((p) => ({ name: p.name, text: p.vertex + p.fragment }));
    expect(texts.filter((p) => p.text.includes('u_marker')).map((p) => p.name)).toEqual(['marker']);
    expect(texts.filter((p) => p.text.includes('u_rainCover')).map((p) => p.name)).toEqual(['rain']);
    const s = scene();
    s.part(s.chain(6), [8, 0, 0], PART_BUILDING);
    s.linked();
    const log = s.r.fake.log;
    expect(log.filter((c) => c.name === 'uniform1i' && (c.args[0] as { name?: string } | null)?.name === 'u_rainCover').map((c) => c.args[1])).toEqual([RAIN_COVER_UNIT]);
    expect(log.filter((c) => c.name === 'bindSampler' && c.args[0] === RAIN_COVER_UNIT && c.args[1] !== null)).toEqual([]);
  });
});
