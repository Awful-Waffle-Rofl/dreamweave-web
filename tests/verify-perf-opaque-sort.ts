/**
 * perf/draw-merge, step 2: the opaque draw list sorted by shader program (dreamweave/perf/opaqueProgramSort.ts).
 *
 * Runs the real three.js renderer on the stub GL and records the order renderBufferDirect receives the draws in, with the sort off and on:
 * draws that share a program run together, the old (renderOrder, material id) order holds inside a program and among the sub-meshes of one
 * parent, renderOrder still decides first, and the transparent list is not touched.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import {
  applyOpaqueProgramSort, createOpaqueProgramSort, opaqueProgramSortOn, setOpaqueProgramSort, OPAQUE_PROGRAM_SORT_DREAMWEAVE_DEFAULT,
} from '@ac/renderer/dreamweave/perf/opaqueProgramSort.js';
import { resetEdition, setEdition } from '@ac/renderer/dreamweave/edition.js';
import { createStubRenderer } from './_harness/stubGl.js';

afterEach(() => { resetEdition(); });

/** Two materials of different programs: Basic and Lambert. */
const basic = (o: THREE.MeshBasicMaterialParameters = {}): THREE.Material => new THREE.MeshBasicMaterial(o);
const lambert = (o: THREE.MeshLambertMaterialParameters = {}): THREE.Material => new THREE.MeshLambertMaterial(o);

const geom = new THREE.PlaneGeometry(1, 1);

function mesh(material: THREE.Material, name: string, z = -5): THREE.Mesh {
  const m = new THREE.Mesh(geom, material);
  m.name = name;
  m.position.set(0, 0, z);
  return m;
}

function drawOrder(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): string[] {
  const out: string[] = [];
  const r = renderer as unknown as { renderBufferDirect: (...a: any[]) => unknown };
  const orig = r.renderBufferDirect;
  r.renderBufferDirect = function (this: unknown, cam: unknown, sc: unknown, g: unknown, mat: unknown, obj: THREE.Object3D, grp: unknown) {
    out.push(obj.name);
    return orig.call(this, cam, sc, g, mat, obj, grp);
  };
  try { renderer.render(scene, camera); } finally { r.renderBufferDirect = orig; }
  return out;
}

function setup() {
  const { renderer } = createStubRenderer(16, 16);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  const scene = new THREE.Scene();
  return { renderer, camera, scene };
}

