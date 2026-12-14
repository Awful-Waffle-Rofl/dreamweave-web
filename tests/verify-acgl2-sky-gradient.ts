/**
 * acgl2 sky gradient (M6): `SkyGradient` on the fake GL through a real `Acgl2` (the `skygrad` program links, the sphere draw is validated by the fake driver) and the
 * host's `SkyGradientAdopter` copying the three-free gradient record (records/skyGradient.ts, which `SkyboxRenderer` writes) into it.
 */
import { describe, expect, it } from 'vitest';
import { GRADIENT_IDLE_FREE_FRAMES } from '../packages/acgl2/src/index.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { createSkyGradientRecord, gradientSphere, GRADIENT_EXPONENT, GRADIENT_OFFSET } from '@ac/world-geom/records/skyGradient.js';
import { SkyGradientAdopter, type SkyGradientTarget } from '../packages/renderer/src/dreamweave/acgl2/skyGradientAdopter.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const TARGET = { framebuffer: null, width: 64, height: 48 };
const quad = { p: [-1, -1, 1, 1, -1, 1, 0, 1, 1], i: [0, 1, 2] };

function setup() {
  const r = rig();
  const g = r.a.skyGradient!;
  expect(g).toBeTruthy();
  const drawFrame = (cam: [number, number, number] = [5, 50, 5]): number => { r.a.beginFrame(frame(cam)); r.fake.log.length = 0; return r.a.drawSky(TARGET, 0); };
  return { r, g, drawFrame };
}

describe('SkyGradient draws what the host hands it', () => {
  it('draws nothing while inactive or with no sphere, one indexed draw once active, first in sky pass 0 and never in pass 1', () => {
    const { r, g, drawFrame } = setup();
    expect(g.setGeometry(quad.p, quad.i)).toBe(true);
    expect(drawFrame()).toBe(0);
    g.active = true;
    g.setState(5, 50, 5, 0.5, 0.6, 0.9, 10, 0.2, 0.3, 0.4, 2.5);
    expect(drawFrame()).toBe(1);
    expect(r.fake.count('drawElements')).toBe(1);
    expect(g.drawnTriangles).toBe(1);
    r.a.beginFrame(frame([5, 50, 5]));
    r.fake.log.length = 0;
    expect(r.a.drawSky(TARGET, 1)).toBe(0);
    expect(r.fake.count('drawElements')).toBe(0);
  });

  it('sets the camera-relative offset from the frame\'s camera and the raw state uniforms', () => {
    const { r, g, drawFrame } = setup();
    g.setGeometry(quad.p, quad.i);
    g.active = true;
    g.setState(105, 60, 205, 0.25, 0.5, 0.75, 10, 0.1, 0.2, 0.3, 2.5);
    drawFrame([100, 50, 200]);
    const u = (name: string): number[] | undefined => {
      const c = r.fake.log.filter((x) => (x.name === 'uniform3fv' || x.name === 'uniform4fv')).find((x) => {
        const v = x.args[1] as ArrayLike<number>;
        return name === 'rel' ? v.length === 3 && v[0] === 5 : name === 'top' ? v.length === 4 && v[3] === 10 : false;
      });
      return c ? Array.from(c.args[1] as ArrayLike<number>) : undefined;
    };
    expect(u('rel')).toEqual([5, 10, 5]);
    expect(u('top')).toEqual([0.25, 0.5, 0.75, 10]);
  });

  it('keeps the indices in the host\'s order (three draws the back faces of this sphere: no winding swap, unlike the ring) and uploads once', () => {
    const { r, g, drawFrame } = setup();
    g.setGeometry(quad.p, [0, 1, 2]);
    g.active = true;
    g.setState(0, 0, 0, 1, 1, 1, 10, 0, 0, 0, 2.5);
    drawFrame();
    const idx = r.fake.log.find((c) => c.name === 'bufferData' && (c.args[1] as ArrayBufferView).byteLength === 12 && c.args[1] instanceof Uint32Array);
    expect(idx).toBeTruthy();
    expect(Array.from(idx!.args[1] as Uint32Array)).toEqual([0, 1, 2]);
    drawFrame();
    expect(g.uploadCount).toBe(1);
  });

  it('refuses a malformed sphere and holds none, then re-uploads from its CPU copy after a context loss and frees its GPU objects after a long hand-back', () => {
    const { r, g, drawFrame } = setup();
    expect(g.setGeometry([0, 0, 0], [0, 1])).toBe(false);
    expect(g.setGeometry([0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 7])).toBe(false);
    expect(g.hasGeometry).toBe(false);
    g.setGeometry(quad.p, quad.i);
    g.active = true;
    g.setState(0, 0, 0, 1, 1, 1, 10, 0, 0, 0, 2.5);
    drawFrame();
    const up = g.uploadCount;
    g.contextLost();
    expect(drawFrame()).toBe(1);
    expect(g.uploadCount).toBe(up + 1);
    g.active = false;
    const before = r.fake.deleted('vao').length;
    for (let i = 0; i < GRADIENT_IDLE_FREE_FRAMES + 2; i++) { r.a.beginFrame(frame([5, 50, 5])); r.a.drawSky(TARGET, 0); }
    expect(r.fake.deleted('vao').length).toBe(before + 1);
    g.active = true;
    expect(drawFrame()).toBe(1);
  });

  it('is a program of the base list, written raw (no colour-space conversion) with the material\'s two lines', () => {
    const src = programSources({ multiDraw: false } as never).find((p) => p.name === 'skygrad')!;
    expect(src).toBeTruthy();
    expect(src.fragment).toContain('normalize(v_world + u_gradTop.a).y');
    expect(src.fragment).toContain('mix(u_gradBottom.rgb, u_gradTop.rgb, max(pow(max(h, 0.0), u_gradBottom.a), 0.0))');
    expect(src.fragment).not.toContain('acSRGBToLinear');
  });
});

