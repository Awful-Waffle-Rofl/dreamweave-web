/**
 * acgl2 host bridge (dreamweave/acgl2/frame.ts + frameInput.ts): which render targets are display-encoded, and the FrameInput the builder produces.
 * The frame order itself (clear, sky pass 0, opaque, sky pass 1, alpha) is pinned by verify-acgl2-host-install.ts and the threeoff frame tests.
 */
import { cameraRecordOf, recordOfCamera } from './_harness/cameraRecordOf.js';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { Acgl2FrameError, drawAcgl2FrameThreeOff, targetIsDisplayEncoded, type Acgl2ThreeOffDeps } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { ObjectLightCarrier } from '../packages/renderer/src/effects/ObjectLights.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { createSkyFogRecord, createSkyLightsRecord, setSunDir, skyLights } from '../packages/world-geom/src/records/skyLight.js';

describe('acgl2 host frame: which targets are display-encoded', () => {
  it('outputSrgb follows three\'s own output encode: the canvas and the sRGB-tagged XR scene target (8-bit or HalfFloat) are display-encoded, an ordinary target is linear', () => {
    const xr = (type: THREE.TextureDataType): THREE.WebGLRenderTarget => {
      const rt = new THREE.WebGLRenderTarget(4, 4, { type });
      rt.texture.colorSpace = THREE.SRGBColorSpace;
      (rt as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
      return rt;
    };
    expect(targetIsDisplayEncoded(null)).toBe(true);
    expect(targetIsDisplayEncoded(xr(THREE.UnsignedByteType))).toBe(true);
    expect(targetIsDisplayEncoded(xr(THREE.HalfFloatType))).toBe(true); // GfxPipeline's HDR scene target: still display-encoded
    expect(targetIsDisplayEncoded(new THREE.WebGLRenderTarget(4, 4))).toBe(false);
    expect(targetIsDisplayEncoded(new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType }))).toBe(false);
    const tagged = new THREE.WebGLRenderTarget(4, 4); tagged.texture.colorSpace = THREE.SRGBColorSpace; // sRGB tag without the XR flag: three does not encode
    expect(targetIsDisplayEncoded(tagged)).toBe(false);
  });
});

