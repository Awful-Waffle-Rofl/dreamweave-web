/**
 * DreamWeave server-object clip (packages/renderer/src/dreamweave/world/objectClip.ts) and the doorway-rectangle
 * cull's server-object half (doorwayRectCull.ts step 3b): a server object standing in a clipped interior cell draws
 * its parts with the Equal stencil test on the punch bit, through the furniture clip's per-draw hook, following the
 * object's LIVE cell (ServerObjectManager.updateInteriorVisibility's objCellId); the same shared material drawn for
 * an object outdoors keeps no stencil test. These pin what the GL draw receives, through a real three.js
 * WebGLRenderer on the stub context.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { createStubRenderer } from './_harness/stubGl.js';
import { PORTAL_PUNCH_STENCIL_BIT, portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { objectClipCellOf, objectPartClipped } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { objectCellGroup, objectClipRoots, objectClipState, safeSyncObjectClip, syncObjectClip, type ObjectClipObject } from '../packages/renderer/src/dreamweave/world/objectClip.js';
import { DoorwayRectCull, markWallDrawn, type DoorwayCullBlock } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { cullHiddenCasters, sunShadowsLive } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
import { ObjectLightCarrier } from '../packages/renderer/src/effects/ObjectLights.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';

const LB = 0xa9b4;
/** One material shared by every object's parts, as the setup model cache shares them. */
const shared = new THREE.MeshLambertMaterial();

/** An interior cell group (its structure is not under test). */
function cellGroup(clipped: boolean): THREE.Group {
  const g = new THREE.Group();
  g.updateMatrixWorld(true);
  setCellStencilClip(g, clipped);
  return g;
}

/** Two clipped cells (0x100, 0x101) and one unclipped (0x102), under landblock 0xa9b4; optional punches. */
function world(punches: THREE.Object3D[] = []): { reg: Map<number, DoorwayCullBlock>; c100: THREE.Group; c101: THREE.Group; c102: THREE.Group } {
  const c100 = cellGroup(true), c101 = cellGroup(true), c102 = cellGroup(false);
  const meshes = new Map<number, THREE.Object3D>([[0x100, c100], [0x101, c101], [0x102, c102]]);
  return { reg: new Map([[LB, { meshes, gates: punches.map((p) => ({ punch: p })) }]]), c100, c101, c102 };
}

/** A server object: a Group root with two part meshes in the shared material (one nested), at (x, 0, -10). */
function object(guid: number, cell: number, x = 0): ObjectClipObject & { mesh: THREE.Group; parts: THREE.Mesh[] } {
  const root = new THREE.Group();
  root.name = `server_${guid.toString(16)}`;
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), shared);
  body.name = `${root.name}_body`;
  const arm = new THREE.Group();
  const hand = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), shared);
  hand.name = `${root.name}_hand`;
  arm.position.set(0, 0.3, 0);
  arm.add(hand);
  root.add(body, arm);
  root.position.set(x, 0, -10);
  root.userData.objCellId = cell === 0 ? 0 : ((LB << 16) | cell) >>> 0;
  root.updateMatrixWorld(true);
  markWallDrawn(body); markWallDrawn(hand); // as after their first frame (the first-draw rule has its own test)
  return { guid, mesh: root, parts: [body, hand] };
}

const recorded = new WeakSet<THREE.Object3D>();
let drawOrder: string[] = [];

/** Render the roots once; the stencil state each named draw ran with. */
function drawStencil(roots: THREE.Object3D[]): Map<string, { test: boolean; func: number; ref: number; mask: number }> {
  const { renderer, stub } = createStubRenderer();
  const scene = new THREE.Scene();
  scene.add(...roots);
  const order: string[] = [];
  drawOrder = order;
  scene.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh || recorded.has(o)) return;
    recorded.add(o);
    const prev = o.onBeforeRender;
    o.onBeforeRender = function (...a) { drawOrder.push(o.name); prev.apply(this, a); };
  });
  renderer.render(scene, new THREE.PerspectiveCamera(90, 1, 0.1, 1000));
  for (const r of roots) scene.remove(r);
  return new Map(order.map((n, i) => [n, stub.log.drawStencil[i]]));
}

