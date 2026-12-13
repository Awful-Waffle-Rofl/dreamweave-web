/**
 * DreamWeave fidelity (owner ruling 2026-12-03): a building cell's FURNITURE (the static objects under its cell
 * group: the per-cell instanced furniture pools and the per-object stabs) is held to the doorway punch exactly
 * when the cell's own structure is (world/PortalPunch.ts setCellStencilClip), as retail draws it: an outdoor
 * viewer sees a building's cells only through PView::DrawPortal -> ConstructView -> DrawCells @ 005a4840, which
 * draws each cell, and the objects in it (DrawObjCell @ 005a1a40), inside that cell's clipped view
 * (scene/IndoorView.ts:9-15, :38-40; world/ServerObjectManager.ts:2601-2606). Server objects standing in the cell
 * (doors, NPCs) are clipped by objectClip.ts, which installs this same hook on their parts (hookObjectPart).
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
 * A draw that throws between the two hooks leaves its material clipped; `syncFurnitureClip` puts any such
 * material back at the next frame start (restoreLeakedFurnitureStencil), from values saved while it was unclipped.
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
  /** The cell group whose clip flag the mesh follows (furniture), or null to follow `root`'s live cell. */
  cell: THREE.Object3D | null;
  /** A server object's root: objectClipCellOf(root) names the cell group it stands in now (objectClip.ts). */
  root: THREE.Object3D | null;
  /** The switch the hook reads at draw time (furnitureClipState, or objectClip.ts's objectClipState). */
  state: { on: boolean };
  /** The material this draw changed (null when it changed none). */
  material: THREE.Material | null;
}

/**
 * A server object's root -> the cell group (an interior cell of a building) it stands in now; absent when none.
 * objectClip.ts's sync writes it every frame from the object's live cell, so the hook follows the object. A WeakMap,
 * never userData: three's Object3D.copy JSON-round-trips userData, so a cell group stored there would be serialised
 * whole by every clone of the object (main.ts examineFigureClone).
 */
const objectClipCells = new WeakMap<THREE.Object3D, THREE.Object3D>();

/** Record (or with null, clear) the clipped cell group `root` stands in now (objectClip.ts's sync). */
export function setObjectClipCell(root: THREE.Object3D, cell: THREE.Object3D | null): void {
  if (cell) objectClipCells.set(root, cell);
  else objectClipCells.delete(root);
}

/** The clipped cell group `root` stands in now, or null. */
export function objectClipCellOf(root: THREE.Object3D): THREE.Object3D | null {
  return objectClipCells.get(root) ?? null;
}

/** Whether a hook's next draw is held to the punch bit: its switch on and the cell it follows clipped. */
function hookClipped(h: Hook): boolean {
  if (!h.state.on) return false;
  const cell = h.cell ?? (h.root ? objectClipCells.get(h.root) ?? null : null);
  return cell !== null && cellStencilClipped(cell);
}

/** A material's own stencil values, from before the clip changed them. */
interface OwnStencil {
  stencilWrite: boolean;
  stencilWriteMask: number;
  stencilRef: number;
  stencilFuncMask: number;
  stencilFunc: THREE.StencilFunc;
}

const hooks = new WeakMap<THREE.Object3D, Hook>();
/**
 * Each material's own stencil values, saved only while it is NOT clipped: a draw that throws between three's
 * onBeforeRender and onAfterRender (renderObject has no try/finally; a material's own onBeforeRender can throw)
 * leaves the material clipped, and the next before() must not save the leaked clip values as its own.
 */
const ownStencil = new WeakMap<THREE.Material, OwnStencil>();
/** Materials holding the clip right now: between a before() and its after(), or leaked by a throw. */
const clippedNow = new Set<THREE.Material>();

function restoreOwn(m: THREE.Material): void {
  const o = ownStencil.get(m);
  if (o) {
    m.stencilWrite = o.stencilWrite;
    m.stencilWriteMask = o.stencilWriteMask;
    m.stencilRef = o.stencilRef;
    m.stencilFuncMask = o.stencilFuncMask;
    m.stencilFunc = o.stencilFunc;
  }
  clippedNow.delete(m);
}

/** Put back every material a throwing draw left clipped (the frame start: no draw is in flight). */
export function restoreLeakedFurnitureStencil(): number {
  const n = clippedNow.size;
  if (n === 0) return 0; // the per-frame case: nothing leaked, nothing allocated
  for (const m of [...clippedNow]) restoreOwn(m);
  return n;
}

/** Whether the mesh carries the furniture hook (any cell). */
export function furnitureHooked(mesh: THREE.Object3D): boolean {
  return hooks.has(mesh);
}

/** Whether the mesh's next draw is held to the punch bit: hooked, the clip on, and its cell clipped. */
export function furnitureClipped(mesh: THREE.Object3D): boolean {
  const h = hooks.get(mesh);
  return !!h && h.cell !== null && hookClipped(h);
}

/** Whether a server-object part's next draw is held to the punch bit (hookObjectPart; objectClip.ts). */
export function objectPartClipped(mesh: THREE.Object3D): boolean {
  const h = hooks.get(mesh);
  return !!h && h.root !== null && hookClipped(h);
}

function before(this: THREE.Object3D, _r: THREE.WebGLRenderer, _s: THREE.Scene, _c: THREE.Camera, _g: THREE.BufferGeometry, material: THREE.Material): void {
  const h = hooks.get(this);
  if (!h || !hookClipped(h)) return;
  h.material = material;
  if (!clippedNow.has(material)) {
    ownStencil.set(material, {
      stencilWrite: material.stencilWrite, stencilWriteMask: material.stencilWriteMask, stencilRef: material.stencilRef,
      stencilFuncMask: material.stencilFuncMask, stencilFunc: material.stencilFunc,
    });
    clippedNow.add(material);
  }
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
  // Only while the material still holds this clip: after a leak was healed (restoreLeakedFurnitureStencil), the
  // mesh's stale `material` must not write the old saved values over the material's current ones.
  if (clippedNow.has(m)) restoreOwn(m);
  h.material = null;
}

/** Install the per-draw hook on one furniture mesh of `cell` (idempotent; keeps an existing own hook, chained first). */
export function hookFurnitureMesh(mesh: THREE.Object3D, cell: THREE.Object3D): void {
  if (hooks.has(mesh)) return; // before the hook literal below is built: this runs for every furniture mesh every frame
  installHook(mesh, { cell, root: null, state: furnitureClipState, material: null });
}

/**
 * Install the same per-draw hook on one part mesh of a server object (objectClip.ts): it follows the object's live
 * cell (objectClipCellOf(root)) under `state`. Shares the material save / restore and the frame-start heal
 * with the furniture: one material may be drawn by both.
 */
export function hookObjectPart(mesh: THREE.Object3D, root: THREE.Object3D, state: { on: boolean }): void {
  // Permanent: a hooked part keeps this root binding for its life (installHook is idempotent; a part never changes object).
  if (hooks.has(mesh)) return; // before the hook literal below is built: this runs for every part every frame
  installHook(mesh, { cell: null, root, state, material: null });
}

function installHook(mesh: THREE.Object3D, hook: Hook): void {
  if (hooks.has(mesh)) return;
  hooks.set(mesh, hook);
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
  restoreLeakedFurnitureStencil();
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
    restoreLeakedFurnitureStencil();
    if (!syncFailureLogged) { syncFailureLogged = true; console.error('[dw] furniture clip sync failed; furniture drawn unclipped this frame (further failures not logged)', err); }
  }
}
