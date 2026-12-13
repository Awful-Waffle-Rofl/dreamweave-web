/**
 * acgl2 sky gradient (M6): `SkyGradient` on the fake GL through a real `Acgl2` (the `skygrad` program links, the sphere draw is validated by the fake driver) and the
 * host's `SkyGradientAdopter` mirroring three's gradient mesh into it. The pixel proof against three's own sphere is tools/acgl2-sky-gradient-gl-smoke.ts (real context).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { GRADIENT_IDLE_FREE_FRAMES } from '../packages/acgl2/src/index.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { SkyGradientAdopter, type SkyGradientTarget } from '../packages/renderer/src/dreamweave/acgl2/skyGradientAdopter.ts';
import { acgl2SkyFromSearch, createAcgl2Handle } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { createAcgl2Roots } from '../packages/renderer/src/dreamweave/acgl2/roots.ts';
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

function skyMesh(): THREE.Mesh {
  const geo = new THREE.SphereGeometry(500, 32, 16);
  const mat = new THREE.ShaderMaterial({ uniforms: { topColor: { value: new THREE.Color(0.1, 0.2, 0.3) }, bottomColor: { value: new THREE.Color(0.4, 0.5, 0.6) }, offset: { value: 10 }, exponent: { value: 2.5 } } });
  return new THREE.Mesh(geo, mat);
}

function fakeTarget() {
  const calls = { geometry: 0, state: [] as number[][] };
  const t: SkyGradientTarget = {
    active: false, hasGeometry: false,
    setGeometry(p, i) { calls.geometry++; (t as { hasGeometry: boolean }).hasGeometry = p.length > 0 && i.length > 0; return true; },
    setState(...a: number[]) { calls.state.push(a); },
  };
  return { t, calls };
}

describe('SkyGradientAdopter mirrors three\'s gradient mesh', () => {
  it('copies the sphere once (960 triangles of SphereGeometry(500, 32, 16)) and the state every frame, and hands back with the mesh', () => {
    const mesh = skyMesh();
    mesh.position.set(11, 22, 33);
    const ad = new SkyGradientAdopter({ mesh: () => mesh });
    const { t, calls } = fakeTarget();
    expect(ad.frame(t)).toBe(mesh);
    expect(t.active).toBe(true);
    ad.frame(t); ad.frame(t);
    expect(calls.geometry).toBe(1);
    expect(calls.state.length).toBe(3);
    const c = calls.state[0];
    expect(c.slice(0, 3)).toEqual([11, 22, 33]);
    expect(c[6]).toBe(10);
    expect(c[10]).toBe(2.5);
    expect(mesh.geometry.getIndex()!.count / 3).toBe(960);
    expect(ad.frame(null)).toBe(null);
    expect(t.active).toBe(false);
    ad.frame(t);
    expect(calls.geometry).toBe(1); // the same target resuming re-copies nothing
    // A rebuilt sphere (a different geometry object) is copied again.
    mesh.geometry = new THREE.SphereGeometry(500, 32, 16);
    ad.frame(t);
    expect(calls.geometry).toBe(2);
  });

  it('leaves the gradient to three for a hidden mesh, a rotated or scaled one, a material without the uniforms, and a geometry with no index', () => {
    const { t } = fakeTarget();
    const cases: Array<(m: THREE.Mesh) => void> = [
      (m) => { m.visible = false; },
      (m) => { m.scale.set(2, 2, 2); },
      (m) => { m.rotation.y = 0.3; m.updateMatrix(); m.quaternion.setFromEuler(m.rotation); },
      (m) => { m.material = new THREE.MeshBasicMaterial(); },
      (m) => { m.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3)); },
    ];
    for (const mutate of cases) {
      const m = skyMesh();
      mutate(m);
      const ad = new SkyGradientAdopter({ mesh: () => m });
      expect(ad.frame(t)).toBe(null);
      expect(t.active).toBe(false);
    }
    expect(new SkyGradientAdopter({ mesh: () => null }).frame(t)).toBe(null);
  });
});

describe('the sky takeover knob and the roots', () => {
  it('?acgl2sky=0 (also off, false, no) keeps the gradient and the pre-pass on three; the default is ON, and the handle carries it', () => {
    expect(acgl2SkyFromSearch('')).toBe(true);
    for (const v of ['0', 'off', 'false', 'no', 'OFF']) expect(acgl2SkyFromSearch(`?acgl2sky=${v}`)).toBe(false);
    for (const v of ['1', 'on', 'true', 'yes', 'ON']) expect(acgl2SkyFromSearch(`?acgl2sky=${v}`)).toBe(true);
    expect(createAcgl2Handle('?acgl2sky=0').knobs.sky).toBe(false);
    expect(createAcgl2Handle('').knobs.sky).toBe(true);
  });

  it('skyThreeLeft: the Veil, or a script emitter under a sky anchor, keeps three\'s pre-pass; the retail pivots and an empty anchor do not', () => {
    const group = new THREE.Group();
    const pivot = new THREE.Group(); pivot.add(new THREE.Mesh());
    const anchor = new THREE.Group(); anchor.userData.skyTracked = true;
    group.add(pivot, anchor);
    let veil: THREE.Object3D | null = null;
    const roots = createAcgl2Roots({ skyObject: () => new THREE.Mesh(), skyObjectsGroup: () => group, veil: () => veil, appendTerrainMeshes: () => undefined, buildingMeshes: () => [], portedMeshes: () => [] });
    expect(roots.skyThreeLeft!()).toBe(false);
    anchor.add(new THREE.Group());
    expect(roots.skyThreeLeft!()).toBe(true);
    anchor.clear();
    veil = new THREE.Object3D();
    expect(roots.skyThreeLeft!()).toBe(true);
  });
});
