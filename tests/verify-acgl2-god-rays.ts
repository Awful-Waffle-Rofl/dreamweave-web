/**
 * W4 - the god rays (`godRays`, High): the screen-space light shafts from the sun disc.
 * What is pinned, by behaviour: the projection and visibility maths (pure); the host's gates (effect, indoors, disc shown, camera, behind the camera, off-centre) and that the strength eases
 * rather than pops; the stage's contract on the recording fake context (the order, the passes and their targets, nothing looked up or allocated per frame once warm, release and context loss free
 * and forget everything, a link failure turns this stage off alone and says so once); what GL actually receives from the record (the sun position, the tint); and that with the key off the chain
 * is exactly the chain without the stage (not one GL call, the inline grade).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { glslFunction } from './_harness/glslEval.ts';
import { preGodRaysKnobs } from './_harness/preGodRaysKnobs.ts';
import { createFakeGl, type FakeCall, type FakeGl } from './_harness/acgl2FakeGl.js';
import { PostChain } from '../packages/acgl2/src/post/PostChain.ts';
import type { PostStage } from '../packages/acgl2/src/post/PostStage.ts';
import { createGradeStage, GRADE_STAGE_ORDER } from '../packages/acgl2/src/post/GradeStage.ts';
import { GODRAYS_DIVISOR, godRaysKnob, GODRAYS_STAGE_ID, GODRAYS_STAGE_ORDER, createGodRaysInput, createGodRaysStage, type GodRaysInput } from '../packages/acgl2/src/post/GodRaysStage.ts';
import { GODRAYS_GAIN, GODRAYS_COMPOSITE_FRAGMENT, GODRAYS_MASK_FRAGMENT, GODRAYS_BLUR_FRAGMENT, GODRAYS_TAPS, GODRAYS_DECAY, GODRAYS_WINDOW, GODRAYS_SKY_SHARE } from '../packages/acgl2/src/shaders/godRays.ts';
import {
  GODRAYS_ELEVATION_FLOOR, GODRAYS_ELEVATION_FULL, GODRAYS_FULL_WITHIN, GODRAYS_GONE_BEYOND, createGodRaysRecord, godRaysStrength, projectDirection, sunDistanceWidths,
} from '../packages/world-geom/src/records/godRays.ts';
import { CameraRecord } from '../packages/world-geom/src/records/camera.ts';
import { createSkyDiscRecord, setSkyDiscs, skyDiscDirection, type SkyDisc } from '../packages/world-geom/src/records/skyDisc.ts';
import { createSkyLightsRecord } from '../packages/world-geom/src/records/skyLight.ts';
import { GodRaysHost, installGodRays } from '../packages/renderer/src/dreamweave/acgl2/godRaysHost.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { loadScenario } from '../tools/lib/perf-scenario.ts';
import { viewsFor, stableMask, diffShare, SUN_LOW_FROM_TOP, VERT_HALF_DEG } from '../tools/acgl2-live-godrays.ts';
import { PNG } from 'pngjs';
import type { GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.ts';

const near = (a: number, b: number, eps = 1e-5): void => { expect(Math.abs(a - b), `${a} vs ${b}`).toBeLessThan(eps); };

// ---- the camera and the sun: plain math (no three) ---------------------------------------------------------------------------------------------------------------------------------------

type V3 = [number, number, number];
const norm = (v: V3): V3 => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };

/** The unit quaternion (x, y, z, w) that turns the camera's forward (0, 0, -1) to `dir`, with no roll about it (shortest arc; fine away from straight backward). */
function quatLooking(dir: V3): [number, number, number, number] {
  const a: V3 = [0, 0, -1];
  const c: V3 = [a[1] * dir[2] - a[2] * dir[1], a[2] * dir[0] - a[0] * dir[2], a[0] * dir[1] - a[1] * dir[0]];
  const w = 1 + (a[0] * dir[0] + a[1] * dir[1] + a[2] * dir[2]);
  const l = Math.hypot(c[0], c[1], c[2], w);
  return [c[0] / l, c[1] / l, c[2] / l, w / l];
}

function camera(dir: V3, o: { fov?: number; aspect?: number; pos?: V3 } = {}): CameraRecord {
  const cam = new CameraRecord();
  const p = o.pos ?? [0, 0, 0];
  const q = quatLooking(norm(dir));
  cam.setPose(p[0], p[1], p[2], q[0], q[1], q[2], q[3]);
  cam.setLens(o.fov ?? 60, o.aspect ?? 16 / 9, 0.1, 4000);
  cam.update();
  return cam;
}

/** A sun disc that stands at (about) `dir` from the viewer: the disc direction is the position's direction plus a small fixed group offset, so the test asks `skyDiscDirection` for the real one. */
function disc(dir: V3, o: Partial<SkyDisc> = {}): SkyDisc {
  const d = norm(dir);
  return { gfxId: 0x01001348, kind: 'sun', index: 0, begin: 0, end: 0, cx: 0, cy: 0, cz: 0, image: null, shown: true, rotY: 0, rotZ: 0, posX: d[0] * 1000, posY: d[1] * 1000, posZ: d[2] * 1000, ...o };
}
function discDir(d: SkyDisc): V3 { const out = [0, 0, 0] as V3; expect(skyDiscDirection(d, out)).toBe(true); return out; }

/** The yaw of `dir` about +Y by `deg` degrees. */
function yawed(dir: V3, deg: number): V3 {
  const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  return [dir[0] * c + dir[2] * s, dir[1], -dir[0] * s + dir[2] * c];
}

