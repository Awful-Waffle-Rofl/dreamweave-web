/**
 * DreamWeave furniture clip (packages/renderer/src/dreamweave/world/furnitureClip.ts) and the doorway-rectangle
 * cull's furniture half (doorwayRectCull.ts): a clipped cell's furniture draws with the Equal stencil test on the
 * punch bit, through a per-draw hook, while the SAME shared material drawn for an unclipped cell's furniture
 * keeps no stencil test, and the material's own values are back after the draw. These pin what the GL draw
 * receives, through a real three.js WebGLRenderer on the stub context.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createStubRenderer } from './_harness/stubGl.js';
import { PORTAL_PUNCH_STENCIL_BIT, portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { furnitureClipState, furnitureClipped, hookFurnitureMesh, restoreLeakedFurnitureStencil, safeSyncFurnitureClip, syncFurnitureClip } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { DoorwayRectCull, markWallDrawn, type DoorwayCullBlock } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { cullHiddenCasters, sunShadowsLive } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';

/** One material shared by every cell's furniture, as RetailLighting's cellobject variants are. */
const shared = new THREE.MeshLambertMaterial();

/** A cell group: one structure mesh (cellGeometry) and a furniture mesh at (x, 0, -10) in the shared material. */
function cell(name: string, clipped: boolean, x = 0): { group: THREE.Group; furniture: THREE.Mesh; nested: THREE.Mesh } {
  const group = new THREE.Group();
  group.name = name;
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshLambertMaterial());
  wall.name = `${name}_wall`;
  wall.userData.cellGeometry = true;
  wall.position.set(x, 0, -10);
  const furniture = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), shared);
  furniture.name = `${name}_furniture`;
  furniture.position.set(x, 0, -10);
  // A per-object stab: a Setup group with its part mesh (nested one level).
  const setup = new THREE.Group();
  const nested = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), shared);
  nested.name = `${name}_nested`;
  setup.position.set(x, 0.3, -10);
  setup.add(nested);
  group.add(wall, furniture, setup);
  group.updateMatrixWorld(true);
  markWallDrawn(furniture); markWallDrawn(nested); // as after their first frame (the first-draw rule has its own test)
  setCellStencilClip(group, clipped);
  return { group, furniture, nested };
}

function registry(cells: THREE.Object3D[], punches: THREE.Object3D[] = []): Map<number, DoorwayCullBlock> {
  const meshes = new Map<number, THREE.Object3D>();
  cells.forEach((c, i) => meshes.set(0x100 + i, c));
  return new Map([[0xa9b4, { meshes, gates: punches.map((p) => ({ punch: p })) }]]);
}

const recorded = new WeakSet<THREE.Object3D>();
let drawOrder: string[] = [];

/** Render the groups once; the stencil state each named draw ran with. */
function drawStencil(groups: THREE.Object3D[]): Map<string, { test: boolean; func: number; ref: number; mask: number }> {
  const { renderer, stub } = createStubRenderer();
  const scene = new THREE.Scene();
  scene.add(...groups);
  const order: string[] = [];
  drawOrder = order;
  // Record the draw order by wrapping each mesh's hook once (the furniture hook stays in the chain).
  scene.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh || recorded.has(o)) return;
    recorded.add(o);
    const prev = o.onBeforeRender;
    o.onBeforeRender = function (...a) { drawOrder.push(o.name); prev.apply(this, a); };
  });
  renderer.render(scene, new THREE.PerspectiveCamera(90, 1, 0.1, 1000));
  return new Map(order.map((n, i) => [n, stub.log.drawStencil[i]]));
}

