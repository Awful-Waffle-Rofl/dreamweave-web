/**
 * DreamWeave perf-lab candidate 4: the opaque list sorted by shader program (dreamweave/perf/programSort.ts, `?progsort=`).
 *
 * Every case draws a real THREE.Scene through a real THREE.WebGLRenderer on the recording stub context (tests/_harness/stubGl.ts), so the render
 * items, three's own sort call and its draw order are the real ones; the draw order is read at renderBufferDirect and the program switches at
 * the context's useProgram. The reference is three's default sort on the SAME scene (setOpaqueSort(null)), not a re-statement of it.
 * Programs are distinguished by material class and flags (basic / lambert / vertex-colour / phong): different programs, same geometry.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  PROGRAM_SORT_MARK, PROG_SORT_DREAMWEAVE_DEFAULT, createProgramSort, installProgramSort, plainOpaque, type SortItem, type SortRenderer,
} from '../packages/renderer/src/dreamweave/perf/programSort.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { createPortalPunch, setCellStencilClip, PORTAL_PUNCH_RENDER_ORDER } from '../packages/renderer/src/world/PortalPunch.js';
import { createStubRenderer } from './_harness/stubGl.js';

const geo = new THREE.BoxGeometry(1, 1, 1);
type MatKind = 'basic' | 'lambert' | 'vcolor' | 'phong';
const mat = (k: MatKind): THREE.Material => {
  switch (k) {
    case 'basic': return new THREE.MeshBasicMaterial();
    case 'lambert': return new THREE.MeshLambertMaterial();
    case 'vcolor': return new THREE.MeshBasicMaterial({ vertexColors: true });
    case 'phong': return new THREE.MeshPhongMaterial();
  }
};

interface Drawn { name: string; matId: number; prog: number | undefined }

/** Draw the scene once and answer the opaque-or-not draw order by mesh name (with the material id and program), and the useProgram calls it made. */
function drawOnce(renderer: THREE.WebGLRenderer, stub: { gl: unknown; reset(): void } & { log?: unknown }, scene: THREE.Scene, camera: THREE.Camera): { order: Drawn[]; switches: number } {
  const r = renderer as unknown as { renderBufferDirect: (...a: unknown[]) => unknown; properties: { get(m: unknown): { currentProgram?: { id: number } } | undefined } };
  const orig = r.renderBufferDirect; const order: Drawn[] = [];
  r.renderBufferDirect = function (this: unknown, ...a: unknown[]) {
    const ret = orig.apply(this, a);
    const o = a[4] as THREE.Object3D, m = a[3] as THREE.Material;
    order.push({ name: o.name, matId: m.id, prog: r.properties.get(m)?.currentProgram?.id });
    return ret;
  };
  const log = (stub as unknown as { log: { programSwitches: number } }).log;
  stub.reset();
  try { renderer.render(scene, camera); } finally { r.renderBufferDirect = orig; }
  return { order, switches: log.programSwitches };
}

function rig(): { renderer: THREE.WebGLRenderer; stub: ReturnType<typeof createStubRenderer>['stub']; camera: THREE.PerspectiveCamera } {
  const { renderer, stub } = createStubRenderer(64, 64);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100); camera.position.set(0, 0, 20); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
  return { renderer, stub, camera };
}

/** Compile every material under the default sort first, as the game does (its warm and first frames), so the comparator has program keys. */
function warm(renderer: THREE.WebGLRenderer, stub: ReturnType<typeof createStubRenderer>['stub'], scene: THREE.Scene, camera: THREE.Camera): void {
  renderer.setOpaqueSort(null);
  drawOnce(renderer, stub, scene, camera);
  drawOnce(renderer, stub, scene, camera);
}

const meshOf = (name: string, m: THREE.Material | THREE.Material[], x: number, ro = 0): THREE.Mesh => {
  const o = new THREE.Mesh(geo, m); o.name = name; o.position.set(x, 0, 0); o.renderOrder = ro; return o;
};

/** An interleaved scene: materials created in the order a,b,c,a,b,c,... so the default sort alternates programs. */
function interleaved(n: number): THREE.Scene {
  const scene = new THREE.Scene(); const kinds: MatKind[] = ['basic', 'lambert', 'vcolor'];
  for (let i = 0; i < n; i++) scene.add(meshOf(`o${i}_${kinds[i % 3]}`, mat(kinds[i % 3]), (i % 7) - 3));
  return scene;
}

const names = (o: Drawn[]): string[] => o.map((d) => d.name);

