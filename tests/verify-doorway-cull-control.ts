/**
 * tools/lib/doorway-cull-control.ts: the doorway-cull A/B control. With the cull OFF on both sides, B adds one copy of
 * each wall the cull would hide, and every copy's draw reaches GL with colour writes, depth writes and the stencil
 * test all off - it can write no pixel - while the draw count grows by the culled walls' draws.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createStubRenderer } from './_harness/stubGl.js';
import { portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { DOORWAY_CULLED_KEY, DoorwayRectCull, markWallDrawn, type DoorwayCullBlock } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { buildInPlaceNullsTask, buildNullDrawsTask } from '../tools/lib/doorway-cull-control.js';

function wall(x0: number, x1: number, d: number): THREE.Group {
  const group = new THREE.Group();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([x0, -1, -d, x1, -1, -d, x1, 1, -d, x0, -1, -d, x1, 1, -d, x0, 1, -d], 3));
  geo.addGroup(0, 3, 0);
  geo.addGroup(3, 3, 1);
  const m = new THREE.Mesh(geo, [new THREE.MeshLambertMaterial(), new THREE.MeshLambertMaterial()]);
  m.userData.cellGeometry = true;
  group.add(m);
  group.updateMatrixWorld(true);
  setCellStencilClip(group, true);
  return group;
}

function setup() {
  const { renderer } = createStubRenderer();
  const scene = new THREE.Scene();
  const pg = new THREE.BufferGeometry();
  pg.setAttribute('position', new THREE.Float32BufferAttribute([-1, -2, -10, 1, -2, -10, 1, 2, -10, -1, -2, -10, 1, 2, -10, -1, 2, -10], 3));
  const door = new THREE.Group();
  door.add(new THREE.Mesh(pg, portalPunchMarkMaterial()));
  const inside = wall(-0.5, 0.5, 12), outside = wall(5, 6, 12), outside2 = wall(-7, -6, 12);
  scene.add(door, inside, outside, outside2);
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
  camera.updateMatrixWorld();
  const reg: Map<number, DoorwayCullBlock> = new Map([[1, { meshes: new Map([[1, inside], [2, outside], [3, outside2]]), gates: [{ punch: door }] }]]);
  for (const w of [inside, outside, outside2]) w.traverse((o) => { if (o.userData.cellGeometry) markWallDrawn(o); }); // as after their first frame
  const cull = new DoorwayRectCull();
  const page = {
    __ac: { sceneManager: { scene } },
    acDebug: { setDoorwayRectCull: (on: boolean) => { if (on) cull.update(reg, camera); else cull.release(); return cull.stats; } },
  } as Record<string, unknown> & { __abSet?: (b: boolean) => void; __nullDraws?: THREE.Mesh[] };
  // Per draw: the object and the GL write state it ran with.
  const gl = renderer.getContext() as unknown as Record<string, (...a: unknown[]) => unknown>;
  const STENCIL_TEST = (renderer.getContext() as WebGL2RenderingContext).STENCIL_TEST;
  const state = { color: true, depth: true, stencil: false };
  const wrap = (name: string, f: (...a: unknown[]) => void) => { const o = gl[name]; gl[name] = (...a: unknown[]) => { f(...a); return o(...a); }; };
  wrap('colorMask', (r, g, b, a) => { state.color = !!(r || g || b || a); });
  wrap('depthMask', (d) => { state.depth = !!d; });
  wrap('enable', (c) => { if (c === STENCIL_TEST) state.stencil = true; });
  wrap('disable', (c) => { if (c === STENCIL_TEST) state.stencil = false; });
  let obj: THREE.Object3D | null = null;
  let draws: Array<{ obj: THREE.Object3D | null; color: boolean; depth: boolean; stencil: boolean }> = [];
  for (const n of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) wrap(n, () => { draws.push({ obj, ...state }); });
  const rbd = renderer.renderBufferDirect.bind(renderer);
  renderer.renderBufferDirect = (c, s, g, m, o, gr) => { obj = o; rbd(c, s, g, m, o, gr); obj = null; };
  const frame = () => { draws = []; renderer.render(scene, camera); return draws; };
  return { page, frame, outside, outside2, inside, cull };
}

const run = (page: object, task: string): number => new Function('window', `return ${task}`)(page);

describe('doorway-cull control: null draws', () => {
  it('builds one copy per culled wall, leaves the cull off, and B\'s extra draws write no colour, depth or stencil', () => {
    const { page, frame, outside, outside2, inside } = setup();
    const n = run(page, buildNullDrawsTask(DOORWAY_CULLED_KEY));
    expect(n).toBe(2);
    for (const g of [outside, outside2, inside]) expect(g.children[0].visible).toBe(true); // the cull is off
    page.__abSet!(false);
    const a = frame();
    page.__abSet!(true);
    const b = frame();
    const nulls = new Set<THREE.Object3D>(page.__nullDraws!);
    const extra = b.filter((d) => d.obj && nulls.has(d.obj));
    expect(extra.length).toBe(4); // 2 walls x 2 groups
    expect(b.length - a.length).toBe(4);
    expect(extra.every((d) => !d.color && !d.depth && !d.stencil)).toBe(true);
    // The rest of B is A, draw for draw.
    expect(b.filter((d) => !d.obj || !nulls.has(d.obj)).map((d) => d.obj)).toEqual(a.map((d) => d.obj));
    // The copies stand where the walls stand.
    const w = outside.children[0] as THREE.Mesh;
    const copy = page.__nullDraws!.find((c) => c.geometry === w.geometry)!;
    expect(copy.matrixWorld.equals(w.matrixWorld)).toBe(true);
    expect(copy.material).not.toBe(w.material);
  });

  it('rebuilds for the next heading, removing the previous copies', () => {
    const { page } = setup();
    run(page, buildNullDrawsTask(DOORWAY_CULLED_KEY));
    const first = page.__nullDraws!;
    run(page, buildNullDrawsTask(DOORWAY_CULLED_KEY));
    expect(first.every((c) => c.parent === null)).toBe(true);
    expect(page.__nullDraws!.every((c) => c.parent !== null)).toBe(true);
  });
});

describe('doorway-cull control: an instanced culled mesh', () => {
  it('copies count and instance matrices, and its draw writes nothing', () => {
    const { page, frame } = setup();
    const scene = (page.__ac as { sceneManager: { scene: THREE.Scene } }).sceneManager.scene;
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshLambertMaterial(), 3);
    inst.count = 2;
    inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0, -5)); // in view
    inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(1, 2, -6));
    inst.visible = false;
    inst.userData[DOORWAY_CULLED_KEY] = 1; // hidden by the cull, as the furniture half hides it
    scene.add(inst);
    run(page, buildNullDrawsTask(DOORWAY_CULLED_KEY));
    const copy = page.__nullDraws!.find((c) => c.geometry === inst.geometry) as THREE.InstancedMesh;
    expect(copy.isInstancedMesh).toBe(true);
    expect(copy.count).toBe(2);
    expect(Array.from(copy.instanceMatrix.array)).toEqual(Array.from(inst.instanceMatrix.array));
    page.__abSet!(true);
    const b = frame();
    const extra = b.filter((d) => d.obj === copy);
    expect(extra.length).toBe(1);
    expect(extra.every((d) => !d.color && !d.depth && !d.stencil)).toBe(true);
  });
});

describe('doorway-cull control: the flood and both occlusion rules are ON by default and the control holds them off (review F3)', () => {
  /** Stand-ins for the flood and the two rules: any of them left at its page default (ON) hides the `inside` wall on every cull update, as a room the union keeps; with all three explicitly off it stays drawn. */
  function defaultsOn() {
    const s = setup();
    const dbg = s.page.acDebug as Record<string, unknown>;
    const setRect = dbg.setDoorwayRectCull as (on: boolean) => unknown;
    const state = { flood: null as boolean | null, close: null as boolean | null, query: null as boolean | null };
    const calls: string[] = [];
    const apply = () => {
      setRect(true);
      // a rule left at its default (null follows the page: ON) hides the wall `inside` too, as the flood / rule 1 / rule 2 would a room the union keeps
      if (state.flood !== false || state.close !== false || state.query !== false) { s.inside.children[0].visible = false; s.inside.children[0].userData[DOORWAY_CULLED_KEY] = 77; }
      else { s.inside.children[0].visible = true; }
    };
    dbg.setDoorwayRectCull = (on: boolean) => { if (on) apply(); else { setRect(false); s.inside.children[0].visible = true; } return {}; };
    dbg.setDoorwayFlood = (on?: boolean | null) => { calls.push(`flood ${on}`); state.flood = on ?? null; apply(); return {}; };
    dbg.setDoorClose = (on?: boolean | null, dry?: boolean) => { calls.push(`close ${on} ${dry}`); state.close = on ?? null; apply(); return {}; };
    dbg.setDoorwayQuery = (on?: boolean | null, dry?: boolean) => { calls.push(`query ${on} ${dry}`); state.query = on ?? null; apply(); return {}; };
    return { ...s, calls, state };
  }
  it('CONTROL=nulls (the union cull): the copies are the union\'s walls only, with the flood and both rules held off', () => {
    const { page, calls, state } = defaultsOn();
    const n = run(page, buildNullDrawsTask(DOORWAY_CULLED_KEY));
    expect(n).toBe(2); // outside and outside2: not the wall a default-on rule hides
    expect(calls).toEqual(['flood false', 'close false false', 'query false false']);
    expect([state.flood, state.close, state.query]).toEqual([false, false, false]);
  });
  it('CONTROL=nulls with the flood (AB=flood): the copies are the flood\'s alone, and both rules are held off while the sets are taken', () => {
    const { page, calls } = defaultsOn();
    const n = run(page, buildNullDrawsTask(DOORWAY_CULLED_KEY, true));
    expect(calls.slice(0, 2)).toEqual(['close false false', 'query false false']);
    expect(calls.slice(2)).toEqual(['flood false', 'flood true', 'flood false']);
    // with the rules held off, the flood stand-in (still ON in this fake: any non-false rule hides `inside`) is the only thing that changes between the two sets
    expect(n).toBe(1);
  });
  it('CONTROL=inplace: both rules are held off before the flood\'s hidden set is taken', () => {
    const { page, calls } = defaultsOn();
    const n = run(page, buildInPlaceNullsTask());
    expect(calls.slice(0, 2)).toEqual(['close false false', 'query false false']);
    expect(calls.slice(2)).toEqual(['flood false', 'flood true', 'flood false']);
    expect(n).toBe(1);
  });
});