// ---- the pure maths ----------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('god rays maths: projecting the sun direction', () => {
  it('agrees with the clip transform three draws with (viewProj of a far point along the direction) for a posed camera, to f32 rounding', () => {
    const cam = camera(norm([0.3, 0.2, -1]), { pos: [100, 12, -40], fov: 70, aspect: 1.5 });
    const cc = cam.cellCamera;
    const out = { x: 0, y: 0, w: 0 };
    for (const dir of [norm([0.3, 0.2, -1]), norm([0.5, 0.1, -1]), norm([0.1, 0.4, -1]), norm([-0.2, 0.25, -1]), norm([0.7, -0.1, -0.8])] as V3[]) {
      expect(projectDirection(cc.view, cc.proj, dir[0], dir[1], dir[2], out)).toBe(true);
      // independent oracle: the world point 1e6 m away along `dir`, through three's own viewProj (mirror in the projection) - a direction at infinity.
      const P = [cam.pos[0] + dir[0] * 1e6, cam.pos[1] + dir[1] * 1e6, cam.pos[2] + dir[2] * 1e6];
      const m = cam.viewProj;
      const cx = m[0] * P[0] + m[4] * P[1] + m[8] * P[2] + m[12], cy = m[1] * P[0] + m[5] * P[1] + m[9] * P[2] + m[13], cw = m[3] * P[0] + m[7] * P[1] + m[11] * P[2] + m[15];
      near(out.x, (cx / cw) * 0.5 + 0.5, 2e-5);
      near(out.y, (cy / cw) * 0.5 + 0.5, 2e-5);
      expect(out.w).toBeGreaterThan(0);
    }
  });

  it('straight ahead is the centre; the up and the two sides move the right way; a direction behind the camera is refused (and writes nothing)', () => {
    const fwd: V3 = [0, 0.3, -1];
    const cam = camera(fwd);
    const cc = cam.cellCamera;
    const out = { x: -1, y: -1, w: -1 };
    expect(projectDirection(cc.view, cc.proj, ...norm(fwd), out)).toBe(true);
    near(out.x, 0.5); near(out.y, 0.5);
    const up = { x: 0, y: 0, w: 0 };
    expect(projectDirection(cc.view, cc.proj, ...norm([0, 0.5, -1]), up)).toBe(true);
    expect(up.y).toBeGreaterThan(0.5); // above the aim: higher on the screen
    const l = { x: 0, y: 0, w: 0 }, r = { x: 0, y: 0, w: 0 };
    expect(projectDirection(cc.view, cc.proj, ...yawed(norm(fwd), 10), l)).toBe(true);
    expect(projectDirection(cc.view, cc.proj, ...yawed(norm(fwd), -10), r)).toBe(true);
    near(l.x - 0.5, -(r.x - 0.5), 1e-5); // equal and opposite for equal and opposite yaw
    expect(Math.abs(l.x - 0.5)).toBeGreaterThan(0.01);
    const back = { x: 7, y: 7, w: 7 };
    expect(projectDirection(cc.view, cc.proj, ...norm([0, -0.3, 1]), back)).toBe(false);
    expect(back).toEqual({ x: 7, y: 7, w: 7 });
  });

  it('the screen distance is in widths: a point half a width to the side and the same number of pixels above are the same distance', () => {
    near(sunDistanceWidths(1, 0.5, 2), 0.5);
    near(sunDistanceWidths(0.5, 1, 2), 0.25);
    near(sunDistanceWidths(0.5, 1, 1), 0.5);
  });
});

describe('god rays maths: the strength', () => {
  const full = (dist = 0, elev = 0.5, w = 1): number => godRaysStrength(true, true, true, true, dist, elev, w);
  it('is 1 with every gate open and the sun near the middle, and 0 the moment any gate closes (the truth table)', () => {
    expect(full()).toBe(1);
    expect(godRaysStrength(false, true, true, true, 0, 0.5, 1)).toBe(0); // effect off
    expect(godRaysStrength(true, false, true, true, 0, 0.5, 1)).toBe(0); // disc hidden
    expect(godRaysStrength(true, true, false, true, 0, 0.5, 1)).toBe(0); // indoors
    expect(godRaysStrength(true, true, true, false, 0, 0.5, 1)).toBe(0); // behind the camera
    expect(full(GODRAYS_GONE_BEYOND)).toBe(0);
    expect(full(5)).toBe(0);
    expect(full(0, GODRAYS_ELEVATION_FLOOR)).toBe(0);
    expect(full(0, -0.5)).toBe(0);
    expect(full(0, 0.5, 0)).toBe(0);
  });
  it('full strength out to GODRAYS_FULL_WITHIN, then a smooth monotone ease to 0 at GODRAYS_GONE_BEYOND with no step', () => {
    expect(full(GODRAYS_FULL_WITHIN)).toBe(1);
    let prev = 1;
    for (let i = 1; i <= 300; i++) {
      const d = GODRAYS_FULL_WITHIN + ((GODRAYS_GONE_BEYOND - GODRAYS_FULL_WITHIN) * i) / 300;
      const s = full(d);
      expect(s).toBeLessThanOrEqual(prev + 1e-12);
      expect(prev - s).toBeLessThan(0.03); // no pop: a 0.001-width step moves the strength by a few percent at most
      prev = s;
    }
    expect(prev).toBe(0);
  });
  it('eases in with the sun\'s elevation (none at the floor, full from GODRAYS_ELEVATION_FULL) and out with the disc\'s window weight, monotone', () => {
    expect(full(0, GODRAYS_ELEVATION_FULL)).toBe(1);
    let prev = 0;
    for (let i = 0; i <= 100; i++) {
      const s = full(0, GODRAYS_ELEVATION_FLOOR + ((GODRAYS_ELEVATION_FULL - GODRAYS_ELEVATION_FLOOR) * i) / 100);
      expect(s).toBeGreaterThanOrEqual(prev - 1e-12);
      prev = s;
    }
    expect(prev).toBe(1);
    near(full(0, 0.5, 0.5), 0.5, 1e-12);
    expect(full(0, 0.5, 7)).toBe(1); // a weight above 1 is not a boost
  });
});

// ---- the host: the gates, on a real camera and a real disc record ------------------------------------------------------------------------------------------------------------------------

interface HostRig {
  host: GodRaysHost; rec: ReturnType<typeof createGodRaysRecord>; lights: ReturnType<typeof createSkyLightsRecord>; discs: ReturnType<typeof createSkyDiscRecord>;
  state: { sealed: boolean; indoor: boolean; tod: number; cam: CameraRecord | null };
  run: (effects?: Partial<typeof NO_EFFECTS>) => void;
}

function hostRig(sunAt: V3, aim: V3 = sunAt, o: Partial<SkyDisc> = {}): HostRig {
  const rec = createGodRaysRecord();
  const lights = createSkyLightsRecord();
  lights.sunColor[0] = 1; lights.sunColor[1] = 0.9; lights.sunColor[2] = 0.5; lights.sunIntensity = 0.8;
  const discs = createSkyDiscRecord();
  const d = disc(sunAt, o);
  const dd = discDir(d);
  setSkyDiscs(discs, [d]);
  const state = { sealed: false, indoor: false, tod: 0.5, cam: camera(aim === sunAt ? dd : aim) as CameraRecord | null };
  const env = { sealedInterior: () => state.sealed, indoorView: () => state.indoor, skyDiscs: () => discs, timeOfDay: () => state.tod, sun: () => lights, cameraRecord: () => state.cam } as unknown as GfxWorldEnv;
  const host = new GodRaysHost({ record: rec, camera: () => state.cam });
  return { host, rec, lights, discs, state, run: (e = {}) => host.frame({ effects: { ...NO_EFFECTS, godRays: true, ...e }, env }) };
}