describe('opaque program sort', () => {
  it('off: opaque draws go in material-id order, alternating programs (the three.js default)', () => {
    const { renderer, camera, scene } = setup();
    // Creation order interleaves the programs: B1 L1 B2 L2 B3 L3
    const mats = [basic(), lambert(), basic(), lambert(), basic(), lambert()];
    mats.forEach((m, i) => scene.add(mesh(m, `m${i}`)));
    drawOrder(renderer, scene, camera);
    expect(drawOrder(renderer, scene, camera)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
    renderer.dispose();
  });

  it('on: draws sharing a program run together; inside a program the old material-id order holds', () => {
    const { renderer, camera, scene } = setup();
    const mats = [basic(), lambert(), basic(), lambert(), basic(), lambert()];
    mats.forEach((m, i) => scene.add(mesh(m, `m${i}`)));
    drawOrder(renderer, scene, camera); // first frame: the programs become known
    setOpaqueProgramSort({ renderer } as never, true);
    const order = drawOrder(renderer, scene, camera);
    // The program ids of the two kinds are known after one frame, so the second frame is sorted.
    const second = drawOrder(renderer, scene, camera);
    expect(second.length).toBe(6);
    const kinds = second.map((n) => Number(n.slice(1)) % 2); // 0 = basic, 1 = lambert
    const switches = kinds.filter((k, i) => i > 0 && k !== kinds[i - 1]).length;
    expect(switches).toBe(1); // 5 alternations before, one switch now
    // Inside each program the order is the material-id order.
    const asc = (xs: string[]) => xs.map((n) => Number(n.slice(1))).every((v, i, a) => i === 0 || v > a[i - 1]);
    expect(asc(second.filter((n) => Number(n.slice(1)) % 2 === 0))).toBe(true);
    expect(asc(second.filter((n) => Number(n.slice(1)) % 2 === 1))).toBe(true);
    expect(order.length).toBe(6);
    renderer.dispose();
  });

  it('on: renderOrder still decides first, whatever the program', () => {
    const { renderer, camera, scene } = setup();
    const a = mesh(basic(), 'lateBasic'); a.renderOrder = 5;
    const b = mesh(lambert(), 'earlyLambert'); b.renderOrder = 1;
    const c = mesh(basic(), 'midBasic'); c.renderOrder = 3;
    scene.add(a, b, c);
    drawOrder(renderer, scene, camera);
    setOpaqueProgramSort({ renderer } as never, true);
    expect(drawOrder(renderer, scene, camera)).toEqual(['earlyLambert', 'midBasic', 'lateBasic']);
    renderer.dispose();
  });

  it('on: the sub-meshes of one parent keep their material-id order among themselves, even across programs (coplanar layers rely on it)', () => {
    const { renderer, camera, scene } = setup();
    const group = new THREE.Group();
    // One object: layer 0 (Basic, lowest id), layer 1 (Lambert), layer 2 (Basic). Another object in between by id: Lambert only.
    const g0 = mesh(basic(), 'g0'); const g1 = mesh(lambert(), 'g1'); const g2 = mesh(basic(), 'g2');
    group.add(g0, g1, g2);
    const other = new THREE.Group();
    const o0 = mesh(lambert(), 'o0'); other.add(o0);
    const solo = mesh(basic(), 'solo');
    scene.add(group, other, solo);
    drawOrder(renderer, scene, camera);
    setOpaqueProgramSort({ renderer } as never, true);
    const order = drawOrder(renderer, scene, camera);
    expect(order.length).toBe(5);
    const at = (n: string) => order.indexOf(n);
    expect(at('g0')).toBeLessThan(at('g1'));
    expect(at('g1')).toBeLessThan(at('g2'));
    // Off gives the same relative order of the three layers.
    setOpaqueProgramSort({ renderer } as never, false);
    const off = drawOrder(renderer, scene, camera);
    expect(off.filter((n) => n.startsWith('g'))).toEqual(['g0', 'g1', 'g2']);
    renderer.dispose();
  });

  it('on: scene-level meshes (pooled terrain, scenery) key on their own program', () => {
    const { renderer, camera, scene } = setup();
    const names: string[] = [];
    for (let i = 0; i < 6; i++) { const m = mesh(i % 2 === 0 ? basic() : lambert(), `s${i}`); scene.add(m); names.push(m.name); }
    drawOrder(renderer, scene, camera);
    setOpaqueProgramSort({ renderer } as never, true);
    const order = drawOrder(renderer, scene, camera);
    const kinds = order.map((n) => Number(n.slice(1)) % 2);
    expect(kinds.filter((k, i) => i > 0 && k !== kinds[i - 1]).length).toBe(1);
    renderer.dispose();
  });

  it('on: inside one program the material id decides before depth (the old order), whichever mesh is nearer', () => {
    const { renderer, camera, scene } = setup();
    const farLow = mesh(basic(), 'farLow', -20); // created first: the lower material id, and the farther draw
    const nearHigh = mesh(basic(), 'nearHigh', -3);
    scene.add(nearHigh, farLow);
    drawOrder(renderer, scene, camera);
    setOpaqueProgramSort({ renderer } as never, true);
    expect(drawOrder(renderer, scene, camera)).toEqual(['farLow', 'nearHigh']);
    setOpaqueProgramSort({ renderer } as never, false);
    expect(drawOrder(renderer, scene, camera)).toEqual(['farLow', 'nearHigh']);
    renderer.dispose();
  });

  it('the transparent list keeps three.js\'s order (far to near within a renderOrder) with the sort on', () => {
    const { renderer, camera, scene } = setup();
    const t0 = mesh(basic({ transparent: true }), 'tFar', -20);
    const t1 = mesh(lambert({ transparent: true }), 'tMid', -10);
    const t2 = mesh(basic({ transparent: true }), 'tNear', -3);
    scene.add(t2, t0, t1);
    drawOrder(renderer, scene, camera);
    const off = drawOrder(renderer, scene, camera);
    setOpaqueProgramSort({ renderer } as never, true);
    const on = drawOrder(renderer, scene, camera);
    expect(off).toEqual(['tFar', 'tMid', 'tNear']);
    expect(on).toEqual(off);
    renderer.dispose();
  });

  it('turning it off puts three.js\'s own comparator back', () => {
    const { renderer, camera, scene } = setup();
    [basic(), lambert(), basic(), lambert()].forEach((m, i) => scene.add(mesh(m, `m${i}`)));
    drawOrder(renderer, scene, camera);
    expect(setOpaqueProgramSort({ renderer } as never, true)).toBe(true);
    drawOrder(renderer, scene, camera);
    expect(setOpaqueProgramSort({ renderer } as never, false)).toBe(false);
    expect(drawOrder(renderer, scene, camera)).toEqual(['m0', 'm1', 'm2', 'm3']);
    renderer.dispose();
  });

  it('a material that has not drawn yet (no program) sorts first among its renderOrder, deterministically', () => {
    const { renderer, camera, scene } = setup();
    const cmp = createOpaqueProgramSort(renderer as never);
    const item = (id: number, m: THREE.Material, o: THREE.Object3D) => ({ id, object: o, material: m as never, groupOrder: 0, renderOrder: 0, z: 0 });
    const a = mesh(basic(), 'a'), b = mesh(lambert(), 'b');
    scene.add(a, b);
    expect(cmp(item(1, a.material as THREE.Material, a), item(2, b.material as THREE.Material, b))).toBeLessThan(0); // equal program 0: material id decides
    void camera;
    renderer.dispose();
  });
});

describe('the ?opaquesort= switch', () => {
  it('is off by default on every edition (the pixel A/B is not identical); the URL turns it on only where overrides are honoured', () => {
    expect(OPAQUE_PROGRAM_SORT_DREAMWEAVE_DEFAULT).toBe(false);
    expect(opaqueProgramSortOn('', false)).toBe(false);
    setEdition({ edition: 'dreamweave', features: {} as never });
    expect(opaqueProgramSortOn('', false)).toBe(false);
    expect(opaqueProgramSortOn('?opaquesort=1', true)).toBe(true);
    expect(opaqueProgramSortOn('?opaquesort=0', true)).toBe(false);
    resetEdition();
    expect(opaqueProgramSortOn('?opaquesort=1', false)).toBe(false);
    expect(opaqueProgramSortOn('?opaquesort=1', true)).toBe(true);
  });

  it('applyOpaqueProgramSort installs on a host with a renderer and leaves a host without one alone', () => {
    const installs: Array<unknown> = [];
    const host = { renderer: { properties: { get: () => ({}) }, info: { render: { frame: 0 } }, setOpaqueSort: (f: unknown) => { installs.push(f); } } };
    expect(applyOpaqueProgramSort(host as never, '?opaquesort=1', true)).toBe(true);
    expect(typeof installs[0]).toBe('function');
    expect(applyOpaqueProgramSort(host as never, '?opaquesort=0', true)).toBe(false);
    expect(installs[1]).toBeNull();
    expect(applyOpaqueProgramSort({ renderer: null }, '?opaquesort=1', true)).toBe(false);
  });
});
