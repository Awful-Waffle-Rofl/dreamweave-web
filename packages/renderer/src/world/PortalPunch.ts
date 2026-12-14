/**
 * VISUAL.landblock-statics-missing-vs-retail — building portal "punch".
 *
 * Retail draws the landscape terrain normally, also under sunken buildings
 * (Xarabydun's dungeon pit, 0x01002bef at 0x934B, sits on terrain that is
 * flat at the pit's rim). When it then draws a building
 * (RenderDeviceD3D::DrawBuilding @ 0059f2a0), the portals-only pass first
 * draws each portal polygon of the building's drawing BSP
 * (BSPPORTAL::portal_draw_portals_only @ 0053d870 → PView::DrawPortal @
 * 005a5ab0 → ConstructView @ 005a59a0, which draws it only while the viewer
 * is on its enterable side) through D3DPolyRender::DrawPortalPolyInternal
 * @ 0059bc90:
 *
 *   SetDepthBufferMode(DEPTHTEST_ALWAYS, depth write on); vertex z = 0.99999899
 *   (the far plane); alpha 0 under SRCALPHA blending (invisible).
 *
 * That erases the terrain's depth inside the portal's screen footprint, so
 * the building's cells drawn next (PView::DrawCells @ 005a4840) show
 * through the terrain where the doorway / pit opening is.
 *
 * Here: the terrain base meshes draw first among the opaque objects
 * (TERRAIN_RENDER_ORDER), the punch next (PORTAL_PUNCH_RENDER_ORDER; its two
 * passes are the mark and erase materials below; the streamer no longer builds the meshes, acgl2 draws the punch), then everything else, so the
 * cells beat the terrain's depth inside the opening while the terrain's
 * colour stays wherever no cell covers it, as in retail. Our terrain blend
 * / road overlays are transparent and draw after every opaque cell, so they
 * skip the pixels the punch marked with PORTAL_PUNCH_STENCIL_BIT (retail
 * draws those layers with the terrain, before the punch).
 */
import * as THREE from 'three';
import { markSharedMaterial } from '../models/MaterialOwnership.js';
import { PORTAL_PUNCH_D3D_Z, PORTAL_PUNCH_STENCIL_BIT } from '@ac/world-geom/portalPunch.js';

// The pure rule and constants live in @ac/world-geom (shared with the acgl2 renderer); re-exported so existing importers are unchanged.
export { PORTAL_PUNCH_D3D_Z, PORTAL_PUNCH_STENCIL_BIT, retailPortalPunchDrawn } from '@ac/world-geom/portalPunch.js';

/** Terrain base meshes: the first opaque draws after the sky (renderOrder −100 / −50 + i). */
export const TERRAIN_RENDER_ORDER = -10;

/** After the terrain, ahead of every other opaque object (renderOrder 0): mark pass; erase pass at +1. */
export const PORTAL_PUNCH_RENDER_ORDER = -5;

const PORTAL_PUNCH_NDC_Z = 2 * PORTAL_PUNCH_D3D_Z - 1;

/**
 * Make a terrain overlay material skip pixels a portal punch marked. three.js only
 * enables the stencil test while `stencilWrite` is set, so the write mask is
 * zeroed instead. Idempotent.
 */
export function applyPortalPunchMask(material: THREE.Material | THREE.Material[]): void {
  for (const m of Array.isArray(material) ? material : [material]) {
    m.stencilWrite = true;
    m.stencilWriteMask = 0;
    m.stencilRef = PORTAL_PUNCH_STENCIL_BIT;
    m.stencilFuncMask = PORTAL_PUNCH_STENCIL_BIT;
    m.stencilFunc = THREE.NotEqualStencilFunc;
  }
}

let markMaterial: THREE.MeshBasicMaterial | null = null;
let eraseMaterial: THREE.MeshBasicMaterial | null = null;

function invisible(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    colorWrite: false, // alpha 0 under SRCALPHA / INVSRCALPHA
    side: THREE.DoubleSide, // SetCullMode(CULLMODE_NONE)
    fog: false,
  });
}

/**
 * Punch pass 1: mark the stencil bit where the portal polygon is in front
 * of what is drawn so far (the terrain). No colour, no depth write.
 */
export function portalPunchMarkMaterial(): THREE.MeshBasicMaterial {
  if (!markMaterial) {
    const m = invisible();
    m.depthWrite = false;
    m.depthTest = true;
    m.stencilWrite = true;
    m.stencilWriteMask = PORTAL_PUNCH_STENCIL_BIT;
    m.stencilRef = PORTAL_PUNCH_STENCIL_BIT;
    m.stencilFunc = THREE.AlwaysStencilFunc;
    m.stencilZPass = THREE.ReplaceStencilOp;
    markMaterial = markSharedMaterial(m);
  }
  return markMaterial;
}

/**
 * Punch pass 2: on the marked pixels, write the far-plane depth
 * (DEPTHTEST_ALWAYS, depth write, z = PORTAL_PUNCH_D3D_Z). No colour.
 */
export function portalPunchEraseMaterial(): THREE.MeshBasicMaterial {
  if (!eraseMaterial) {
    const m = invisible();
    m.depthWrite = true;
    m.depthTest = true;
    m.depthFunc = THREE.AlwaysDepth; // DEPTHTEST_ALWAYS
    m.stencilWrite = true; // three enables the stencil test only with this set
    m.stencilWriteMask = 0;
    m.stencilRef = PORTAL_PUNCH_STENCIL_BIT;
    m.stencilFuncMask = PORTAL_PUNCH_STENCIL_BIT;
    m.stencilFunc = THREE.EqualStencilFunc;
    m.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        `#include <project_vertex>\n\tgl_Position.z = ${PORTAL_PUNCH_NDC_Z.toFixed(8)} * gl_Position.w;`,
      );
    };
    m.customProgramCacheKey = () => 'portal-punch-erase';
    eraseMaterial = markSharedMaterial(m);
  }
  return eraseMaterial;
}