function fakeTarget() {
  const calls = { geometry: 0, state: [] as number[][] };
  const t: SkyGradientTarget = {
    active: false, hasGeometry: false,
    setGeometry(p, i) { calls.geometry++; (t as { hasGeometry: boolean }).hasGeometry = p.length > 0 && i.length > 0; return true; },
    setState(...a: number[]) { calls.state.push(a); },
  };
  return { t, calls };
}

function fnv(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  return h.toString(16);
}

describe('the gradient sphere is THREE.SphereGeometry(500, 32, 16), bit for bit', () => {
  it('has the tessellation (960 triangles) and the golden hashes of its Float32 positions and indices (taken from three r186)', () => {
    const s = gradientSphere();
    expect(s.positions.length).toBe(33 * 17 * 3);
    expect(s.indices.length / 3).toBe(960);
    expect(fnv(new Uint8Array(s.positions.buffer, s.positions.byteOffset, s.positions.byteLength))).toBe('67eed9bb');
    expect(fnv(new Uint8Array(s.indices.buffer, s.indices.byteOffset, s.indices.byteLength))).toBe('fc1c5cea');
  });
});

describe('SkyGradientAdopter copies the gradient record', () => {
  it('copies the sphere once and the state every frame (centre, colours, the two constants), hands back on null', () => {
    const rec = createSkyGradientRecord();
    rec.x = 11; rec.y = 22; rec.z = 33;
    rec.top.set([0.1, 0.2, 0.3]); rec.bottom.set([0.4, 0.5, 0.6]);
    const ad = new SkyGradientAdopter(rec);
    const { t, calls } = fakeTarget();
    expect(ad.frame(t)).toBe('taken');
    expect(t.active).toBe(true);
    ad.frame(t); ad.frame(t);
    expect(calls.geometry).toBe(1);
    expect(calls.state.length).toBe(3);
    expect(calls.state[0]).toEqual([11, 22, 33, 0.1, 0.2, 0.3, GRADIENT_OFFSET, 0.4, 0.5, 0.6, GRADIENT_EXPONENT]);
    expect([GRADIENT_OFFSET, GRADIENT_EXPONENT]).toEqual([10, 2.5]);
    rec.x = 12; rec.top[1] = 0.25;
    ad.frame(t);
    expect(calls.state[3].slice(0, 5)).toEqual([12, 22, 33, 0.1, 0.25]); // the record is read every frame
    expect(ad.frame(null)).toBe('off');
    expect(t.active).toBe(false);
    ad.frame(t);
    expect(calls.geometry).toBe(1); // the same target resuming re-copies nothing
    const other = fakeTarget();
    ad.frame(other.t);
    expect(other.calls.geometry).toBe(1); // a new target gets its own copy
  });

  it('hands back while the record says off (a sealed interior), and when the target refuses the sphere', () => {
    const rec = createSkyGradientRecord();
    const ad = new SkyGradientAdopter(rec);
    const { t } = fakeTarget();
    rec.on = false;
    expect(ad.frame(t)).toBe('off');
    expect(t.active).toBe(false);
    rec.on = true;
    expect(ad.frame(t)).toBe('taken');
    rec.on = false;
    expect(ad.frame(t)).toBe('off');
    expect(t.active).toBe(false);
    rec.on = true;
    const refusing: SkyGradientTarget = { active: false, hasGeometry: false, setGeometry: () => false, setState: () => undefined };
    expect(new SkyGradientAdopter(rec).frame(refusing)).toBe('refused');
    expect(refusing.active).toBe(false);
  });
});