describe('furniture clip: per-draw stencil on shared materials', () => {
  it('a clipped cell\'s furniture draws with the Equal test on the punch bit; an unclipped cell\'s furniture in the SAME material does not', () => {
    const a = cell('a', true, -0.5);
    const b = cell('b', false, 0.5);
    syncFurnitureClip(true, registry([a.group, b.group]));
    const s = drawStencil([a.group, b.group]);
    for (const n of ['a_furniture', 'a_nested']) {
      expect(s.get(n)!.test).toBe(true);
      expect(s.get(n)!.func).toBe(THREE.EqualStencilFunc);
      expect(s.get(n)!.ref).toBe(PORTAL_PUNCH_STENCIL_BIT);
      expect(s.get(n)!.mask).toBe(PORTAL_PUNCH_STENCIL_BIT);
    }
    expect(s.get('b_furniture')!.test).toBe(false);
    expect(s.get('b_nested')!.test).toBe(false);
    // The structure keeps its own clip (PortalPunch.setCellStencilClip), unchanged.
    expect(s.get('a_wall')!.test).toBe(true);
    expect(s.get('b_wall')!.test).toBe(false);
    // The shared material is back to its own values after the draw.
    expect([shared.stencilWrite, shared.stencilFunc, shared.stencilRef]).toEqual([false, THREE.AlwaysStencilFunc, 0]);
  });

  it('follows the cell flag at draw time, and the switch: off draws no stencil test', () => {
    const a = cell('a', true);
    syncFurnitureClip(true, registry([a.group]));
    expect(furnitureClipped(a.furniture)).toBe(true);
    setCellStencilClip(a.group, false);
    expect(drawStencil([a.group]).get('a_furniture')!.test).toBe(false);
    setCellStencilClip(a.group, true);
    syncFurnitureClip(false, registry([a.group]));
    expect(furnitureClipState.on).toBe(false);
    expect(drawStencil([a.group]).get('a_furniture')!.test).toBe(false);
  });

  it('safeSyncFurnitureClip: a throwing block releases the clip (furniture draws unclipped), does not escape, logs once', () => {
    const a = cell('sa', true);
    const good = registry([a.group]);
    safeSyncFurnitureClip(true, good);
    expect(furnitureClipped(a.furniture)).toBe(true);
    // The good block first (hooked, state on), then a block whose meshes getter throws mid-sync.
    const bad = { get meshes(): Map<number, THREE.Object3D> { throw new Error('broken block'); } };
    const broken = new Map<number, { meshes: ReadonlyMap<number, THREE.Object3D> }>([...good, [0xa9b5, bad]]);
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...e: unknown[]) => { errors.push(e); };
    try {
      expect(() => safeSyncFurnitureClip(true, broken)).not.toThrow();
      expect(furnitureClipState.on).toBe(false);
      expect(furnitureClipped(a.furniture)).toBe(false);
      expect(drawStencil([a.group]).get('sa_furniture')!.test).toBe(false);
      safeSyncFurnitureClip(true, broken);
    } finally { console.error = orig; }
    expect(errors.length).toBe(1);
    // A good frame afterwards clips again.
    safeSyncFurnitureClip(true, good);
    expect(furnitureClipped(a.furniture)).toBe(true);
    syncFurnitureClip(false, good);
  });

  it('a draw that throws between the hooks: the shared material is put back (never saved clipped as its own)', () => {
    const mat = new THREE.MeshLambertMaterial();
    const own = () => [mat.stencilWrite, mat.stencilFunc, mat.stencilRef, mat.stencilFuncMask, mat.stencilWriteMask];
    const defaults = own();
    const a = cell('la', true), u = cell('lu', false, 3);
    for (const c of [a, u]) { c.furniture.material = mat; c.nested.material = mat; }
    const reg = registry([a.group, u.group]);
    syncFurnitureClip(true, reg);
    // The material's own onBeforeRender (as MaterialFactory installs one) throws once, inside the clipped draw.
    let throwOnce = true;
    mat.onBeforeRender = () => { if (throwOnce) { throwOnce = false; throw new Error('material hook'); } };
    const { renderer } = createStubRenderer();
    const scene = new THREE.Scene();
    scene.add(a.group);
    expect(() => renderer.render(scene, cam())).toThrow('material hook');
    expect(own()).not.toEqual(defaults); // leaked: Equal on the punch bit
    // A later good draw of the clipped furniture, with no frame start between: after() puts back the OWN values,
    // not the leaked ones it would have saved.
    renderer.render(scene, cam());
    expect(own()).toEqual(defaults);
    // Leak again, then the frame start (safeSync) heals it before any draw.
    throwOnce = true;
    expect(() => renderer.render(scene, cam())).toThrow('material hook');
    expect(own()).not.toEqual(defaults);
    safeSyncFurnitureClip(true, reg);
    expect(own()).toEqual(defaults);
    expect(drawStencil([u.group]).get('lu_furniture')!.test).toBe(false); // the unclipped cell in the same material
    expect(restoreLeakedFurnitureStencil()).toBe(0);
    // After a healed leak the clipped mesh still names the material from the throwing draw. Its owner then changes
    // the material, the cell is unclipped, and the mesh draws: that draw must not write the old saved values back.
    throwOnce = true;
    expect(() => renderer.render(scene, cam())).toThrow('material hook');
    safeSyncFurnitureClip(true, reg);
    expect(own()).toEqual(defaults);
    mat.stencilRef = 7;
    setCellStencilClip(a.group, false);
    renderer.render(scene, cam());
    expect(mat.stencilRef).toBe(7);
    setCellStencilClip(a.group, true);
    mat.stencilRef = 0;
    syncFurnitureClip(false, reg);
  });

  it('hooks only drawn clipped cells, never the cell structure', () => {
    const hidden = cell('h', true);
    hidden.group.visible = false;
    const unclipped = cell('u', false);
    syncFurnitureClip(true, registry([hidden.group, unclipped.group]));
    expect(furnitureClipped(hidden.furniture)).toBe(false);
    expect(furnitureClipped(unclipped.furniture)).toBe(false);
    const a = cell('a', true);
    syncFurnitureClip(true, registry([a.group]));
    expect(furnitureClipped(a.group.children[0])).toBe(false); // the cellGeometry wall
  });

  it('chains a mesh\'s own onBeforeRender / onAfterRender', () => {
    const a = cell('a', true);
    const calls: string[] = [];
    a.furniture.onBeforeRender = () => { calls.push('before'); };
    a.furniture.onAfterRender = () => { calls.push('after'); };
    hookFurnitureMesh(a.furniture, a.group);
    furnitureClipState.on = true;
    a.furniture.onBeforeRender(null as never, null as never, null as never, null as never, shared, null as never);
    expect(shared.stencilWrite).toBe(true);
    a.furniture.onAfterRender(null as never, null as never, null as never, null as never, shared, null as never);
    expect(shared.stencilWrite).toBe(false);
    expect(calls).toEqual(['before', 'after']);
  });
});