describe('FrameInputBuilder', () => {
  function world() {
    const scene = new THREE.Scene();
    const fog = createSkyFogRecord();
    const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 4000);
    camera.position.set(123456.789, 12.5, -98765.4321);
    camera.rotation.y = 0.7;
    mirrorCameraX(camera); // the reference: three's own mirrored camera, which the record must reproduce
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const rec = recordOfCamera(camera);
    const lights = createSkyLightsRecord();
    setSunDir(lights, 0, 200, 0); lights.sunColor.set([0.5, 0.25, 1]); lights.sunIntensity = 0.8;
    lights.ambientColor.set([0.2, 0.4, 0.6]); lights.ambientIntensity = 0.5; lights.objectAmbientScale = 1.5;
    const b = new FrameInputBuilder({ camera: rec, lights, degMul: () => -0.25, degradeDistance: () => 37, landscapeTexScale: () => 2, anisotropy: () => 1, fog });
    return { scene, camera, rec, lights, b, fog };
  }

  it('the mirror moves from proj to view: proj is the plain perspective, view has eye-x negated, and proj * view is three\'s own clip transform', () => {
    const { camera, b } = world();
    expect(b.mirrored).toBe(true);
    const f = b.build(true);
    expect(f.cameraPos[0]).toBe(123456.789); // a Float32 would read 123456.7890625
    expect(f.cameraPos[2]).toBe(-98765.4321);
    expect(f.view).toBeInstanceOf(Float64Array);
    const inv = new THREE.Matrix4().copy(camera.matrixWorld).invert().toArray();
    for (let i = 0; i < 16; i++) expect(Math.abs(f.view[i] - (i % 4 === 0 ? -inv[i] : inv[i])) <= 1e-9 * Math.max(1, Math.abs(inv[i])), `view[${i}]`).toBe(true);
    const plain = new THREE.PerspectiveCamera(60, 2, 0.1, 4000).projectionMatrix.elements;
    for (let i = 0; i < 16; i++) expect(f.proj[i]).toBeCloseTo(Math.fround(plain[i]), 6); // (a negated zero reads -0)
    // The clip position of points around the camera, camera-relative so f32 precision is not the subject, equals three's.
    const three = new THREE.Matrix4().copy(camera.projectionMatrix).multiply(new THREE.Matrix4().copy(camera.matrixWorld).invert());
    const mine = new THREE.Matrix4().fromArray(Array.from(f.proj)).multiply(new THREE.Matrix4().fromArray(Array.from(f.view)));
    for (const d of [[0, 0, -10], [5, 1, -20], [-7, 2, 3], [100, -3, 40], [-2, 9, -300]]) {
      const w = new THREE.Vector3(camera.position.x + d[0], camera.position.y + d[1], camera.position.z + d[2]);
      const c1 = new THREE.Vector4(w.x, w.y, w.z, 1).applyMatrix4(three);
      const c2 = new THREE.Vector4(w.x, w.y, w.z, 1).applyMatrix4(mine);
      for (const k of ['x', 'y', 'z', 'w'] as const) expect(c2[k]).toBeCloseTo(c1[k], 2);
    }
  });

  it('cameraArrays (the cell feed\'s camera, read before build) carries the very view / proj / cameraPos that build fills, equal to three\'s inverse world matrix with the mirror moved', () => {
    const { camera, rec, b } = world();
    const c = b.cameraArrays();
    expect(c.cameraPos[0]).toBe(123456.789);
    expect(c.cameraPos[1]).toBe(12.5);
    expect(c.cameraPos[2]).toBe(-98765.4321);
    const inv = new THREE.Matrix4().copy(camera.matrixWorld).invert().toArray();
    for (let i = 0; i < 16; i++) expect(Math.abs(c.view[i] - (i % 4 === 0 ? -inv[i] : inv[i])) <= 1e-9 * Math.max(1, Math.abs(inv[i])), `view[${i}]`).toBe(true);
    const f = b.build(true);
    expect(c.view).toBe(f.view);
    expect(c.proj).toBe(f.proj);
    expect(c.cameraPos).toBe(f.cameraPos);
    rec.setPose(1, 2, 3, 0, 0, 0, 1); rec.update();
    expect(b.cameraArrays().cameraPos[0]).toBe(1); // the arrays are the record's own: a pose published later reads through
  });

  it('the world camera record always carries the mirror (there is no unmirrored world camera to keep on three)', () => {
    const { b } = world();
    expect(b.mirrored).toBe(true);
  });

  it('the lights record is read live every build, into the same arrays (no per-frame allocation), and a record the builder was not given is not read', () => {
    const { b, lights } = world();
    const f1 = b.build(true);
    const sunDirArr = f1.env.sunDir, sunColArr = f1.env.sunColor, ambArr = f1.env.ambient;
    lights.sunIntensity = 0.5; lights.ambientColor.set([1, 0, 0]); lights.ambientIntensity = 0.25; lights.objectAmbientScale = 2;
    setSunDir(lights, 1, 0, 0);
    const f2 = b.build(true);
    expect(f2.env.sunDir).toBe(sunDirArr); expect(f2.env.sunColor).toBe(sunColArr); expect(f2.env.ambient).toBe(ambArr);
    expect(Array.from(f2.env.sunDir)).toEqual([1, 0, 0]);
    expect(Array.from(f2.env.sunColor)).toEqual([0.5 * 0.5, 0.25 * 0.5, 1 * 0.5].map(Math.fround));
    expect(Array.from(f2.env.ambient)).toEqual([0.25, 0, 0]);
    expect(f2.env.objectAmbientScale).toBe(2);
    // the shared record is not the builder's: writing it (what SkyboxRenderer does by default) changes nothing the builder reports
    const shared = skyLights.objectAmbientScale;
    skyLights.objectAmbientScale = 9;
    try { expect(b.build(true).env.objectAmbientScale).toBe(2); } finally { skyLights.objectAmbientScale = shared; }
  });

  it('sun, ambient and the object ambient scale are the retail values the lights carry', () => {
    const { b } = world();
    const f = b.build(true);
    expect(Array.from(f.env.sunDir)).toEqual([0, 1, 0]);
    expect(Array.from(f.env.sunColor)).toEqual([0.5 * 0.8, 0.25 * 0.8, 1 * 0.8].map(Math.fround));
    expect(Array.from(f.env.ambient)).toEqual([0.2 * 0.5, 0.4 * 0.5, 0.6 * 0.5].map(Math.fround));
    expect(f.env.objectAmbientScale).toBe(1.5);
    expect(f.degMul).toBe(-0.25);
    expect(f.degradeDistance).toBe(37); // Render.DegradeDistance, as the pools select with it
  });

  it('the terrain texture scale and the anisotropy reach FrameInput, re-read on every build (the prefs can change between frames)', () => {
    const camera = cameraRecordOf();
    let texScale = 0.5, aniso = 16;
    const b = new FrameInputBuilder({ camera, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => texScale, anisotropy: () => aniso });
    let f = b.build(true);
    expect(f.landscapeTexScale).toBe(0.5);
    expect(f.anisotropy).toBe(16);
    texScale = 2; aniso = 1;
    f = b.build(true);
    expect(f.landscapeTexScale).toBe(2);
    expect(f.anisotropy).toBe(1);
  });

  it('the graphics option rows (mip filter and bias, environment texture shift, far LOD scheme, the carried flags) reach FrameInput, re-read on every build; a source the host omits is the field default', () => {
    const camera = cameraRecordOf();
    const base = { camera, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 };
    const bare = new FrameInputBuilder(base).build(true);
    expect([bare.mipFilter, bare.mipBias, bare.environmentTextureShift, bare.farLodScheme, bare.detailTexturing, bare.landscapeDetailTextures, bare.multiPassAlpha])
      .toEqual(['linear', 0, 0, 'retail', false, true, false]); // detailTexturing false: what a host that never heard of the option draws
    let n = 0;
    const b = new FrameInputBuilder({
      ...base,
      mipFilter: () => (n === 0 ? 'nearest' : 'none'), mipBias: () => (n === 0 ? -1.4 : 0), environmentTextureShift: () => 2 + n, farLodScheme: () => (n === 0 ? 'high' : 'medium'),
      detailTexturing: () => n === 0, landscapeDetailTextures: () => n === 0, multiPassAlpha: () => n === 0,
    });
    let f = b.build(true);
    expect([f.mipFilter, f.mipBias, f.environmentTextureShift, f.farLodScheme, f.detailTexturing, f.landscapeDetailTextures, f.multiPassAlpha])
      .toEqual(['nearest', -1.4, 2, 'high', true, true, true]);
    n = 1;
    f = b.build(true);
    expect([f.mipFilter, f.mipBias, f.environmentTextureShift, f.farLodScheme, f.detailTexturing, f.landscapeDetailTextures, f.multiPassAlpha])
      .toEqual(['none', 0, 3, 'medium', false, false, false]);
  });

  it('fog is the sky fog record\'s raw bytes, near and far, and null when the record says the fog is off', () => {
    const { b, fog } = world();
    expect(b.build(true).env.fog).toBeNull(); // a record nobody switched on
    fog.on = true; fog.near = 10; fog.far = 900;
    fog.color[0] = 0.09; fog.color[1] = 0.09; fog.color[2] = 0.16;
    const f = b.build(true);
    expect(f.env.fog!.near).toBe(10);
    expect(f.env.fog!.far).toBe(900);
    [0.09, 0.09, 0.16].forEach((v, i) => expect(f.env.fog!.color[i]).toBeCloseTo(v, 7)); // no colour-space round trip any more
    fog.on = false;
    expect(b.build(false).env.fog).toBeNull();
  });

  it('outputSrgb follows the target and frameNo counts up', () => {
    const { b } = world();
    expect(b.build(true).outputSrgb).toBe(true);
    const second = b.build(false);
    expect(second.outputSrgb).toBe(false);
    expect(second.frameNo).toBe(2);
  });
});

