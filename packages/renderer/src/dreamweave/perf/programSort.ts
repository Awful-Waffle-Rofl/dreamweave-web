/**
 * DreamWeave perf-lab candidate 4 (`?progsort=`): the main renderer's opaque list is sorted so that draws of one shader program sit together.
 *
 * three's default opaque sort (WebGLRenderLists.js painterSortStable) is groupOrder, renderOrder, material.id, materialVariant, z, id. Material ids are
 * creation order, so materials that share a program are interleaved with the other programs' materials in the order they were first built, and the pass
 * switches program on most draws (about 333 changes for 1268 draws at the Holtburg town view, tools/probe-program-sort.ts). This comparator keeps the
 * tail of that order and inserts one key ahead of material.id: the program the object's materials draw with.
 *
 * What may move, and why that cannot change a pixel (the order of two draws matters only when they write or read the same pixel in a way that is not
 * commutative: an exact depth tie under LessDepth, a blend, a draw with no depth test, a stencil write):
 *   - groupOrder and renderOrder stay the first two keys. Every ordering the game relies on (sky before terrain, the portal punch at -5 / -4 before the
 *     cells, SidesType 2 batches at surface-index x 1e-4, the clip band, overlays) is a renderOrder, so none of it moves.
 *   - Only the shared band (groupOrder 0, renderOrder 0) is regrouped, and only objects whose every material is "plain opaque" (see plainOpaque:
 *     depth test and write on, LessDepth or LessEqualDepth, no blend, colour written, no stencil write). Anything else keeps default order, after the free
 *     items of the band (no known item is in this class at the town view: tools/probe-program-sort.ts audits the band and plain-ness of every opaque draw there and exits 1 on a reordered pair that breaks these rules).
 *   - Draws of ONE object (one Mesh, one InstancedMesh) keep their exact default relative order: the program key is a property of the OBJECT (the program
 *     of its lowest-id material), so every item of an object carries the same key and falls through to material.id, materialVariant, z, id as before.
 *     That is what keeps coplanar layers inside one GfxObj (decals, SidesType 2 copies) in their built order.
 *   - What does move is the order of two different objects' draws in the shared band. Their old relative order came from material creation order, which
 *     is stream-timing dependent, so it was already not a stable fact of the scene; a pair of such objects that tie in depth at a pixel (z-fighting
 *     coplanar surfaces of two different objects) can flip which one shows. That is the one residual pixel risk, and the night's pixel capture is the check.
 *
 * The program key is `renderer.properties.get(material).currentProgram.id`: the program the material drew with last, which exists after the first draw
 * (a material not yet drawn has no key: -1, so it sorts first, and the key is right from the next frame; correctness never depends on it).
 * Keys are cached on the render item for the length of one render() call (three increments `info.render.frame` after every sort, so the frame number
 * is a per-sort stamp); render items are pooled and rewritten per frame, which is why the cache is stamped and not kept.
 */
import * as THREE from 'three';
import { pagePerfSwitch } from './perfSwitch.js';

/** Candidate 4: the DreamWeave default (the task's `pagePerfSwitch('progsort', true)`); `?progsort=0` restores three's default sort. */
export const PROG_SORT_DREAMWEAVE_DEFAULT = true;

/** `?progsort=`: the main renderer sorts its opaque list by shader program ahead of material id (installProgramSort). */
export const progSortOn: () => boolean = pagePerfSwitch('progsort', PROG_SORT_DREAMWEAVE_DEFAULT);

/** three's Material carries a numeric `id` at runtime (a defineProperty in its constructor) that @types/three omits (dreamweave/gfx/water/skyCapture.ts matId casts for the same reason). */
declare module 'three/src/materials/Material.js' {
  interface Material { readonly id: number }
}

/** The fields of one three render item (WebGLRenderLists.js getNextRenderItem) the comparator reads, plus its own per-sort cache. */
export interface SortItem {
  id: number;
  object: THREE.Object3D;
  material: THREE.Material;
  materialVariant: number;
  groupOrder: number;
  renderOrder: number;
  z: number;
  /** Cache (this module): the sort key and the sort it was computed in. */
  psKey?: number;
  psStamp?: number;
}