describe('GodRaysHost: when the rays are wanted', () => {
  const SUN: V3 = [0.2, 0.6, -1];
  it('the sun at the centre of the view: full strength, the screen position of the disc, the tint = the sun colour times its intensity, the aspect of the camera', () => {
    const r = hostRig(SUN);
    r.run();
    expect(r.rec.strength).toBe(1);
    near(r.rec.x, 0.5, 2e-5); near(r.rec.y, 0.5, 2e-5);
    near(r.rec.aspect, 16 / 9, 1e-12);
    near(r.rec.r, 0.8, 1e-12); near(r.rec.g, 0.72, 1e-12); near(r.rec.b, 0.4, 1e-12);
    expect(r.host.framesOn).toBe(1);
  });

  it('the debug switch godRaysTintOff keeps the strength and the sun position but zeroes the tint (the stage runs and adds nothing: the live check\'s picture under the rays)', () => {
    const r = hostRig(SUN);
    r.host.tintOff = true;
    r.run();
    expect(r.rec.strength).toBe(1);
    near(r.rec.x, 0.5, 2e-5);
    expect([r.rec.r, r.rec.g, r.rec.b]).toEqual([0, 0, 0]);
    r.host.tintOff = false;
    r.run();
    near(r.rec.r, 0.8, 1e-12);
  });

  it('the tint is clamped to 0..1 per channel', () => {
    const r = hostRig(SUN);
    r.lights.sunColor[0] = 3; r.lights.sunColor[1] = -1; r.lights.sunIntensity = 1;
    r.run();
    expect([r.rec.r, r.rec.g]).toEqual([1, 0]);
  });

  it('the sun on the screen off-centre sits where the projection says (above the aim: higher; to one side: that side)', () => {
    const sunDir = norm(discDir(disc(SUN)));
    const r = hostRig(SUN, yawed(sunDir, 20));
    r.run();
    expect(r.rec.strength).toBe(1);
    expect(Math.abs(r.rec.x - 0.5)).toBeGreaterThan(0.05); // the camera turned away by 20 degrees: the sun is off to one side
    near(r.rec.y, 0.5, 0.2);
    const r2 = hostRig(SUN, yawed(sunDir, -20));
    r2.run();
    near(r2.rec.x - 0.5, -(r.rec.x - 0.5), 5e-4); // mirror images to within the f32 projection (a fifth of a pixel at 1280 wide)
  });

  it('every closed gate gives strength 0: the effect off, a sealed interior, an indoor view, a hidden disc, no disc, no camera, the sun behind the camera, a sun far off to the side', () => {
    const cases: Array<[string, (r: HostRig) => void, Partial<typeof NO_EFFECTS>?]> = [
      ['effect off', () => {}, { godRays: false }],
      ['sealed interior', (r) => { r.state.sealed = true; }],
      ['indoor view', (r) => { r.state.indoor = true; }],
      ['disc hidden', (r) => { (r.discs.discs[0] as SkyDisc).shown = false; }],
      ['no disc at all', (r) => { setSkyDiscs(r.discs, []); }],
      ['no world camera', (r) => { r.state.cam = null; }],
      ['sun behind the camera', (r) => { r.state.cam = camera([-SUN[0], -SUN[1], -SUN[2]]); }],
      ['sun 100 degrees off the aim', (r) => { r.state.cam = camera(yawed(norm(discDir(r.discs.discs[0] as SkyDisc)), 100)); }],
    ];
    for (const [name, close, fx] of cases) {
      const control = hostRig(SUN);
      control.run();
      expect(control.rec.strength, `control for ${name}`).toBe(1); // every case below differs from this by one thing
      const r = hostRig(SUN);
      close(r);
      r.rec.strength = 0.9; // a stale value from a frame before must be overwritten
      r.run(fx);
      expect(r.rec.strength, name).toBe(0);
      expect(r.host.framesOn, name).toBe(0);
    }
  });

  it('turning the camera away from the sun fades the strength out without a step, from full to 0, and the strength never rises while the sun moves outward', () => {
    let prev = 1;
    let sawPartial = false;
    for (let yaw = 0; yaw <= 89; yaw += 0.25) {
      const r = hostRig(SUN, yawed(norm(discDir(disc(SUN))), yaw));
      r.run();
      const s = r.rec.strength;
      expect(s, `yaw ${yaw}`).toBeLessThanOrEqual(prev + 1e-9);
      expect(prev - s, `yaw ${yaw}`).toBeLessThan(0.12);
      if (s > 0 && s < 1) sawPartial = true;
      prev = s;
    }
    expect(sawPartial).toBe(true);
    expect(prev).toBe(0);
  });

  it('eases out over the end of the disc\'s arc window, and in as the sun nears the horizon', () => {
    const r = hostRig(SUN, SUN, { begin: 0.25, end: 0.75 });
    r.state.tod = 0.5; r.run();
    expect(r.rec.strength).toBe(1);
    r.state.tod = 0.74; r.run(); // halfway through the last 0.02 of the window
    near(r.rec.strength, 0.5, 1e-9);
    r.state.tod = 0.75; r.run();
    expect(r.rec.strength).toBe(0);
    const low = hostRig([1, 0.02, -1]);
    low.run();
    expect(low.rec.strength).toBeGreaterThan(0); // a low sun still throws shafts
    const below = hostRig([1, -0.1, -1]);
    below.run();
    expect(below.rec.strength).toBe(0);
  });

  it('endFrame zeroes the strength (the record is spent), and a frame with the effect off never touches the position or the tint', () => {
    const r = hostRig(SUN);
    r.run();
    r.host.endFrame();
    expect(r.rec.strength).toBe(0);
    const off = hostRig(SUN);
    const before = { ...off.rec };
    off.run({ godRays: false });
    expect(off.rec).toEqual(before);
  });

  it('High has the key, no lower preset does, and NO_EFFECTS carries it off', () => {
    expect(presetEffects('high').godRays).toBe(true);
    expect([presetEffects('classic').godRays, presetEffects('low').godRays, presetEffects('medium').godRays, NO_EFFECTS.godRays]).toEqual([false, false, false, false]);
  });
});

// ---- the stage on the recording fake context ----------------------------------------------------------------------------------------------------------------------------------------------

interface Rig { fake: FakeGl; chain: PostChain; input: GodRaysInput; stage: PostStage; logs: string[]; gl: WebGL2RenderingContext }

function rig(o: { failLinkContaining?: string; extensions?: string[]; withGrade?: boolean; framebufferStatus?: () => number } = {}): Rig {
  const fake = createFakeGl({ canvasSamples: 4, extensions: o.extensions ?? [], failLinkContaining: o.failLinkContaining, framebufferStatus: o.framebufferStatus });
  const logs: string[] = [];
  const chain = new PostChain(fake.gl, { log: (m) => logs.push(m) });
  const input = createGodRaysInput();
  const stage = createGodRaysStage(() => input);
  chain.register(stage);
  if (o.withGrade) { chain.register(createGradeStage(() => chain.grade)); }
  return { fake, chain, input, stage, logs, gl: fake.gl };
}