describe('the comparator on real render-list items', () => {
  it('groups draws by program: 3 programs means 3 program uses, where the default alternates', () => {
    const { renderer, stub, camera } = rig();
    const scene = interleaved(12);
    warm(renderer, stub, scene, camera);
    const def = drawOnce(renderer, stub, scene, camera);
    expect(installProgramSort(renderer, true)).toBe(true);
    const on = drawOnce(renderer, stub, scene, camera);
    expect(on.order.length).toBe(12);
    // Default: material ids alternate with the program, so most draws switch. Sorted: one use per program.
    expect(def.switches).toBeGreaterThanOrEqual(10);
    expect(on.switches).toBe(3);
    // The exact order: by program id, then material id, within the one band.
    const expected = [...on.order].sort((a, b) => (a.prog! - b.prog!) || (a.matId - b.matId));
    expect(names(on.order)).toEqual(names(expected));
    expect(new Set(names(on.order))).toEqual(new Set(names(def.order))); // the same draws, reordered
  });

  it('a material that has not drawn yet has no key (-1): it sorts first and nothing throws', () => {
    const { renderer, stub, camera } = rig();
    const scene = interleaved(6);
    warm(renderer, stub, scene, camera);
    const fresh = meshOf('fresh', mat('phong'), 0); scene.add(fresh);
    installProgramSort(renderer, true);
    const on = drawOnce(renderer, stub, scene, camera);
    expect(on.order[0].name).toBe('fresh');
    expect(on.order.length).toBe(7);
  });

  it('a stale key is not reused: the per-sort cache is stamped with the render count', () => {
    const programs = new Map<number, number>();
    const r: SortRenderer = { properties: { get: (m: unknown) => ({ currentProgram: { id: programs.get((m as THREE.Material).id) ?? -1 } }) }, info: { render: { frame: 0 } } };
    const cmp = createProgramSort(r);
    const a = mat('basic'), b = mat('lambert');
    const item = (o: THREE.Mesh, m: THREE.Material, id: number): SortItem => ({ id, object: o, material: m, materialVariant: 0, groupOrder: 0, renderOrder: 0, z: 0 });
    const ia = item(meshOf('a', a, 0), a, 1), ib = item(meshOf('b', b, 0), b, 2);
    programs.set(a.id, 5); programs.set(b.id, 9);
    expect(cmp(ia, ib)).toBeLessThan(0);
    programs.set(a.id, 20); // a recompiled to a later program
    r.info.render.frame++;
    expect(cmp(ia, ib)).toBeGreaterThan(0);
  });
});