/** What the comparator needs from a renderer: where three keeps each material's program, and the per-render counter. */
export interface SortRenderer {
  properties: { get(object: unknown): { currentProgram?: { id: number } } | undefined };
  info: { render: { frame: number } };
}

/** Sorts after every free item of its band (see the header). */
const PINNED_KEY = Number.MAX_SAFE_INTEGER;

/**
 * Whether a draw of this material is order independent against any other plain draw: it writes and tests depth with a Less test, blends nothing, writes
 * colour and writes no stencil. The opaque list holds only `transparent === false` materials, for which NormalBlending is NoBlending (three's
 * WebGLState.setMaterial); CustomBlending (the sky particle pass) is a real blend and so is not plain.
 */
export function plainOpaque(m: THREE.Material): boolean {
  if (!m.depthTest || !m.depthWrite || !m.colorWrite) return false;
  if (m.depthFunc !== THREE.LessDepth && m.depthFunc !== THREE.LessEqualDepth) return false;
  if (m.blending !== THREE.NoBlending && m.blending !== THREE.NormalBlending) return false;
  if (m.stencilWrite && m.stencilWriteMask !== 0) return false;
  return true;
}

/**
 * The comparator's key for one item: for an object whose every material is plain, the program id of its lowest-id material (-1 when that material has
 * not drawn yet); PINNED_KEY for any other object. Items of one object get one key because the key reads only the object's materials.
 */
function objectKey(item: SortItem, renderer: SortRenderer): number {
  const mat = (item.object as unknown as { material?: THREE.Material | THREE.Material[] }).material ?? item.material;
  if (!Array.isArray(mat)) {
    if (!plainOpaque(mat)) return PINNED_KEY;
    return renderer.properties.get(mat)?.currentProgram?.id ?? -1;
  }
  let first: THREE.Material | null = null;
  for (let i = 0; i < mat.length; i++) {
    const m = mat[i];
    if (!m) continue;
    if (!plainOpaque(m)) return PINNED_KEY;
    if (first === null || m.id < first.id) first = m;
  }
  if (first === null) return PINNED_KEY;
  return renderer.properties.get(first)?.currentProgram?.id ?? -1;
}

/** The comparator for `renderer.setOpaqueSort`: painterSortStable with the program key inserted ahead of material.id, in the shared band only. */
export function createProgramSort(renderer: SortRenderer): (a: SortItem, b: SortItem) => number {
  const keyOf = (it: SortItem): number => {
    const stamp = renderer.info.render.frame;
    if (it.psStamp === stamp && it.psKey !== undefined) return it.psKey;
    const k = it.groupOrder === 0 && it.renderOrder === 0 ? objectKey(it, renderer) : 0;
    it.psKey = k; it.psStamp = stamp;
    return k;
  };
  return (a, b) => {
    if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
    if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
    if (a.groupOrder === 0 && a.renderOrder === 0) {
      const ka = keyOf(a), kb = keyOf(b);
      if (ka !== kb) return ka < kb ? -1 : 1;
    }
    if (a.material.id !== b.material.id) return a.material.id - b.material.id;
    if (a.materialVariant !== b.materialVariant) return a.materialVariant - b.materialVariant;
    if (a.z !== b.z) return a.z - b.z;
    return a.id - b.id;
  };
}

/** Marker the ablation (tools/lib/ablations.ts progsort.on) and its fingerprint read: the comparator this build installed, or absent. */
export const PROGRAM_SORT_MARK = '__dwProgramSort';

/**
 * Install the program sort on the main renderer when the switch is on. Called once where the renderer is made (SceneManager.initRenderer) and by the
 * node tools that build a renderer themselves. Returns whether it installed.
 */
export function installProgramSort(renderer: THREE.WebGLRenderer, on: boolean = progSortOn()): boolean {
  if (!on) return false;
  const cmp = createProgramSort(renderer as unknown as SortRenderer);
  renderer.setOpaqueSort(cmp as unknown as (a: unknown, b: unknown) => number);
  (renderer as unknown as Record<string, unknown>)[PROGRAM_SORT_MARK] = cmp;
  return true;
}