const on = (r: Rig, p: Partial<GodRaysInput> = {}): void => { Object.assign(r.input, { strength: 1, x: 0.4, y: 0.6, aspect: 2, r: 1, g: 0.5, b: 0.25 }, p); };
const frame = (r: Rig, w = 64, h = 32, keepDepth = false): void => { r.chain.active(); r.chain.begin(w, h, keepDepth); r.chain.end(); };
const calls = (f: FakeGl, name: string): FakeCall[] => f.log.filter((c) => c.name === name);
/** The quarter-size R8 textures the stage made (the chain's own are RGBA8 / RGBA16F / depth). */
const r8Textures = (f: FakeGl) => f.textures.filter((t) => (t.storage?.[2] as number) === (f.gl.R8 as number));

/** Replays a log slice: for every drawArrays, the framebuffer bound and the viewport set at that moment, and which program was current. */
function draws(log: FakeCall[]): Array<{ fb: unknown; viewport: number[]; program: unknown }> {
  let fb: unknown = null, vp: number[] = [], prog: unknown = null;
  const out: Array<{ fb: unknown; viewport: number[]; program: unknown }> = [];
  for (const c of log) {
    if (c.name === 'bindFramebuffer' && c.args[0] === 0x8d40) fb = c.args[1];
    else if (c.name === 'viewport') vp = c.args as number[];
    else if (c.name === 'useProgram') prog = c.args[0];
    else if (c.name === 'drawArrays') out.push({ fb, viewport: vp, program: prog });
  }
  return out;
}

describe('GodRaysStage: its place in the chain and its truth table', () => {
  it('a stage of its own: order 900 (before the grade at 1000), needs the depth, no HDR, not direct, not inlineable', () => {
    const r = rig();
    expect(r.stage.id).toBe(GODRAYS_STAGE_ID);
    expect(r.stage.order).toBe(GODRAYS_STAGE_ORDER);
    expect(GODRAYS_STAGE_ORDER).toBeLessThan(GRADE_STAGE_ORDER);
    expect([r.stage.needsDepth, r.stage.hdr ?? false, r.stage.direct ?? false, r.stage.inlineable ?? false]).toEqual([true, false, false, false]);
  });

  it('enabled() follows the host\'s strength: 0 is off, anything above is on', () => {
    const r = rig();
    expect(r.stage.enabled()).toBe(false);
    r.input.strength = 0.001;
    expect(r.stage.enabled()).toBe(true);
    r.input.strength = 0;
    expect(r.stage.enabled()).toBe(false);
  });

  it('with the stage registered and strength 0 the chain is the chain without it: not active, not one GL call, and the grade alone stays inline', () => {
    const r = rig({ withGrade: true });
    const before = r.fake.log.length;
    for (let i = 0; i < 300; i++) expect(r.chain.active()).toBe(false);
    expect(r.fake.log.length).toBe(before); // nothing allocated, nothing linked
    expect(r.chain.stageIds()).toEqual(['identity', GODRAYS_STAGE_ID, 'grade']);
    r.chain.grade = true; // the grade stage links its program when it asks, which is its own business: what matters is that no scene target and no god rays object is made
    expect(r.chain.active()).toBe(false);
    expect(r.chain.gradeInline()).toBe(true);
    expect(r.fake.count('createFramebuffer') + r.fake.count('createTexture') + r.fake.count('texStorage2D')).toBe(0);
    expect(r.fake.shaderSources().some((s) => s.includes('u_rays') || s.includes('u_mask'))).toBe(false);
  });

  it('with strength above 0 and the grade on, the grade stays INLINE (the twins draw into the scene target) and the chain holds the god rays stage alone on an RGBA8 target; turning it off returns to the canvas frame', () => {
    const r = rig({ withGrade: true, extensions: ['EXT_color_buffer_float'] });
    r.chain.grade = true;
    on(r);
    expect(r.chain.active()).toBe(true);
    expect(r.chain.gradeInline()).toBe(true);
    r.chain.begin(64, 32, false); r.chain.end();
    expect(r.chain.info().stages).toEqual([GODRAYS_STAGE_ID]);
    expect(r.chain.info().format).toBe('rgba8'); // no HDR stage: no float target, no separate grade pass
    expect(r.chain.info().lastPasses).toBe(2); // the stage and the composite copy
    r.input.strength = 0;
    expect(r.chain.active()).toBe(false);
    expect(r.chain.gradeInline()).toBe(true);
  });

  it('with the grade link failed (inline not allowed) the grade is a stage again and runs after the rays, on the float target', () => {
    const r = rig({ withGrade: true, extensions: ['EXT_color_buffer_float'] });
    r.chain.grade = true; r.chain.inlineAllowed = false;
    on(r);
    expect(r.chain.active()).toBe(true);
    expect(r.chain.gradeInline()).toBe(false);
    r.chain.begin(64, 32, false); r.chain.end();
    expect(r.chain.info().stages).toEqual([GODRAYS_STAGE_ID, 'grade']);
    expect(r.chain.info().format).toBe('rgba16f');
  });

  it('alone (no grade) it is the only stage: the chain is active, the stage writes the target the composite then copies', () => {
    const r = rig();
    on(r);
    frame(r);
    expect(r.chain.info().stages).toEqual([GODRAYS_STAGE_ID]);
    expect(r.chain.info().depthTexture).toBe(true); // it asked for the depth
    expect(r.chain.info().lastPasses).toBe(2); // the stage and the composite copy
  });
});

