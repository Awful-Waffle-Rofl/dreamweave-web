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
import { furnitureClipState, furnitureClipped, hookFurnitureMesh, safeSyncFurnitureClip, syncFurnitureClip } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { DoorwayRectCull, type DoorwayCullBlock } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';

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

  it('keeps furniture that casts a sun shadow (the shadow pass reads visible)', () => {
    const far = cell('far', true, 6);
    far.furniture.castShadow = true;
    const reg = registry([far.group], [door()]);
    syncFurnitureClip(true, reg);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(far.furniture.visible).toBe(true);
    expect(far.nested.visible).toBe(false);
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