describe('what may not move', () => {
  it('draws of one object keep their default relative order (the key is the object\'s, not the item\'s material)', () => {
    const { renderer, stub, camera } = rig();
    const scene = new THREE.Scene();
    // Materials created so that ids interleave the programs: the multi-material mesh holds (basic, lambert, basic) in group order, others sit between.
    const m1 = mat('basic'), other1 = mat('lambert'), m2 = mat('lambert'), other2 = mat('basic'), m3 = mat('basic'), other3 = mat('vcolor');
    const multi = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), [m1, m2, m3]); multi.name = 'multi';
    scene.add(multi, meshOf('x1', other1, 2), meshOf('x2', other2, -2), meshOf('x3', other3, 3));
    warm(renderer, stub, scene, camera);
    const def = drawOnce(renderer, stub, scene, camera);
    installProgramSort(renderer, true);
    const on = drawOnce(renderer, stub, scene, camera);
    const mineDef = def.order.filter((d) => d.name === 'multi').map((d) => d.matId);
    const mineOn = on.order.filter((d) => d.name === 'multi').map((d) => d.matId);
    expect(mineDef.length).toBe(3);
    expect(mineOn).toEqual(mineDef);
    expect(mineOn).toEqual([m1.id, m2.id, m3.id]); // material id order, as before
    // And the sort really did something to the others (a vacuous pass would leave every order alone).
    expect(names(on.order)).not.toEqual(names(def.order));
  });

  it('renderOrder and groupOrder stay the first keys: nothing crosses a band', () => {
    const { renderer, stub, camera } = rig();
    const scene = new THREE.Scene(); const kinds: MatKind[] = ['basic', 'lambert', 'vcolor'];
    const bands = [-10, -5, -4, 0, 0.0001, 0.0002, 3];
    let n = 0;
    // Created from the highest renderOrder down, so material id order is the REVERSE of band order: only the renderOrder key can sort the bands.
    for (const ro of [...bands].reverse()) for (let i = 0; i < 6; i++) { scene.add(meshOf(`b${ro}_${n}`, mat(kinds[(n++) % 3]), i - 3, ro)); }
    const grp = new THREE.Group(); grp.renderOrder = 2; // a Group's renderOrder is the group order of everything under it
    for (let i = 0; i < 4; i++) grp.add(meshOf(`g_${i}`, mat(kinds[i % 3]), i));
    scene.add(grp);
    warm(renderer, stub, scene, camera);
    const def = drawOnce(renderer, stub, scene, camera);
    installProgramSort(renderer, true);
    const on = drawOnce(renderer, stub, scene, camera);
    const bandOf = (d: Drawn): number => (d.name.startsWith('g_') ? 1e6 : Number(d.name.slice(1, d.name.indexOf('_'))));
    // Default and sorted draw the same band sequence (bands are consecutive runs in both).
    expect(on.order.map(bandOf)).toEqual(def.order.map(bandOf));
    // Every band other than the shared one (renderOrder 0, group order 0) is in EXACTLY its default order.
    for (const ro of bands.filter((x) => x !== 0)) expect(names(on.order.filter((d) => bandOf(d) === ro)), `band ${ro}`).toEqual(names(def.order.filter((d) => bandOf(d) === ro)));
    expect(names(on.order.filter((d) => d.name.startsWith('g_')))).toEqual(names(def.order.filter((d) => d.name.startsWith('g_'))));
    // The shared band is the only one regrouped.
    expect(names(on.order.filter((d) => bandOf(d) === 0))).not.toEqual(names(def.order.filter((d) => bandOf(d) === 0)));
  });

  it('the portal punch (mark at -5, erase at -4) draws before every cell and its clipped cells keep the stencil state they draw with', () => {
    const { renderer, stub, camera } = rig();
    const scene = new THREE.Scene(); const kinds: MatKind[] = ['basic', 'lambert', 'vcolor'];
    // A clipped building cell (setCellStencilClip: stencil Equal test on the punch bit, no write) of three materials, plus loose opaque objects.
    const cell = new THREE.Group(); cell.name = 'cellgroup';
    const cm = [mat('basic'), mat('lambert'), mat('vcolor')];
    const cellMesh = new THREE.Mesh(geo, cm); cellMesh.name = 'cell'; cellMesh.userData.cellGeometry = true; cell.add(cellMesh); scene.add(cell);
    setCellStencilClip(cell, true);
    for (let i = 0; i < 9; i++) scene.add(meshOf(`loose${i}`, mat(kinds[i % 3]), i - 4));
    // The punch is built LAST (the mark and erase materials are made on first use, so their ids are higher than every material above):
    // only the renderOrder key puts them first, material id order would put them last.
    const punch = createPortalPunch([[{ x: -1, y: 0, z: -1 }, { x: 1, y: 0, z: -1 }, { x: 0, y: 0, z: 1 }]])!;
    punch.visible = true; punch.children[0].name = 'mark'; punch.children[1].name = 'erase';
    scene.add(punch);
    warm(renderer, stub, scene, camera);
    const def = drawOnce(renderer, stub, scene, camera);
    installProgramSort(renderer, true);
    const on = drawOnce(renderer, stub, scene, camera);
    const firstOther = (o: Drawn[]): number => o.findIndex((d) => d.name !== 'mark' && d.name !== 'erase');
    expect(names(on.order).slice(0, 2)).toEqual(['mark', 'erase']);
    expect(names(def.order).slice(0, 2)).toEqual(['mark', 'erase']);
    expect(firstOther(on.order)).toBe(2);
    expect(PORTAL_PUNCH_RENDER_ORDER).toBe(-5);
    // The clipped cell's three draws stayed in their default relative order (one object), and each still draws with its stencil test on.
    expect(on.order.filter((d) => d.name === 'cell').map((d) => d.matId)).toEqual(def.order.filter((d) => d.name === 'cell').map((d) => d.matId));
    for (const m of cm) { expect(m.stencilWrite).toBe(true); expect(m.stencilWriteMask).toBe(0); expect(plainOpaque(m)).toBe(true); }
    expect(on.order.length).toBe(def.order.length);
  });

  it('a material that is not plain opaque keeps its default order among its own kind and draws after the free items of the shared band', () => {
    const { renderer, stub, camera } = rig();
    const scene = new THREE.Scene(); const kinds: MatKind[] = ['basic', 'lambert', 'vcolor'];
    // Interleave creation: free, pinned, free, pinned ... The pinned kinds: no depth test (sky particle pass), custom blend, stencil write, no colour write.
    const pin = (i: number): THREE.Material => {
      const m = mat(kinds[i % 3]);
      if (i % 4 === 0) m.depthTest = false;
      else if (i % 4 === 1) { m.blending = THREE.CustomBlending; }
      else if (i % 4 === 2) { m.stencilWrite = true; m.stencilWriteMask = 0xff; }
      else m.colorWrite = false;
      return m;
    };
    const pinnedNames: string[] = [];
    for (let i = 0; i < 8; i++) { scene.add(meshOf(`free${i}`, mat(kinds[i % 3]), i - 4)); scene.add(meshOf(`pin${i}`, pin(i), i - 4)); pinnedNames.push(`pin${i}`); }
    // One object of two materials, one plain and one blended: the OBJECT is pinned, so its plain material is not regrouped with the free items either.
    const blended = mat('lambert'); blended.blending = THREE.CustomBlending;
    scene.add(meshOf('pinmixed', [mat('basic'), blended], 0));
    warm(renderer, stub, scene, camera);
    const def = drawOnce(renderer, stub, scene, camera);
    installProgramSort(renderer, true);
    const on = drawOnce(renderer, stub, scene, camera);
    expect(on.order.filter((d) => d.name === 'pinmixed').length).toBe(2);
    expect(names(on.order.filter((d) => d.name.startsWith('pin')))).toEqual(names(def.order.filter((d) => d.name.startsWith('pin'))));
    const lastFree = Math.max(...on.order.map((d, i) => (d.name.startsWith('free') ? i : -1)));
    const firstPin = on.order.findIndex((d) => d.name.startsWith('pin'));
    expect(firstPin).toBeGreaterThan(lastFree);
  });

  it('plainOpaque: each reason to be pinned is one the order of draws can show', () => {
    const base = (): THREE.Material => new THREE.MeshBasicMaterial();
    expect(plainOpaque(base())).toBe(true);
    const cases: Array<[string, (m: THREE.Material) => void]> = [
      ['depthTest off', (m) => { m.depthTest = false; }],
      ['depthWrite off', (m) => { m.depthWrite = false; }],
      ['colorWrite off', (m) => { m.colorWrite = false; }],
      ['AlwaysDepth', (m) => { m.depthFunc = THREE.AlwaysDepth; }],
      ['GreaterDepth', (m) => { m.depthFunc = THREE.GreaterDepth; }],
      ['custom blend', (m) => { m.blending = THREE.CustomBlending; }],
      ['additive blend', (m) => { m.blending = THREE.AdditiveBlending; }],
      ['stencil write', (m) => { m.stencilWrite = true; m.stencilWriteMask = 0x80; }],
    ];
    for (const [why, f] of cases) { const m = base(); f(m); expect(plainOpaque(m), why).toBe(false); }
    const ok = base(); ok.depthFunc = THREE.LessDepth; expect(plainOpaque(ok)).toBe(true); // MaterialFactory's surface state
    const clip = base(); clip.stencilWrite = true; clip.stencilWriteMask = 0; expect(plainOpaque(clip)).toBe(true); // the clipped cell's stencil TEST
  });
});