describe('GodRaysStage: passes, targets and what GL receives', () => {
  it('three draws in order: the mask, then the blur (both on quarter-size R8 targets at ceil(size / 4)), then the composite on the chain\'s own target at full size', () => {
    const r = rig();
    on(r);
    r.chain.active(); r.chain.begin(66, 30, false);
    const mark = r.fake.log.length;
    r.chain.end();
    const d = draws(r.fake.log.slice(mark));
    expect(d.length).toBe(4); // mask, blur, composite, then the chain's copy to the canvas
    expect(d[0].viewport).toEqual([0, 0, Math.ceil(66 / GODRAYS_DIVISOR), Math.ceil(30 / GODRAYS_DIVISOR)]);
    expect(d[1].viewport).toEqual(d[0].viewport);
    expect(d[2].viewport).toEqual([0, 0, 66, 30]);
    expect(d[0].fb).not.toBe(d[1].fb);
    expect(d[2].fb).not.toBe(d[0].fb);
    expect(d[2].fb).not.toBe(d[1].fb);
    expect(d[3].fb).toBe(null); // the chain's composite onto the default framebuffer
    const quarter = r8Textures(r.fake);
    expect(quarter.length).toBe(2);
    for (const t of quarter) expect([t.storage?.[3], t.storage?.[4]]).toEqual([17, 8]);
    // the depth the chain resolved is what the mask passes read
    expect(calls(r.fake, 'bindTexture').length).toBeGreaterThan(0);
  });

  it('the record reaches GL: the sun position and aspect go to the mask, the position to the blur, and the tint is the sun colour times the gain times the strength', () => {
    const r = rig();
    on(r, { strength: 0.5, x: 0.31, y: 0.77, aspect: 1.9, r: 1, g: 0.5, b: 0.25 });
    frame(r);
    // the per-frame numbers go in as typed arrays (a double passed to a GL call allocates a boxed number): read them at once, the stage rewrites the same arrays every frame
    const u = (name: string, fn: string): number[] => Array.from(r.fake.log.filter((c) => c.name === fn && (c.args[0] as { name?: string } | null)?.name === name).map((c) => c.args[1] as ArrayLike<number>).pop()!);
    const sunMask = u('u_sun', 'uniform3fv');
    expect(sunMask).toEqual([0.31, 0.77, 1.9].map(Math.fround));
    const sunBlur = u('u_sun', 'uniform2fv');
    expect(sunBlur).toEqual([0.31, 0.77].map(Math.fround));
    const tint = u('u_tint', 'uniform3fv');
    const k = GODRAYS_GAIN * 0.5;
    near(tint[0], 1 * k, 1e-6); near(tint[1], 0.5 * k, 1e-6); near(tint[2], 0.25 * k, 1e-6); // f32 uniforms
    // a second frame with other numbers: what GL receives follows the record (nothing is cached from the first)
    on(r, { strength: 1, x: 0.9, y: 0.1, aspect: 1, r: 0.2, g: 0.2, b: 0.2 });
    frame(r);
    expect(u('u_sun', 'uniform3fv')).toEqual([0.9, 0.1, 1].map(Math.fround));
    near(u('u_tint', 'uniform3fv')[0], 0.2 * GODRAYS_GAIN, 1e-6);
  });

  it('the shaders declare every uniform the stage sets, the blur has 32 to 48 taps, and GL gets a live location for each', () => {
    expect(GODRAYS_TAPS).toBeGreaterThanOrEqual(32);
    expect(GODRAYS_TAPS).toBeLessThanOrEqual(48);
    const declared: Array<[string, string[]]> = [[GODRAYS_MASK_FRAGMENT, ['u_depth', 'u_sun', 'u_size']], [GODRAYS_BLUR_FRAGMENT, ['u_mask', 'u_sun']], [GODRAYS_COMPOSITE_FRAGMENT, ['u_color', 'u_rays', 'u_tint']]];
    for (const [src, names] of declared) for (const n of names) expect(new RegExp(`uniform \\w+ ${n};`).test(src), n).toBe(true);
    const r = rig();
    on(r);
    frame(r);
    const names = new Set(calls(r.fake, 'getUniformLocation').map((c) => c.args[1]));
    for (const n of ['u_depth', 'u_mask', 'u_color', 'u_rays', 'u_sun', 'u_size', 'u_tint']) expect(names.has(n), n).toBe(true);
    // none of those locations came back null from the fake (it nulls a name the program does not declare AND use)
    expect(r.fake.log.filter((c) => c.name === 'uniform1i' && c.args[0] === null).length).toBe(0);
  });

  it('prepare() links the three programs and leaves nothing bound; render leaves the texture units clear and unit 0 active (the next stage binds its input there)', () => {
    const r = rig();
    on(r);
    const mark = r.fake.log.length;
    expect(r.stage.prepare!(r.gl, (m) => r.logs.push(m))).toBe(true);
    const prep = r.fake.log.slice(mark).map((c) => c.name);
    expect(prep).not.toContain('useProgram');
    expect(prep).not.toContain('bindTexture');
    expect(prep).not.toContain('bindFramebuffer');
    expect(r.fake.created('program').length).toBe(3);
    r.stage.prepare!(r.gl, () => {}); // asked again every frame: no relink
    expect(r.fake.created('program').length).toBe(3);
    frame(r);
    // replay the units: after the whole frame every unit's last bind is null and the last active unit is 0
    const unit = { cur: 0 };
    const last = new Map<number, unknown>();
    const T0 = r.gl.TEXTURE0;
    for (const c of r.fake.log) {
      if (c.name === 'activeTexture') unit.cur = (c.args[0] as number) - T0;
      else if (c.name === 'bindTexture' && c.args[0] === r.gl.TEXTURE_2D) last.set(unit.cur, c.args[1]);
    }
    expect(unit.cur).toBe(0);
    for (const [u, t] of last) expect(t, `unit ${u}`).toBe(null);
  });
});

