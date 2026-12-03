/**
 * DreamWeave fidelity (owner ruling 2026-12-03): a building cell's FURNITURE (the static objects under its cell
 * group: the per-cell instanced furniture pools and the per-object stabs) is held to the doorway punch exactly
 * when the cell's own structure is (world/PortalPunch.ts setCellStencilClip), as retail draws it: an outdoor
 * viewer sees a building's cells only through PView::DrawPortal -> ConstructView -> DrawCells @ 005a4840, which
 * draws each cell, and the objects in it (DrawObjCell @ 005a1a40), inside that cell's clipped view
 * (scene/IndoorView.ts:9-15, :38-40; world/ServerObjectManager.ts:2601-2606). Server objects standing in the cell
 * (doors, NPCs) are NOT clipped here (scope ruling 2026-12-03).
 *
 * Mechanism: the furniture materials are shared by every cell (RetailLighting cellObjectVariantOf: one `cellobject`
 * clone per base material), so the stencil clip cannot live on the material. Each furniture mesh gets a per-draw
 * hook instead: three calls `object.onBeforeRender` right before, and `object.onAfterRender` right after, each draw
 * of the object (WebGLRenderer renderObject), and reads the material's stencil state inside that draw
 * (renderBufferDirect -> state.setMaterial). The hook sets the Equal test on PORTAL_PUNCH_STENCIL_BIT (no write)
 * on the material for that one draw when the cell is clipped, and puts the material's own values back after it,
 * so every other mesh sharing the material draws as before. The shadow caster pass calls `onBeforeShadow`, not
 * these hooks: shadows are unchanged. Stencil state is not part of the program key: no recompile.
 *
 * `syncFurnitureClip` (once per frame, before the draw) installs the hook on every furniture mesh of every drawn
 * clipped cell (the pools add level meshes over time); the hook reads the cell's clip flag and `furnitureClipState`
 * at draw time.
 */
import * as THREE from 'three';
import { PORTAL_PUNCH_STENCIL_BIT, cellStencilClipped } from '../../world/PortalPunch.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';

/** The DreamWeave edition's default: on (owner ruling 2026-12-03). `?furnitureclip=0` turns it off. */
export const FURNITURE_CLIP_DREAMWEAVE_DEFAULT = true;
/** `?furnitureclip=`: hold clipped cells' furniture to the doorway punch (off in the upstream edition). */
export const furnitureClipOn: () => boolean = pagePerfSwitch('furnitureclip', FURNITURE_CLIP_DREAMWEAVE_DEFAULT);

/** Read by every hook at draw time; the frame sets it (main.ts: the switch and the acDebug toggle). */
export const furnitureClipState = { on: false };

interface Hook {
  /** The cell group whose clip flag the mesh follows. */
  cell: THREE.Object3D;
  /** The material this draw changed (null when it changed none), and its own values. */
  material: THREE.Material | null;
  stencilWrite: boolean;
  stencilWriteMask: number;
  stencilRef: number;
  stencilFuncMask: number;
  stencilFunc: THREE.StencilFunc;
}

const hooks = new WeakMap<THREE.Object3D, Hook>();

/** Whether the mesh carries the furniture hook (any cell). */
export function furnitureHooked(mesh: THREE.Object3D): boolean {
  return hooks.has(mesh);
}

/** Whether the mesh's next draw is held to the punch bit: hooked, the clip on, and its cell clipped. */
export function furnitureClipped(mesh: THREE.Object3D): boolean {
  const h = hooks.get(mesh);
  return !!h && furnitureClipState.on && cellStencilClipped(h.cell);
}

function before(this: THREE.Object3D, _r: THREE.WebGLRenderer, _s: THREE.Scene, _c: THREE.Camera, _g: THREE.BufferGeometry, material: THREE.Material): void {
  const h = hooks.get(this);
  if (!h || !furnitureClipState.on || !cellStencilClipped(h.cell)) return;
  h.material = material;
  h.stencilWrite = material.stencilWrite;
  h.stencilWriteMask = material.stencilWriteMask;
  h.stencilRef = material.stencilRef;
  h.stencilFuncMask = material.stencilFuncMask;
  h.stencilFunc = material.stencilFunc;
  material.stencilWrite = true; // three enables the stencil test only with this set
  material.stencilWriteMask = 0;
  material.stencilRef = PORTAL_PUNCH_STENCIL_BIT;
  material.stencilFuncMask = PORTAL_PUNCH_STENCIL_BIT;
  material.stencilFunc = THREE.EqualStencilFunc;
}

