/**
 * VISUAL.landblock-statics-missing-vs-retail - building portal "punch".
 *
 * Retail draws the landscape terrain normally, also under sunken buildings (Xarabydun's dungeon pit, 0x01002bef at 0x934B, sits on terrain that is flat at the pit's
 * rim). When it then draws a building (RenderDeviceD3D::DrawBuilding @ 0059f2a0), the portals-only pass first draws each portal polygon of the building's drawing BSP
 * (BSPPORTAL::portal_draw_portals_only @ 0053d870 -> PView::DrawPortal @ 005a5ab0 -> ConstructView @ 005a59a0, which draws it only while the viewer is on its enterable
 * side) through D3DPolyRender::DrawPortalPolyInternal @ 0059bc90: DEPTHTEST_ALWAYS with depth write on, vertex z = 0.99999899 (the far plane), alpha 0 (invisible).
 * That erases the terrain's depth inside the portal's screen footprint, so the building's cells drawn next (PView::DrawCells @ 005a4840) show through the terrain where
 * the doorway / pit opening is.
 *
 * acgl2 draws that punch itself, from the same polygons (packages/acgl2 `punch` pipeline and program, WorldLoader / CellLib; the rule and constants are
 * @ac/world-geom portalPunch.ts, re-exported below). C3-z deleted three's punch: the mark / erase stencil materials, the overlay stencil mask, the render orders and the
 * triangle-fan meshes, none of which drew anything once three rendered no world.
 *
 * What is left is the hidden, empty group `createPortalPunch` returns for each doorway: LandblockObjectStreamer's `buildingDoorGates` seam still adds a three node per punch
 * and keeps it as the gate's `{ visible }` handle (buildingGates.ts BuildingGate.punch). It holds no geometry. Owner of its removal: the C3-z statics unit (the streamer's
 * makePunch callback: return a plain `{ visible: false }` and drop the `addToScene` / `block.objects.push` of it).
 */
import * as THREE from 'three';

// The pure rule and constants live in @ac/world-geom (shared with the acgl2 renderer); re-exported so existing importers are unchanged.
export { PORTAL_PUNCH_D3D_Z, PORTAL_PUNCH_STENCIL_BIT, retailPortalPunchDrawn } from '@ac/world-geom/portalPunch.js';

interface Vec3 { x: number; y: number; z: number }

/**
 * A gate's punch handle: an empty hidden group, or null when no polygon has 3 vertices (the old build's rule: it made no mesh then). The gate pass shows it while the gate is
 * open; nothing draws it (see the file comment).
 */
export function createPortalPunch(polys: readonly (readonly Vec3[])[]): THREE.Group | null {
  if (!polys.some((poly) => poly.length >= 3)) return null;
  const group = new THREE.Group();
  group.name = 'portal_punch';
  group.visible = false;
  return group;
}
