/**
 * perf/indoor-shadow-skip: the sun shadow pass draws nothing the final image can show while an indoor frame has no landscape.
 *
 * The caster pass (pass.ts) draws two depth maps of every caster near the camera, once a frame, before the world draw. The receivers that read them are the
 * `landscape` and `object` kinds only (receiver.ts): retail's sun never reaches a cell, so the viewer's own cells (`envcell`) and what stands in them
 * (`cellobject`) never sample a map. Inside a surface building the indoor view (scene/IndoorView.ts) draws the landscape backdrop only while an outside
 * portal of the viewer's cells is in view (or the near plane leaves the eye's cell); a frame without it draws the cell pass alone, so every receiver
 * kind is out of the frame and the maps would be filled for nobody. The tent at compass 120 (no doorway in the frustum) ran about 265 depth draws a frame
 * into maps no pixel read (shadows.off: -1.4 ms [-1.75, -0.8] work, GPU median 7.90 -> 5.89 ms, perf-lab 2026-12-10).
 *
 * Skipping is the same state as the gate being off at night or in a dungeon: no map is drawn, the receiver is off (`dwShOn` 0, the scaffold takes the retail
 * line), and the far cascade is flagged to redraw at once, so the first frame back draws BOTH cascades fresh from that frame's camera (no stale map is ever
 * read, so there is no flicker on the way back; a doorway sweeping into view costs one frame with the far cascade drawn off its every-4th cadence).
 *
 * The one case a map WAS read in such a frame: a cell-pass object whose material is in retail's delayed clip / alpha list stays on the `object` kind (RetailLighting
 * drawsFromDelayedList: it draws after DrawCells restored the sun), so it was a receiver inside a cell and its sun term flipped between shadowed (a doorway in view, pass on)
 * and unshadowed (pass skipped) as a doorway entered or left the frame. Those materials now take a cell variant that never carries the `shadows` step (RetailLighting
 * cellObjectVariantOf, the step's `skipsCellDelayed`), so they are unshadowed sun in every frame and the skip cannot change a pixel. Retail has no shadow maps.
 *
 * The switch is the DreamWeave edition's default ON (`?shadowindoorskip=0` off; `gfxDebug.set('shadowIndoorSkip', false)` for a live A/B; config.json
 * `"shadowIndoorSkip": false` turns it off for a whole deployment, like the sibling indoor stages). The upstream edition keeps the pass as it was.
 */
import type * as THREE from 'three';
import { backdropVisible, backdropVisibleMemo, type IndoorViewContext } from '../../../scene/IndoorView.js';
import { shadowIndoorSkipConfigOff } from '../../edition.js';
import { pagePerfSwitch } from '../../perf/perfSwitch.js';

export const SHADOW_INDOOR_SKIP_DREAMWEAVE_DEFAULT = true;
const shadowIndoorSkipPage = pagePerfSwitch('shadowindoorskip', SHADOW_INDOOR_SKIP_DREAMWEAVE_DEFAULT);
/**
 * The page switch under the deployment kill switch: config.json `"shadowIndoorSkip": false` (DreamWeave edition only, handed over by setEdition) turns the skip off for every player,
 * whatever the URL says; `?shadowindoorskip=0` turns it off on every build; `=1` is honoured only where URL overrides are (perfSwitch.ts).
 */
export const shadowIndoorSkipOn: () => boolean = () => !shadowIndoorSkipConfigOff() && shadowIndoorSkipPage();

/** The gfxDebug switch name (gfxDebug.set(name, on)); the report is `info().shadows.indoorSkip`. */
export const SHADOW_INDOOR_SKIP_DEBUG_SWITCH = 'shadowIndoorSkip';

/**
 * Whether this frame's pass is skipped for want of a receiver: the switch is on and no outdoor surface is in view. `outdoorSurfacesInView` is the (costly) env
 * question, asked only after the switch is known to be on.
 */
export function indoorShadowSkip(enabled: boolean, outdoorSurfacesInView: () => boolean): boolean {
  return enabled && !outdoorSurfacesInView();
}

/**
 * Whether the indoor view the scene manager holds draws the landscape backdrop this frame, by the very test renderIndoorView applies (scene/IndoorView.ts backdropVisible, on the same
 * context and camera), or null with no indoor view. The env's `outdoorSurfacesInView` reads it off the `sceneManager` source main.ts already hands `createGfxWorldEnv`, so there is no
 * separate wiring line to lose. With the scene manager's render counter the answer is shared with renderIndoorView's own ask (backdropVisibleMemo), so the test runs once a frame. The
 * camera's matrices must be current when it is called (the shadow gate updates them first).
 */
export function indoorBackdropOf(
  sm: { readonly indoorView?: IndoorViewContext | null; readonly camera?: THREE.Camera | null; readonly renderSerial?: number } | null | undefined,
): boolean | null {
  if (!sm) return null;
  const view = sm.indoorView, cam = sm.camera;
  if (!view || !cam) return null;
  return sm.renderSerial === undefined ? backdropVisible(cam, view) : backdropVisibleMemo(cam, view, sm.renderSerial);
}
