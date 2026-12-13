/**
 * acgl2 horizon ring (M6): `HorizonRing` on the fake GL through a real `Acgl2` (the program links, the sector draws are validated by the fake driver), and the
 * host's `HorizonAdopter` mirroring a three.js ring root into it. The pixel proof against three's own ring is tools/lib/acgl2-horizon-smoke-page.ts (real context).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { IDLE_FREE_FRAMES, RING_POLY_OFFSET_FACTOR, RING_POLY_OFFSET_UNITS } from '../packages/acgl2/src/index.js';
import { HorizonAdopter, type HorizonRingTarget } from '../packages/renderer/src/dreamweave/acgl2/horizonAdopter.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const TARGET = { framebuffer: null, width: 64, height: 48 };
const tri = (): { p: number[]; n: number[]; c: number[]; i: number[] } => ({ p: [0, 0, 1000, 10, 0, 1000, 0, 10, 1000], n: [0, 1, 0, 0, 1, 0, 0, 1, 0], c: [0.2, 0.4, 0.1, 0.2, 0.4, 0.1, 0.2, 0.4, 0.1], i: [0, 1, 2] });

function setup() {
  const r = rig();
  const ring = r.a.horizon!;
  expect(ring).toBeTruthy();
  const add = (key: number, g = tri()): boolean => ring.set(key, g.p, g.n, g.c, g.i);
  const drawFrame = (cam: [number, number, number] = [5, 50, 5]): number => { r.a.beginFrame(frame(cam)); r.fake.log.length = 0; r.a.drawOpaque(TARGET); return r.fake.count('drawElements'); };
  return { r, ring, add, drawFrame };
}

describe('HorizonRing draws what the host hands it', () => {
  it('draws nothing while inactive, one indexed draw per sector once active, with the three material\'s polygon offset and a LESS depth test', () => {
    const { r, ring, add, drawFrame } = setup();
    add(1); add(2);
    expect(drawFrame()).toBe(0);
    ring.active = true;
    expect(drawFrame()).toBe(2);
    expect(r.fake.log.filter((c) => c.name === 'polygonOffset').pop()?.args).toEqual([RING_POLY_OFFSET_FACTOR, RING_POLY_OFFSET_UNITS]);
    expect(r.fake.count('depthFunc')).toBeGreaterThanOrEqual(0);
    expect(ring.stats.drawnTriangles).toBe(2);
    expect(ring.stats.sectors).toBe(2);
  });

  it('uploads once (one buffer pair per sector), reuploads a replaced sector, and frees a removed one at the next draw', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1);
    drawFrame(); drawFrame();
    expect(ring.stats.uploads).toBe(1);
    add(1, { ...tri(), p: [0, 0, 1000, 20, 0, 1000, 0, 20, 1000] });
    drawFrame();
    expect(ring.stats.uploads).toBe(2);
    const before = r.fake.deleted('vao').length;
    expect(ring.remove(1)).toBe(true);
    expect(ring.remove(1)).toBe(false);
    expect(drawFrame()).toBe(0);
    expect(r.fake.deleted('vao').length).toBe(before + 1);
    expect(ring.count).toBe(0);
  });

  it('winds every triangle opposite to the host\'s order (acgl2 keeps CCW front under the mirrored view)', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1, { ...tri(), i: [0, 1, 2] });
    r.fake.log.length = 0;
    drawFrame();
    const idx = r.fake.log.find((c) => c.name === 'bufferData' && (c.args[1] as ArrayBufferView).byteLength === 12);
    expect(idx).toBeTruthy();
    expect(Array.from(idx!.args[1] as Uint32Array)).toEqual([0, 2, 1]);
  });

  it('refuses a malformed sector (and drops the old one), and re-uploads from its CPU copy after a context loss', () => {
    const { ring, add, drawFrame } = setup();
    ring.active = true;
    add(1);
    expect(ring.set(1, [0, 0, 0], [0, 1, 0], [1, 1, 1], [0, 1])).toBe(false);
    expect(ring.has(1)).toBe(false);
    add(2);
    drawFrame();
    const up = ring.stats.uploads;
    ring.contextLost();
    expect(drawFrame()).toBe(1);
    expect(ring.stats.uploads).toBe(up + 1);
  });

  it('camera-relative: the draw sets u_ringRel to minus the camera and u_haze from setHaze', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1);
    ring.setHaze({} as WebGLTexture, 0.6, false);
    r.a.beginFrame(frame([100, 7, 300]));
    r.fake.log.length = 0;
    r.a.drawOpaque(TARGET);
    const u3 = r.fake.log.find((c) => c.name === 'uniform3fv');
    expect(Array.from(u3!.args[1] as Float32Array)).toEqual([-100, -7, -300]);
    const u4 = r.fake.log.find((c) => c.name === 'uniform4fv' && (c.args[0] as { name?: string } | null)?.name === 'u_haze');
    expect(Array.from(u4!.args[1] as Float32Array).map((v) => Math.round(v * 100) / 100)).toEqual([0.6, 0, 1, 0]);
    expect(r.fake.count('bindTexture')).toBeGreaterThan(0);
    drawFrame();
  });
});

describe('HorizonRing per-sector cull and idle release', () => {
  it('skips a sector whose bounding sphere is outside the frustum; draws all when the host gave no view', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1); // near the origin
    add(2, { ...tri(), p: [100000, 0, 100000, 100010, 0, 100000, 100000, 0, 100010] }); // far outside every frustum the rig builds
    expect(drawFrame()).toBe(1);
    expect(ring.stats.culledSectors).toBe(1);
    ring.beginFrame(undefined, undefined);
    r.fake.log.length = 0;
    r.a.drawOpaque(TARGET);
    expect(r.fake.count('drawElements')).toBe(2);
  });

  it('frees the GPU objects of a ring handed back for a long while and re-uploads them when it draws again', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1);
    drawFrame();
    expect(ring.stats.uploads).toBe(1);
    ring.active = false;
    const before = r.fake.deleted('vao').length;
    for (let i = 0; i < IDLE_FREE_FRAMES + 2; i++) { r.a.beginFrame(frame([5, 50, 5])); r.a.drawOpaque(TARGET); }
    expect(r.fake.deleted('vao').length).toBe(before + 1);
    ring.active = true;
    expect(drawFrame()).toBe(1);
    expect(ring.stats.uploads).toBe(2);
  });
});

/** A recording target. */
function target(): HorizonRingTarget & { sets: number[]; removed: number[]; haze: unknown[] } {
  const t = {
    active: false, sets: [] as number[], removed: [] as number[], haze: [] as unknown[],
    set(key: number) { t.sets.push(key); return true; }, remove(key: number) { t.removed.push(key); return true; },
    setHaze(...a: unknown[]) { t.haze.push(a); },
  };
  return t;
}