describe('GodRaysStage: the targets and their lifetime', () => {
  const quarters = (f: FakeGl): number => r8Textures(f).length;
  it('made on the first render, kept at the same size, rebuilt (the old freed) when the drawing buffer changes size, once per change', () => {
    const r = rig();
    on(r);
    frame(r, 64, 32);
    const made = r.fake.created('texture').length, madeFb = r.fake.created('framebuffer').length;
    for (let i = 0; i < 20; i++) frame(r, 64, 32);
    expect(r.fake.created('texture').length).toBe(made);
    expect(r.fake.created('framebuffer').length).toBe(madeFb);
    const deletedBefore = r.fake.deleted('texture').length;
    frame(r, 128, 64);
    expect(r.fake.deleted('texture').length).toBeGreaterThanOrEqual(deletedBefore + 2); // the two quarter textures (and the chain's own set)
    const quarter = r8Textures(r.fake).map((t) => [t.storage?.[3], t.storage?.[4]]);
    expect(quarter).toEqual([[16, 8], [16, 8], [32, 16], [32, 16]]);
    const live = r8Textures(r.fake).filter((t) => !r.fake.deleted('texture').includes(t));
    expect(live.length).toBe(2);
  });

  it('release() deletes every program, texture and framebuffer the stage made; a render afterwards makes them again', () => {
    const r = rig();
    on(r);
    frame(r);
    r.chain.release(); // the chain frees its own and tells every stage
    const created = (k: string) => r.fake.created(k).length, deleted = (k: string) => r.fake.deleted(k).length;
    expect(deleted('program')).toBe(created('program'));
    expect(deleted('texture')).toBe(created('texture'));
    expect(deleted('framebuffer')).toBe(created('framebuffer'));
    const again = created('program');
    frame(r);
    expect(created('program')).toBeGreaterThan(again);
    expect(quarters(r.fake)).toBe(4); // two before, two after
  });

  it('the remover and dispose free it too (programs created == deleted after dispose)', () => {
    const r = rig();
    on(r);
    frame(r);
    r.chain.dispose();
    expect(r.fake.deleted('program').length).toBe(r.fake.created('program').length);
    expect(r.fake.deleted('texture').length).toBe(r.fake.created('texture').length);
    expect(r.fake.deleted('framebuffer').length).toBe(r.fake.created('framebuffer').length);
  });

  it('contextLost() forgets everything without a single delete (the objects are gone), and the next frame builds new ones and relinks', () => {
    const r = rig();
    on(r);
    frame(r);
    const del = r.fake.log.filter((c) => c.name.startsWith('delete')).length;
    const texs = quarters(r.fake);
    const linked = (): number => r.fake.shaderSources().filter((src) => src.includes('u_rays')).length;
    expect(linked()).toBe(1);
    r.chain.contextLost();
    expect(r.fake.log.filter((c) => c.name.startsWith('delete')).length).toBe(del);
    frame(r);
    expect(linked()).toBe(2); // the composite was compiled again, so the stage relinked
    expect(quarters(r.fake)).toBe(texs + 2);
  });

  it('a context loss clears a link failure (a new context may do what the old one refused)', () => {
    const r = rig({ failLinkContaining: 'u_rays' });
    on(r);
    expect(r.chain.active()).toBe(false);
    r.fake.setOptions({ failLinkContaining: undefined });
    expect(r.chain.active()).toBe(false); // still refused for this context
    r.chain.contextLost();
    expect(r.chain.active()).toBe(true);
  });

  it('an incomplete quarter-size target turns the stage off for the context: that frame passes the picture through untouched, and the stage says no from then on', () => {
    let refuse = false;
    const r = rig({ framebufferStatus: () => (refuse ? 0x8cd6 : 0x8cd5) });
    on(r);
    r.chain.active(); r.chain.begin(64, 32, false);
    refuse = true; // the chain's own targets are built; only the stage's quarter targets are refused
    r.chain.end();
    const tint = r.fake.log.filter((c) => c.name === 'uniform3fv' && (c.args[0] as { name?: string } | null)?.name === 'u_tint').pop()!;
    expect(Array.from(tint.args[1] as ArrayLike<number>)).toEqual([0, 0, 0]);
    expect(r.chain.active()).toBe(false); // prepare now refuses
    expect(r8Textures(r.fake).length).toBe(2);
    expect(r.fake.deleted('texture').length).toBeGreaterThanOrEqual(2); // and the refused ones are freed
    // the passthrough draw goes to the stage's own output (the chain's target), not the canvas: deleting the refused quarter targets while one was bound rebinds the default framebuffer
    const draws = r.fake.drawFramebuffers();
    const first = draws[draws.length - 2]; // the stage's draw; the last one is the chain's composite copy onto the canvas
    expect(draws[draws.length - 1]).toBe(null);
    expect(first).not.toBe(null);
    expect(r.fake.deleted('framebuffer')).not.toContain(first);
  });
});

describe('GodRaysStage: a failure turns this stage off alone', () => {
  it('a program that does not link: prepare says no, one log line however many frames, and the other stage and the frame carry on', () => {
    const r = rig({ failLinkContaining: 'u_mask', withGrade: true });
    r.chain.grade = true;
    on(r);
    for (let i = 0; i < 50; i++) {
      // the stage asked for the chain, was refused: the grade alone is what remains, inline
      expect(r.chain.active()).toBe(false);
      expect(r.chain.gradeInline()).toBe(true);
    }
    expect(r.logs.filter((l) => l.includes('god rays')).length).toBe(1);
    expect(r.logs[0]).toContain('failed to link');
    // the partially linked programs were not leaked: once the chain lets go of everything, every program made is deleted
    r.chain.release();
    expect(r.fake.deleted('program').length).toBe(r.fake.created('program').length);
  });

  it('with another stage enabled, the chain runs it without the refused stage', () => {
    const r = rig({ failLinkContaining: 'u_rays' });
    const ran: string[] = [];
    r.chain.register({ id: 'other', order: 1, enabled: () => true, render: (c) => { ran.push('other'); c.drawFullscreen(); } });
    on(r);
    frame(r);
    expect(ran).toEqual(['other']);
    expect(r.chain.info().stages).toEqual(['other']);
  });
});

describe('GodRaysStage: nothing is looked up or allocated per frame', () => {
  it('after one warm frame getUniformLocation and the samplers are never touched again, and no texture, framebuffer or program is made', () => {
    const r = rig();
    on(r);
    frame(r);
    const look = r.fake.count('getUniformLocation'), i1 = r.fake.count('uniform1i');
    const made = [r.fake.created('texture').length, r.fake.created('framebuffer').length, r.fake.created('program').length];
    for (let i = 0; i < 25; i++) frame(r);
    expect(look).toBeGreaterThan(0);
    expect(r.fake.count('getUniformLocation')).toBe(look);
    expect(r.fake.count('uniform1i')).toBe(i1);
    expect([r.fake.created('texture').length, r.fake.created('framebuffer').length, r.fake.created('program').length]).toEqual(made);
  });
});

