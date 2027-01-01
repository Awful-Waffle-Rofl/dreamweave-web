/**
 * Falling rain drops (acgl2 rain/RainPass.ts, shaders/rain.ts): where the drops are (world fixed under a turning and a moving camera, far from the origin; falling), what the GL receives,
 * and that the shader's own position helpers and hash agree with the CPU twin the position tests run. The pixels are not run here: `tools/glsl-compile-check.ts` compiles the program.
 */
import { describe, expect, it } from 'vitest';
import { Executor } from '../packages/acgl2/src/draw/Executor.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { RAIN_AT_AMOUNT, RAIN_AT_HEIGHT, RAIN_AT_TIME, RainPass } from '../packages/acgl2/src/rain/RainPass.js';
import { RAIN_BOX_M, RAIN_DEFAULTS, RAIN_MAX_DROPS, type RainInput } from '../packages/acgl2/src/rain/contract.js';
import {
  GLSL_RAIN_LIGHT, GLSL_RAIN_OUT, GLSL_RAIN_PCG, GLSL_RAIN_POS, GLSL_RAIN_SPEED, rainDropRel, rainPcg, rainProgramSources, rainVertex, type RainUniforms,
} from '../packages/acgl2/src/shaders/rain.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { glslFunction } from './_harness/glslEval.ts';

type V3 = [number, number, number];

/** A world-to-eye matrix (column-major) for a camera at `cam` looking along heading `yaw` (radians from +z), pitched up by `pitch`. */
function viewOf(cam: V3, yaw: number, pitch = 0): Float64Array {
  const f: V3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
  const r: V3 = [-Math.cos(yaw), 0, Math.sin(yaw)];
  const u: V3 = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  const dot = (a: V3): number => a[0] * cam[0] + a[1] * cam[1] + a[2] * cam[2];
  return new Float64Array([r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, -dot(r), -dot(u), dot(f), 1]);
}

function rig(opts: { linked?: boolean } = {}) {
  const fake = createFakeGl();
  const gl = fake.gl;
  const src = rainProgramSources()[0]!;
  const handle = gl.createProgram()!;
  for (const [type, text] of [[gl.VERTEX_SHADER, src.vertex], [gl.FRAGMENT_SHADER, src.fragment]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, text); gl.compileShader(s); gl.attachShader(handle, s);
  }
  gl.linkProgram(handle);
  const cache = new GlStateCache(gl);
  const program = { name: 'rain', handle, uDraw: null, uMultiPart: null, uPass: null };
  let bound = 0;
  const pass = new RainPass({ gl, cache, executor: new Executor(cache, null), program: () => (opts.linked === false ? null : program), bindFrame: () => { bound++; } });
  /** Stage and draw, and read back what the draw uploaded. */
  const shoot = (cam: V3, yaw: number, o: { amount?: number; time?: number; input?: RainInput | null; pitch?: number } = {}) => {
    pass.at[RAIN_AT_AMOUNT] = o.amount ?? 1; pass.at[RAIN_AT_TIME] = o.time ?? 12.25; pass.at[RAIN_AT_HEIGHT] = 1080;
    const n = pass.stage(o.input === undefined ? RAIN_DEFAULTS : o.input, cam, viewOf(cam, yaw, o.pitch));
    const from = fake.log.length;
    const draws = pass.draw();
    const calls = fake.since(from);
    const uniform = (name: string): number[] => {
      const call = calls.find((c) => (c.name === 'uniform3fv' || c.name === 'uniform2fv') && (c.args[0] as { name: string }).name === name);
      return Array.from(call!.args[1] as ArrayLike<number>);
    };
    const u = (): RainUniforms => ({ fall: uniform('u_rainFall'), wrap: uniform('u_rainWrap'), centre: uniform('u_rainCentre') });
    return { n, draws, calls, uniform, u };
  };
  return { fake, cache, pass, shoot, bound: () => bound };
}