function after(this: THREE.Object3D): void {
  const h = hooks.get(this);
  const m = h?.material;
  if (!h || !m) return;
  m.stencilWrite = h.stencilWrite;
  m.stencilWriteMask = h.stencilWriteMask;
  m.stencilRef = h.stencilRef;
  m.stencilFuncMask = h.stencilFuncMask;
  m.stencilFunc = h.stencilFunc;
  h.material = null;
}

/** Install the per-draw hook on one furniture mesh of `cell` (idempotent; keeps an existing own hook, chained first). */
export function hookFurnitureMesh(mesh: THREE.Object3D, cell: THREE.Object3D): void {
  if (hooks.has(mesh)) return;
  hooks.set(mesh, {
    cell, material: null, stencilWrite: false, stencilWriteMask: 0xff, stencilRef: 0, stencilFuncMask: 0xff, stencilFunc: THREE.AlwaysStencilFunc,
  });
  const ownBefore = Object.prototype.hasOwnProperty.call(mesh, 'onBeforeRender') ? mesh.onBeforeRender : null;
  const ownAfter = Object.prototype.hasOwnProperty.call(mesh, 'onAfterRender') ? mesh.onAfterRender : null;
  mesh.onBeforeRender = ownBefore
    ? function (this: THREE.Object3D, ...a: Parameters<THREE.Object3D['onBeforeRender']>) { ownBefore.apply(this, a); before.apply(this, a as never); }
    : (before as THREE.Object3D['onBeforeRender']);
  mesh.onAfterRender = ownAfter
    ? function (this: THREE.Object3D, ...a: Parameters<THREE.Object3D['onAfterRender']>) { after.call(this); ownAfter.apply(this, a); }
    : (after as THREE.Object3D['onAfterRender']);
}

/** A registered block as the sync reads it (buildingCells.ts SurfaceCellBlock). */
export interface FurnitureClipBlock { meshes: ReadonlyMap<number, THREE.Object3D> }

const walk: THREE.Object3D[] = [];

/**
 * Once per frame before the draw: set the state, and hook every furniture mesh (every Mesh under the cell group
 * that is not its cell structure) of every drawn, clipped cell. Allocation-free once every mesh is hooked.
 */
export function syncFurnitureClip(on: boolean, registry: ReadonlyMap<number, FurnitureClipBlock>): void {
  furnitureClipState.on = on;
  if (!on) return;
  for (const block of registry.values()) {
    for (const cell of block.meshes.values()) {
      if (!cell.visible || !cellStencilClipped(cell)) continue;
      walk.length = 0;
      for (const c of cell.children) walk.push(c);
      while (walk.length > 0) {
        const o = walk.pop()!;
        if ((o as THREE.Mesh).isMesh) {
          if (o.userData.cellGeometry) continue;
          hookFurnitureMesh(o, cell);
        }
        for (const c of o.children) walk.push(c);
      }
    }
  }
}

/** Whether safeSyncFurnitureClip has logged a failure (it logs once). */
let syncFailureLogged = false;

/**
 * syncFurnitureClip for the render loop: a throw (a broken cell group) must not stop the frame. It is logged once
 * and the furniture clip is released for this frame (furnitureClipState.on false: every hook is a no-op and the
 * doorway cull culls no furniture), so furniture draws unclipped, as with the clip off. As GfxPipeline guards its hooks.
 */
export function safeSyncFurnitureClip(on: boolean, registry: ReadonlyMap<number, FurnitureClipBlock>): void {
  try {
    syncFurnitureClip(on, registry);
  } catch (err) {
    furnitureClipState.on = false;
    if (!syncFailureLogged) { syncFailureLogged = true; console.error('[dw] furniture clip sync failed; furniture drawn unclipped this frame (further failures not logged)', err); }
  }
}