describe('the cost scene and the live tool (what the live run is judged by)', () => {
  it('eastham-square-godrays loads (the loader checks the quaternion faces the heading), stands where eastham-square stands, and pins a sun that is up', () => {
    const s = loadScenario('eastham-square-godrays');
    const base = loadScenario('eastham-square');
    expect(s.heading).toBe(270);
    expect(s.pins.dayGroup).toBe('Clear');
    expect(s.pins.timeOfDay).toBeGreaterThan(0.6);
    expect(s.pins.timeOfDay).toBeLessThan(0.85);
    expect(s.teleport.split(' ').slice(0, 5).join(' ')).toBe(base.teleport.split(' ').slice(0, 5).join(' '));
    expect(s.preset).toBe('high');
    expect(s.pitch).toBeGreaterThan(0);
  });

  it('the views: the sun-low view puts the sun SUN_LOW_FROM_TOP degrees under the top edge; a low sun adds the horizon view; the away view faces the other way and expects nothing', () => {
    const v = viewsFor(270, 22, true);
    expect(v.map((x) => x.name)).toEqual(['sun', 'sun-low', 'horizon', 'away']);
    expect(v[0]!.look.alt).toBe(22);
    expect(22 - v[1]!.look.alt).toBeCloseTo(VERT_HALF_DEG - SUN_LOW_FROM_TOP, 6);
    expect(v[2]!.look.alt).toBe(12); // 22 - 4 = 18, held to 12 so the tree line stays in the lower half of the picture
    expect(Math.abs(((v[3]!.look.az - 270 + 540) % 360) - 180)).toBeCloseTo(180, 6); // the opposite direction
    expect(v[3]!.rays).toBe(false);
    expect(viewsFor(270, 75, true).map((x) => x.name)).toEqual(['sun', 'sun-low', 'away']); // an overhead sun has no tree line to stand behind
    expect(viewsFor(0, 10, false).every((x) => !x.rays)).toBe(true);
  });

  it('the diff maths: only pixels that held still between the two OFF shots are counted, and a changed pixel over the tolerance is counted once', () => {
    const mk = (px: number[][]): PNG => { const p = new PNG({ width: 2, height: 2 }); px.forEach((c, i) => { p.data[i * 4] = c[0]!; p.data[i * 4 + 1] = c[1]!; p.data[i * 4 + 2] = c[2]!; p.data[i * 4 + 3] = 255; }); return p; };
    const off1 = mk([[10, 10, 10], [10, 10, 10], [10, 10, 10], [10, 10, 10]]);
    const off2 = mk([[10, 10, 10], [10, 10, 10], [10, 10, 10], [90, 10, 10]]); // the 4th pixel moved on its own: not stable
    const on = mk([[10, 10, 10], [40, 10, 10], [11, 10, 10], [200, 10, 10]]);
    const mask = stableMask(off1, off2, 2);
    expect(Array.from(mask)).toEqual([1, 1, 1, 0]);
    const d = diffShare(on, off1, 2, mask);
    expect(d.n).toBe(1); // the 2nd pixel (+30); the 3rd is within the tolerance, the 4th is masked out
    expect(d.maxD).toBe(30);
    expect(d.pct).toBeCloseTo(100 / 3, 2);
  });
});

// ---- the strength knobs: godRaysGain, godRaysSkyShare, godRaysReach ----------------------------------------------------------------------------------------------------------------------

/** The last numbers each knob-driven uniform received in one frame: the composite tint (first channel, sun colour 1 and strength 1, so it is the gain), the window, the decay, the sky share. */
function received(p: Partial<GodRaysInput>): { gain: number; window: number; decay: number; skyShare: number; draws: number } {
  const r = rig();
  on(r, { strength: 1, r: 1, g: 1, b: 1, ...p });
  frame(r);
  const u = (name: string, fn: string): number => {
    const c = r.fake.log.filter((x) => x.name === fn && (x.args[0] as { name?: string } | null)?.name === name).pop();
    expect(c, `${fn} ${name}`).toBeDefined();
    return (c!.args[1] as ArrayLike<number>)[0]!;
  };
  return { gain: u('u_tint', 'uniform3fv'), window: u('u_window', 'uniform1fv'), decay: u('u_decay', 'uniform1fv'), skyShare: u('u_skyShare', 'uniform1fv'), draws: r.fake.count('drawArrays') };
}
const f = Math.fround;

describe('GodRaysStage: the strength knobs', () => {
  it('untouched (and after a negative "restore"), GL receives the shipped numbers: gain 1.0, window 0.9, decay 0.95, sky share 0.12', () => {
    const shipped = { gain: f(GODRAYS_GAIN), window: f(GODRAYS_WINDOW), decay: f(GODRAYS_DECAY), skyShare: f(GODRAYS_SKY_SHARE) };
    expect([GODRAYS_GAIN, GODRAYS_WINDOW, GODRAYS_DECAY, GODRAYS_SKY_SHARE]).toEqual([1.0, 0.9, 0.95, 0.12]);
    expect(received({})).toMatchObject(shipped);
    expect(received({ gain: -1, skyShare: -5, reach: -0.5 })).toMatchObject(shipped);
  });

  it('each knob changes only its own number; reach lengthens the window and slows the decay by the same factor; the passes do not change', () => {
    const base = received({});
    expect(received({ gain: 2 })).toEqual({ ...base, gain: 2 });
    expect(received({ skyShare: 0.75 })).toEqual({ ...base, skyShare: 0.75 });
    const long = received({ reach: 2 });
    expect(long).toEqual({ ...base, window: f(1.8), decay: f(Math.sqrt(0.95)) });
    // "as many times as many taps to fall by the same factor": after 2 n taps at reach 2 a sample weighs what it weighed after n at the shipped decay.
    near(long.decay ** 20, base.decay ** 10, 1e-6);
  });

  it('out-of-range values are clamped and non-finite ones are the shipped value', () => {
    expect(received({ gain: 99, skyShare: 99, reach: 99 })).toMatchObject({ gain: 3, skyShare: 1, window: f(2.7) });
    expect(received({ reach: 0 })).toMatchObject({ window: f(0.225), decay: f(Math.pow(0.95, 4)) });
    expect(received({ gain: 0, skyShare: 0 })).toMatchObject({ gain: 0, skyShare: 0 });
    for (const bad of [NaN, Infinity, -Infinity]) expect(received({ gain: bad, skyShare: bad, reach: bad }), String(bad)).toEqual(received({}));
    expect([godRaysKnob(0.5, 9, 1, 2), godRaysKnob(3, 9, 1, 2), godRaysKnob(1.5, 9, 1, 2)]).toEqual([1, 2, 1.5]);
  });

  it('an input built without the knobs (a caller from before them, like the host smoke page) gets the shipped numbers', () => {
    expect(received({ gain: undefined, skyShare: undefined, reach: undefined })).toEqual(received({}));
    // PostChain.godRays (the stage's input) is handed to the host as the record type (renderer main.ts), so the two shapes must stay assignable.
    const asRecord: ReturnType<typeof createGodRaysRecord> = createGodRaysInput();
    expect(Object.keys(asRecord)).toEqual(Object.keys(createGodRaysRecord()));
  });

  it('one stage follows the input frame after frame: reach and sky share change on a live stage and come back with -1', () => {
    const r = rig();
    const uploaded = (p: Partial<GodRaysInput>): number[] => {
      on(r, { strength: 1, r: 1, g: 1, b: 1, ...p });
      const mark = r.fake.log.length;
      frame(r);
      return ['u_window', 'u_decay', 'u_skyShare'].map((n) => {
        const c = r.fake.log.slice(mark).filter((x) => x.name === 'uniform1fv' && (x.args[0] as { name?: string } | null)?.name === n).pop();
        return c === undefined ? NaN : (c.args[1] as ArrayLike<number>)[0]!; // NaN: nothing uploaded this frame
      });
    };
    const shipped = [f(GODRAYS_WINDOW), f(GODRAYS_DECAY), f(GODRAYS_SKY_SHARE)];
    expect(uploaded({})).toEqual(shipped);
    expect(uploaded({ reach: 2, skyShare: 0.75 })).toEqual([f(1.8), f(Math.sqrt(0.95)), 0.75]);
    expect(uploaded({ reach: -1, skyShare: -1 })).toEqual(shipped);
  });

  it('the owner\'s shipped strength: over the sky the rays add what 0.4 x 0.3 added, over the world 2.5 times what 0.4 added', () => {
    const { gain, skyShare } = received({});
    near(gain * skyShare, 0.4 * 0.3, 1e-7);
    near(gain, 2.5 * 0.4, 1e-7);
  });

  it('the host hands its debug values to the record the stage reads, and the record starts with none', () => {
    const r = hostRig([0.2, 0.6, -1]);
    r.run();
    expect([r.rec.gain, r.rec.skyShare, r.rec.reach]).toEqual([-1, -1, -1]);
    r.host.gain = 1; r.host.skyShare = 0.5; r.host.reach = 2;
    r.run();
    expect([r.rec.gain, r.rec.skyShare, r.rec.reach]).toEqual([1, 0.5, 2]);
  });

  it('the installer registers godRaysGain, godRaysSkyShare and godRaysReach, each reaching its own field', () => {
    const values = new Map<string, (v: number) => void>();
    let info: () => unknown = () => null;
    installGodRays({ pipeline: { addFrameHook: () => () => {} }, debugSwitch: () => () => {}, debugValue: (n: string, fn: (v: number) => void) => { values.set(n, fn); return () => {}; }, debugInfo: (_n: string, fn: () => unknown) => { info = fn; return () => {}; } } as never);
    expect([...values.keys()]).toEqual(['godRaysGain', 'godRaysSkyShare', 'godRaysReach']);
    values.get('godRaysGain')!(1); values.get('godRaysSkyShare')!(0.5); values.get('godRaysReach')!(2);
    expect((info() as { knobs: number[] }).knobs).toEqual([1, 0.5, 2]);
  });
});

