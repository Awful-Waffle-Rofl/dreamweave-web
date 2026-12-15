/**
 * acgl2 sky probe (F2): `SkyProbe` renders acgl2's own sky into a cube texture, one face per frame, on a cadence.
 *
 * Pinned here:
 *  - the six face views against the GL cube-map face table (GLES 3.0 table 3.19: sc, tc, ma), independently of how the views are built: a direction's clip position under a face's
 *    `proj * viewRotation` must land on the texel the spec says that direction samples (the convention a consumer samples with);
 *  - the schedule (pure): one face per step, a cycle of six, never a six-face step, the period, every restart trigger;
 *  - the Acgl2 wiring over the fake GL: no probe = no GL call of a probe's kind; a probe draws face 0..5 on six frames, then idles; what reaches GL (the face attachment, the CW front face,
 *    the probe's own Frame block holding that face's `proj * view`, the world's Frame block untouched, the host's target and Frame block bound again); context loss; dispose;
 *  - the SkyPass and Veil draws a face makes: CW pipelines, the probe's Frame block, no `stats` written, weather left out on request, the stars hidden / scaled / fixed.
 * What reaches a real driver (pixels of a face against the sky drawn the normal way) is the GL smoke's: `tools/lib/acgl2-smoke-page.ts`, "sky probe".
 */
import { describe, expect, it } from 'vitest';
import {
  Acgl2, ModelLib, RECOMMENDED_DYNAMIC_PARTS, SKY_PROBE_FACE_FORWARD, SKY_PROBE_FAR, SKY_PROBE_HAZE, SKY_PROBE_MOVE_M, SKY_PROBE_NEAR, SKY_PROBE_TOD_JUMP, SKY_PROBE_WATER, SkyPass, SkyProbe, SkyProbeSchedule,
  particleHostOf, skyProbeFaceView, skyProbeProjection, type SkyFrameInput,
} from '../packages/acgl2/src/index.js';
import { FRAME_OFFSET, viewRotProj } from '../packages/acgl2/src/gl/Ubo.js';
import { SCHED_PERIOD, SCHED_T, SCHED_TOD, SCHED_X, SCHED_Y, SCHED_Z, type SkyProbeOwner } from '../packages/acgl2/src/sky/SkyProbe.js';
import * as K from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import { createSkyVeilRecord, setSkyVeilData, veilSphere } from '@ac/world-geom/records/skyVeil.js';
import type { DayGroup } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { createFakeGl, type FakeCall } from './_harness/acgl2FakeGl.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

// ------------------------------------------------------------------------------------------------------------- the cube convention
/** GLES 3.0 table 3.19: the face a direction samples and its (sc, tc, ma). The expected values here are the spec's, not read from the code under test. */
function specFace(rx: number, ry: number, rz: number): { face: number; sc: number; tc: number; ma: number } {
  const ax = Math.abs(rx), ay = Math.abs(ry), az = Math.abs(rz);
  if (ax >= ay && ax >= az) return rx > 0 ? { face: 0, sc: -rz, tc: -ry, ma: rx } : { face: 1, sc: rz, tc: -ry, ma: -rx };
  if (ay >= az) return ry > 0 ? { face: 2, sc: rx, tc: rz, ma: ry } : { face: 3, sc: rx, tc: -rz, ma: -ry };
  return rz > 0 ? { face: 4, sc: rx, tc: -ry, ma: rz } : { face: 5, sc: -rx, tc: -ry, ma: -rz };
}