describe('doorway-cull control: AB=flood copies only what the flood hides beyond the union', () => {
  it('takes the hidden set with the flood off, then on, and copies the difference; and leaves the flood override off for the control', () => {
    const { page, outside, outside2 } = setup();
    const calls: string[] = [];
    // The union hides `outside` (the setup's punch misses it) and `outside2`; the stand-in flood hides `inside`'s mesh on top, as the real one hides a room the union keeps.
    const insideWall = (page.__ac as { sceneManager: { scene: THREE.Scene } }).sceneManager.scene.children.find((c) => c !== outside && c !== outside2 && (c as THREE.Group).children.length === 1 && (c as THREE.Group).children[0].userData.cellGeometry) as THREE.Group;
    const extra = insideWall.children[0] as THREE.Mesh;
    const dbg = page.acDebug as Record<string, (b?: boolean) => unknown>;
    const setRect = dbg.setDoorwayRectCull;
    dbg.setDoorwayFlood = (on?: boolean) => {
      calls.push(`flood ${on}`);
      setRect(true);
      if (on) { extra.visible = false; extra.userData[DOORWAY_CULLED_KEY] = 99; }
      return {};
    };
    const n = run(page, buildNullDrawsTask(DOORWAY_CULLED_KEY, true));
    expect(calls).toEqual(['flood false', 'flood true', 'flood false']);
    expect(page.__nullDraws!.map((c) => c.geometry)).toEqual([extra.geometry]);
    expect(n).toBe(1);
  });
});