const mod = (x: number, m: number): number => ((x % m) + m) % m;
/** The distance from x to the nearest multiple of m. */
const offGrid = (x: number, m: number): number => { const r = mod(x, m); return Math.min(r, m - r); };
const unit = (h: number): number => (h >>> 8) / 16777216;
const DROPS = 2000;
const few: RainInput = { ...RAIN_DEFAULTS, drops: DROPS };
const out = new Float64Array(4);

/** Every drop's world position, and its camera-relative one. */
function drops(cam: V3, u: RainUniforms): Array<{ world: V3; rel: V3; s: number }> {
  return Array.from({ length: DROPS }, (_, i) => {
    rainDropRel(i, u, out);
    const rel: V3 = [out[0]!, out[1]!, out[2]!];
    return { rel, world: [cam[0] + rel[0], cam[1] + rel[1], cam[2] + rel[2]], s: out[3]! };
  });
}

/** How many of the drops stayed in the same copy of the box; each of those must not have moved, and every drop must differ by whole boxes. */
function unmoved(a: ReturnType<typeof drops>, b: ReturnType<typeof drops>): number {
  let same = 0, worst = 0, worstGrid = 0;
  for (let i = 0; i < a.length; i++) {
    const d = [0, 1, 2].map((k) => b[i]!.world[k]! - a[i]!.world[k]!);
    for (let k = 0; k < 3; k++) worstGrid = Math.max(worstGrid, offGrid(d[k]!, RAIN_BOX_M[k]!));
    if (d.every((v, k) => Math.abs(v) < RAIN_BOX_M[k]! / 2)) { same++; worst = Math.max(worst, ...d.map(Math.abs)); }
  }
  // 1 mm: far tighter than the 1 cm asked for, and tight enough that a box corner worked out in float32 40 km out fails.
  expect(worst).toBeLessThan(0.001);
  expect(worstGrid).toBeLessThan(0.001);
  return same;
}

const FAR: V3 = [40123.4, 61.2, 31987.6];

describe('where the drops are', () => {
  it('turning the camera moves no drop (40 km out, time frozen, yaw swept a full turn)', () => {
    const r = rig();
    const at = (deg: number) => drops(FAR, r.shoot(FAR, (deg * Math.PI) / 180, { input: few }).u());
    let prev = at(0);
    for (let deg = 10; deg <= 360; deg += 10) {
      const next = at(deg);
      expect(unmoved(prev, next)).toBeGreaterThan(DROPS * 0.3);
      prev = next;
    }
  });
  it('moving the camera a metre moves no drop', () => {
    const r = rig();
    for (const step of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [-0.7, 0.2, 0.68]] as V3[]) {
      const cam: V3 = [FAR[0] + step[0], FAR[1] + step[1], FAR[2] + step[2]];
      const a = drops(FAR, r.shoot(FAR, 0.4, { input: few }).u());
      const b = drops(cam, r.shoot(cam, 0.4, { input: few }).u());
      expect(unmoved(a, b)).toBeGreaterThan(DROPS * 0.8);
    }
  });
  it('a drop is at r * box + s * velocity * time, whole boxes aside, also hours into the clock', () => {
    const r = rig();
    for (const time of [0, 7.5, 9876.543]) {
      const all = drops(FAR, r.shoot(FAR, 1.1, { input: few, time }).u());
      const vel = [RAIN_DEFAULTS.windX, -RAIN_DEFAULTS.fallMps, RAIN_DEFAULTS.windZ];
      let worst = 0;
      all.forEach((d, i) => {
        const h = rainPcg(i, 7, 91);
        for (let k = 0; k < 3; k++) worst = Math.max(worst, offGrid(d.world[k]! - unit(h[k]!) * RAIN_BOX_M[k]! - d.s * vel[k]! * time, RAIN_BOX_M[k]!));
      });
      expect(worst, `time ${time}`).toBeLessThan(0.001);
    }
  });
  it('0.1 s later a drop has moved by velocity * s * 0.1, whole boxes aside', () => {
    const r = rig();
    const a = drops(FAR, r.shoot(FAR, 2, { input: few, time: 100 }).u());
    const b = drops(FAR, r.shoot(FAR, 2, { input: few, time: 100.1 }).u());
    const vel = [RAIN_DEFAULTS.windX, -RAIN_DEFAULTS.fallMps, RAIN_DEFAULTS.windZ];
    let worst = 0;
    for (let i = 0; i < DROPS; i++) for (let k = 0; k < 3; k++) worst = Math.max(worst, offGrid(b[i]!.world[k]! - a[i]!.world[k]! - a[i]!.s * vel[k]! * 0.1, RAIN_BOX_M[k]!));
    expect(worst).toBeLessThan(0.001);
    expect(new Set(a.map((d) => d.s)).size).toBe(7);
  });
  it('every drop is inside the box, whose centre is ahead of the camera by (13.5, 5, 13.5) of its forward vector', () => {
    const r = rig();
    for (const [yaw, pitch] of [[0, 0], [2.2, 0.9], [4.4, -1.2]]) {
      const shot = r.shoot(FAR, yaw!, { input: few, pitch: pitch! });
      const c = shot.uniform('u_rainCentre');
      const fwd = [Math.sin(yaw!) * Math.cos(pitch!), Math.sin(pitch!), Math.cos(yaw!) * Math.cos(pitch!)];
      [13.5, 5, 13.5].forEach((m, k) => expect(c[k]).toBeCloseTo(fwd[k]! * m, 5));
      for (const d of drops(FAR, shot.u())) for (let k = 0; k < 3; k++) expect(Math.abs(d.rel[k]! - c[k]!)).toBeLessThanOrEqual(RAIN_BOX_M[k]! / 2 + 1e-4);
    }
  });
});

