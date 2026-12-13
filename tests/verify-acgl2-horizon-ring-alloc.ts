/**
 * acgl2 horizon ring (M6): a frame with the ring uploaded allocates nothing: `HorizonRing.draw` (uniforms into scratch arrays, one VAO bind and one draw per
 * sector) and the host adopter's walk of the root (a Map lookup per sector, no closures). Its own file, away from the behaviour tests (type feedback; allocation
 * probes need a quiet fake GL and a warm function).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { HorizonAdopter } from '../packages/renderer/src/dreamweave/acgl2/horizonAdopter.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const TARGET = { framebuffer: null, width: 64, height: 48 };

describe('the horizon ring allocates nothing per frame once uploaded', () => {
  it('HorizonRing.draw with 20 sectors (the live count): under the probe ceiling, with a positive control', () => {
    const r = rig();
    const ring = r.a.horizon!;
    ring.active = true;
    for (let k = 0; k < 20; k++) ring.set(k, [0, 0, -100, 10, 0, -100, 0, 10, -100], [0, 1, 0, 0, 1, 0, 0, 1, 0], [0.2, 0.4, 0.1, 0.2, 0.4, 0.1, 0.2, 0.4, 0.1], [0, 1, 2]);
    const f = frame([5, 50, 5]);
    r.a.beginFrame(f);
    r.a.drawOpaque(TARGET); // uploads
    expect(ring.stats.uploads).toBe(20);
    r.fake.setQuiet(true);
    const cam = new Float64Array([5, 50, 5]);
    const step = (): void => { ring.draw(cam); };
    for (let i = 0; i < 8; i++) step();
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`HorizonRing.draw: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    r.fake.setQuiet(false);
  });

  it('HorizonAdopter.frame over 20 unchanged sectors: under the probe ceiling', () => {
    const sc = new THREE.Scene();
    const root = new THREE.Object3D(); root.visible = true; sc.add(root);
    for (let k = 0; k < 20; k++) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(9), 3));
      g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9), 3));
      g.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2]), 1));
      root.add(new THREE.Mesh(g, new THREE.MeshLambertMaterial()));
    }
    const ad = new HorizonAdopter({ root: () => root, glTexture: () => null });
    const target = { active: false, set: () => true, remove: () => true, setHaze: () => undefined };
    const step = (): void => { ad.frame(target); };
    for (let i = 0; i < 8; i++) step();
    expect(ad.sectors).toBe(20);
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`HorizonAdopter.frame: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
  });
});
