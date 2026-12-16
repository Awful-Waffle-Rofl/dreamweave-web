/**
 * ViewerLight — the retail "player light" (CORE.17.q).
 *
 * The EoL client attaches one white point light to the player every frame
 * and feeds it into the world's dynamic light list, indoors and out
 * (decompiled acclient, build ac1_sep13 — reference/client-eol):
 *  - `SmartBox::SmartBox` @ ~87494: `viewer_light.type = 0` (point),
 *    `RGBColor::SetColor32(&viewer_light.color, 0xffffffff)`, `cone_angle 360`,
 *    intensity/falloff from the GlobalRegistry floats
 *    `SmartBox.ViewerLightIntensity` ("The intensity of the player light")
 *    and `SmartBox.ViewerLightFalloff` ("The falloff distance of the player
 *    light").
 *  - static initializer `$E260` @ 006e9a70:
 *    `s_fViewerLightIntensity = DEFAULT_GAME_BRIGHTNESS * BASE_GAMMA_MULTIPLIER`
 *    = 0.5f (.rdata @ 0x79b5e4) × 4.5f (.rdata @ 0x79b5e0) = 2.25.
 *    `s_fViewerLightFalloff` is initialised data (.data @ 0x818610) = 10.0f.
 *  - `SmartBox::set_viewer` @ 00452c40: offset (0, 0, 2.0) above the player's
 *    origin when a player exists (0x40000000 = 2.0f), (0, 0, 0) off the bare
 *    viewer otherwise; `Render::add_dynamic_light(&viewer_light, cell, frame)`.
 *  - `PrimD3DRender::config_hardware_light` @ 0059ad30: `Diffuse = color ×
 *    intensity`, `Range = falloff × rangeAdjust` (1.5), attenuation 1/d.
 *
 * It enters the dynamic light LIST everywhere the player goes, but it only
 * reaches the device when the viewer is inside a cell (CORE.17.h.g.c.c.b):
 * `SmartBox::RenderNormalMode` @ 00453aa0 draws an outdoor viewer
 * (`objcell_id & 0xffff < 0x100`) under `Render::useSunlightSet(1)` — the
 * sun as the ONLY active hardware light (`add_active_light(-1, 0)`) — and
 * both reads of `Render::useSunlight` (`RenderDeviceD3D::DrawMeshInternal`
 * @ 0059f360, `D3DPolyRender::SetSurface` @ 0059c4d0) gate the per-object
 * `minimize_object_lighting` pick on `useSunlight == 0`, which only the
 * draw-cell path (`PView::DrawCells` @ 005a4840, interior / SeenOutside
 * viewer cells) sets. So outdoors nothing — the player light included — is
 * point-lit; inside any cell the light is active. `viewerLightActive` is
 * that test. Like every point light it never reaches the landscape
 * (per-vertex sun + ambient only; see RetailLighting `AC_LANDSCAPE`). It
 * replaces the invented camera torch (0xffcc88, 1.5, 40 — main.ts
 * pre-CORE.17.q).
 *
 * C4-lt: the light is the viewer half of the three-free sky lights record (`records/skyLight.ts`, `viewer` and `viewerOn`), not a THREE.PointLight in the scene. main.ts writes its pose
 * and on-flag every frame (`writeViewerLightPose`, `viewerLightForFrame`), GameUI's brightness slider its level (`setViewerLightLevel`), and acgl2's cell frame reads it
 * (`viewerLightToAcgl2`, the DAT-style falloff acgl2 applies the 1.5 range adjust to).
 */
import type { SkyLightsRecord } from '@ac/world-geom/records/skyLight.js';

/** `DEFAULT_GAME_BRIGHTNESS` (acclient.exe .rdata @ 0x79b5e4). */
export const VIEWER_LIGHT_DEFAULT_GAME_BRIGHTNESS = 0.5;
/** `BASE_GAMMA_MULTIPLIER` (acclient.exe .rdata @ 0x79b5e0). */
export const VIEWER_LIGHT_BASE_GAMMA_MULTIPLIER = 4.5;
/** `SmartBox::s_fViewerLightIntensity` default = 0.5 × 4.5. */
export const VIEWER_LIGHT_INTENSITY = VIEWER_LIGHT_DEFAULT_GAME_BRIGHTNESS * VIEWER_LIGHT_BASE_GAMMA_MULTIPLIER;
/** `SmartBox::s_fViewerLightFalloff` default (acclient.exe .data @ 0x818610). */
export const VIEWER_LIGHT_FALLOFF = 10.0;
/** `viewer_light.color` = 0xffffffff. */
export const VIEWER_LIGHT_COLOR = 0xffffff;
/** `SmartBox::set_viewer` — light sits this far above the player origin (AC z-up). */
export const VIEWER_LIGHT_PLAYER_OFFSET_Z = 2.0;

/**
 * `SmartBox::RenderNormalMode`'s viewer test: a cell id whose low word is
 * below 0x100 is outdoors (`useSunlightSet(1)`, sun only); anything else is
 * an env cell drawn with the pool lights active. 0 (no cell) is outdoors.
 */