describe('god rays shaders: the knobs left the shipped picture where it was', () => {
  const hash = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);
  const helper = (src: string, name: string): string => new RegExp(`(float|vec3|vec4) ${name}\\([^]*?\\n}`).exec(src)![0];

  it('with the knobs undone the three fragments are the text from before them (hashes taken from that text)', () => {
    expect([hash(preGodRaysKnobs.mask(GODRAYS_MASK_FRAGMENT)), hash(preGodRaysKnobs.blur(GODRAYS_BLUR_FRAGMENT)), hash(preGodRaysKnobs.composite(GODRAYS_COMPOSITE_FRAGMENT))])
      .toEqual(['8e966cc053b9ca2b', '89dedfac82be5acc', 'f0afcacf653a5ece']);
  });

  it('the shipped helpers, run with the pre-knob uniform values, give the numbers of the old expressions; other values change them', () => {
    const names: Record<string, number | number[]> = { u_window: 0.9, u_skyShare: 0.3, u_tint: [0.4, 0.3, 0.2] };
    const mask = glslFunction(helper(GODRAYS_MASK_FRAGMENT, 'dwGrMask'), { names });
    const add = glslFunction(helper(GODRAYS_COMPOSITE_FRAGMENT, 'dwGrAdd'), { names });
    for (const sky of [0, 0.25, 1]) for (const d of [0, 0.2, 0.45, 0.9, 2]) { const w = 1 - Math.min(1, d / 0.9); near(mask(sky, d) as number, sky * w * w, 1e-12); }
    for (const sky of [0, 1]) for (const r of [0, 0.5, 1]) {
      const got = add([0.1, 0.2, 0.3], r, sky) as number[];
      [0.1, 0.2, 0.3].forEach((b, i) => near(got[i]!, b + [0.4, 0.3, 0.2][i]! * r * (sky ? 0.3 : 1), 1e-12));
    }
    names.u_window = 1.8; names.u_skyShare = 1;
    near(mask(1, 0.9) as number, 0.25, 1e-12);
    near((add([0, 0, 0], 1, 1) as number[])[0]!, 0.4, 1e-12);
  });

  it('a leaf\'s soft edge over the sky is lit as the mix of the lit leaf and the lit sky, whatever its alpha (no dark outline), and the picture leaves opaque', () => {
    const names: Record<string, number | number[]> = { u_skyShare: GODRAYS_SKY_SHARE, u_tint: [0.5, 0.45, 0.4] };
    const add = glslFunction(helper(GODRAYS_COMPOSITE_FRAGMENT, 'dwGrAdd'), { names });
    const pixel = glslFunction(helper(GODRAYS_COMPOSITE_FRAGMENT, 'dwGrPixel'), { names, fns: { dwGrAdd: add } });
    const leaf = [0.12, 0.14, 0.05], sky = [0.8, 0.7, 0.9], rays = 0.8;
    const litLeaf = pixel([...leaf, 1], rays) as number[], litSky = pixel([...sky, 0], rays) as number[];
    leaf.forEach((c, i) => near(litLeaf[i]!, c + [0.5, 0.45, 0.4][i]! * rays, 1e-12)); // the whole of the rays on a solid pixel
    sky.forEach((c, i) => near(litSky[i]!, c + [0.5, 0.45, 0.4][i]! * rays * GODRAYS_SKY_SHARE, 1e-12)); // the small share on open sky
    for (const a of [0, 0.1, 0.5, 0.89, 0.9, 1]) {
      // what the leaf blend leaves in the scene target over the sky: the colour mixed by the texture's alpha, and that alpha
      const got = pixel([...leaf.map((c, i) => a * c + (1 - a) * sky[i]!), a], rays) as number[];
      for (let i = 0; i < 3; i++) near(got[i]!, a * litLeaf[i]! + (1 - a) * litSky[i]!, 1e-12);
      expect(got[3], `alpha ${a}`).toBe(1);
    }
    expect((pixel([0, 0, 0, 1.7], 1) as number[])[0]).toBe((pixel([0, 0, 0, 1], 1) as number[])[0]); // a float target's alpha above 1 is no more than solid
  });
});

describe('PostChain.coverage: which frames keep the scene alpha for the stages', () => {
  it('on only while a stage that asks for it is in the frame', () => {
    const r = rig({ withGrade: true });
    r.chain.grade = true;
    r.chain.active();
    expect(r.chain.coverage()).toBe(false); // the grade alone
    on(r);
    r.chain.active();
    expect(r.chain.coverage()).toBe(true);
    r.input.strength = 0;
    r.chain.debug = 'target'; // the chain still runs, without the rays
    expect(r.chain.active()).toBe(true);
    expect(r.chain.coverage()).toBe(false);
  });

  it('a stage that cannot run (a failed link) asks for nothing', () => {
    const r = rig({ failLinkContaining: 'u_rays' });
    on(r);
    r.chain.active();
    expect(r.chain.coverage()).toBe(false);
  });
});