function expectClipped(s: ReturnType<typeof drawStencil>, name: string, clipped: boolean): void {
  const d = s.get(name)!;
  expect(d, name).toBeDefined();
  expect(d.test, name).toBe(clipped);
  if (clipped) {
    expect(d.func).toBe(THREE.EqualStencilFunc);
    expect(d.ref).toBe(PORTAL_PUNCH_STENCIL_BIT);
    expect(d.mask).toBe(PORTAL_PUNCH_STENCIL_BIT);
  }
}

afterEach(() => { syncObjectClip(false, [], new Map(), []); });

describe('object clip: per-draw stencil on shared materials, following the live cell', () => {
  it('an object in a clipped cell draws with the Equal test on the punch bit; one outdoors and one in an unclipped cell, in the SAME material, do not', () => {
    const { reg } = world();
    const inside = object(1, 0x100, -0.5), outdoors = object(2, 0, 0.5), unclipped = object(3, 0x102, 1);
    const own = [shared.stencilWrite, shared.stencilFunc, shared.stencilRef, shared.stencilFuncMask, shared.stencilWriteMask];
    syncObjectClip(true, [inside, outdoors, unclipped], reg, []);
    const s = drawStencil([inside.mesh, outdoors.mesh, unclipped.mesh]);
    for (const p of inside.parts) expectClipped(s, p.name, true);
    for (const p of [...outdoors.parts, ...unclipped.parts]) expectClipped(s, p.name, false);
    // The shared material's own values are back after the draws.
    expect([shared.stencilWrite, shared.stencilFunc, shared.stencilRef, shared.stencilFuncMask, shared.stencilWriteMask]).toEqual(own);
    expect(objectClipRoots).toEqual([inside.mesh]);
  });

  it('follows the object as it moves: clipped cell -> outdoors -> another clipped cell, decided at each sync', () => {
    const { reg, c101 } = world();
    const o = object(1, 0x100);
    syncObjectClip(true, [o], reg, []);
    expectClipped(drawStencil([o.mesh]), o.parts[0].name, true);
    o.mesh.userData.objCellId = (LB << 16 | 0x0031) >>> 0; // walked out into a land cell
    syncObjectClip(true, [o], reg, []);
    expect(objectClipCellOf(o.mesh)).toBeNull();
    expectClipped(drawStencil([o.mesh]), o.parts[0].name, false);
    o.mesh.userData.objCellId = (LB << 16 | 0x101) >>> 0;
    syncObjectClip(true, [o], reg, []);
    expect(objectClipCellOf(o.mesh)).toBe(c101);
    expectClipped(drawStencil([o.mesh]), o.parts[0].name, true);
    // The cell released by the portal pass (unclipped) releases the object at the next draw, before any sync.
    setCellStencilClip(c101, false);
    expectClipped(drawStencil([o.mesh]), o.parts[0].name, false);
  });

  it('the membership is ServerObjectManager.updateInteriorVisibility\'s live cell: the physics body\'s cell wins over the server position', () => {
    const { reg } = world();
    const o = object(7, 0);
    const som = Object.create(ServerObjectManager.prototype) as ServerObjectManager;
    const entry = { guid: 7, mesh: o.mesh, objCellId: (LB << 16 | 0x0031) >>> 0, physicsState: 0, physics: { inCell: true, cell: (LB << 16 | 0x100) >>> 0 } };
    (som as unknown as { objects: Map<number, unknown> }).objects = new Map([[7, entry]]);
    // updateInteriorVisibility also reads the missile map (a missile's emitters are not judged by its stale cell): a prototype-only `this` carries it too.
    (som as unknown as { projectiles: Map<number, unknown> }).projectiles = new Map();
    som.updateInteriorVisibility(() => true);
    syncObjectClip(true, som.getAllObjects().values() as Iterable<ObjectClipObject>, reg, []);
    expect(objectPartClipped(o.parts[0])).toBe(true);
    // The body walks out: its cell is now the land cell.
    entry.physics.cell = (LB << 16 | 0x0031) >>> 0;
    som.updateInteriorVisibility(() => true);
    syncObjectClip(true, som.getAllObjects().values() as Iterable<ObjectClipObject>, reg, []);
    expect(objectPartClipped(o.parts[0])).toBe(false);
  });

  it('never clips the player\'s own figure, an object out of the world, or a lost-cell object, even in a clipped cell', () => {
    const { reg } = world();
    const me = object(0x50000001, 0x100), held = { ...object(4, 0x100), outOfWorld: true }, lost = { ...object(5, 0x100), lostCell: true };
    syncObjectClip(true, [me, held, lost], reg, [0x50000001]);
    const s = drawStencil([me.mesh, held.mesh, lost.mesh]);
    for (const p of [...me.parts, ...held.parts, ...lost.parts]) expectClipped(s, p.name, false);
    expect(objectClipRoots).toEqual([]);
  });

  it('the recorded cell is not in userData: a clone of the object carries no cell, and its userData serialises small', () => {
    const { reg, c100 } = world();
    c100.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshLambertMaterial())); // a cell with content
    const o = object(1, 0x100);
    syncObjectClip(true, [o], reg, []);
    expect(objectClipCellOf(o.mesh)).toBe(c100);
    const copy = o.mesh.clone(true);
    expect(JSON.stringify(copy.userData)).not.toContain('metadata'); // Object3D.copy JSON-round-trips userData
    expect(objectClipCellOf(copy)).toBeNull();
    expect(JSON.stringify(o.mesh.userData)).not.toContain('metadata');
  });

  it('the switch: off draws no stencil test and clears the recorded cell', () => {
    const { reg } = world();
    const o = object(1, 0x100);
    syncObjectClip(true, [o], reg, []);
    syncObjectClip(false, [o], reg, []);
    expect(objectClipState.on).toBe(false);
    expect(objectClipCellOf(o.mesh)).toBeNull();
    expectClipped(drawStencil([o.mesh]), o.parts[0].name, false);
  });

  it('does not hook particle draws; an undrawn cell clips nothing', () => {
    const { reg, c100 } = world();
    const o = object(1, 0x100);
    const particle = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), shared);
    particle.name = 'particle_gfx0';
    o.mesh.add(particle);
    syncObjectClip(true, [o], reg, []);
    expect(objectPartClipped(particle)).toBe(false);
    expect(objectPartClipped(o.parts[1])).toBe(true);
    c100.visible = false;
    syncObjectClip(true, [o], reg, []);
    expect(objectPartClipped(o.parts[1])).toBe(false);
  });

  it('safeSyncObjectClip: a throw releases the clip (objects draw unclipped), does not escape, logs once', () => {
    const { reg } = world();
    const o = object(1, 0x100);
    syncObjectClip(true, [o], reg, []);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = { *[Symbol.iterator]() { yield o; throw new Error('broken object'); } } as Iterable<ObjectClipObject>;
    expect(() => safeSyncObjectClip(true, bad, reg, [])).not.toThrow();
    expect(() => safeSyncObjectClip(true, bad, reg, [])).not.toThrow();
    expect(objectClipState.on).toBe(false);
    expect(objectClipRoots).toEqual([]);
    expectClipped(drawStencil([o.mesh]), o.parts[0].name, false);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
    safeSyncObjectClip(true, [o], reg, []);
    expect(objectPartClipped(o.parts[0])).toBe(true);
  });

  it('a draw that throws between the hooks: the next sync puts the shared material back', () => {
    const { reg } = world();
    const mat = new THREE.MeshLambertMaterial();
    const own = () => [mat.stencilWrite, mat.stencilFunc, mat.stencilRef, mat.stencilFuncMask, mat.stencilWriteMask];
    const defaults = own();
    const o = object(1, 0x100);
    for (const p of o.parts) p.material = mat;
    syncObjectClip(true, [o], reg, []);
    // Run the part's hook as three would, without the after hook (a throwing draw).
    o.parts[0].onBeforeRender({} as never, {} as never, {} as never, o.parts[0].geometry, mat, null as never);
    expect(own()).not.toEqual(defaults);
    syncObjectClip(true, [o], reg, []);
    expect(own()).toEqual(defaults);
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
  return p;
}

describe('doorway-rectangle cull: parts of clipped server objects', () => {
  it('hides the parts whose sphere box misses the punch for ONE draw, never the root; keeps a part that meets it; the light carrier stays lit', () => {
    const { reg } = world([door()]);
    const far = object(1, 0x100, 6); // NDC x ~0.6
    const near = object(2, 0x100, 0);
    const scene = new THREE.Scene();
    scene.add(far.mesh, near.mesh);
    const carrier = new ObjectLightCarrier(far.mesh);
    scene.add(carrier);
    // A part three has never drawn (just built, or a new level): its first draw uploads it, so it is kept.
    const fresh = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), shared);
    far.mesh.add(fresh);
    far.mesh.updateMatrixWorld(true);
    syncObjectClip(true, [far, near], reg, []);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(fresh.visible).toBe(true);
    expect(cull.stats.keptFirstDraw).toBe(1);
    far.mesh.remove(fresh);
    expect(far.parts.map((p) => p.visible)).toEqual([false, false]);
    expect(near.parts.map((p) => p.visible)).toEqual([true, true]);
    expect(far.mesh.visible).toBe(true);
    expect(cull.stats.objectPartsClipped).toBe(5);
    expect(cull.stats.objectPartsCulled).toBe(2);
    carrier.sync();
    expect(carrier.visible).toBe(true);
    cull.afterRender();
    expect(far.parts.map((p) => p.visible)).toEqual([true, true]);
    expect(cull.furnitureHiddenCount).toBe(0);
  });

  it('never culls the root even when it is a mesh', () => {
    const { reg } = world([door()]);
    const root = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), shared);
    root.position.set(6, 0, -10);
    root.userData.objCellId = ((LB << 16) | 0x100) >>> 0;
    root.updateMatrixWorld(true);
    syncObjectClip(true, [{ guid: 9, mesh: root }], reg, []);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(root.visible).toBe(true);
    expect(cull.stats.objectPartsCulled).toBe(0);
  });

  it('with cullCasters off (?cullcasters=0, the old rule) keeps parts that cast a sun shadow while the pass can draw, and skinned parts; keeps everything with the object clip off or the object outdoors', () => {
    const { reg } = world([door()]);
    const o = object(1, 0x100, 6);
    o.parts[0].castShadow = true;
    const skinned = new THREE.SkinnedMesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), shared);
    skinned.bind(new THREE.Skeleton([]));
    o.mesh.add(skinned);
    o.mesh.updateMatrixWorld(true);
    syncObjectClip(true, [o], reg, []);
    const cull = new DoorwayRectCull();
    cull.cullCasters = false;
    sunShadowsLive.on = true;
    try {
      cull.update(reg, cam());
      expect([o.parts[0].visible, o.parts[1].visible, skinned.visible]).toEqual([true, false, true]);
      expect(cullHiddenCasters).toEqual([]); // nothing hidden that the shadow pass would need to be shown
      cull.afterRender();
    } finally { sunShadowsLive.on = false; }
    // The pass cannot draw (Classic, even after a visit to High left castShadow set): the caster part is culled.
    cull.update(reg, cam());
    expect([o.parts[0].visible, o.parts[1].visible, skinned.visible]).toEqual([false, false, true]);
    cull.afterRender();
    syncObjectClip(false, [o], reg, []);
    cull.update(reg, cam());
    expect(o.parts[1].visible).toBe(true);
    expect(cull.stats.objectPartsClipped).toBe(0);
    o.mesh.userData.objCellId = 0;
    syncObjectClip(true, [o], reg, []);
    cull.update(reg, cam());
    expect(o.parts[1].visible).toBe(true);
    cull.afterRender();
  });

  it('frame(false) releases a cull that hid only object parts', () => {
    const { reg } = world([door()]);
    const o = object(1, 0x100, 6);
    syncObjectClip(true, [o], reg, []);
    const cull = new DoorwayRectCull();
    cull.update(reg, cam());
    expect(o.parts[1].visible).toBe(false);
    cull.frame(false, reg, cam());
    expect(o.parts.map((p) => p.visible)).toEqual([true, true]);
  });
});

describe('objectCellGroup', () => {
  it('names only registered interior cells', () => {
    const { reg, c100 } = world();
    expect(objectCellGroup(reg, ((LB << 16) | 0x100) >>> 0)).toBe(c100);
    expect(objectCellGroup(reg, ((LB << 16) | 0x31) >>> 0)).toBeNull();
    expect(objectCellGroup(reg, ((LB << 16) | 0x1ff) >>> 0)).toBeNull();
    expect(objectCellGroup(reg, 0)).toBeNull();
  });
});