describe('the face views are the GL cube convention', () => {
  const proj = skyProbeProjection(SKY_PROBE_NEAR, SKY_PROBE_FAR, new Float64Array(16));
  const clip = new Float32Array(16);
  const toNdc = (face: number, d: number[]): { x: number; y: number; w: number } => {
    viewRotProj(skyProbeFaceView(face, new Float64Array(16)), proj, clip);
    const c = (r: number): number => clip[r] * d[0] + clip[4 + r] * d[1] + clip[8 + r] * d[2];
    const w = c(3);
    return { x: c(0) / w, y: c(1) / w, w };
  };

  it('a direction clips to the texel the spec says it samples, on the face the spec says owns it (500 seeded directions)', () => {
    let seed = 0x2545f491;
    const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000 * 2 - 1; };
    const seen = new Set<number>();
    for (let i = 0; i < 500; i++) {
      const d = [rnd(), rnd(), rnd()];
      const s = specFace(d[0], d[1], d[2]);
      seen.add(s.face);
      const n = toNdc(s.face, d);
      expect(n.w, `w of ${d}`).toBeGreaterThan(0);
      expect(n.x, `x of ${d} on face ${s.face}`).toBeCloseTo(s.sc / Math.abs(s.ma), 9);
      expect(n.y, `y of ${d} on face ${s.face}`).toBeCloseTo(s.tc / Math.abs(s.ma), 9);
    }
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4, 5]); // the sample reached every face
  });

  it('each face looks along its own axis (the centre of the face is that axis), and the views are proper rotations', () => {
    for (let f = 0; f < 6; f++) {
      const d = SKY_PROBE_FACE_FORWARD[f];
      const n = toNdc(f, [d[0], d[1], d[2]]);
      expect(n.x).toBeCloseTo(0, 12);
      expect(n.y).toBeCloseTo(0, 12);
      const v = skyProbeFaceView(f, new Float64Array(16));
      const det = v[0] * (v[5] * v[10] - v[9] * v[6]) - v[4] * (v[1] * v[10] - v[9] * v[2]) + v[8] * (v[1] * v[6] - v[5] * v[2]);
      expect(det).toBeCloseTo(1, 12); // a proper rotation: the winding is reversed by the pipelines' CW front, not by a reflection in the view
    }
  });
});