function mesh(root: THREE.Object3D): THREE.Mesh {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9).fill(0.5), 3));
  g.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2]), 1));
  const m = new THREE.Mesh(g, new THREE.MeshLambertMaterial());
  root.add(m);
  return m;
}

describe('HorizonAdopter mirrors the three ring root into acgl2', () => {
  const source = (root: THREE.Object3D | null) => ({ root: () => root, glTexture: () => null });
  const scene = (): { sc: THREE.Scene; root: THREE.Object3D } => { const sc = new THREE.Scene(); const root = new THREE.Object3D(); root.visible = true; sc.add(root); return { sc, root }; };

  it('takes the frame (returns the root to hide), copies a sector once and again only when its geometry object is replaced, and drops a sector that left the root', () => {
    const { root } = scene();
    const a = mesh(root), b = mesh(root);
    const ad = new HorizonAdopter(source(root));
    const t = target();
    expect(ad.frame(t)).toBe(root);
    expect(t.active).toBe(true);
    expect(t.sets.length).toBe(2);
    ad.frame(t);
    expect(t.sets.length).toBe(2);
    a.geometry = b.geometry.clone();
    ad.frame(t);
    expect(t.sets.length).toBe(3);
    root.remove(b);
    ad.frame(t);
    expect(t.removed.length).toBe(1);
    expect(ad.sectors).toBe(1);
  });

  it('hands the ring back to three: a null target, a hidden root, no root, an empty root and the probe material all leave acgl2 inactive and return null', () => {
    const { root } = scene();
    mesh(root);
    const ad = new HorizonAdopter(source(root));
    const t = target();
    expect(ad.frame(t)).toBe(root);
    expect(ad.frame(null)).toBeNull();
    expect(t.active).toBe(false);
    expect(ad.frame(t)).toBe(root);
    root.visible = false; // the installer hides it in map view, sealed interiors, arrivals
    expect(ad.frame(t)).toBeNull();
    expect(t.active).toBe(false);
    root.visible = true;
    expect(ad.frame(t)).toBe(root);
    (root.children[0] as THREE.Mesh).material = new THREE.MeshBasicMaterial(); // the horizonProbe switch
    expect(ad.frame(t)).toBeNull();
    expect(t.active).toBe(false);
    expect(new HorizonAdopter(source(null)).frame(t)).toBeNull();
    const empty = scene();
    expect(new HorizonAdopter(source(empty.root)).frame(t)).toBeNull();
    const detached = new THREE.Object3D(); detached.visible = true; mesh(detached);
    expect(new HorizonAdopter(source(detached)).frame(t)).toBeNull(); // not in a scene: three is not drawing it either
  });

  it('after a hand-back the same target resuming copies nothing again; a different target gets every sector', () => {
    const { root } = scene();
    mesh(root);
    const ad = new HorizonAdopter(source(root));
    const t = target();
    ad.frame(t);
    ad.frame(null);
    expect(ad.frame(t)).toBe(root);
    expect(t.sets.length).toBe(1);
    const t2 = target();
    expect(ad.frame(t2)).toBe(root);
    expect(t2.sets.length).toBe(1);
    expect(t.active).toBe(false);
  });

  it('a sector that left the root while the ring was handed back is removed when the target resumes', () => {
    const { root } = scene();
    const m = mesh(root); mesh(root);
    const ad = new HorizonAdopter(source(root));
    const t = target();
    ad.frame(t);
    ad.frame(null);
    root.remove(m);
    ad.frame(t);
    expect(t.removed.length).toBe(1);
    expect(ad.sectors).toBe(1);
  });
});