describe('the switch', () => {
  it('off installs nothing and the draw order is three\'s default, byte for byte', () => {
    const { renderer, stub, camera } = rig();
    const scene = interleaved(12);
    warm(renderer, stub, scene, camera);
    const def = drawOnce(renderer, stub, scene, camera);
    expect(installProgramSort(renderer, false)).toBe(false);
    expect((renderer as unknown as Record<string, unknown>)[PROGRAM_SORT_MARK]).toBeUndefined();
    const off = drawOnce(renderer, stub, scene, camera);
    expect(off.order).toEqual(def.order);
    expect(off.switches).toBe(def.switches);
  });

  it('?progsort=0 turns it off in the DreamWeave edition, the DreamWeave default is on, and the upstream edition is off', () => {
    const i = { search: '', dreamWeave: true, urlOverrides: false, dreamWeaveDefault: PROG_SORT_DREAMWEAVE_DEFAULT };
    expect(PROG_SORT_DREAMWEAVE_DEFAULT).toBe(true);
    expect(perfSwitchOn('progsort', i)).toBe(true);
    expect(perfSwitchOn('progsort', { ...i, search: '?progsort=0' })).toBe(false);
    expect(perfSwitchOn('progsort', { ...i, search: '?progsort=off' })).toBe(false);
    expect(perfSwitchOn('progsort', { ...i, dreamWeave: false })).toBe(false);
  });

  it('the default argument reads the page switch (no location in node: the upstream edition: off)', () => {
    const { renderer } = rig();
    expect(installProgramSort(renderer)).toBe(false);
  });
});