describe('what draws', () => {
  it('no input, no amount and no linked program draw nothing and make no GL call', () => {
    const r = rig();
    for (const o of [{ input: null }, { amount: 0 }, { amount: Number.NaN }, { input: { ...RAIN_DEFAULTS, drops: -5 } }]) {
      const shot = r.shoot(FAR, 0, o);
      expect([shot.n, shot.draws, shot.calls.length]).toEqual([0, 0, 0]);
    }
    const unlinked = rig({ linked: false }).shoot(FAR, 0);
    expect([unlinked.draws, unlinked.calls.length]).toEqual([0, 0]);
    expect(r.bound()).toBe(0);
  });
  it('the count follows the amount, is capped, and a field that is not a number takes the default', () => {
    const r = rig();
    expect(r.shoot(FAR, 0, { amount: 0.5 }).n).toBe(3000);
    expect(r.shoot(FAR, 0, { amount: 1 }).n).toBe(6000);
    expect(r.shoot(FAR, 0, { amount: 3 }).n).toBe(6000);
    expect(r.shoot(FAR, 0, { input: { ...RAIN_DEFAULTS, drops: 1e9 } }).n).toBe(RAIN_MAX_DROPS);
    const nan = Number.NaN;
    const good = r.shoot(FAR, 0.3);
    const bad = r.shoot(FAR, 0.3, { input: { drops: nan, fallMps: nan, windX: nan, windZ: nan, shutterSec: nan, brightness: nan } });
    expect(bad.n).toBe(6000);
    for (const name of ['u_rainFall', 'u_rainWrap', 'u_rainCentre', 'u_rainStreak', 'u_rainLook']) expect(bad.uniform(name), name).toEqual(good.uniform(name));
    const streak = good.uniform('u_rainStreak');
    [2.0 * 0.045, -9 * 0.045, 1.5 * 0.045].forEach((v, k) => expect(streak[k]).toBeCloseTo(v, 6));
    expect(good.uniform('u_rainLook')[0]).toBeCloseTo(0.8, 6);
    expect(good.uniform('u_rainLook')[1]).toBe(1080);
  });
  it('one instanced strip of 4 vertices, depth tested and never written, blended over, no cull', () => {
    const r = rig();
    const gl = r.fake.gl;
    const shot = r.shoot(FAR, 0);
    expect(shot.draws).toBe(1);
    const draws = shot.calls.filter((c) => c.name === 'drawArraysInstanced');
    expect(draws).toHaveLength(1);
    expect(draws[0]!.args).toEqual([gl.TRIANGLE_STRIP, 0, 4, 6000]);
    const call = (name: string) => shot.calls.filter((c) => c.name === name).map((c) => c.args);
    expect(shot.calls.some((c) => c.name === 'enable' && c.args[0] === gl.DEPTH_TEST)).toBe(true);
    expect(call('depthFunc')).toEqual([[gl.LESS]]);
    expect(call('depthMask')).toEqual([[false]]);
    expect(shot.calls.some((c) => c.name === 'enable' && c.args[0] === gl.BLEND)).toBe(true);
    expect(call('blendFuncSeparate')).toEqual([[gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]]);
    expect(shot.calls.some((c) => c.name === 'disable' && c.args[0] === gl.CULL_FACE)).toBe(true);
    expect(r.pass.stats).toEqual({ drops: 6000, draws: 1 });
    expect(r.bound()).toBe(1);
  });
  it('the vertex array is made once, and again after a context loss; dispose deletes it', () => {
    const r = rig();
    r.shoot(FAR, 0); r.shoot(FAR, 0);
    expect(r.fake.created('vao')).toHaveLength(1);
    r.pass.contextLost();
    r.shoot(FAR, 0);
    expect(r.fake.created('vao')).toHaveLength(2);
    r.pass.dispose();
    expect(r.fake.deleted('vao')).toHaveLength(1);
  });
});

