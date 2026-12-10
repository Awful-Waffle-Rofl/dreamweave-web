/**
 * DreamWeave perf (draw-merge, candidate 2, step 2): the opaque draw list sorted by shader program before material.
 *
 * three.js orders opaque draws by groupOrder, renderOrder, material id, then depth (WebGLRenderLists painterSortStable). The material ids
 * follow creation history, so consecutive draws alternate among about 44 programs: a combat frame made 124 program changes (census,
 * 2026-12-09). With this switch on, the order is groupOrder, renderOrder, PROGRAM, material id, variant, depth, id: draws sharing a program
 * run together, and inside a program the order is exactly the old one.
 *
 * Why the picture is the same: draws of one opaque list reach the framebuffer through the depth test, so their order changes a pixel only
 * where two fragments of DIFFERENT materials tie on depth exactly (coplanar layers). Those layers are the sub-meshes of one object (a
 * GfxObj's surfaces, created in surfaceGroups order; see oneProgramMesh.ts), so the key is the program of the object's PARENT block, not of
 * the draw itself: every sub-meshes of one parent share one program key and stay in material-id order among themselves. Draws whose parent
 * is the scene (the pooled terrain, scenery and building meshes) key on their own program. Transparent draws, the clip-band draws and
 * everything with its own renderOrder keep their order (the sort only looks inside a (groupOrder, renderOrder) block; the transparent
 * list is untouched).
 *
 * Off by default on every edition: the live A/B (2026-12-09) found 0 to 27 differing pixels of about 975,000 per pose, at most 19/255, where two
 * different objects tie on depth, so it is not pixel-identical and waits for the owner's call. `?opaquesort=0` turns it off on every build; `?opaquesort=1` turns it on
 * only where URL overrides are honoured (perfSwitch.ts).
 */
import type * as THREE from 'three';
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { perfSwitchOn } from './perfSwitch.js';

export const OPAQUE_PROGRAM_SORT_DREAMWEAVE_DEFAULT = false;
export const OPAQUE_PROGRAM_SORT_URL_PARAM = 'opaquesort';

export function opaqueProgramSortOn(
  search: string = typeof location !== 'undefined' ? location.search : '',
  urlOverrides: boolean = urlOverridesEnabled(),
): boolean {
  return perfSwitchOn(OPAQUE_PROGRAM_SORT_URL_PARAM, { search, dreamWeave: isDreamWeave(), urlOverrides, dreamWeaveDefault: OPAQUE_PROGRAM_SORT_DREAMWEAVE_DEFAULT });
}

/** three.js's Material carries a numeric `id` that @types/three leaves out. */
export type MaterialLike = THREE.Material & { id: number };

/** The fields of three's RenderItem the comparator reads (WebGLRenderLists). */
export interface SortItem {
  id: number;
  object: THREE.Object3D;
  material: MaterialLike;
  groupOrder: number;
  renderOrder: number;
  z: number;
  materialVariant?: number;
}

/** The part of the renderer the sort reads: the per-material program record three.js keeps (`renderer.properties`) and the frame counter. */
export interface SortRenderer {
  properties: { get(object: object): unknown };
  info: { render: { frame: number } };
  // three types its RenderItem arguments as `any`, so the seam does too.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setOpaqueSort(fn: ((a: any, b: any) => number) | null): void;
}

interface Stamped { dwSortFrame?: number; dwSortProg?: number }

/**
 * The comparator for a renderer. A program id is read once per material (and once per parent block) per renderer.render call and cached on
 * the object with that call's frame number, so a comparison is a few property reads. A material that has not drawn yet has no program: it
 * reads 0 and sorts first until its first draw.
 */
export function createOpaqueProgramSort(renderer: SortRenderer): (a: SortItem, b: SortItem) => number {
  const programOf = (m: MaterialLike, frame: number): number => {
    const s = m as unknown as Stamped;
    if (s.dwSortFrame !== frame) {
      s.dwSortFrame = frame;
      s.dwSortProg = (renderer.properties.get(m) as { currentProgram?: { id: number } | null }).currentProgram?.id ?? 0;
    }
    return s.dwSortProg!;
  };
  /** The program key of a draw: its parent's first mesh child's program (the object's block), or its own when the parent is the scene / absent. */
  const blockProgram = (item: SortItem, frame: number): number => {
    const parent = item.object.parent;
    if (!parent || (parent as THREE.Scene).isScene) return programOf(item.material, frame);
    const s = parent as unknown as Stamped;
    if (s.dwSortFrame !== frame) {
      s.dwSortFrame = frame;
      // The sub-mesh with the lowest material id leads the block: the old order starts with it.
      let lead: MaterialLike | null = null;
      for (const c of parent.children) {
        const m = (c as THREE.Mesh).material as MaterialLike | MaterialLike[] | undefined;
        if (!m || Array.isArray(m)) continue;
        if (lead === null || m.id < lead.id) lead = m;
      }
      s.dwSortProg = lead ? programOf(lead, frame) : programOf(item.material, frame);
    }
    return s.dwSortProg!;
  };
  return (a, b) => {
    if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
    if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
    const frame = renderer.info.render.frame;
    const pa = blockProgram(a, frame), pb = blockProgram(b, frame);
    if (pa !== pb) return pa - pb;
    if (a.material.id !== b.material.id) return a.material.id - b.material.id;
    if ((a.materialVariant ?? 0) !== (b.materialVariant ?? 0)) return (a.materialVariant ?? 0) - (b.materialVariant ?? 0);
    if (a.z !== b.z) return a.z - b.z;
    return a.id - b.id;
  };
}

/** The renderer seam applyOpaqueProgramSort drives. */
export interface OpaqueSortHost { renderer: SortRenderer | null }

/** Install (on) or remove (off) the sort on the host's renderer. Returns whether it is on. A host without a renderer yet is left alone and reports off. */
export function setOpaqueProgramSort(host: OpaqueSortHost, on: boolean): boolean {
  const r = host.renderer;
  if (!r) return false;
  r.setOpaqueSort(on ? createOpaqueProgramSort(r) : null);
  return on;
}

/** main.ts's whole step: resolve the switch and install it. */
export function applyOpaqueProgramSort(host: OpaqueSortHost, search?: string, urlOverrides?: boolean): boolean {
  return setOpaqueProgramSort(host, opaqueProgramSortOn(search, urlOverrides));
}