describe('the comparator is a strict weak order', () => {
  it('sorts any shuffle of random items to one order, and the order is consistent on triples', () => {
    const progs = new Map<number, number>();
    const r: SortRenderer = { properties: { get: (m: unknown) => ({ currentProgram: { id: progs.get((m as THREE.Material).id) ?? -1 } }) }, info: { render: { frame: 1 } } };
    const cmp = createProgramSort(r);
    let seed = 12345; const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const materials: THREE.Material[] = [];
    for (let i = 0; i < 18; i++) { const m = mat((['basic', 'lambert', 'vcolor', 'phong'] as MatKind[])[i % 4]); if (i % 9 === 8) m.depthTest = false; materials.push(m); progs.set(m.id, Math.floor(rnd() * 5)); }
    const objects: THREE.Mesh[] = [];
    for (let i = 0; i < 30; i++) {
      const arr = rnd() < 0.3;
      const ms = arr ? [materials[Math.floor(rnd() * 18)], materials[Math.floor(rnd() * 18)]] : materials[Math.floor(rnd() * 18)];
      objects.push(meshOf(`m${i}`, ms, 0, rnd() < 0.2 ? Math.floor(rnd() * 3) - 1 : 0));
    }
    const items: SortItem[] = [];
    for (const o of objects) {
      const list = Array.isArray(o.material) ? o.material : [o.material];
      list.forEach((m, gi) => items.push({ id: o.id, object: o, material: m, materialVariant: 0, groupOrder: rnd() < 0.1 ? 1 : 0, renderOrder: o.renderOrder, z: Math.floor(rnd() * 4) + gi * 0 }));
    }
    // Items of one object share a group order in three (it follows the object's ancestors): make that so.
    const go = new Map<number, number>(); for (const it of items) { if (!go.has(it.id)) go.set(it.id, it.groupOrder); it.groupOrder = go.get(it.id)!; }
    const sorted = (arr: SortItem[]): string[] => { r.info.render.frame++; return [...arr].sort(cmp).map((x) => `${x.id}:${x.material.id}:${x.z}`); };
    const ref = sorted(items);
    for (let k = 0; k < 20; k++) {
      const sh = [...items]; for (let i = sh.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [sh[i], sh[j]] = [sh[j], sh[i]]; }
      // Equal-keyed items (same object, material, z) are interchangeable, so compare the order of distinct tuples.
      expect(sorted(sh), `shuffle ${k}`).toEqual(ref);
    }
    r.info.render.frame++;
    for (let t = 0; t < 2000; t++) {
      const a = items[Math.floor(rnd() * items.length)], b = items[Math.floor(rnd() * items.length)], c = items[Math.floor(rnd() * items.length)];
      const ab = Math.sign(cmp(a, b)), bc = Math.sign(cmp(b, c)), ac = Math.sign(cmp(a, c));
      expect(Math.sign(cmp(b, a)) + 0).toBe(-ab + 0);
      if (ab <= 0 && bc <= 0) expect(ac).toBeLessThanOrEqual(0);
      if (ab === 0 && bc === 0) expect(ac).toBe(0);
    }
  });

  it('within one object, any program assignment leaves the default order of its items', () => {
    const progs = new Map<number, number>();
    const r: SortRenderer = { properties: { get: (m: unknown) => ({ currentProgram: { id: progs.get((m as THREE.Material).id) ?? -1 } }) }, info: { render: { frame: 1 } } };
    const cmp = createProgramSort(r);
    const ms = [mat('basic'), mat('lambert'), mat('vcolor'), mat('phong')];
    const o = meshOf('o', ms, 0);
    const items: SortItem[] = ms.map((m) => ({ id: o.id, object: o, material: m, materialVariant: 0, groupOrder: 0, renderOrder: 0, z: 0 }));
    for (const perm of [[3, 2, 1, 0], [0, 3, 1, 2], [2, 0, 3, 1], [1, 1, 1, 1]]) {
      r.info.render.frame++; perm.forEach((p, i) => progs.set(ms[i].id, p));
      const out = [...items].reverse().sort(cmp).map((x) => x.material.id);
      expect(out).toEqual(ms.map((m) => m.id).sort((a, b) => a - b));
    }
  });
});