// ---- drawAcgl2FrameThreeOff: the diagnostics knobs (gpuProbe, stopAfter) against a recording GL ---------------------------------------------------------------------------------------
describe('drawAcgl2FrameThreeOff: gpuProbe and stopAfter', () => {
  const RASTERIZER_DISCARD = 0x8c89;
  const SCISSOR_TEST = 0x0c11;
  /** One log for GL calls and acgl2 calls, in order: `gl:enable <cap>`, `gl:disable <cap>`, `gl:scissor`, `gl:clear`, then `begin`, `sky0`, `opaque`, `sky1`, `alpha`. */
  function rig(opts: { throwIn?: 'drawOpaque' | 'drawAlpha' } = {}) {
    const log: string[] = [];
    const gl = new Proxy({ RASTERIZER_DISCARD, SCISSOR_TEST, FRAMEBUFFER: 0x8d40, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x100, STENCIL_BUFFER_BIT: 0x400 } as Record<string, unknown>, {
      get: (t, k) => (typeof k === 'string' && k in t ? t[k] : (...args: unknown[]) => { if (k === 'enable' || k === 'disable' || k === 'scissor' || k === 'clear') log.push(k === 'clear' ? 'gl:clear' : `gl:${k} ${args.join(',')}`); }),
    });
    const renderer = {
      info: { reset: () => undefined }, resetState: () => undefined, getRenderTarget: () => null, setRenderTarget: () => undefined,
      getDrawingBufferSize: (v: THREE.Vector2) => v.set(64, 32), getContext: () => gl as unknown as WebGL2RenderingContext,
    };
    let skyPass = 0;
    const acgl2 = {
      invalidateGlState: () => undefined,
      beginFrame: () => { log.push('begin'); },
      drawSky: () => { log.push(skyPass++ === 0 ? 'sky0' : 'sky1'); },
      drawOpaque: () => { log.push('opaque'); if (opts.throwIn === 'drawOpaque') throw new Error('boom opaque'); },
      drawAlpha: () => { log.push('alpha'); if (opts.throwIn === 'drawAlpha') throw new Error('boom alpha'); },
    };
    const draw = (extra: Partial<Acgl2ThreeOffDeps> = {}) => drawAcgl2FrameThreeOff({
      renderer, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), acgl2: acgl2 as unknown as Acgl2ThreeOffDeps['acgl2'], sky: true,
      input: () => ({}) as never, readFramebuffer: () => null, now: () => 0, ...extra,
    });
    return { log, draw };
  }
  const cap = (name: 'enable' | 'disable', c: number) => `gl:${name} ${c}`;
  /** The GL calls between two acgl2 markers, in order. */
  const between = (log: string[], from: string, to: string): string[] => log.slice(log.indexOf(from) + 1, log.indexOf(to));

  it('no probe: not one enable or discard-flag call around the passes (a probe off costs no GL call)', () => {
    const r = rig();
    r.draw();
    expect(r.log.filter((c) => c === cap('enable', RASTERIZER_DISCARD))).toEqual([]);
    expect(r.log.filter((c) => c.startsWith('gl:enable'))).toEqual([]);
    expect(r.log.filter((c) => !c.startsWith('gl:'))).toEqual(['begin', 'sky0', 'opaque', 'sky1', 'alpha']);
  });

  it('gpuProbe discard: RASTERIZER_DISCARD is enabled before the sky/opaque group and disabled after it, then again around the alpha pass only', () => {
    const r = rig();
    r.draw({ gpuProbe: 'discard' });
    expect(between(r.log, 'begin', 'sky0')).toEqual([cap('enable', RASTERIZER_DISCARD)]);
    expect(between(r.log, 'opaque', 'sky1')).toEqual([cap('disable', RASTERIZER_DISCARD)]);
    expect(between(r.log, 'sky1', 'alpha')).toEqual([cap('enable', RASTERIZER_DISCARD)]);
    expect(r.log[r.log.length - 1]).toBe(cap('disable', RASTERIZER_DISCARD));
    // the clear came first and was not under the probe
    expect(r.log.indexOf('gl:clear')).toBeGreaterThan(-1);
    expect(r.log.indexOf('gl:clear')).toBeLessThan(r.log.indexOf(cap('enable', RASTERIZER_DISCARD)));
  });

  it('gpuProbe scissor: a 1x1 scissor test is enabled around the passes and disabled after, never discard', () => {
    const r = rig();
    r.draw({ gpuProbe: 'scissor' });
    expect(r.log).toContain(cap('enable', SCISSOR_TEST));
    expect(r.log).toContain('gl:scissor 0,0,1,1');
    expect(r.log).not.toContain(cap('enable', RASTERIZER_DISCARD));
    expect(r.log.filter((c) => c === cap('enable', SCISSOR_TEST))).toHaveLength(2); // sky/opaque group and the alpha pass
    expect(r.log[r.log.length - 1]).toBe(cap('disable', SCISSOR_TEST));
  });

  it('a draw that throws under gpuProbe discard still turns the probe off (a leftover RASTERIZER_DISCARD would blank the next frame), and the frame is cleared again', () => {
    const r = rig({ throwIn: 'drawOpaque' });
    expect(() => r.draw({ gpuProbe: 'discard' })).toThrow(Acgl2FrameError);
    const enable = r.log.indexOf(cap('enable', RASTERIZER_DISCARD)), opaque = r.log.indexOf('opaque');
    expect(enable).toBeGreaterThan(-1);
    expect(r.log.indexOf(cap('disable', RASTERIZER_DISCARD), opaque)).toBeGreaterThan(opaque); // disabled after the throwing draw
    expect(r.log.slice(opaque + 1).filter((c) => c === 'gl:clear')).toHaveLength(1); // the cleanup clear of the half-drawn frame
    expect(r.log).not.toContain('alpha'); // nothing after the throw ran
  });

  it('control: the same throw with the probe off leaves no GL enable behind, and still throws Acgl2FrameError naming the pass', () => {
    const r = rig({ throwIn: 'drawOpaque' });
    let err: unknown = null;
    try { r.draw(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Acgl2FrameError);
    expect((err as Acgl2FrameError).phase).toBe('drawOpaque');
    expect(r.log.filter((c) => c.startsWith('gl:enable'))).toEqual([]);
  });

  it.each([
    ['sky', ['begin', 'sky0']],
    ['opaque', ['begin', 'sky0', 'opaque']],
    ['main', ['begin', 'sky0', 'opaque', 'sky1']],
    ['none', ['begin', 'sky0', 'opaque', 'sky1', 'alpha']],
  ] as const)('stopAfter %s: the frame ends after the named pass and was cleared first (and the probe is off again if one ran)', (stop, want) => {
    const r = rig();
    const res = r.draw({ stopAfter: stop, gpuProbe: 'discard' });
    expect(res).toEqual({ frameMs: 0 });
    expect(r.log.filter((c) => !c.startsWith('gl:'))).toEqual(want);
    expect(r.log.indexOf('gl:clear')).toBeGreaterThan(-1);
    expect(r.log.indexOf('gl:clear')).toBeLessThan(r.log.indexOf('begin')); // the clear comes before any acgl2 call
    const on = r.log.filter((c) => c === cap('enable', RASTERIZER_DISCARD)).length, off = r.log.filter((c) => c === cap('disable', RASTERIZER_DISCARD)).length;
    expect(off).toBeGreaterThanOrEqual(on); // never left enabled (the clear's own disable adds one more)
    expect(r.log.lastIndexOf(cap('disable', RASTERIZER_DISCARD))).toBeGreaterThan(r.log.lastIndexOf(cap('enable', RASTERIZER_DISCARD)));
  });
});