/** Camera at the origin looking down -Z, 90 degree fov, aspect 1: (x, y) at depth d is NDC (x/d, y/d). */
function cam(): THREE.PerspectiveCamera { const c = new THREE.PerspectiveCamera(90, 1, 0.1, 1000); c.updateMatrixWorld(); return c; }
/** A door punch at depth 10 over NDC [-0.1, 0.1] x [-0.2, 0.2]. */
function door(): THREE.Group {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -2, -10, 1, -2, -10, 1, 2, -10, -1, -2, -10, 1, 2, -10, -1, 2, -10], 3));
  const p = new THREE.Group();
  p.add(new THREE.Mesh(g, portalPunchMarkMaterial()));
  p.visible = true;
  return p;
}

describe('doorway-rectangle cull: furniture of clipped cells', () => {
  it('hides clipped furniture whose sphere box misses the punch for ONE draw (afterRender shows it), keeps one that meets it', () => {
    const far = cell('far', true, 6); // NDC x ~0.6
    const near = cell('near', true, 0);
    const reg = registry([far.group, near.group], [door()]);
    syncFurnitureClip(true, reg);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect([far.furniture.visible, far.nested.visible]).toEqual([false, false]);
    expect([near.furniture.visible, near.nested.visible]).toEqual([true, true]);
    expect(cull.stats.furnitureCulled).toBe(2);
    cull.afterRender();
    expect([far.furniture.visible, far.nested.visible]).toEqual([true, true]);
    expect(cull.furnitureHiddenCount).toBe(0);
  });

  it('keeps furniture three has never drawn (its first draw uploads it); culls it after that draw', () => {
    const far = cell('fd', true, 6);
    const fresh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), shared);
    fresh.position.set(6, 0, -10);
    far.group.add(fresh);
    far.group.updateMatrixWorld(true);
    markWallDrawn(far.group.getObjectByName('fd_wall')!); // only the fresh furniture is undrawn
    const reg = registry([far.group], [door()]);
    syncFurnitureClip(true, reg);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(fresh.visible).toBe(true);
    expect(cull.stats.keptFirstDraw).toBe(1);
    fresh.onAfterRender({} as never, {} as never, {} as never, fresh.geometry, shared, null as never); // its first draw
    cull.update(reg, cam());
    expect(fresh.visible).toBe(false);
    cull.afterRender();
    syncFurnitureClip(false, reg);
  });

  it('keeps furniture whose sphere straddles the punch edge (centre outside the widened rect, radius reaching in)', () => {
    // Centre x 1.5 at depth 10: NDC 0.15, past the punch (0.1) plus the margin; radius ~0.52 reaches NDC ~0.098.
    const s = cell('st', true, 1.5);
    s.furniture.geometry = new THREE.BoxGeometry(0.6, 0.6, 0.6);
    s.nested.visible = false; // only the straddling mesh under test
    const reg = registry([s.group], [door()]);
    syncFurnitureClip(true, reg);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(cull.stats.furnitureClipped).toBe(1);
    expect(s.furniture.visible).toBe(true);
    // Control: the same mesh shrunk to a point there is culled.
    s.furniture.geometry = new THREE.BoxGeometry(0.01, 0.01, 0.01);
    cull.update(reg, cam());
    expect(s.furniture.visible).toBe(false);
    cull.afterRender();
    syncFurnitureClip(false, reg);
  });

  it('an instanced pool: its instances\' bounding sphere decides (two instances across the edge kept); an emptied pool stays hidden after afterRender', () => {
    const c = cell('ip', true, 0);
    c.furniture.visible = false; c.nested.visible = false;
    const pool = new THREE.InstancedMesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), shared, 2);
    pool.name = 'ip_pool';
    pool.position.set(0, 0, -10);
    pool.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0.5, 0, 0)); // NDC 0.05: inside the punch
    pool.setMatrixAt(1, new THREE.Matrix4().makeTranslation(6, 0, 0)); // NDC 0.6: far outside
    pool.computeBoundingSphere(); // as SceneryInstancePool.publish does
    markWallDrawn(pool); // as after its first frame
    c.group.add(pool);
    c.group.updateMatrixWorld(true);
    const reg = registry([c.group], [door()]);
    syncFurnitureClip(true, reg);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(cull.stats.furnitureClipped).toBe(1);
    expect(pool.visible).toBe(true); // the sphere (centre NDC ~0.325, radius ~2.8) reaches the punch
    // Both instances far outside: culled for the draw.
    pool.setMatrixAt(0, new THREE.Matrix4().makeTranslation(5, 0, 0));
    pool.computeBoundingSphere();
    cull.update(reg, cam());
    expect(pool.visible).toBe(false);
    // The pool empties before the draw ends (publish(count 0) hides it): afterRender must not show it again.
    pool.count = 0;
    cull.afterRender();
    expect(pool.visible).toBe(false);
    // The pool refills (publish(count 2) shows it), the cull hides it for the draw, and afterRender shows it again.
    pool.count = 2;
    pool.visible = true;
    cull.update(reg, cam());
    expect(pool.visible).toBe(false);
    cull.afterRender();
    expect(pool.visible).toBe(true); // a live pool is shown again
    syncFurnitureClip(false, reg);
  });

  it('frame(false) releases a cull that hid only furniture', () => {
    const far = cell('fo', true, 6);
    const reg = registry([far.group], [door()]);
    syncFurnitureClip(true, reg);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(cull.stats.culled).toBe(0); // no wall culled (never drawn: the first-draw rule keeps it)
    expect(far.furniture.visible).toBe(false);
    cull.frame(false, reg, cam());
    expect([far.furniture.visible, far.nested.visible]).toEqual([true, true]);
    expect(cull.furnitureHiddenCount).toBe(0);
    syncFurnitureClip(false, reg);
  });

  it('with cullCasters off (?cullcasters=0, the old rule) keeps furniture that casts a sun shadow while the shadow pass can draw (it reads visible); a lingering castShadow without the pass is culled', () => {
    const far = cell('far', true, 6);
    far.furniture.castShadow = true;
    const reg = registry([far.group], [door()]);
    syncFurnitureClip(true, reg);
    const cull = new DoorwayRectCull();
    cull.cullCasters = false;
    sunShadowsLive.on = true;
    try {
      cull.update(reg, cam());
      expect(far.furniture.visible).toBe(true);
      expect(far.nested.visible).toBe(false);
      expect(cullHiddenCasters).toEqual([]); // nothing hidden that the shadow pass would need to be shown
      cull.afterRender();
    } finally { sunShadowsLive.on = false; }
    // Classic after High: castShadow is still set (shadows/index.ts disable clears no flag), but no pass draws.
    cull.update(reg, cam());
    expect([far.furniture.visible, far.nested.visible]).toEqual([false, false]);
    cull.afterRender();
  });

  it('keeps furniture that is not clipped: an unclipped cell, or the furniture clip off', () => {
    const u = cell('u', false, 6);
    const c = cell('c', true, 6);
    const reg = registry([u.group, c.group], [door()]);
    syncFurnitureClip(false, reg);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect([u.furniture.visible, c.furniture.visible]).toEqual([true, true]);
    syncFurnitureClip(true, reg);
    cull.update(reg, cam());
    expect([u.furniture.visible, c.furniture.visible]).toEqual([true, false]);
    cull.release();
    expect(c.furniture.visible).toBe(true);
  });
});