/** Runs the shipped text of the hash: only its three statement forms, on uint32. Anything else in it throws. */
function runPcg(x: number, y: number, z: number): number[] {
  const body = GLSL_RAIN_PCG.slice(GLSL_RAIN_PCG.indexOf('{') + 1, GLSL_RAIN_PCG.lastIndexOf('return v;'));
  const v: Record<string, number> = { x, y, z };
  for (const line of body.split(';').map((s) => s.trim()).filter(Boolean)) {
    let m: RegExpExecArray | null;
    if ((m = /^v = v \* (\d+)u \+ (\d+)u$/.exec(line))) for (const k of 'xyz') v[k] = (Math.imul(v[k]!, Number(m[1])) + Number(m[2])) >>> 0;
    else if ((m = /^v\.([xyz]) \+= v\.([xyz]) \* v\.([xyz])$/.exec(line))) v[m[1]!] = (v[m[1]!]! + Math.imul(v[m[2]!]!, v[m[3]!]!)) >>> 0;
    else if ((m = /^v \^= v >> (\d+)u$/.exec(line))) for (const k of 'xyz') v[k] = (v[k]! ^ (v[k]! >>> Number(m[1]))) >>> 0;
    else throw new Error(`unknown statement ${line}`);
  }
  return [v.x!, v.y!, v.z!];
}