describe('doorway-cull control: the matched in-place control (CONTROL=inplace)', () => {
  /** The stand-in flood hides the `inside` wall's group (an ancestor hide, as an object part group is hidden) when it is on. */
  function inplaceSetup() {
    const s = setup();
    const dbg = s.page.acDebug as Record<string, (b?: boolean) => unknown>;
    const setRect = dbg.setDoorwayRectCull;
    const calls: string[] = [];
    dbg.setDoorwayFlood = (on?: boolean) => { calls.push(`flood ${on}`); setRect(true); s.inside.visible = !on; return {}; };
    return { ...s, calls };
  }
  it('B draws the same list as A, draw for draw, and only the flood-hidden mesh writes nothing; A is untouched', () => {
    const { page, frame, inside, outside, calls } = inplaceSetup();
    const n = run(page, buildInPlaceNullsTask());
    expect(n).toBe(1);
    expect(calls).toEqual(['flood false', 'flood true', 'flood false']); // the flood is left off, the union cull on
    expect(inside.visible).toBe(true);
    calls.length = 0;
    page.__abSet!(false);
    expect(calls).toEqual(['flood false']); // every switch re-applies the union cull with the flood off
    const a = frame();
    page.__abSet!(true);
    expect(calls).toEqual(['flood false', 'flood false']);
    const b = frame();
    expect(b.map((d) => d.obj)).toEqual(a.map((d) => d.obj));
    const target = inside.children[0];
    const mine = (d: { obj: THREE.Object3D | null }) => d.obj === target;
    expect(a.filter(mine).length).toBe(2);
    expect(b.filter(mine).length).toBe(2);
    expect(b.filter(mine).every((d) => !d.color && !d.depth && !d.stencil)).toBe(true);
    expect(a.filter(mine).every((d) => d.color && d.depth)).toBe(true);
    // Every other draw is identical in A and B (state included).
    expect(b.filter((d) => !mine(d)).map((d) => [d.color, d.depth, d.stencil])).toEqual(a.filter((d) => !mine(d)).map((d) => [d.color, d.depth, d.stencil]));
    expect(b.some((d) => d.obj === outside.children[0] && (!d.color || !d.depth))).toBe(false);
    // The write flags are back after the draw.
    for (const m of (target as THREE.Mesh).material as THREE.Material[]) expect([m.colorWrite, m.depthWrite]).toEqual([true, true]);
  });
  it('the undo hook puts the mesh handlers back', () => {
    const { page, frame, inside } = inplaceSetup();
    const target = inside.children[0];
    const before = target.onBeforeRender;
    run(page, buildInPlaceNullsTask());
    expect(target.onBeforeRender).not.toBe(before);
    page.__abSet!(true);
    (page as unknown as { __inplaceUndo: () => void }).__inplaceUndo();
    expect(target.onBeforeRender).toBe(before);
    expect(frame().filter((d) => d.obj === target).every((d) => d.color && d.depth)).toBe(true);
  });
});