// ------------------------------------------------------------------------------------------------------------- the schedule
describe('SkyProbeSchedule: one face per step, a cycle of six, never a six-face step', () => {
  const step = (s: SkyProbeSchedule, t: number, o: { tod?: number; group?: number; sig?: number; x?: number; forced?: boolean; period?: number } = {}): number => {
    const i = s.in;
    i[SCHED_T] = t; i[SCHED_TOD] = o.tod ?? 0.5; i[SCHED_X] = o.x ?? 0; i[SCHED_Y] = 0; i[SCHED_Z] = 0; i[SCHED_PERIOD] = o.period ?? 0.5;
    return s.next(o.group ?? 0, o.sig ?? 0, o.forced ?? false);
  };

  it('the first step starts a cycle at face 0 and the next five finish it, then nothing until the period has passed', () => {
    const s = new SkyProbeSchedule();
    expect([0, 1, 2, 3, 4, 5].map((k) => step(s, k * 0.01))).toEqual([0, 1, 2, 3, 4, 5]);
    expect(step(s, 0.06)).toBe(-1);
    expect(step(s, 0.49)).toBe(-1);
    expect(step(s, 0.5)).toBe(0); // 0.5 s after the cycle STARTED (t = 0), not after it ended
    expect(step(s, 0.51)).toBe(1);
    expect(s.restarts).toBe(1); // only the first step was a trigger: a period is not a restart
  });

  it('a slow frame rate never batches faces: every step returns one face or none', () => {
    const s = new SkyProbeSchedule();
    const got: number[] = [];
    for (let k = 0; k < 40; k++) got.push(step(s, k * 0.3, { period: 0.5 })); // 3 fps against a 0.5 s period
    expect(got.every((f) => f >= -1 && f <= 5)).toBe(true);
    expect(got.slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5]); // a cycle longer than the period still runs one face a frame
    expect(got.filter((f) => f === 0).length).toBeGreaterThan(3); // and the next one starts as soon as the period allows
  });

  it('every trigger restarts the cycle at face 0 at once, mid-cycle too', () => {
    const run = (trigger: (s: SkyProbeSchedule) => number): number => {
      const s = new SkyProbeSchedule();
      step(s, 0); step(s, 0.01); step(s, 0.02); // faces 0, 1, 2 done: a cycle is running
      return trigger(s);
    };
    expect(run((s) => step(s, 0.03, { group: 1 }))).toBe(0); // a day-group change
    expect(run((s) => step(s, 0.03, { sig: 4 }))).toBe(0); // a sky-signature change
    expect(run((s) => step(s, 0.03, { tod: 0.5 + SKY_PROBE_TOD_JUMP * 1.5 }))).toBe(0); // a time-of-day step
    expect(run((s) => step(s, -1))).toBe(0); // the clock ran backwards
    expect(run((s) => step(s, 0.03, { x: SKY_PROBE_MOVE_M * 1.5 }))).toBe(0); // a teleport
    expect(run((s) => step(s, 0.03, { forced: true }))).toBe(0); // invalidate()
    expect(run((s) => step(s, 0.03))).toBe(3); // control: no trigger, the cycle goes on
    expect(run((s) => step(s, 0.03, { tod: 0.5 + SKY_PROBE_TOD_JUMP * 0.5, x: SKY_PROBE_MOVE_M * 0.5 }))).toBe(3); // control: under the thresholds
  });

  it('reset() forgets everything: the next step is a first step', () => {
    const s = new SkyProbeSchedule();
    for (let k = 0; k < 6; k++) step(s, k * 0.01);
    s.reset();
    expect(step(s, 0.07)).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------- the Acgl2 wiring
const TARGET = { framebuffer: null, width: 64, height: 48 };
const SKY_IN: SkyFrameInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: false };
const quad = { p: [-1, -1, 1, 1, -1, 1, 0, 1, 1], i: [0, 1, 2] };

function setup(over: Partial<SkyFrameInput> = {}, fog: { color: number[]; near: number; far: number } | null = null) {
  const r = rig();
  const g = r.a.skyGradient!;
  g.setGeometry(quad.p, quad.i);
  g.active = true;
  g.setState(5, 50, 5, 0.5, 0.6, 0.9, 10, 0.2, 0.3, 0.4, 2.5);
  const input: SkyFrameInput = { ...SKY_IN, ...over };
  /** One frame: beginFrame then drawSky pass 0 (what the host's frame does); returns the GL calls drawSky made. */
  const drawFrame = (t = 0, cam: [number, number, number] = [5, 50, 5], patch?: Partial<SkyFrameInput>): FakeCall[] => {
    const f = frame(cam);
    f.sky = { ...input, ...patch, cloudUvTime: t };
    if (fog) f.env = { ...f.env, fog: { color: new Float32Array(fog.color), near: fog.near, far: fog.far } };
    r.a.beginFrame(f);
    const from = r.fake.log.length;
    r.a.drawSky(TARGET, 0);
    return r.fake.since(from);
  };
  return { r, g, drawFrame };
}

const attachments = (calls: FakeCall[]): number[] => calls.filter((c) => c.name === 'framebufferTexture2D').map((c) => c.args[2] as number);

describe('Acgl2 steps its sky probes in drawSky pass 0', () => {
  it('no probe: no framebuffer, no clear, no cube, no frame-block write (the frame is what it was)', () => {
    const { r, drawFrame } = setup();
    const calls = drawFrame();
    for (const n of ['framebufferTexture2D', 'createFramebuffer', 'clear', 'clearColor', 'texStorage2D', 'bufferSubData', 'generateMipmap']) expect(calls.filter((c) => c.name === n), n).toHaveLength(0);
    expect(r.fake.count('drawElements', r.fake.log.length - calls.length)).toBe(1); // the gradient, once
    expect(calls.filter((c) => c.name === 'frontFace').map((c) => c.args[0])).not.toContain(r.fake.gl.CW);
  });

  it('a probe draws faces 0..5 on six frames, one per frame, then idles until its period; ready only after the sixth', () => {
    const { r, drawFrame } = setup();
    const p = r.a.createSkyProbe({ size: 16, periodS: 1 })!;
    expect(p).toBeInstanceOf(SkyProbe);
    const gl = r.fake.gl;
    expect(p.texture).not.toBeNull();
    expect(p.ready).toBe(false);
    const faces: number[] = [];
    for (let k = 0; k < 6; k++) {
      const calls = drawFrame(k * 0.016);
      const at = attachments(calls);
      expect(at, `frame ${k}`).toHaveLength(1);
      faces.push(at[0] - gl.TEXTURE_CUBE_MAP_POSITIVE_X);
      expect(calls.filter((c) => c.name === 'clear'), `frame ${k}`).toHaveLength(1);
      expect(p.ready, `frame ${k}`).toBe(k === 5);
    }
    expect(faces).toEqual([0, 1, 2, 3, 4, 5]);
    expect(p.state.faces).toBe(6);
    expect(p.state.cycles).toBe(1);
    expect(p.state.restarts).toBe(1);
    const idle = drawFrame(0.5);
    expect(attachments(idle)).toHaveLength(0);
    expect(idle.filter((c) => c.name === 'clear')).toHaveLength(0);
    expect(p.state.cycling).toBe(false);
    expect(attachments(drawFrame(1.0))).toHaveLength(1); // 1.0 s after the cycle started
    expect(p.state.faces).toBe(7);
    expect(p.state.lastFace).toBe(0);
  });

  it('a face reaches GL as: the cube face attached, the whole face viewport and clear, CW front-face pipelines, and its own Frame block holding that face\'s proj * view', () => {
    const { r, g, drawFrame } = setup();
    const p = r.a.createSkyProbe({ size: 16, periodS: 1 })!;
    const gl = r.fake.gl;
    const worldBuf = r.a.ubos!.frameBuffer;
    const proj = skyProbeProjection(SKY_PROBE_NEAR, SKY_PROBE_FAR, new Float64Array(16));
    for (let face = 0; face < 6; face++) {
      const calls = drawFrame(face * 0.016);
      // the face: attached, viewport 16, unscissored, colour writes on, then cleared
      expect(attachments(calls)).toEqual([gl.TEXTURE_CUBE_MAP_POSITIVE_X + face]);
      const vp = calls.filter((c) => c.name === 'viewport').map((c) => c.args);
      expect(vp.some((a) => a[2] === 16 && a[3] === 16), 'face viewport').toBe(true);
      const iClear = calls.findIndex((c) => c.name === 'clear');
      const iAttach = calls.findIndex((c) => c.name === 'framebufferTexture2D');
      expect(iAttach).toBeGreaterThanOrEqual(0);
      expect(iAttach).toBeLessThan(iClear);
      // the gradient drew into it with CW as the front face (and CCW for the main frame's own gradient draw)
      const ff = calls.filter((c) => c.name === 'frontFace').map((c) => c.args[0]);
      expect(ff.slice(-2)).toEqual([gl.CW, gl.CCW]); // the face sets CW, then puts CCW back for whatever draws next (the cache drops a redundant set, so the frame's own CCW shows only on the first frame, when the state was unknown)
      expect(calls.filter((c) => c.name === 'drawElements')).toHaveLength(2); // the main frame's gradient, then the face's
      expect(g.drawnTriangles).toBe(1); // the frame's own stat is the frame's: the face did not write it
      // the probe's Frame block holds that face's proj * view; the world's block was not rewritten during drawSky
      let buf: unknown = null;
      const writes: Array<{ buf: unknown; data: Float32Array }> = [];
      for (const c of calls) {
        if (c.name === 'bindBuffer' && c.args[0] === gl.COPY_WRITE_BUFFER) buf = c.args[1];
        if (c.name === 'bufferSubData') writes.push({ buf, data: c.args[2] as Float32Array });
      }
      expect(writes.filter((w) => w.buf === worldBuf)).toHaveLength(0);
      expect(writes).toHaveLength(1);
      const want = new Float32Array(16);
      viewRotProj(skyProbeFaceView(face, new Float64Array(16)), proj, want);
      expect(Array.from(writes[0].data.subarray(FRAME_OFFSET.viewProj, FRAME_OFFSET.viewProj + 16))).toEqual(Array.from(want));
      expect(writes[0].data[FRAME_OFFSET.outputSrgb]).toBe(1); // the cube holds display-encoded bytes
    }
    expect(p.ready).toBe(true);
  });

  it('copies the frame\'s light, fog and clock into the face\'s block, clears to the fog colour, and leaves the host\'s target and the world\'s Frame block bound', () => {
    const { r, drawFrame } = setup({}, { color: [0.25, 0.5, 0.75], near: 10, far: 200 });
    r.a.createSkyProbe({ size: 8, periodS: 1 });
    const gl = r.fake.gl;
    const calls = drawFrame();
    let buf: unknown = null, data: Float32Array | null = null;
    for (const c of calls) {
      if (c.name === 'bindBuffer' && c.args[0] === gl.COPY_WRITE_BUFFER) buf = c.args[1];
      if (c.name === 'bufferSubData' && buf !== r.a.ubos!.frameBuffer) data = c.args[2] as Float32Array;
    }
    expect(data).not.toBeNull();
    expect(Array.from(data!.subarray(FRAME_OFFSET.sunDir, FRAME_OFFSET.sunDir + 3))).toEqual([0, 1, 0]);
    expect(Array.from(data!.subarray(FRAME_OFFSET.ambient, FRAME_OFFSET.ambient + 3)).map((v) => +v.toFixed(3))).toEqual([0.3, 0.3, 0.3]);
    expect(Array.from(data!.subarray(FRAME_OFFSET.fogColor, FRAME_OFFSET.fogColor + 4))).toEqual([0.25, 0.5, 0.75, 1]);
    expect([data![FRAME_OFFSET.fogNear], data![FRAME_OFFSET.fogFar]]).toEqual([10, 200]);
    expect(calls.find((c) => c.name === 'clearColor')!.args.slice(0, 3)).toEqual([0.25, 0.5, 0.75]);
    // after the face: the host's target (the canvas, framebuffer null, its viewport) and the world's Frame block
    const lastFb = [...calls].reverse().find((c) => c.name === 'bindFramebuffer');
    expect(lastFb!.args[1]).toBeNull();
    const lastVp = [...calls].reverse().find((c) => c.name === 'viewport')!.args;
    expect([lastVp[2], lastVp[3]]).toEqual([TARGET.width, TARGET.height]);
    const lastBase = [...calls].reverse().find((c) => c.name === 'bindBufferBase')!;
    expect(lastBase.args[2]).toBe(r.a.ubos!.frameBuffer);
  });

  it('with no fog the faces clear to black', () => {
    const { r, drawFrame } = setup();
    r.a.createSkyProbe({ size: 8, periodS: 1 });
    expect(drawFrame().find((c) => c.name === 'clearColor')!.args.slice(0, 4)).toEqual([0, 0, 0, 1]);
  });

  it('a frame with no sky state, or whose sky is not drawn, steps nothing', () => {
    const { r, drawFrame } = setup();
    const p = r.a.createSkyProbe({ size: 8, periodS: 1 })!;
    r.a.beginFrame(frame([5, 50, 5])); // no FrameInput.sky
    const from = r.fake.log.length;
    r.a.drawSky(TARGET, 0);
    expect(attachments(r.fake.since(from))).toHaveLength(0);
    expect(p.state.faces).toBe(0);
    drawFrame(0);
    expect(p.state.faces).toBe(1);
  });

  it('pass 1 never steps a probe', () => {
    const { r } = setup();
    const p = r.a.createSkyProbe({ size: 8, periodS: 1 })!;
    const f = frame([5, 50, 5]); f.sky = SKY_IN;
    r.a.beginFrame(f);
    r.a.drawSky(TARGET, 1);
    expect(p.state.faces).toBe(0);
  });

  it('mip levels are generated once, after face 5, with the cube bound and no framebuffer attached; a probe without them never calls generateMipmap', () => {
    const { r, drawFrame } = setup();
    const m = r.a.createSkyProbe({ ...SKY_PROBE_WATER, size: 32 })!;
    const plain = r.a.createSkyProbe({ size: 32, periodS: 1 })!;
    const per: number[] = [];
    for (let k = 0; k < 6; k++) per.push(drawFrame(k * 0.01).filter((c) => c.name === 'generateMipmap').length);
    expect(per).toEqual([0, 0, 0, 0, 0, 1]);
    const cubes = r.fake.textures.map((t) => t.storage as unknown[] | undefined).filter((s) => s?.[0] === r.fake.gl.TEXTURE_CUBE_MAP);
    expect(cubes.map((s) => s![1]).sort()).toEqual([1, 6]); // 32 px -> 6 levels for the mipmapped probe, 1 for the plain one
    expect(m.mipmaps).toBe(true);
    expect(plain.mipmaps).toBe(false);
  });

  it('a context loss drops the GL objects and `ready`; the next step makes new ones and restarts at face 0; restoring twice is harmless', () => {
    const { r, drawFrame } = setup();
    const p = r.a.createSkyProbe({ size: 8, periodS: 1 })!;
    for (let k = 0; k < 6; k++) drawFrame(k * 0.016);
    expect(p.ready).toBe(true);
    const tex0 = p.texture;
    p.contextLost();
    expect(p.texture).toBeNull();
    expect(p.ready).toBe(false);
    const calls = drawFrame(0.2);
    expect(p.texture).not.toBeNull();
    expect(p.texture).not.toBe(tex0);
    expect(attachments(calls)).toEqual([r.fake.gl.TEXTURE_CUBE_MAP_POSITIVE_X, r.fake.gl.TEXTURE_CUBE_MAP_POSITIVE_X]); // the completeness check on the new framebuffer, then face 0
    expect(calls.filter((c) => c.name === 'checkFramebufferStatus')).toHaveLength(1);
    expect(p.state.lastFace).toBe(0);
    p.contextLost(); p.contextLost();
    drawFrame(0.3);
    expect(p.state.failed).toBe(false);
  });

  it('dispose deletes the texture, the framebuffer and the Frame block, and the core stops stepping it', () => {
    const { r, drawFrame } = setup();
    const p = r.a.createSkyProbe({ size: 8, periodS: 1 })!;
    drawFrame(0);
    const d0 = r.fake.deleted('texture').length, f0 = r.fake.deleted('framebuffer').length;
    p.dispose();
    expect(r.fake.deleted('texture').length).toBeGreaterThan(d0);
    expect(r.fake.deleted('framebuffer').length).toBe(f0 + 1);
    expect(p.texture).toBeNull();
    const calls = drawFrame(5);
    expect(attachments(calls)).toHaveLength(0);
    p.dispose(); // twice is fine
  });

  it('an incomplete framebuffer marks the probe failed: it draws nothing and never throws', () => {
    const { r, drawFrame } = setup();
    r.fake.setOptions({ incompleteFramebuffer: true });
    const p = r.a.createSkyProbe({ size: 8, periodS: 1 })!;
    expect(p.state.failed).toBe(true);
    expect(p.texture).toBeNull();
    expect(attachments(drawFrame())).toHaveLength(0);
  });

  it('invalidate() restarts the cycle and keeps `ready` (the old faces stay until they are refilled)', () => {
    const { r, drawFrame } = setup();
    const p = r.a.createSkyProbe({ size: 8, periodS: 100 })!;
    for (let k = 0; k < 6; k++) drawFrame(k * 0.016);
    expect(attachments(drawFrame(0.2))).toHaveLength(0);
    p.invalidate();
    const at = attachments(drawFrame(0.21));
    expect(at).toEqual([r.fake.gl.TEXTURE_CUBE_MAP_POSITIVE_X]);
    expect(p.ready).toBe(true);
    expect(p.state.restarts).toBe(2);
  });

  it('times a face only when handed a clock (an unmeasured probe reads zero, and allocates nothing)', () => {
    const { r, drawFrame } = setup();
    const p = r.a.createSkyProbe({ size: 8, periodS: 100 })!;
    drawFrame(0);
    expect(Array.from(p.cpuMs)).toEqual([0, 0]);
    let t = 0;
    p.measureWith(() => (t += 2.5));
    p.invalidate();
    drawFrame(0.1);
    expect(p.cpuMs[0]).toBe(2.5);
    expect(p.cpuMs[1]).toBe(2.5);
    p.measureWith(null);
    p.invalidate();
    drawFrame(0.2);
    expect(p.cpuMs[0]).toBe(2.5); // stopped: the last reading stays
  });

  it('refuses a bad size or period', () => {
    const { r } = setup();
    expect(() => new SkyProbe(r.a as unknown as SkyProbeOwner, { size: 0, periodS: 1 })).toThrow();
    expect(() => new SkyProbe(r.a as unknown as SkyProbeOwner, { size: 2.5, periodS: 1 })).toThrow();
    expect(() => new SkyProbe(r.a as unknown as SkyProbeOwner, { size: 4, periodS: -1 })).toThrow();
  });

  it('carries the old constants: haze 16 px / 1 s with no stars, water 128 px / 0.5 s with mips, scaled stars and no weather', () => {
    expect([SKY_PROBE_HAZE.size, SKY_PROBE_HAZE.periodS, SKY_PROBE_HAZE.stars]).toEqual([16, 1, 'hide']);
    expect([SKY_PROBE_WATER.size, SKY_PROBE_WATER.periodS, SKY_PROBE_WATER.mipmaps, SKY_PROBE_WATER.stars, SKY_PROBE_WATER.excludeWeather]).toEqual([128, 0.5, true, 'scaled', true]);
  });
});

// ------------------------------------------------------------------------------------------------------------- what a face's SkyPass / Veil draw does
const S_DOME = 0x08000001;
const TEX_DOME = 0x06000001;
const DOME = K.REPLACED_GFX_IDS[0];
const CAM = new Float64Array([0, 0, 0]);

function surfaceBytes(type: number, tex: number): Uint8Array {
  const d = new DataView(new ArrayBuffer(24));
  d.setUint32(0, type, true); d.setUint32(4, tex, true); d.setUint32(8, 0, true);
  d.setFloat32(12, 0, true); d.setFloat32(16, 0, true); d.setFloat32(20, 1, true);
  return new Uint8Array(d.buffer);
}

/** An Acgl2 whose `sky` is a SkyPass over a day group of `objects` (each: gfx and the DAT properties word), every one a quad. */
function skyRig(objects: Array<{ gfx: number; properties: number }>) {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
  expect(a.finishPrograms()).toBeNull();
  const files = new Map<number, Uint8Array>([[S_DOME, surfaceBytes(0x2, TEX_DOME)]]);
  const portal: DatFileSource = { getFileData: (id: number) => (files.get(id)?.buffer as ArrayBuffer | undefined) ?? null, hasFile: (id: number) => files.has(id) };
  const lib = new ModelLib({ portal }, a.arena!, a.textures!, a.surfaces!);
  a.world!.store = lib;
  (lib.decoder as unknown as Record<string, unknown>).getRGBA = () => ({ data: new Uint8Array(4 * 4 * 4).fill(9), width: 4, height: 4 });
  const quadMesh = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0];
  const recs = new Map<number, unknown>();
  for (const o of objects) {
    const mesh = lib.addCellObject({
      positions: new Float32Array(quadMesh), normals: new Float32Array(12).map((_, i) => (i % 3 === 2 ? 1 : 0)), uvs: new Float32Array(8),
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]), surfaceIndices: [0, 0],
    }, [S_DOME]);
    recs.set(o.gfx, { objId: o.gfx, parts: [{ gfxId: o.gfx, chain: mesh.chain, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 });
  }
  const host = lib as unknown as Record<string, unknown>;
  host.objectFor = (id: number) => recs.get(id) ?? null;
  host.retainObject = () => undefined; host.releaseObject = () => undefined; host.arcEdgeFadeSurfaces = () => [];
  const key = (begin: number) => ({ begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [] });
  const group = { chanceOfOccur: 1, dayName: 'Synth', skyObjects: objects.map((o) => ({ beginTime: 0, endTime: 1, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: o.gfx, defaultPESObjectId: 0, properties: o.properties })), skyTime: [key(0), key(1)] } as unknown as DayGroup;
  const sky = new SkyPass(particleHostOf(a, lib), [group]);
  (a as unknown as { sky: SkyPass }).sky = sky; // the core's own sky is attached by attachDats; this rig has no dats
  return { a, fake, sky };
}

function withVeil(sky: SkyPass): void {
  const size = 2, n = 5;
  const dir = new Float32Array(n * 3), color = new Float32Array(n * 3).fill(0.5), sigma = new Float32Array(n).fill(1), halo = new Float32Array(n);
  for (let i = 0; i < n; i++) dir[i * 3 + 2] = 1;
  const rec = createSkyVeilRecord();
  expect(setSkyVeilData(rec, [0, 1, 2, 3, 4, 5].map((f) => new Uint8Array(size * size * 4).fill(10 + f)), size, { count: n, dir, color, sigma, halo })).toBe(true);
  const sp = veilSphere(), st = rec.stars!;
  sky.veil.setCube(rec.faces!, rec.cubeSize); sky.veil.setSphere(sp.positions, sp.indices); sky.veil.setStars(st.dir, st.color, st.sigma, st.halo, st.count);
  sky.veil.domeGfx.push(DOME);
  sky.veil.setState(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 0.75, 2, 64);
  sky.veil.active = true;
}

describe('a face\'s SkyPass draw', () => {
  const FRAME_IN: SkyFrameInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: false };
  const beginFrame = (a: Acgl2, sky: SkyPass, t: number): void => {
    const f = frame([0, 0, 0]); f.sky = { ...FRAME_IN, cloudUvTime: t };
    a.beginFrame(f); // the core's own `sky` (set by skyRig) evaluates its state here
    void sky; void CAM;
  };

  it('draws the pass-0 objects with CW as the front face and the probe\'s Frame block bound, and never writes the frame\'s stats', () => {
    const r = skyRig([{ gfx: 0x01000a00, properties: 0 }, { gfx: 0x01000a01, properties: 0 }]);
    beginFrame(r.a, r.sky, 0);
    const probe = r.a.createSkyProbe({ size: 8, periodS: 1 })!;
    r.a.drawSky(TARGET, 0);
    const mainStats = JSON.stringify(r.sky.stats);
    expect(r.sky.stats.draws[0]).toBe(2);
    const ff: unknown[] = [];
    let binds = 0;
    const from = r.fake.log.length;
    beginFrame(r.a, r.sky, 0.2); // not a step (the cycle already runs faces 1..5 after the first): draw directly instead
    r.a.drawSky(TARGET, 0);
    const calls = r.fake.since(from);
    for (const c of calls) { if (c.name === 'frontFace') ff.push(c.args[0]); if (c.name === 'bindBufferBase') binds++; }
    expect(ff).toEqual([r.fake.gl.CW, r.fake.gl.CCW]); // CCW is already current for the frame's own objects (the cache drops the redundant set); the face sets CW and puts CCW back
    expect(binds).toBeGreaterThan(1); // the world's block for the frame's draw, the probe's for the face, the world's again at the end
    expect(JSON.stringify(r.sky.stats)).toBe(mainStats); // the face's two draws are not the frame's
    expect(probe.state.faces).toBe(2);
    expect(calls.filter((c) => c.name === 'drawElements')).toHaveLength(4); // the frame's two objects, then the face's two
  });

  it('excludeWeather leaves a pass-0 weather object out of the face (and not out of the frame)', () => {
    const r = skyRig([{ gfx: 0x01000a00, properties: 0 }, { gfx: 0x01000a01, properties: 0x4 }]); // bit 2 = weather
    beginFrame(r.a, r.sky, 0);
    const keep = r.a.createSkyProbe({ size: 8, periodS: 1 })!;
    const from = r.fake.log.length;
    r.a.drawSky(TARGET, 0);
    const keepDraws = r.fake.since(from).filter((c) => c.name === 'drawElements').length;
    keep.dispose();
    const r2 = skyRig([{ gfx: 0x01000a00, properties: 0 }, { gfx: 0x01000a01, properties: 0x4 }]);
    beginFrame(r2.a, r2.sky, 0);
    r2.a.createSkyProbe({ size: 8, periodS: 1, excludeWeather: true });
    const from2 = r2.fake.log.length;
    r2.a.drawSky(TARGET, 0);
    const exDraws = r2.fake.since(from2).filter((c) => c.name === 'drawElements').length;
    expect(keepDraws).toBe(4); // two for the frame, two for the face
    expect(exDraws).toBe(3); // two for the frame, one for the face
  });

  it('the Veil in a face: the sphere draws with CW, the stars follow the probe\'s stars option, and the frame\'s star count is not touched', () => {
    const run = (stars: 'hide' | 'scaled' | { pixelRatio: number }) => {
      const r = skyRig([{ gfx: DOME, properties: 0 }]);
      withVeil(r.sky);
      beginFrame(r.a, r.sky, 0);
      r.a.createSkyProbe({ size: 16, periodS: 1, stars });
      const from = r.fake.log.length;
      r.a.drawSky(TARGET, 0);
      const calls = r.fake.since(from);
      const pts = calls.filter((c) => c.name === 'drawArrays');
      const pix = calls.filter((c) => c.name === 'uniform2fv').map((c) => Array.from(c.args[1] as Float32Array));
      return { r, calls, pts, pix };
    };
    const hide = run('hide');
    expect(hide.pts).toHaveLength(1); // the frame's own stars only
    expect(hide.calls.filter((c) => c.name === 'drawElements')).toHaveLength(2); // the frame's sphere and the face's
    expect(hide.calls.filter((c) => c.name === 'frontFace').map((c) => c.args[0])).toContain(hide.r.fake.gl.CW);
    expect(hide.r.sky.veil.drawnStars).toBe(5);
    const fixed = run({ pixelRatio: 0.25 });
    expect(fixed.pts).toHaveLength(2);
    expect(fixed.pix.map((p) => p[0])).toEqual([2, 0.25]); // the frame's ratio, then the face's
    expect(fixed.r.sky.veil.drawnStars).toBe(5);
    // scaled: ratio * (N / 2) / (H / 2 * proj[5]); the rig's frame has a 64 x 48 target and proj[5] = 1 / tan(30 deg)
    const scaled = run('scaled');
    expect(scaled.pts).toHaveLength(2);
    const want = 2 * (16 / 2) / ((48 / 2) * (1 / Math.tan(Math.PI / 6)));
    expect(scaled.pix[1][0]).toBeCloseTo(want, 5);
    expect(scaled.pix[1][1]).toBe(64);
  });
});

describe('a probe face allocates nothing per frame once the objects exist', () => {
  it('stepping a water-sized probe with a face every step (periodS 0): under the probe ceiling, with a positive control', () => {
    const { r, drawFrame } = setup();
    const p = r.a.createSkyProbe({ size: 32, periodS: 0, mipmaps: true, stars: 'scaled', excludeWeather: true })!;
    for (let k = 0; k < 8; k++) drawFrame(k * 0.016);
    expect(p.ready).toBe(true);
    const step = (r.a as unknown as { stepSkyProbes(t: typeof TARGET): void }).stepSkyProbes.bind(r.a);
    r.fake.setQuiet(true);
    const faces0 = p.state.faces;
    for (let i = 0; i < 12; i++) step(TARGET);
    expect(p.state.faces).toBe(faces0 + 12); // a face every step: the probe really ran
    const got = allocPerFrame(() => step(TARGET), { frames: 2000, warmup: 20000 });
    console.log(`SkyProbe step: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    r.fake.setQuiet(false);
  });
});