export function viewerLightActive(viewerCellId: number): boolean {
  return (viewerCellId & 0xffff) >= 0x100;
}

/**
 * Whether the viewer light is on this frame. SmartBox::set_viewer @ 00452c40
 * registers it with `Render::add_dynamic_light(&viewer_light,
 * player->m_position.objcell_id, ...)`: it belongs to the PLAYER's cell and
 * to nothing else. It is therefore on whenever the player stands in an env
 * cell, even if the viewer (camera) is outdoors: that frame draws the
 * landscape under `useSunlightSet(1)` (no pool lights) but the player's
 * cells, seen through the doorway (PView::DrawPortal -> DrawCells @
 * 005a4840), under `useSunlightSet(0)` + `restore_all_lighting`, the pool
 * lights included. Keying it on the camera's cell made the interior go dark
 * the moment the boom passed the doorway (BUG.camera-door-threshold). And it
 * is off for an outdoor player whose camera is back in a doorway: the light
 * is not in the camera's cell, so no cell drawn from there holds it.
 * The light is one scene PointLight, so what keeps it off the landscape pass of that frame is the
 * material class, not this flag: only the cell kinds (envcell, cellobject) run the point-light loop
 * (RetailLighting GLSL_POINT_GUARD); landscape and object materials are sun-only (useSunlightSet(1)).
 * `playerInDungeon`: a dungeon is all env cells.
 */
export function viewerLightOn(playerInDungeon: boolean, playerCellId: number): boolean {
  return playerInDungeon || viewerLightActive(playerCellId);
}

/**
 * main.ts's per-frame answer: the diagnostic override (`__ac.viewerLightOverride`)
 * when set, else viewerLightOn. One function so a test can pin what the frame
 * passes (the player's cell and dungeon flag, never the camera's cell).
 */
export function viewerLightForFrame(override: boolean | null, playerInDungeon: boolean, playerCellId: number): boolean {
  return override ?? viewerLightOn(playerInDungeon, playerCellId);
}

/**
 * Per frame: park the light at the player's origin + 2 m up (Y-up world: AC z is y), or on the bare
 * viewer with no offset when there is no player yet.
 */
export function writeViewerLightPose(
  rec: SkyLightsRecord,
  playerPos: { readonly x: number; readonly y: number; readonly z: number } | null,
  viewerPos: { readonly x: number; readonly y: number; readonly z: number },
): void {
  const v = rec.viewer;
  if (playerPos) { v[0] = playerPos.x; v[1] = playerPos.y + VIEWER_LIGHT_PLAYER_OFFSET_Z; v[2] = playerPos.z; }
  else { v[0] = viewerPos.x; v[1] = viewerPos.y; v[2] = viewerPos.z; }
}

/**
 * main.ts's whole per-frame viewer-light write: the pose (player + 2 m, else the bare viewer) and the on switch
 * (override, else the player's cell decides: `viewerLightForFrame`). One function so a test pins what main.ts writes.
 */
export function writeViewerLight(
  rec: SkyLightsRecord,
  playerPos: { readonly x: number; readonly y: number; readonly z: number } | null,
  viewerPos: { readonly x: number; readonly y: number; readonly z: number },
  override: boolean | null, playerInDungeon: boolean, playerCellId: number,
): void {
  writeViewerLightPose(rec, playerPos, viewerPos);
  rec.viewerOn = viewerLightForFrame(override, playerInDungeon, playerCellId);
}

/** The viewer light's DAT-style level: intensity and falloff (metres). */
export interface ViewerLightLevel {
  intensity: number;
  falloff: number;
}

/**
 * BUG.ac1999-point-light-falloff — the era's viewer light for the brightness slider's b (0..1,
 * EraWorldRules.sliderBrightness). `perBrightness` null (end of retail, the classic eras): the
 * fixed SmartBox.ViewerLightIntensity / Falloff, 2.25 / 10. 1999 (9): SmartBox_SetBrightness
 * @ 0x40df93 stores b·4.5 + b·4.5 and SmartBox_set_viewer @ 0x40e2ad copies it into the light's
 * intensity AND falloff, so 4.5 / 4.5 m at the default b = 0.5.
 */
export function viewerLightLevel(perBrightness: number | null, b: number): ViewerLightLevel {
  if (perBrightness === null) return { intensity: VIEWER_LIGHT_INTENSITY, falloff: VIEWER_LIGHT_FALLOFF };
  const v = perBrightness * b;
  return { intensity: v, falloff: v };
}

/** Apply a level to the viewer light: its intensity and its DAT-style falloff (acgl2 applies retail's 1.5 range adjust). */
export function setViewerLightLevel(rec: SkyLightsRecord, level: ViewerLightLevel): void {
  rec.viewer[6] = level.intensity;
  rec.viewer[7] = level.falloff;
}

/**
 * The viewer light as the acgl2 cell draw takes it (`Acgl2.setViewerLight`): `out` = [x, y, z, r, g, b, intensity, falloff] and the return value is whether it is on this frame.
 */
export function viewerLightToAcgl2(rec: SkyLightsRecord, out: Float64Array): boolean {
  out.set(rec.viewer);
  return rec.viewerOn;
}