describe('the shader and the CPU twin', () => {
  it('the shipped hash, speed factor and position helpers give the twin\'s drops', () => {
    const speed = glslFunction(GLSL_RAIN_SPEED), pos = glslFunction(GLSL_RAIN_POS);
    const r = rig();
    const u = r.shoot(FAR, 0.7, { time: 321.5 }).u();
    for (let n = 0; n < 50; n++) {
      const i = n * 397;
      const hr = runPcg(i, 7, 91), hq = runPcg(i, 53, 13);
      expect(hr).toEqual(rainPcg(i, 7, 91));
      const s = speed(unit(hq[0]!)) as number;
      const got = pos(hr.map(unit), s, u.fall as number[], u.wrap as number[], [...RAIN_BOX_M], u.centre as number[]) as number[];
      rainDropRel(i, u, out);
      expect(s).toBe(out[3]);
      for (let k = 0; k < 3; k++) expect(got[k]).toBeCloseTo(out[k]!, 9);
    }
  });
  it('the vertex stage feeds those helpers the hashes and uniforms the twin uses', () => {
    const v = rainVertex();
    for (const text of [
      'rainPcg(uvec3(uint(gl_InstanceID), 7u, 91u))', 'rainPcg(uvec3(uint(gl_InstanceID), 53u, 13u))', 'vec3 r = vec3(hr >> 8u) * (1.0 / 16777216.0)',
      'float s = rainSpeed(q.x);', 'rainDropPos(r, s, u_rainFall, u_rainWrap, box, u_rainCentre)', 'vec3 box = vec3(32.0, 16.0, 32.0);',
    ]) expect(v).toContain(text);
  });
  it('the light is the approved look: a Rainy afternoon and night land by the demo values', () => {
    const light = glslFunction(GLSL_RAIN_LIGHT);
    const near = (got: unknown, want: number[]) => (got as number[]).forEach((v, k) => expect(Math.abs(v - want[k]!)).toBeLessThan(0.16));
    near(light([0.23, 0.21, 0.26], [0.70, 0.64, 0.49]), [0.96, 0.93, 0.90]); // day group 3 at t = 0.65
    near(light([0.31, 0.16, 0.40], [0.22, 0.22, 0.22]), [0.50, 0.44, 0.62]); // and at t = 0
    expect(light([0, 0, 0], [0, 0, 0])).toEqual([0.3, 0.3, 0.3]);
    expect(light([1, 1, 1], [1, 1, 1])).toEqual([1, 1, 1]);
  });
  it('colour times alpha is light times k, and the colour never leaves 0..1', () => {
    const out = glslFunction(GLSL_RAIN_OUT);
    for (const light of [[0.3, 0.3, 0.3], [0.5, 0.44, 0.62], [0.96, 0.93, 0.9], [2.1, 1.4, 0.7]]) for (const k of [0, 0.2, 0.8]) {
      const c = out(light, k) as number[];
      for (let i = 0; i < 3; i++) { expect(c[i]! * c[3]!).toBeCloseTo(Math.min(light[i]!, 1) * k, 6); expect(c[i]!).toBeLessThanOrEqual(1); }
      expect(c[3]!).toBeCloseTo(k * Math.max(0.75, ...light.map((x) => Math.min(x, 1))), 6);
    }
    expect((out([1, 1, 1], 1.5) as number[])[3]).toBe(1); // a brightness knob above 1: alpha stays a coverage
  });
  it('the streak: trails up the way it fell, is cut close to the eye, and is two half widths wide', () => {
    const v = rainVertex(), f = rainProgramSources()[0]!.fragment;
    for (const text of [
      'vec3 tail = head - u_rainStreak * (s * (0.75 + 0.5 * q.y));', 'if (ch.w < 0.35 || ct.w < 0.35) {', 'float truePx = 0.0045 * focal.y * 0.5 * h / clip.w;',
      'float drawPx = max(truePx, max(0.75 * h / 1080.0, 0.8));', 'clip.xy += side * (sideSign * 2.0 * drawPx / size) * clip.w;', 'v_light = rainLight(u_ambient.rgb, u_sunColor.rgb);',
      'v_alpha = a * clamp(truePx / drawPx, 0.3, 1.0) * u_rainLook.x;',
    ]) expect(v).toContain(text);
    expect(f).toContain('float k = v_alpha * (1.0 - v_e.x * v_e.x) * smoothstep(0.0, 0.25, v_e.y) * (1.0 - smoothstep(0.35, 1.0, v_e.y));');
    expect(f).toContain('vec4 c = rainOut(v_light, k);');
  });
  it('golden hashes (a change to the constants moves every drop)', () => {
    expect([rainPcg(0, 7, 91), rainPcg(1, 7, 91), rainPcg(5999, 53, 13)]).toEqual([
      [368199092, 826995458, 4232941029], [1768087867, 3746884576, 1543153814], [620261271, 1575719076, 4013369761],
    ]);
  });
});
