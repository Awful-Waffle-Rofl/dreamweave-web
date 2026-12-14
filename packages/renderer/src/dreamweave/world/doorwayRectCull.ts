/**
 * DreamWeave perf (interior draws, design: docs/superpowers/specs/2026-12-03-doorway-rect-cull-design.md):
 * skip the draw of a building cell's WALL meshes (its `cellGeometry` meshes: floor, walls, ceiling) when they
 * cannot write a single pixel this frame.
 *
 * Why no pixel changes. An outdoor-seen building cell whose doorway gate has a complete punch is held to the
 * punched pixels (world/buildingCells.ts SurfaceCellClip -> world/PortalPunch.ts setCellStencilClip): its wall
 * materials carry an Equal stencil test on PORTAL_PUNCH_STENCIL_BIT and write no stencil. Outside the indoor
 * view every world draw starts from a stencil cleared to 0 (three's autoClear), and the only draw that sets
 * that bit is a punch's mark pass. So such a wall writes colour, depth or stencil ONLY on a pixel some visible
 * punch's triangles cover. The bit is SHARED by every punch, so the test is against the union of every visible
 * punch's screen rectangle, not the cell's own doorway, and includes punches whose gate is incomplete (they
 * still mark the bit). A wall mesh is hidden only when:
 *   - every material of it carries that stencil clip (read from the material itself, the state GL receives)
 *     and none can write stencil (writesStencil: a wall that could would change what every later draw tests,
 *     the terrain overlays' NotEqual test included, so it is kept);
 *   - all 8 corners of its world bounding box are in front of the camera (clip w > BOX_MIN_W), so the box's
 *     screen rectangle bounds its projection;
 *   - that rectangle misses every punch rectangle widened by DOORWAY_CULL_MARGIN_NDC (raster snapping,
 *     float32 against float64, MSAA sample positions).
 * Punch rectangles are cut at the eye (w >= PUNCH_MIN_W) and never at the screen sides or the near plane, and a
 * zero-area rectangle (a doorway seen edge-on) is kept: both only grow the union. A visible punch whose
 * geometry cannot be read disables the cull for the frame. When unsure, keep the wall.
 *
 * Not valid on indoor-view frames (IndoorView.ts clears the stencil to the punch bit: every wall passes), with
 * the doorway clip off, or without a stencil buffer (the stencil test then always passes): the caller passes
 * `enabled` false there and every hidden mesh is restored. The furniture in a cell is never touched (it is not
 * clipped). Hidden state persists between frames (a pixel A/B calls SceneManager.render directly); each update
 * re-decides every mesh and restores the ones no longer culled.
 *
 * Furniture (dreamweave/world/furnitureClip.ts): a furniture mesh whose next draw is held to the punch bit (its
 * cell clipped, the furniture clip on) is culled by the same rule, from its world bounding sphere's box (the
 * instance pools keep an InstancedMesh's sphere over its instances current; its matrices are brought up to date
 * first, as animated stabs move). Two differences from the walls: the hide lasts ONE draw (`afterRender` restores it,
 * because the instance pools and the degrade levels own furniture visibility and write it between frames), and a mesh
 * that casts a sun shadow is handled by the caster rule below.
 *
 * Server objects (dreamweave/world/objectClip.ts): a part of an object held to the punch (it stands in a clipped
 * cell, the object clip on) is culled the same way as furniture, for one draw, from its own sphere; skinned parts are
 * kept. Only parts are hidden, never the object's root, whose `visible` the light
 * carrier reads (effects/ObjectLights.ts:104-106) and ServerObjectManager.applyVisibility owns.
 *
 * Doorway flood (dreamweave/world/doorwayFlood.ts, `?doorwayflood=`, acDebug.setDoorwayFlood; on by default in the DreamWeave edition, `?doorwayflood=0` turns it off). The union above
 * tests every wall, furniture mesh and object part against EVERY open punch, so a room the retail portal walk would never
 * reach still goes down the draw list whenever it overlaps ANY doorway on screen. With the flood on, each open gate with a
 * complete punch is walked from its doorway through its own cells (retail PView::DrawPortal -> ConstructView), and a wall is
 * tested against its own room's rectangles only, a furniture mesh or object part against its own room's plus those of the
 * rooms sharing a cell portal with it (an object can straddle two), an object part against every room its gate reaches. A cell the flood has no answer for (the block's cell
 * data is not loaded, or its gate has no outside opening facing the camera) is tested against the union, as before. Every
 * flood rectangle is inside its gate's punch rectangle, so the flood only culls more, never less; the first-draw guard, the
 * one-draw hides, the caster list and the release on indoor frames are unchanged, and `floodCulled` counts what the flood
 * hid that the union kept. `dry` computes the same decisions and hides nothing: each mesh the flood WOULD hide is tagged
 * userData.dwWouldCull (cleared after the draw), which tools/visibility-census.ts --fail-on-false-cull reads as its oracle.
 *
 * Doorway occlusion (design: docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md; both rules on by default in the DreamWeave edition; `?doorclose=0` and `?doorwayquery=0` turn them off). A gate can be DEAD for
 * this frame, and a dead gate contributes no rectangle to the union and no flood seed, so the cells only it reaches cull like any wall
 * no punch covers. Rule 1, `?doorclose=` (dreamweave/world/doorwayDoors.ts): every door paired with the gate is closed, opaque and
 * together they cover its doorway. The punch STAYS drawn and the door's own parts are never culled, because the door is a server object
 * held to the punch (objectClip.ts) and draws only through it; what goes is every wall, furniture mesh and other object part behind it.
 * Rule 2, `?doorwayquery=` (dreamweave/world/doorwayQuery.ts): an occlusion query on the doorway's mark draw (and with
 * `?doorwayqueryproxy=1` on a late proxy draw) answered zero twice in a row; its erase draw is hidden too (it can mark nothing). Each
 * rule has a dry mode (`?doorclosedry=`, `?doorwayquerydry=`) that hides nothing and tags what the rule WOULD hide (userData.dwWouldCull)
 * for the census oracle. A mesh is tagged when the configuration with every rule on or dry culls it and the one with only the rules
 * that are on does not. With no rule dry the two configurations are one.
 *
 * Casters (`cullCasters`, `?cullcasters=0` and acDebug.setCullCasters(false) restore the old rule). The sun shadow
 * pass reads `visible`, so a furniture mesh or object part with `castShadow` used to be kept whenever the pass could
 * draw (gfx/shadows/live.ts; `castShadow` alone lingers after shadows leave the effects, so it is not the test). Every
 * clipped part carries castShadow, so that kept most of the doorway-held parts (about 300 of 580 object draws at the
 * town view). With the rule on, a caster is culled like any other part and listed in `cullHiddenCasters`: the pass
 * (gfx/shadows/pass.ts drawMaps, deleted in C7: acgl2 draws its casters from its own rows) showed the list for its cascades and hid it again, so the shadows are unchanged and
 * only the world draw loses the draw. That is correct only inside one window, main.ts's per-frame order: this
 * update, then sceneManager.render() (the caster pass runs inside it, ahead of the world draw), then afterRender
 * (which empties the list). A caller that renders the pass outside that window sees an empty list and draws nothing
 * extra; one that hides a caster for a draw without listing it drops its shadow. The list is emptied in `afterRender`
 * only: `release` and `releaseAfterFailure` both end in it, as does the start of every `update`.
 *
 * Planes, the second stage (`?doorwayplanes=`, acDebug.setDoorwayPlanes, on by default in DreamWeave since the owner's ruling after the PR #312 live proof; dreamweave/world/portalViews.ts; design: dw-web-r1-bh-design.md). Stage 1 above is a
 * rectangle-against-rectangle test with a keep-everything answer for a bound at or behind the eye. Stage 2 runs ONLY on the walls, furniture meshes and object parts stage 1 KEPT
 * (so it can only ever cull a subset of what stage 1 keeps, and the first-draw guard, the one-draw hides and the caster list are the stage-1 paths unchanged): it tests the
 * mesh's true bound (a wall's 8 world corners, a part's world sphere) against each opening as world half-spaces, padded by the same margin. The openings, any one of which
 * proves the mesh unseen: the flood's room rectangles for its cell and scope (when the flood has an answer for it), and the punch TRIANGLES of the union (each a tighter
 * region than its bounding rectangle). A bound at or behind the eye is resolved here (`planesBehindResolved` counts the ones stage 1 could not bound that stage 2
 * culls). `?doorwayplanesdry=1` computes the same verdicts and hides nothing: what the live rule would hide is tagged userData.dwWouldCull (cleared after the draw), exactly.
 * Step 0 of the same design: every mesh kept is counted under the reason it was kept (`keep`, acDebug.doorwayKeepReasons).
 */
import * as THREE from 'three';
import { PORTAL_PUNCH_STENCIL_BIT, portalPunchProxyMaterial, PORTAL_PUNCH_PROXY_RENDER_ORDER } from '../../world/PortalPunch.js';
import { doorwayCullConfigOff, doorwayPlanesConfigOff } from '../edition.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import { furnitureClipped, objectClipCellOf, objectPartClipped } from './furnitureClip.js';
import { objectClipRoots } from './objectClip.js';
import { casterShadowsLive, cullHiddenCasters, sunShadowsLive, threeOffOn } from '../gfx/shadows/live.js';
import type { CellPortalData } from '../../scene/IndoorView.js';
import { DoorwayFlood, floodViewOf, rectMeetsAny, roomRectsFor, type BlockFlood, type FloodEye, type FloodGateInput, type FloodRect } from './doorwayFlood.js';
import { DoorTracker, gateFootprint, type DoorProbe, type GateFootprint } from './doorwayDoors.js';
import { DoorwayQueries, cameraCut } from './doorwayQuery.js';
import { PortalViews } from './portalViews.js';

/** Widening of each punch rectangle, NDC units (0.02 = 1% of the half-width: about 16 px at 1568 wide). */
export const DOORWAY_CULL_MARGIN_NDC = 0.02;
/** Clip w a punch polygon is cut at (the GPU cuts at the near plane, farther out: this only grows the rect). */
const PUNCH_MIN_W = 1e-5;
/** A wall box corner at or under this clip w is at or behind the eye: the wall is kept. */
const BOX_MIN_W = 1e-4;
/** userData key: the update epoch that hid this mesh. */
const CULLED_KEY = 'dwDoorwayCullEpoch';
/** userData key on every mesh the cull hides (tools/probe-doorway-cull-ab.ts locates through it). */
export const DOORWAY_CULLED_KEY = CULLED_KEY;

/** The DreamWeave edition's default: on. `?doorwaycull=0` is the master kill switch (it takes the doorway walk and both occlusion rules down with the cull), and so is config.json `"doorwayCull": false`. */
export const DOORWAY_CULL_DREAMWEAVE_DEFAULT = true;
const doorwayCullPage: () => boolean = pagePerfSwitch('doorwaycull', DOORWAY_CULL_DREAMWEAVE_DEFAULT);
/**
 * The master switch: `?doorwaycull=` (off with `=0` on every build; off in the upstream edition) and config.json `doorwayCull: false` (edition.ts, via `setEdition`). Off, the cull releases everything every frame
 * (doorwayCullEnabled: `switchOn` is this and the acDebug toggle), so the union cull, the doorway walk, rule 1 and rule 2 all stop whatever their own switches or overrides say.
 */
export const doorwayCullOn: () => boolean = () => !doorwayCullConfigOff() && doorwayCullPage();

/** The DreamWeave edition's default: on (perf-lab candidate doorway-cull-casters). `?cullcasters=0` restores the keep-casters rule. */
export const CULL_CASTERS_DREAMWEAVE_DEFAULT = true;
/** `?cullcasters=`: cull clipped furniture and object parts that cast a sun shadow, the shadow pass drawing them from `cullHiddenCasters`. */
export const cullCastersOn: () => boolean = pagePerfSwitch('cullcasters', CULL_CASTERS_DREAMWEAVE_DEFAULT);

/** Whether casters are culled: the page switch (`?cullcasters=`) and the acDebug.setCullCasters toggle must both be on. */
export function cullCastersInput(pageSwitch: boolean, debugOn: boolean): boolean {
  return pageSwitch && debugOn;
}

/**
 * acDebug.setCullCasters(on?) as a decision: no argument reports only (the toggle is unchanged and nothing is re-applied);
 * a value sets the toggle and asks for the cull to be re-applied at once (a pixel A/B calls sceneManager.render directly).
 */
export function cullCastersToggle(current: boolean, on: boolean | undefined): { next: boolean; reapply: boolean } {
  return on === undefined ? { next: current, reapply: false } : { next: !!on, reapply: true };
}

/** The DreamWeave edition's default: on (owner ruling 2026-12-06 after the night timing). `?doorwayflood=0` is the kill switch. */
export const DOORWAY_FLOOD_DREAMWEAVE_DEFAULT = true;
/** `?doorwayflood=`: test each room against the rectangles of the retail portal walk through its own doorway (dreamweave/world/doorwayFlood.ts). */
const doorwayFloodPage: () => boolean = pagePerfSwitch('doorwayflood', DOORWAY_FLOOD_DREAMWEAVE_DEFAULT);
export const doorwayFloodOn: () => boolean = () => doorwayCullOn() && doorwayFloodPage();
/** `?doorwayflooddry=1`: with the flood on, compute and tag (userData.dwWouldCull) but hide nothing: the census's dry-run oracle (tools/visibility-census.ts --fail-on-false-cull --param doorwayflood=1 --param doorwayflooddry=1). Off by default. */
export const doorwayFloodDryOn: () => boolean = pagePerfSwitch('doorwayflooddry', false);
/** userData key a dry-run flood sets on every mesh it would hide (tools/visibility-census.ts reads it). */
export const DOORWAY_WOULD_CULL_KEY = 'dwWouldCull';
/** Set with the tag on a shadow caster the real cull hides for the world draw and hands to the shadow pass (cullHiddenCasters): the census excuses its shadow-pass samples, never its main-pass ones. */
export const DOORWAY_WOULD_CULL_CASTER_KEPT_KEY = 'dwWouldCullCasterKept';

export type DoorwayFloodMode = 'off' | 'on' | 'dry';

/** The planes stage's default in the DreamWeave edition: on (owner ruling after the PR #312 live proof; the upstream edition's is off). `?doorwayplanes=0` and config.json `"doorwayPlanes": false` turn it off. */
export const DOORWAY_PLANES_DREAMWEAVE_DEFAULT = true;
/**
 * `?doorwayplanes=`: the second stage (dreamweave/world/portalViews.ts) culls what the rectangle stage kept. Under the master `?doorwaycull=` switch: `=0` there turns it off too.
 * config.json `"doorwayPlanes": false` (edition.ts, via `setEdition`) is its own deployment kill switch: off for everyone whatever the URL says, the rest of the cull untouched.
 */
const doorwayPlanesPage: () => boolean = pagePerfSwitch('doorwayplanes', DOORWAY_PLANES_DREAMWEAVE_DEFAULT);
export const doorwayPlanesOn: () => boolean = () => doorwayCullOn() && !doorwayPlanesConfigOff() && doorwayPlanesPage();
/** `?doorwayplanesdry=1`: with the planes stage on, tag (userData.dwWouldCull) exactly what it would hide and hide nothing. Off by default.
 * Preconditions (review 312b F2): in the DreamWeave edition the stage is on by default, so the dry switch alone works there; in the upstream edition it is off by default, so `doorwayplanes=1` is needed as well.
 * A `=1` of either switch is honoured only where URL overrides are on (dev server or `VITE_ACJS_URL_OVERRIDES=1`); a production build ignores it.
 * `?doorwayplanes=0`, `?doorwaycull=0` and config.json `"doorwayPlanes": false` make the dry switch inert (the stage is off, nothing is tagged).
 * Oracle recipe: visibility-census --fail-on-false-cull --param doorwayflood=1 --param doorwayflooddry=1 --param doorwayplanesdry=1. */
export const doorwayPlanesDryOn: () => boolean = pagePerfSwitch('doorwayplanesdry', false);

/**
 * The flood's mode from what main.ts reads: acDebug.setDoorwayFlood's override wins when set (null follows the page switch, so a perf
 * tool can turn the flood on (or off) in a session whatever the page was opened with), and `dry` only changes an ON flood.
 */
export function doorwayFloodMode(pageSwitch: boolean, debugOverride: boolean | null, dry: boolean): DoorwayFloodMode {
  const on = debugOverride ?? pageSwitch;
  return !on ? 'off' : dry ? 'dry' : 'on';
}

/** `?doorclose=`: a closed, opaque door blocks the doorway it stands in (dreamweave/world/doorwayDoors.ts). On by default in the DreamWeave edition (owner ruling 2026-12-06); `?doorclose=0` is the kill switch. */
export const DOOR_CLOSE_DREAMWEAVE_DEFAULT = true;
const doorClosePage: () => boolean = pagePerfSwitch('doorclose', DOOR_CLOSE_DREAMWEAVE_DEFAULT);
export const doorCloseOn: () => boolean = () => doorwayCullOn() && doorClosePage();
/** `?doorclosedry=1`: with the rule on, tag what it would hide (userData.dwWouldCull) and hide nothing. */
export const doorCloseDryOn: () => boolean = pagePerfSwitch('doorclosedry', false);
/** `?doorwayquery=`: a doorway whose mark draw reads zero samples twice in a row opens nothing (dreamweave/world/doorwayQuery.ts). On by default in the DreamWeave edition (owner ruling 2026-12-06); `?doorwayquery=0` is the kill switch. */
export const DOORWAY_QUERY_DREAMWEAVE_DEFAULT = true;
const doorwayQueryPage: () => boolean = pagePerfSwitch('doorwayquery', DOORWAY_QUERY_DREAMWEAVE_DEFAULT);
export const doorwayQueryOn: () => boolean = () => doorwayCullOn() && doorwayQueryPage();
/** `?doorwayquerydry=1`: with the rule on, tag and hide nothing. */
export const doorwayQueryDryOn: () => boolean = pagePerfSwitch('doorwayquerydry', false);
/** `?doorwayqueryproxy=1`: with the query rule on, also a late proxy draw per visible doorway (catches a doorway hidden behind a building). Off by default. */
export const doorwayQueryProxyOn: () => boolean = pagePerfSwitch('doorwayqueryproxy', false);
/** `?doorwayquerysuspend=1`: the doorway queries issue and read nothing (their states stay as they are), for a tool that needs the occlusion-query slot. Off by default; the manager also suspends itself while another tool has wrapped the renderer's draw call (doorwayQuery.ts). */
export const doorwayQuerySuspendOn: () => boolean = pagePerfSwitch('doorwayquerysuspend', false);

/** One rule's mode: the debug override wins when set (null follows the page switch), and `dry` only changes an ON rule. */
export function ruleMode(pageSwitch: boolean, debugOverride: boolean | null, dry: boolean): DoorwayFloodMode {
  return doorwayFloodMode(pageSwitch, debugOverride, dry);
}

/** One occlusion rule's switches (main.ts reads them each frame). */
export interface RuleInputs { pageSwitch: boolean; debugOverride: boolean | null; dry: boolean }

/** What main.ts hands the cull for the two occlusion rules each frame. */
export interface DoorwayOcclusionInputs {
  /** Rule 1: closed doors block their doorway. */
  close: RuleInputs;
  /** Rule 2: doorways the camera cannot see open nothing. */
  query: RuleInputs;
  /** `?doorwayqueryproxy=` (the page switch): also a late proxy draw per doorway. */
  proxy: boolean;
  /** ServerObjectManager.collectDoors: clears `out` and fills it with every door. Null: no doors (rule 1 is off). */
  doors: ((out: DoorProbe[]) => void) | null;
  /** The occlusion-query manager (main.ts owns it, built on the renderer's context); null: rule 2 is off. */
  queries: DoorwayQueries | null;
}

const OFF_RULE: RuleInputs = Object.freeze({ pageSwitch: false, debugOverride: null, dry: false });
/** Both rules off: what a caller that does not run them passes. */
export const DOORWAY_OCCLUSION_OFF: DoorwayOcclusionInputs = Object.freeze({ close: OFF_RULE, query: OFF_RULE, proxy: false, doors: null, queries: null });

/** The planes stage off: what a caller that does not run it passes. */
export const DOORWAY_PLANES_OFF: RuleInputs = OFF_RULE;

/** What main.ts hands the cull for the flood each frame. */
export interface DoorwayFloodInputs {
  /** doorwayFloodOn() (the page switch). */
  pageSwitch: boolean;
  /** The acDebug.setDoorwayFlood override: null follows the page switch. */
  debugOverride: boolean | null;
  /** acDebug.setDoorwayFlood(on, true): compute and tag, hide nothing. */
  dry: boolean;
  /** EnvCellRenderer.getCellCollisionData; null when the renderer is not up (the flood is off then). */
  cellData: ((cellId: number) => CellPortalData | null) | null;
  /** LandblockObjectStreamer.surfaceCellGeneration: the cached graphs are rebuilt when it changes. */
  generation: number;
}

/** The flood switched off with no cell data: what a caller that does not run the flood passes. */
export const DOORWAY_FLOOD_OFF: DoorwayFloodInputs = Object.freeze({ pageSwitch: false, debugOverride: null, dry: false, cellData: null, generation: 0 });

/** A doorway gate as the cull reads it (world/buildingCells.ts BuildingGate: the punch is PortalPunch's group). */
export interface DoorwayCullGate {
  punch?: { visible: boolean } | null;
  /** The gate's stab cells (interior cell indices): what the flood walks. Absent: the gate has no flood. */
  cells?: readonly number[];
  /** The punch covers every doorway polygon of the gate: only such a gate seeds a flood. */
  punchComplete?: boolean;
}
/** One registered block (buildingCells.ts SurfaceCellBlock): its cell groups and doorway gates. */
export interface DoorwayCullBlock { meshes: ReadonlyMap<number, THREE.Object3D>; gates?: readonly DoorwayCullGate[] }

/** The conditions under which a frame may cull (main.ts computes them; all must hold). */
export interface DoorwayCullConditions {
  /** doorwayCullOn() and the acDebug toggle. */
  switchOn: boolean;
  /** The doorway clip is on (main.ts surfaceCellClipEnabled). */
  clipEnabled: boolean;
  /** The landscape (and so every punch) draws (LandblockObjectStreamer.landscapeVisible). */
  landscapeVisible: boolean;
  /** This frame draws the indoor view (SceneManager.indoorView !== null). */
  indoorView: boolean;
  /** The drawing buffer has a stencil buffer. */
  stencil: boolean;
}

/** What main.ts reads each frame for the conditions (doorwayCullConditions assembles them; tested on its own). */
export interface DoorwayCullInputs {
  /** doorwayCullOn() (the page switch). */
  pageSwitch: boolean;
  /** The acDebug.setDoorwayRectCull A/B toggle. */
  debugOn: boolean;
  /** main.ts surfaceCellClipEnabled. */
  clipEnabled: boolean;
  /** LandblockObjectStreamer.landscapeVisible. */
  landscapeVisible: boolean;
  /** SceneManager.indoorView: non-null on a frame that draws the indoor view. */
  indoorView: unknown;
  /** SceneManager.renderer. */
  renderer: Parameters<typeof rendererHasStencil>[0];
}

/**
 * What main.ts's applyDoorwayRectCull hands runDoorwayRectCull: the conditions' inputs plus the caster rule's two switches. Both are required, so a caller
 * that drops one is a type error (tsc is the only gate on main.ts's call: the hygiene ratchet bans a test that reads main.ts).
 */
export interface RunDoorwayCullInputs extends DoorwayCullInputs {
  /** cullCastersOn() (the page switch). */
  cullCastersPage: boolean;
  /** The acDebug.setCullCasters toggle. */
  cullCastersDebug: boolean;
  /** The doorway flood's switches (dreamweave/world/doorwayFlood.ts). */
  flood: DoorwayFloodInputs;
  /** The two occlusion rules' switches and sources (dreamweave/world/doorwayDoors.ts, doorwayQuery.ts). */
  occlusion: DoorwayOcclusionInputs;
  /** The planes stage's switches (`?doorwayplanes=` under the master, acDebug.setDoorwayPlanes, `?doorwayplanesdry=`): `pageSwitch` is doorwayPlanesOn(). Use DOORWAY_PLANES_OFF for none. */
  planes: RuleInputs;
}

/** The conditions main.ts's applyDoorwayRectCull passes to doorwayCullEnabled, from what it reads. */
export function doorwayCullConditions(i: DoorwayCullInputs): DoorwayCullConditions {
  return {
    switchOn: i.pageSwitch && i.debugOn,
    clipEnabled: i.clipEnabled,
    landscapeVisible: i.landscapeVisible,
    indoorView: i.indoorView !== null && i.indoorView !== undefined,
    stencil: rendererHasStencil(i.renderer),
  };
}

export function doorwayCullEnabled(c: DoorwayCullConditions): boolean {
  return c.switchOn && c.clipEnabled && c.landscapeVisible && !c.indoorView && c.stencil;
}

const stencilChecked = new WeakMap<object, boolean>();
/** Whether the renderer's context has a stencil buffer (cached per renderer; false when it cannot be read). */
export function rendererHasStencil(renderer: { getContext(): { getContextAttributes(): { stencil?: boolean } | null } } | null | undefined): boolean {
  if (!renderer) return false;
  const known = stencilChecked.get(renderer);
  if (known !== undefined) return known;
  let has = false;
  try { has = renderer.getContext().getContextAttributes()?.stencil === true; } catch { has = false; }
  // Only a positive answer is cached: a lost context answers null, and the next frame asks again.
  if (has) stencilChecked.set(renderer, true);
  return has;
}

/**
 * Whether every material of the mesh draws only where PORTAL_PUNCH_STENCIL_BIT is set (Equal test, ref and mask hold
 * the bit). A RELEASED cell (setCellStencilClip(cell, false)) keeps the Equal func, ref and mask on its materials and
 * only clears stencilWrite, which turns three's stencil test off: the stencilWrite check is what keeps such a wall
 * (it draws everywhere) from being culled.
 */
export function wallMeshClipped(mesh: THREE.Mesh): boolean {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  if (mats.length === 0) return false;
  for (const m of mats) {
    if (!m || !m.stencilWrite || m.stencilFunc !== THREE.EqualStencilFunc) return false;
    if ((m.stencilFuncMask & PORTAL_PUNCH_STENCIL_BIT) === 0 || (m.stencilRef & PORTAL_PUNCH_STENCIL_BIT) === 0) return false;
    if (writesStencil(m)) return false;
  }
  return true;
}

/**
 * Whether a draw in this material can change the stencil buffer: a nonzero write mask with any op other than Keep.
 * A wall that can is never culled, because removing its draw would change the stencil every later draw tests
 * (setCellStencilClip walls never can: write mask 0).
 */
export function writesStencil(m: THREE.Material): boolean {
  if (!m.stencilWrite || (m.stencilWriteMask & 0xff) === 0) return false;
  return m.stencilFail !== THREE.KeepStencilOp || m.stencilZFail !== THREE.KeepStencilOp || m.stencilZPass !== THREE.KeepStencilOp;
}

/** A screen rectangle in NDC. */
export interface NdcRect { x0: number; y0: number; x1: number; y1: number }

export interface DoorwayCullStats {
  /** Visible punches read this update. */
  punches: number;
  /** Punch triangle rectangles in the union. */
  rects: number;
  /** Wall meshes of drawn cells that are stencil-clipped. */
  clippedMeshes: number;
  /** Clipped wall meshes kept because a box corner is at or behind the eye. */
  keptBehind: number;
  /** Clipped wall meshes kept because their box rectangle meets the widened union. */
  keptOverlap: number;
  /** Clipped wall meshes, furniture and object parts kept because three has not drawn them yet (their first draw uploads them). */
  keptFirstDraw: number;
  /** Wall meshes hidden by this update. */
  culled: number;
  /** True when the update culled nothing because a visible punch could not be read. */
  unreadablePunch: boolean;
  /** Clipped furniture meshes considered, and those hidden for this draw. */
  furnitureClipped: number;
  furnitureCulled: number;
  /** Clipped server-object parts considered, and those hidden for this draw. */
  objectPartsClipped: number;
  objectPartsCulled: number;
  /** The flood: meshes (walls, furniture, object parts) it hid that the union of every punch kept. In a dry run, the ones it WOULD hide (tagged, drawn). */
  floodCulled: number;
  /** The flood's gates walked, those that fell back to the union, and the rooms it reached. */
  floodGates: number;
  floodFallbackGates: number;
  floodRooms: number;
  /** The flood ran in dry mode this update. */
  floodDry: boolean;
  /** Doors read, doors whose hysteresis says closed, doors paired with a gate, closed doors that are see-through, and gates a door blocks (rule 1). */
  doors: number;
  doorsClosed: number;
  doorsPaired: number;
  doorsSeeThrough: number;
  doorBlockedGates: number;
  /** Rule 2: doorways tracked by a query, hidden by their answers, and hidden by the proxy's. */
  queryGates: number;
  queryHiddenGates: number;
  queryProxyHiddenGates: number;
  /** Erase draws hidden for this draw (rule 2 on). */
  erasesHidden: number;
  /** Meshes a dry run tagged dwWouldCull this update (all rules). */
  tagged: number;
  /** Clipped furniture meshes / object parts kept because the bound is unusable (no sphere) or a corner of its box is at or behind the eye (stage 1 keeps both silently; walls count `keptBehind`). */
  furnitureKeptBehind: number;
  objectPartsKeptBehind: number;
  /**
   * The planes stage (dreamweave/world/portalViews.ts): meshes (walls, furniture, parts) it hid that stage 1 kept, a subset of the `culled` counters; in dry mode, the ones it WOULD hide (tagged, drawn).
   * `planesBehindResolved` is the part of them stage 1 could not bound (a corner at or behind the eye) and kept regardless.
   */
  planesCulled: number;
  planesBehindResolved: number;
  /** The planes stage ran in dry mode this update. */
  planesDry: boolean;
  /** Punch triangles the planes stage holds as openings (the actual configuration's): equals `rects` while the stage is on or dry, 0 while it is off. */
  planesOpenings: number;
  /** Visible punches the rules left drawn / gates dead under the rules that are ON (actual) and under those on or dry (would). */
  deadGatesActual: number;
  deadGatesWould: number;
}

const punchTriCache = new WeakMap<object, Float64Array | null>();
const boxCache = new WeakMap<object, Float64Array>();
const tmpV = new THREE.Vector3();
const tmpBox = new THREE.Box3();

/**
 * A punch group's triangles in world space (x, y, z per vertex, 9 per triangle), from its first mesh with a
 * position attribute (the mark and erase passes share one geometry). Null when none can be read. Cached: a punch
 * is built once in world coordinates and never moves.
 */
export function punchWorldTriangles(punch: object): Float64Array | null {
  if (punchTriCache.has(punch)) return punchTriCache.get(punch)!;
  let out: Float64Array | null = null;
  const children = (punch as Partial<THREE.Object3D>).children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const mesh = child as THREE.Mesh;
      const pos = mesh.isMesh ? mesh.geometry?.getAttribute?.('position') : undefined;
      if (!pos || pos.count < 3) continue;
      const index = mesh.geometry.index;
      const n = index ? index.count : pos.count;
      const triCount = Math.floor(n / 3);
      if (triCount === 0) continue;
      mesh.updateWorldMatrix(true, false);
      out = new Float64Array(triCount * 9);
      for (let i = 0; i < triCount * 3; i++) {
        const vi = index ? index.getX(i) : i;
        tmpV.fromBufferAttribute(pos, vi).applyMatrix4(mesh.matrixWorld);
        out[i * 3] = tmpV.x; out[i * 3 + 1] = tmpV.y; out[i * 3 + 2] = tmpV.z;
      }
      break;
    }
  }
  punchTriCache.set(punch, out);
  return out;
}

/** A wall mesh's world bounding-box corners (8 x (x, y, z)), cached: cell structure is frozen once placed (EnvCellRenderer). */
function wallBoxCorners(mesh: THREE.Mesh): Float64Array | null {
  let c = boxCache.get(mesh);
  if (c) return c;
  const geom = mesh.geometry;
  if (!geom) return null;
  if (!geom.boundingBox) geom.computeBoundingBox();
  const bb = geom.boundingBox;
  if (!bb || bb.isEmpty()) return null;
  tmpBox.copy(bb);
  c = new Float64Array(24);
  for (let i = 0; i < 8; i++) {
    tmpV.set(i & 1 ? tmpBox.max.x : tmpBox.min.x, i & 2 ? tmpBox.max.y : tmpBox.min.y, i & 4 ? tmpBox.max.z : tmpBox.min.z)
      .applyMatrix4(mesh.matrixWorld);
    c[i * 3] = tmpV.x; c[i * 3 + 1] = tmpV.y; c[i * 3 + 2] = tmpV.z;
  }
  boxCache.set(mesh, c);
  return c;
}

// Sutherland-Hodgman scratch for one triangle cut at w >= PUNCH_MIN_W (at most 4 vertices out).
const triIn = new Float64Array(12);
const triOut = new Float64Array(12);

/**
 * The NDC bounding rectangle of a world triangle's part in front of the eye (w >= PUNCH_MIN_W), into `out`.
 * False only when no part is in front. Zero-area results are kept (a doorway seen edge-on: the GPU's float32
 * edge functions may still cover a sample on it).
 */
export function triangleNdcRect(e: ArrayLike<number>, tris: ArrayLike<number>, t: number, out: NdcRect): boolean {
  for (let k = 0; k < 3; k++) {
    const x = tris[t + k * 3], y = tris[t + k * 3 + 1], z = tris[t + k * 3 + 2];
    triIn[k * 4] = e[0] * x + e[4] * y + e[8] * z + e[12];
    triIn[k * 4 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    triIn[k * 4 + 3] = e[3] * x + e[7] * y + e[11] * z + e[15];
  }
  let n = 0;
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    const ax = triIn[i * 4], ay = triIn[i * 4 + 1], aw = triIn[i * 4 + 3];
    const bx = triIn[j * 4], by = triIn[j * 4 + 1], bw = triIn[j * 4 + 3];
    const da = aw - PUNCH_MIN_W, db = bw - PUNCH_MIN_W;
    if (da >= 0) { triOut[n * 4] = ax; triOut[n * 4 + 1] = ay; triOut[n * 4 + 3] = aw; n++; }
    if ((da >= 0) !== (db >= 0)) {
      const s = da / (da - db);
      triOut[n * 4] = ax + (bx - ax) * s; triOut[n * 4 + 1] = ay + (by - ay) * s; triOut[n * 4 + 3] = aw + (bw - aw) * s; n++;
    }
  }
  if (n === 0) return false;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const w = triOut[i * 4 + 3];
    const x = triOut[i * 4] / w, y = triOut[i * 4 + 1] / w;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  out.x0 = x0; out.y0 = y0; out.x1 = x1; out.y1 = y1;
  return true;
}

/**
 * The NDC rectangle of 8 world corners into `out`; false when any corner is at or behind the eye (then the
 * projection of the box is not bounded by the corners' and the caller keeps the mesh).
 */
export function boxNdcRect(e: ArrayLike<number>, corners: ArrayLike<number>, out: NdcRect): boolean {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < 8; i++) {
    const x = corners[i * 3], y = corners[i * 3 + 1], z = corners[i * 3 + 2];
    const w = e[3] * x + e[7] * y + e[11] * z + e[15];
    if (!(w > BOX_MIN_W)) return false;
    const nx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w;
    const ny = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
    if (nx < x0) x0 = nx;
    if (nx > x1) x1 = nx;
    if (ny < y0) y0 = ny;
    if (ny > y1) y1 = ny;
  }
  out.x0 = x0; out.y0 = y0; out.x1 = x1; out.y1 = y1;
  return true;
}

const sphereCorners = new Float64Array(24);
const tmpSphere = new THREE.Sphere();

/**
 * The NDC rectangle of a furniture mesh's world bounding sphere (its axis box's 8 corners) into `out`, from its
 * matrices brought up to date now; false (keep it) when it has no sphere or a corner is at or behind the eye.
 */
export function furnitureNdcRect(mesh: THREE.Mesh, e: ArrayLike<number>, out: NdcRect): boolean {
  const sphere = furnitureWorldSphere(mesh);
  return sphere !== null && sphereNdcRect(sphere, e, out);
}

/** The NDC rectangle of a world sphere's axis box (its 8 corners) into `out`; false when a corner is at or behind the eye. */
export function sphereNdcRect(sphere: THREE.Sphere, e: ArrayLike<number>, out: NdcRect): boolean {
  const { x, y, z } = sphere.center;
  const r = sphere.radius;
  for (let i = 0; i < 8; i++) {
    sphereCorners[i * 3] = i & 1 ? x + r : x - r;
    sphereCorners[i * 3 + 1] = i & 2 ? y + r : y - r;
    sphereCorners[i * 3 + 2] = i & 4 ? z + r : z - r;
  }
  return boxNdcRect(e, sphereCorners, out);
}

/** Stamp of the update that last brought an ancestor's own matrices current (`syncChainOnce`). */
const SYNCED_AT = Symbol('dwDoorwaySyncedAt');
type SyncStamped = THREE.Object3D & { [SYNCED_AT]?: number };
/** One per `DoorwayRectCull.update`: nothing moves a matrix between its first and last mesh, so an ancestor brought current once stays current for the rest of that update. */
let syncEpoch = 0;

/**
 * `mesh.updateWorldMatrix(true, false)` with each ancestor brought current once per update instead of once per mesh: the same calls in the same order for the first mesh under an
 * ancestor, and for the next ones the ancestors' matrices are already what a second pass would recompute (same inputs, same arithmetic). The meshes of one cell share the cell group's
 * chain, and a furniture stab shares its holder's.
 */
function syncChainOnce(mesh: THREE.Object3D): void {
  const parent = mesh.parent;
  if (parent !== null) syncAncestorOnce(parent as SyncStamped);
  mesh.updateWorldMatrix(false, false);
}
function syncAncestorOnce(a: SyncStamped): void {
  if (a[SYNCED_AT] === syncEpoch) return;
  const parent = a.parent;
  if (parent !== null) syncAncestorOnce(parent as SyncStamped);
  a.updateWorldMatrix(false, false);
  a[SYNCED_AT] = syncEpoch;
}

/** `mesh`'s geometry sphere to apply its matrixWorld to; null when it has none or its radius is unusable. */
function localSphere(mesh: THREE.Mesh): THREE.Sphere | null {
  const inst = mesh as THREE.InstancedMesh;
  let sphere: THREE.Sphere | null;
  if (inst.isInstancedMesh) {
    if (inst.boundingSphere === null) inst.computeBoundingSphere();
    sphere = inst.boundingSphere;
  } else {
    const g = mesh.geometry;
    if (!g) return null;
    if (g.boundingSphere === null) g.computeBoundingSphere();
    sphere = g.boundingSphere;
  }
  if (!sphere || sphere.radius < 0 || !Number.isFinite(sphere.radius)) return null;
  return sphere;
}

/**
 * A furniture mesh's or object part's world bounding sphere, from its matrices brought up to date now (a SHARED scratch: valid until the next call); null when it has none
 * or its radius is unusable (the caller keeps the mesh). Each call brings the whole parent chain current.
 */
export function furnitureWorldSphere(mesh: THREE.Mesh): THREE.Sphere | null {
  const sphere = localSphere(mesh);
  if (!sphere) return null;
  mesh.updateWorldMatrix(true, false);
  return tmpSphere.copy(sphere).applyMatrix4(mesh.matrixWorld);
}

/** `furnitureWorldSphere` for the calls inside one `update`: each ancestor is brought current once per update (`syncChainOnce`). Not exported: a caller outside an update has no epoch. */
function furnitureWorldSphereInUpdate(mesh: THREE.Mesh): THREE.Sphere | null {
  const sphere = localSphere(mesh);
  if (!sphere) return null;
  syncChainOnce(mesh);
  return tmpSphere.copy(sphere).applyMatrix4(mesh.matrixWorld);
}

/** Whether `r` meets any rectangle of the union widened by `margin` on every side. */
export function rectMeetsUnion(r: NdcRect, union: readonly NdcRect[], count: number, margin: number): boolean {
  for (let i = 0; i < count; i++) {
    const u = union[i];
    if (r.x1 >= u.x0 - margin && r.x0 <= u.x1 + margin && r.y1 >= u.y0 - margin && r.y0 <= u.y1 + margin) return true;
  }
  return false;
}

/** The cull: one per world (it owns the hidden meshes it restores). */
/** Meshes three has drawn at least once (marked by a per-mesh onAfterRender hook). */
const drawnOnce = new WeakSet<THREE.Object3D>();
const drawHooked = new WeakSet<THREE.Object3D>();
function markDrawn(this: THREE.Object3D): void { drawnOnce.add(this); }

/**
 * Whether three has drawn the mesh at least once; hooks it on the first ask. A wall is never culled before its first
 * draw: RendererWarmup's play-time geometry upload is a scissored render, which skips an invisible mesh
 * (warmAddedDuringPlay -> renderer.render), so a wall culled before any draw would upload on its first show instead
 * (a hitch, never a pixel). The first draw (the warm's or the world's) uploads it; the cull may hide it after that.
 */
export function wallDrawnOnce(mesh: THREE.Object3D): boolean {
  if (drawnOnce.has(mesh)) return true;
  // acgl2 threeOff: three never draws a wall, and the upload hitch this rule avoids is three's, so it must not keep every wall unculled forever.
  if (threeOffOn()) return true;
  if (!drawHooked.has(mesh)) {
    drawHooked.add(mesh);
    const own = Object.prototype.hasOwnProperty.call(mesh, 'onAfterRender') ? mesh.onAfterRender : null;
    mesh.onAfterRender = own
      ? function (this: THREE.Object3D, ...a: Parameters<THREE.Object3D['onAfterRender']>) { drawnOnce.add(this); own.apply(this, a); }
      : (markDrawn as THREE.Object3D['onAfterRender']);
  }
  return false;
}

/** Record a mesh as drawn (what its first real draw does through the hook); for fixtures that never render. */
export function markWallDrawn(mesh: THREE.Object3D): void { drawnOnce.add(mesh); }

/** One configuration the cull decides under: which gates contribute rectangles, and whether the flood runs. */
interface CullEval {
  readonly union: NdcRect[];
  count: number;
  flood: DoorwayFlood;
  /** The flood answers in this configuration. */
  floodOn: boolean;
  /** Rule 1 and rule 2 contribute to this configuration. */
  door: boolean;
  query: boolean;
  /** The planes stage's openings in this configuration (built each update while the stage is on or dry): one per punch triangle of the union (`triIds`) and one per flood room rectangle asked for (`roomIds`). */
  readonly views: PortalViews;
  readonly triIds: number[];
  readonly roomIds: Map<FloodRect, number>;
}

function newEval(flood: DoorwayFlood): CullEval {
  return { union: [], count: 0, flood, floodOn: false, door: false, query: false, views: new PortalViews(), triIds: [], roomIds: new Map() };
}

/** Why a clipped wall, furniture mesh or object part stayed in the draw list (step 0 of the portal-planes design: the split of what the cull keeps). */
export const KEEP_REASONS = [
  /** Three has not drawn it yet (its first draw uploads it): kept even where a rule would hide it. */
  'firstDraw',
  /** A corner of its box is at or behind the eye, so its rectangle is unbounded (the planes stage resolves these). */
  'behindEye',
  /** No usable bound (no bounding sphere, or an empty one). */
  'noBound',
  /** A shadow caster the old rule keeps while the shadow pass can draw. */
  'casterKept',
  /** A skinned object part (never culled). */
  'skinned',
  /** Its rectangle meets the union of punch rectangles, and the flood is off. */
  'unionOverlap',
  /** The flood is on but the mesh has no known cell (an object with no recorded cell): the union decides. */
  'noCell',
  /** The flood is on but has no answer for its cell (graph data missing, no outside opening faces the camera, the camera hugs the facade): the union decides. */
  'floodFallback',
  /** Its rectangle meets a rectangle of its own room (or of a room sharing a cell portal with it, for furniture). */
  'roomOverlap',
  /** An object part whose rectangle meets a room rectangle of any room its gate reaches (gate scope). */
  'gateScope',
] as const;
export type KeepReason = typeof KEEP_REASONS[number];
export type KeepKind = 'wall' | 'furniture' | 'part';
export type KeepCounts = Record<KeepKind, Record<KeepReason, number>>;
/** One kept mesh, as acDebug.doorwayKeepReasons(true) lists it. */
export interface KeepLogEntry { kind: KeepKind; reason: KeepReason; name: string; cell: number }
const KEEP_LOG_LIMIT = 4000;
function zeroKeep(): KeepCounts {
  const row = (): Record<KeepReason, number> => Object.fromEntries(KEEP_REASONS.map((r) => [r, 0])) as Record<KeepReason, number>;
  return { wall: row(), furniture: row(), part: row() };
}

/** A punch group's two passes: the mark draw (lowest renderOrder) and the erase draw. */
interface PunchPasses { mark: THREE.Mesh; erase: THREE.Mesh }
const punchPassCache = new WeakMap<object, PunchPasses | null>();
function punchPasses(punch: object): PunchPasses | null {
  if (punchPassCache.has(punch)) return punchPassCache.get(punch)!;
  const kids = (punch as Partial<THREE.Object3D>).children;
  let out: PunchPasses | null = null;
  if (Array.isArray(kids)) {
    const meshes = kids.filter((c) => (c as THREE.Mesh).isMesh && !c.userData?.dwDoorwayProxy) as THREE.Mesh[];
    if (meshes.length === 2) {
      meshes.sort((a, b) => a.renderOrder - b.renderOrder);
      out = { mark: meshes[0], erase: meshes[1] };
    }
  }
  punchPassCache.set(punch, out);
  return out;
}

export class DoorwayRectCull {
  readonly stats: DoorwayCullStats = { punches: 0, rects: 0, clippedMeshes: 0, keptBehind: 0, keptOverlap: 0, keptFirstDraw: 0, culled: 0, unreadablePunch: false, furnitureClipped: 0, furnitureCulled: 0, objectPartsClipped: 0, objectPartsCulled: 0, floodCulled: 0, floodGates: 0, floodFallbackGates: 0, floodRooms: 0, floodDry: false, doors: 0, doorsClosed: 0, doorsPaired: 0, doorsSeeThrough: 0, doorBlockedGates: 0, queryGates: 0, queryHiddenGates: 0, queryProxyHiddenGates: 0, erasesHidden: 0, tagged: 0, deadGatesActual: 0, deadGatesWould: 0, furnitureKeptBehind: 0, objectPartsKeptBehind: 0, planesCulled: 0, planesBehindResolved: 0, planesDry: false, planesOpenings: 0 };
  /** Widening of each punch rectangle (NDC); a test may set it to probe the margin. */
  margin = DOORWAY_CULL_MARGIN_NDC;
  /**
   * Cull clipped casters and list them for the shadow pass (see the header). main.ts sets it each frame to
   * cullCastersOn() and the acDebug.setCullCasters toggle; false keeps a caster while the pass can draw (the old rule).
   */
  cullCasters = true;
  /** The doorway flood's state (cached portal graphs and the latest rooms); the switches below are set each frame by runDoorwayRectCull. */
  readonly flood = new DoorwayFlood();
  /** The would-configuration's own flood, used only while a rule is dry (the actual configuration's flood is `flood`). */
  private readonly floodWould = new DoorwayFlood();
  floodMode: DoorwayFloodMode = 'off';
  /** The planes stage's mode (runDoorwayRectCull sets it each frame): off, on (hides what stage 1 kept), or dry (tags the same, hides nothing). */
  planesMode: DoorwayFloodMode = 'off';
  /** Every mesh kept this update, by kind and reason (zeroed each update; acDebug.doorwayKeepReasons). */
  readonly keep: KeepCounts = zeroKeep();
  /** With `keepLogOn`, each kept mesh of the latest update (capped). */
  readonly keepLog: KeepLogEntry[] = [];
  keepLogOn = false;
  floodData: ((cellId: number) => CellPortalData | null) | null = null;
  floodGeneration = 0;
  /** Rule 1 (closed doors) and rule 2 (doorway queries): the modes main.ts sets each frame, the door source and the query manager. */
  doorMode: DoorwayFloodMode = 'off';
  queryMode: DoorwayFloodMode = 'off';
  proxyOn = false;
  doorSource: ((out: DoorProbe[]) => void) | null = null;
  queries: DoorwayQueries | null = null;
  readonly doorTracker = new DoorTracker();
  /** Meshes tagged userData.dwWouldCull by a dry run (cleared after the draw). */
  private readonly wouldTagged: THREE.Object3D[] = [];
  /** A cell group -> blockKey * 65536 + cell index, filled as the registry is walked (the object parts find their cell through it). */
  private readonly cellKeys = new WeakMap<THREE.Object3D, number>();
  private readonly roomScratch: FloodRect[] = [];
  /**
   * The last `roomRectsFor` answer, kept for the next ask with the same flood result, cell and scope: `verdict` and `planesCull` both ask for each mesh, and a cell's meshes come one after
   * the other. Every ask goes through `roomRects`, so `roomScratch` holds this answer until another key replaces it; `update` drops it first thing (the flood runs again each update).
   */
  private rrValid = false;
  private rrRes: BlockFlood | undefined = undefined;
  private rrCell = -1;
  private rrScope: boolean | 'gate' = false;
  private rrOut: readonly FloodRect[] | null = null;
  private roomRects(res: BlockFlood | undefined, cell: number, scope: boolean | 'gate'): readonly FloodRect[] | null {
    if (this.rrValid && res === this.rrRes && cell === this.rrCell && scope === this.rrScope) return this.rrOut;
    const out = roomRectsFor(res, cell, scope, this.roomScratch);
    this.rrValid = true; this.rrRes = res; this.rrCell = cell; this.rrScope = scope; this.rrOut = out;
    return out;
  }
  private readonly floodInputs: FloodGateInput[] = [];
  private readonly floodInputPool: FloodGateInput[] = [];
  private readonly floodInputsW: FloodGateInput[] = [];
  private readonly floodInputPoolW: FloodGateInput[] = [];
  private readonly floodEye: FloodEye = { x: 0, y: 0, z: 0 };
  private readonly evalA = newEval(this.flood);
  private readonly evalW = newEval(this.floodWould);
  private readonly triRects: NdcRect[] = [];
  private readonly doorProbes: DoorProbe[] = [];
  private readonly allGates: DoorwayCullGate[] = [];
  private readonly proxies = new WeakMap<object, THREE.Mesh>();
  private readonly proxyList: Array<{ gate: object; mesh: THREE.Mesh }> = [];
  private readonly liveKeys = new Set<object>();
  private readonly deadKeys: object[] = [];
  private proxyWas = false;
  private readonly footprintOfGate = (g: DoorwayCullGate): GateFootprint | null => (g.punch ? gateFootprint(g, punchWorldTriangles(g.punch)) : null);
  /** Erase draws hidden for the next draw only (afterRender restores them). */
  private readonly erasedHidden: THREE.Object3D[] = [];
  private readonly prevCamPos = new THREE.Vector3();
  private readonly prevCamDir = new THREE.Vector3();
  private readonly camPos = new THREE.Vector3();
  private readonly camDir = new THREE.Vector3();
  private haveCamera = false;
  private hidden: THREE.Object3D[] = [];
  /** Furniture hidden for the next draw only (afterRender restores it). */
  private readonly furnitureHidden: THREE.Object3D[] = [];
  private readonly furnitureWalk: THREE.Object3D[] = [];
  private nextHidden: THREE.Object3D[] = [];
  private epoch = 0;
  private readonly viewProj = new THREE.Matrix4();
  private readonly rect: NdcRect = { x0: 0, y0: 0, x1: 0, y1: 0 };

  /** Debug timing (`acDebug.doorwayCullTiming`): ms spent in each section of `update`, summed over `timingFrames` updates. Off by default: no clock is read. */
  timing = false;
  readonly sectionMs = new Float64Array(8);
  timingFrames = 0;
  private lapAt = 0;
  private lap(i: number): void { const t = performance.now(); this.sectionMs[i] += t - this.lapAt; this.lapAt = t; }

  /** Whether the latest update ran to the end: false while the cull stands down (released: an indoor frame, a switch off, an unreadable punch, a failed frame), so zero counters then mean "not running", not "nothing kept". */
  get active(): boolean { return this.ran; }
  private ran = false;

  /** Wall meshes this cull currently hides. */
  get hiddenCount(): number { return this.hidden.length; }

  /** Whether this cull hid `mesh` in its latest update. */
  isCulled(mesh: THREE.Object3D): boolean { return mesh.userData[CULLED_KEY] === this.epoch && this.epoch !== 0; }

  /** Furniture meshes hidden for the next draw. */
  get furnitureHiddenCount(): number { return this.furnitureHidden.length; }

  /** Restore every mesh this cull hid. */
  release(): void {
    for (const m of this.hidden) this.restore(m);
    this.hidden.length = 0;
    this.afterRender();
    // Off, not just reset: while the cull stands down the update counter stops, so a query issued now would read as fresh when the cull comes back (F4).
    this.queries?.setOn(false);
    this.haveCamera = false;
    this.ran = false;
    this.resetStats();
  }

  /** Right after the world draw: show the furniture hidden for it again. */
  afterRender(): void {
    cullHiddenCasters.length = 0;
    this.clearWouldCull();
    const list = this.furnitureHidden;
    for (const m of list) {
      if (m.userData[CULLED_KEY] === undefined) continue;
      delete m.userData[CULLED_KEY];
      // Normally nothing wrote it since the hide (same synchronous frame); if an owner did, show what it would show.
      const inst = m as THREE.InstancedMesh;
      m.visible = inst.isInstancedMesh ? inst.count > 0 : true;
    }
    list.length = 0;
    for (const e of this.erasedHidden) e.visible = true;
    this.erasedHidden.length = 0;
  }

  /** Drop the dry run's tags. */
  private clearWouldCull(): void {
    const list = this.wouldTagged;
    for (let i = 0; i < list.length; i++) { delete list[i].userData[DOORWAY_WOULD_CULL_KEY]; delete list[i].userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY]; }
    list.length = 0;
  }

  /** Why the latest `verdict` kept a mesh (valid only when it answered 0). */
  private why: KeepReason = 'unionOverlap';

  /** The configuration's verdict on a mesh whose screen rectangle is `rect`: 0 keep (and `why`), 1 the union misses it, 2 the union meets it but the flood misses its room(s). */
  private verdict(ev: CullEval, blockKey: number, cell: number, rect: NdcRect, scope: boolean | 'gate'): 0 | 1 | 2 {
    if (!rectMeetsUnion(rect, ev.union, ev.count, this.margin)) return 1;
    if (!ev.floodOn) { this.why = 'unionOverlap'; return 0; }
    if (cell < 0) { this.why = 'noCell'; return 0; }
    const rects = this.roomRects(ev.flood.result(blockKey), cell, scope);
    if (rects === null) { this.why = 'floodFallback'; return 0; }
    if (!rectMeetsAny(rect, rects, this.margin)) return 2;
    this.why = scope === 'gate' ? 'gateScope' : 'roomOverlap';
    return 0;
  }

  /** The planes stage's scratch: the opening ids of the rooms a mesh is tested against. */
  private readonly idScratch: number[] = [];
  /** The would-configuration of this update (null when it is the actual one). */
  private wCfg: CullEval | null = null;
  // judge()'s side answers, read by the caller right after.
  private jFlood = false;
  private jPlanes = false;
  private jBehind = false;
  private jTagFlood = false;
  private jWhy: KeepReason = 'unionOverlap';

  /**
   * The planes stage's verdict under `ev`: true when the bound (a world sphere, else the 8 world corners) lies fully outside every opening of the mesh's room rectangles
   * (when the flood has an answer for its cell, as `verdict` reads them) or fully outside every punch triangle of the union. Either proves no pixel of the mesh can be written.
   */
  private planesCull(ev: CullEval, e: ArrayLike<number>, blockKey: number, cell: number, scope: boolean | 'gate', sphere: THREE.Sphere | null, corners: Float64Array | null): boolean {
    const views = ev.views;
    if (ev.floodOn && cell >= 0) {
      const rects = this.roomRects(ev.flood.result(blockKey), cell, scope);
      if (rects !== null) {
        const ids = this.idScratch;
        ids.length = 0;
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          let id = ev.roomIds.get(r);
          if (id === undefined) { id = views.addRect(e, r, this.margin); ev.roomIds.set(r, id); }
          ids.push(id);
        }
        if (sphere ? views.sphereOutsideAll(ids, ids.length, sphere.center.x, sphere.center.y, sphere.center.z, sphere.radius) : views.cornersOutsideAll(ids, ids.length, corners!, 8)) return true;
      }
    }
    const tri = ev.triIds;
    return sphere ? views.sphereOutsideAll(tri, tri.length, sphere.center.x, sphere.center.y, sphere.center.z, sphere.radius) : views.cornersOutsideAll(tri, tri.length, corners!, 8);
  }

  /**
   * One mesh, both stages: 0 keep, 1 hide, 2 stay drawn but tag (a dry rule or the dry planes stage would hide it). `bounded` says `rect` holds the bound's NDC rectangle (false: a corner is
   * at or behind the eye, and stage 1 keeps the mesh); the planes stage then still answers from the true bound. Stage 2 runs only on what stage 1 kept, under the actual configuration to hide and under
   * the would-configuration (the actual one when no rule is dry) to tag. Sets jWhy (keep), jFlood, jPlanes, jBehind and jTagFlood.
   */
  private judge(e: ArrayLike<number>, blockKey: number, cell: number, scope: boolean | 'gate', bounded: boolean, rect: NdcRect, sphere: THREE.Sphere | null, corners: Float64Array | null): 0 | 1 | 2 {
    const A = this.evalA, W = this.wCfg;
    this.jFlood = false; this.jPlanes = false; this.jTagFlood = false; this.jBehind = !bounded;
    this.jWhy = 'behindEye';
    if (bounded) {
      const va = this.verdict(A, blockKey, cell, rect, scope);
      if (va !== 0) { this.jFlood = va === 2; return 1; }
      this.jWhy = this.why;
    }
    const mode = this.planesMode;
    if (mode === 'on' && this.planesCull(A, e, blockKey, cell, scope, sphere, corners)) { this.jPlanes = true; return 1; }
    if (W !== null || mode === 'dry') {
      if (bounded && W !== null) {
        const vw = this.verdict(W, blockKey, cell, rect, scope);
        if (vw !== 0) { this.jTagFlood = vw === 2; return 2; }
      }
      // The would-configuration's planes verdict (the actual one's was just asked when the stage is on and no rule is dry).
      if (mode !== 'off' && this.planesCull(W ?? A, e, blockKey, cell, scope, sphere, corners)) { this.jPlanes = true; return 2; }
    }
    return 0;
  }

  /** The counters of a mesh judge() hid (1) or tagged (2). */
  private countJudged(j: 1 | 2): void {
    const st = this.stats;
    if (j === 1 ? this.jFlood : (this.jTagFlood && this.floodMode === 'dry')) st.floodCulled++;
    // A planes verdict counts as the stage's when it hid the mesh, or tagged it in the stage's own dry mode (a tag from the would-configuration while the stage is on is not the stage's).
    if (this.jPlanes && (j === 1 || this.planesMode === 'dry')) { st.planesCulled++; if (this.jBehind) st.planesBehindResolved++; }
  }

  /** Count a mesh the update left in the draw list under `reason`. */
  private noteKeep(kind: KeepKind, reason: KeepReason, mesh: THREE.Object3D, cell: number): void {
    this.keep[kind][reason]++;
    if (this.keepLogOn && this.keepLog.length < KEEP_LOG_LIMIT) this.keepLog.push({ kind, reason, name: mesh.name || mesh.parent?.name || '', cell });
  }

  /** The reasons meshes were kept this update, by kind (a copy). */
  keepReasonCounts(): KeepCounts { return { wall: { ...this.keep.wall }, furniture: { ...this.keep.furniture }, part: { ...this.keep.part } }; }

  /** A dry run's verdict on a mesh: it stays drawn and is tagged for the census. */
  private tagWouldCull(m: THREE.Object3D): void {
    m.userData[DOORWAY_WOULD_CULL_KEY] = true;
    // A caster reaches here only under the caster rule (clipped casters are skipped before the verdict otherwise): the real cull would list it in cullHiddenCasters.
    if ((m as THREE.Mesh).castShadow && casterShadowsLive()) m.userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY] = true;
    this.wouldTagged.push(m);
    this.stats.tagged++;
  }

  /** One frame: re-decide every wall mesh of every registered cell (enabled false = release). */
  frame(enabled: boolean, registry: ReadonlyMap<number, DoorwayCullBlock>, camera: THREE.Camera): void {
    if (enabled) { this.update(registry, camera); return; }
    if (this.hidden.length > 0 || this.furnitureHidden.length > 0 || this.erasedHidden.length > 0 || this.stats.culled > 0 || this.haveCamera) this.release();
    else this.ran = false;
  }

  /** Whether safeFrame has logged a failure (it logs once per cull). */
  private failureLogged = false;

  /**
   * frame() for the render loop: a throw (a bad registry entry, a broken mesh) must not blank or freeze the world.
   * It is logged once, and every mesh this cull hid - including the ones the failed update hid before throwing - is
   * shown again, so the frame draws everything (the cull's own safe answer). As GfxPipeline guards its hooks.
   */
  safeFrame(enabled: boolean, registry: ReadonlyMap<number, DoorwayCullBlock>, camera: THREE.Camera): void {
    try {
      this.frame(enabled, registry, camera);
    } catch (err) {
      if (!this.failureLogged) { this.failureLogged = true; console.error('[dw] doorway-rectangle cull failed; showing every wall this frame (further failures not logged)', err); }
      this.releaseAfterFailure();
    }
  }

  /** Restore every mesh either list holds, and any mesh still tagged with this cull's latest epoch. */
  private releaseAfterFailure(): void {
    for (const m of this.nextHidden) this.restore(m);
    this.nextHidden.length = 0;
    this.release();
  }

  /** Forget the query slots (and proxy meshes) of every gate that is no longer in `gates`. */
  private sweepQuerySlots(queries: DoorwayQueries, gates: ReadonlyArray<DoorwayCullGate>): void {
    const live = this.liveKeys, dead = this.deadKeys;
    live.clear(); dead.length = 0;
    for (const g of gates) { live.add(g); const p = this.proxies.get(g); if (p) live.add(p); }
    for (const k of queries.keys()) if (!live.has(k)) dead.push(k);
    for (const k of dead) queries.forget(k);
    dead.length = 0;
    const list = this.proxyList;
    let w = 0;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (live.has(e.gate)) list[w++] = e;
      else { e.mesh.removeFromParent(); this.proxies.delete(e.gate); }
    }
    list.length = w;
    live.clear();
  }

  /** The late proxy mesh of a gate's punch (created once, a child of the punch group so it draws exactly while the punch does). */
  private proxyOf(gate: object, punch: THREE.Group, mark: THREE.Mesh): THREE.Mesh {
    let m = this.proxies.get(gate);
    if (!m) {
      m = new THREE.Mesh(mark.geometry, portalPunchProxyMaterial());
      m.renderOrder = PORTAL_PUNCH_PROXY_RENDER_ORDER;
      m.raycast = () => {};
      m.userData.dwDoorwayProxy = true;
      m.name = 'portal_punch_proxy';
      punch.add(m);
      this.proxies.set(gate, m);
      this.proxyList.push({ gate, mesh: m });
    }
    return m;
  }

  /**
   * Debug (acDebug.doorwayGateDiag): every gate with a visible punch, where its doorway is on the screen now: the NDC rectangle of its
   * triangles (cut at the eye), whether any of it is on screen, the distance to the camera, and what the occlusion rules say of it.
   * Reads only; allocates freely (a tool calls it, never the render loop).
   */
  gateDiag(registry: ReadonlyMap<number, DoorwayCullBlock>, camera: THREE.Camera): Array<Record<string, unknown>> {
    camera.updateMatrixWorld();
    const e = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const out: Array<Record<string, unknown>> = [];
    const r: NdcRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
    let n = 0;
    for (const [blockKey, block] of registry) {
      for (const gate of block.gates ?? []) {
        if (!gate.punch || !gate.punch.visible) continue;
        const tris = punchWorldTriangles(gate.punch);
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, any = false;
        let cx = 0, cy = 0, cz = 0, cn = 0;
        let dMin = Infinity, dMax = -Infinity;
        const mi = camera.matrixWorldInverse.elements;
        if (tris) {
          for (let t = 0; t < tris.length; t += 9) {
            for (let k = 0; k < 9; k += 3) {
              const px = tris[t + k], py = tris[t + k + 1], pz = tris[t + k + 2];
              cx += px; cy += py; cz += pz; cn++;
              const depth = -(mi[2] * px + mi[6] * py + mi[10] * pz + mi[14]); // distance along the view axis
              if (depth < dMin) dMin = depth;
              if (depth > dMax) dMax = depth;
            }
            if (!triangleNdcRect(e, tris, t, r)) continue;
            any = true;
            if (r.x0 < x0) x0 = r.x0; if (r.y0 < y0) y0 = r.y0; if (r.x1 > x1) x1 = r.x1; if (r.y1 > y1) y1 = r.y1;
          }
        }
        if (cn > 0) { cx /= cn; cy /= cn; cz /= cn; }
        const cp = camera.position;
        const onScreen = any && x1 >= -1 && x0 <= 1 && y1 >= -1 && y0 <= 1;
        const q = this.queries?.stateOf(gate);
        const inFront = any;
        out.push({
          i: n++, block: blockKey, center: [Math.round(cx * 10) / 10, Math.round(cy * 10) / 10, Math.round(cz * 10) / 10],
          dist: Math.round(Math.hypot(cx - cp.x, cy - cp.y, cz - cp.z) * 10) / 10,
          complete: gate.punchComplete === true, cells: gate.cells?.length ?? 0, cellIds: (gate.cells ?? []).map((c) => ((blockKey * 65536 + c) >>> 0)),
          doorRoots: (this.doorTracker.blocked.get(gate) ?? []).map((r) => r.name || r.type),
          inFront, onScreen, ndc: any ? [x0, y0, x1, y1].map((v) => Math.round(v * 1000) / 1000) : null,
          viewDepth: [Math.round(dMin * 10) / 10, Math.round(dMax * 10) / 10], far: (camera as THREE.PerspectiveCamera).far, near: (camera as THREE.PerspectiveCamera).near,
          camera: [Math.round(cp.x * 10) / 10, Math.round(cp.y * 10) / 10, Math.round(cp.z * 10) / 10],
          doorBlocked: this.doorTracker.blocked.has(gate), doorGap: this.doorTracker.gaps.has(gate) ? Math.round((this.doorTracker.gaps.get(gate) ?? 0) * 1000) / 1000 : null,
          queryZeros: q?.zeros ?? null, queryHidden: q?.hidden ?? null, queryLast: q?.last ?? null,
        });
      }
    }
    return out;
  }

  update(registry: ReadonlyMap<number, DoorwayCullBlock>, camera: THREE.Camera): void {
    const T = this.timing;
    if (T) { this.lapAt = performance.now(); this.timingFrames++; }
    this.afterRender(); // a hide left over from a draw that did not happen
    this.resetStats();
    syncEpoch++;
    this.rrValid = false;
    const st = this.stats;
    camera.updateMatrixWorld();
    const e = this.viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;

    // 0. The configurations. A = what hides (the rules that are ON); W = what a dry run reports (every rule on or dry). One object when no rule is dry.
    const floodActive = this.floodMode !== 'off' && this.floodData !== null;
    const queries = this.queries;
    const queryRule = this.queryMode !== 'off' && queries !== null && queries.supported;
    const doorRule = this.doorMode !== 'off' && this.doorSource !== null;
    const A = this.evalA;
    A.floodOn = floodActive && this.floodMode === 'on';
    A.door = doorRule && this.doorMode === 'on';
    A.query = queryRule && this.queryMode === 'on';
    const dual = (floodActive && this.floodMode === 'dry') || (doorRule && this.doorMode === 'dry') || (queryRule && this.queryMode === 'dry');
    const W: CullEval | null = dual ? this.evalW : null;
    this.wCfg = W;
    if (W) { W.floodOn = floodActive; W.door = doorRule; W.query = queryRule; W.flood = A.floodOn ? this.floodWould : this.flood; }
    // The planes stage's openings are rebuilt each update (in section 1, from the union's triangles) while the stage is on or dry.
    const planes = this.planesMode !== 'off';
    A.views.clear(); A.triIds.length = 0; A.roomIds.clear();
    if (W) { W.views.clear(); W.triIds.length = 0; W.roomIds.clear(); }
    st.planesDry = this.planesMode === 'dry';
    st.floodDry = floodActive && this.floodMode === 'dry';
    const floodData = this.floodData;
    this.flood.beginFrame();
    if (W && W.flood !== this.flood) W.flood.beginFrame();
    const floodView = floodActive ? floodViewOf(camera, this.viewProj, this.floodEye) : null;

    // 0a. Rule 2's answers: a camera cut forgets them; the queries a render issued are read now.
    camera.getWorldPosition(this.camPos);
    camera.getWorldDirection(this.camDir);
    if (queries) {
      queries.setOn(queryRule);
      if (queryRule) {
        queries.freezeOnSuspend = this.queryMode === 'dry';
        queries.beginFrame();
        queries.setCamera(this.camPos, this.camDir);
        const pm = camera.projectionMatrix.elements;
        queries.noteProjection(pm[0], pm[5]);
        if (this.haveCamera && cameraCut(this.prevCamPos, this.prevCamDir, this.camPos, this.camDir)) queries.reset();
        queries.poll();
      }
    }
    this.prevCamPos.copy(this.camPos); this.prevCamDir.copy(this.camDir); this.haveCamera = true;

    // 0b. Rule 1's doors: their state, pairing and hysteresis (the gates are every gate of every registered block).
    const gates = this.allGates;
    gates.length = 0;
    for (const block of registry.values()) if (block.gates) for (const g of block.gates) gates.push(g);
    const doors = this.doorTracker;
    if (doorRule) {
      this.doorSource!(this.doorProbes);
      doors.update(this.doorProbes, gates, this.floodGeneration, this.footprintOfGate);
      st.doors = doors.stats.doors; st.doorsClosed = doors.stats.closedDoors; st.doorsPaired = doors.stats.pairedDoors;
      st.doorsSeeThrough = doors.stats.seeThroughDoors; st.doorBlockedGates = doors.stats.blockedGates;
    } else doors.blocked.clear();

    // 0c. Query slots of gates that left the registry (a landblock unloaded) are freed: their GL queries, hooks and proxy meshes (F5).
    if (queries && queries.keyCount > 0) this.sweepQuerySlots(queries, gates);

    if (T) this.lap(0); // 0: the prelude (afterRender, stats, flood begin, doors)
    // 1. The union of every visible punch's triangle rectangles (shared stencil bit: every gate, complete or not), minus the dead gates.
    //    With the flood on, each open gate with a complete punch also gets its own seed (the bounding rectangle of its triangles)
    //    and the block's gates are walked (dreamweave/world/doorwayFlood.ts). A dead gate is walked with no seed (it reaches no room).
    A.count = 0;
    if (W) W.count = 0;
    const proxyRule = queryRule && this.proxyOn;
    if (proxyRule !== this.proxyWas) { this.proxyWas = proxyRule; queries?.reset(); }
    for (const pm of this.proxyList) pm.mesh.visible = proxyRule;
    const tr = this.triRects;
    for (const [blockKey, block] of registry) {
      if (!block.gates) continue;
      const inputs = this.floodInputs, inputsW = this.floodInputsW;
      inputs.length = 0; inputsW.length = 0;
      let inputCount = 0, inputCountW = 0;
      for (const gate of block.gates) {
        const punch = gate.punch;
        if (!punch || !punch.visible) continue;
        st.punches++;
        const tris = punchWorldTriangles(punch);
        if (!tris) { st.unreadablePunch = true; break; }
        const eligible = gate.punchComplete === true && gate.cells !== undefined;
        // Rule 2: this gate's mark draw (and proxy) are queried; its state says whether the doorway is hidden.
        let hiddenByQuery = false;
        if (queryRule && eligible) {
          const passes = punchPasses(punch);
          if (passes) {
            queries!.attach(gate, passes.mark);
            queries!.note(gate);
            let proxyHidden = false;
            if (proxyRule) {
              const proxy = this.proxyOf(gate, punch as unknown as THREE.Group, passes.mark);
              queries!.attach(proxy, proxy);
              queries!.note(proxy);
              proxyHidden = queries!.stateOf(proxy)?.hidden === true;
              if (proxyHidden) st.queryProxyHiddenGates++;
            }
            const markState = queries!.stateOf(gate);
            hiddenByQuery = markState?.hidden === true || proxyHidden;
            st.queryGates++;
            if (hiddenByQuery) st.queryHiddenGates++;
            if (hiddenByQuery && A.query) {
              // The erase pass marks nothing for a doorway no sample of which survives; its draw goes for this frame's render.
              passes.erase.visible = false;
              this.erasedHidden.push(passes.erase);
              st.erasesHidden++;
            }
          }
        }
        // Rule 1: a closed opaque door in the doorway. The cells that open onto the doorway keep what they show with the door open (the doorway's reveal and jambs are seen past the
        // leaf's edge at an oblique angle: a live A/B of a rule that culled them too differed on those pixels); the rooms beyond them are unreached. It acts through the flood, so it
        // needs the flood on (it is inert without it). Rule 2's hidden doorway is dead outright: nothing of it can reach a pixel.
        const doorRoots = eligible ? doors.blocked.get(gate) : undefined;
        const deadA = eligible && A.query && hiddenByQuery;
        const deadW = W !== null && eligible && W.query && hiddenByQuery;
        const entryA = eligible && !deadA && A.door && A.floodOn && doorRoots !== undefined;
        const entryW = W !== null && eligible && !deadW && W.door && W.floodOn && doorRoots !== undefined;
        if (deadA || entryA) st.deadGatesActual++;
        if (W ? (deadW || entryW) : (deadA || entryA)) st.deadGatesWould++;
        const seeds = eligible && floodActive;
        let seed: FloodRect | null = null;
        let nTri = 0;
        for (let t = 0; t < tris.length; t += 9) {
          const r = tr[nTri] ??= { x0: 0, y0: 0, x1: 0, y1: 0 };
          if (!triangleNdcRect(e, tris, t, r)) continue;
          nTri++;
          if (planes) {
            if (!deadA) { const id = A.views.addTriangle(e, tris, t, this.margin); if (id >= 0) A.triIds.push(id); }
            if (W && !deadW) { const id = W.views.addTriangle(e, tris, t, this.margin); if (id >= 0) W.triIds.push(id); }
          }
          if (seeds) {
            if (!seed) seed = { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 };
            else {
              if (r.x0 < seed.x0) seed.x0 = r.x0;
              if (r.y0 < seed.y0) seed.y0 = r.y0;
              if (r.x1 > seed.x1) seed.x1 = r.x1;
              if (r.y1 > seed.y1) seed.y1 = r.y1;
            }
          }
        }
        if (!deadA) for (let i = 0; i < nTri; i++) { const u = A.union[A.count++] ??= { x0: 0, y0: 0, x1: 0, y1: 0 }; const r = tr[i]; u.x0 = r.x0; u.y0 = r.y0; u.x1 = r.x1; u.y1 = r.y1; }
        if (W && !deadW) for (let i = 0; i < nTri; i++) { const u = W.union[W.count++] ??= { x0: 0, y0: 0, x1: 0, y1: 0 }; const r = tr[i]; u.x0 = r.x0; u.y0 = r.y0; u.x1 = r.x1; u.y1 = r.y1; }
        if (seeds && A.floodOn) { const input = this.floodInputPool[inputCount++] ??= { cells: gate.cells!, seed: null }; input.cells = gate.cells!; input.seed = deadA ? null : seed; input.entryOnly = entryA; inputs.push(input); }
        if (seeds && W) { const input = this.floodInputPoolW[inputCountW++] ??= { cells: gate.cells!, seed: null }; input.cells = gate.cells!; input.seed = deadW ? null : seed; input.entryOnly = entryW; inputsW.push(input); }
      }
      if (st.unreadablePunch) break;
      if (floodActive && floodView) {
        if (inputs.length > 0) {
          const graph = this.flood.graphFor(blockKey, block.gates, this.floodGeneration, floodData!);
          const res = this.flood.run(blockKey, inputs, graph, floodView);
          st.floodGates += res.gates; st.floodFallbackGates += res.fallbackGates; st.floodRooms += res.reached;
        }
        if (W && inputsW.length > 0) {
          const graph = W.flood.graphFor(blockKey, block.gates, this.floodGeneration, floodData!);
          const res = W.flood.run(blockKey, inputsW, graph, floodView);
          // The dry flood reports its own counters, as before; with the flood on they come from the actual configuration.
          if (!A.floodOn) { st.floodGates += res.gates; st.floodFallbackGates += res.fallbackGates; st.floodRooms += res.reached; }
        }
      }
    }
    if (floodActive) { this.flood.endFrame(registry); if (W && W.flood !== this.flood) W.flood.endFrame(registry); }
    st.rects = A.count;
    st.planesOpenings = A.triIds.length;
    if (st.unreadablePunch) {
      const punches = st.punches;
      this.release();
      st.punches = punches;
      st.unreadablePunch = true;
      return;
    }

    if (T) this.lap(1); // 1: the union and the flood
    // 2. Every wall mesh of every drawn cell.
    const epoch = ++this.epoch;
    const next = this.nextHidden;
    next.length = 0;
    const rect = this.rect;
    for (const [blockKey, block] of registry) {
      for (const [cellIdx, cell] of block.meshes) {
        if (!cell.visible) continue;
        this.cellKeys.set(cell, blockKey * 65536 + cellIdx);
        const cellKey = blockKey * 65536 + cellIdx;
        for (const child of cell.children) {
          const mesh = child as THREE.Mesh;
          if (!mesh.isMesh || !mesh.userData.cellGeometry) continue;
          const ours = mesh.userData[CULLED_KEY] !== undefined;
          // A mesh hidden by someone else stays theirs.
          if (!mesh.visible && !ours) continue;
          if (!wallMeshClipped(mesh)) continue;
          st.clippedMeshes++;
          if (!wallDrawnOnce(mesh)) { st.keptFirstDraw++; this.noteKeep('wall', 'firstDraw', mesh, cellKey); continue; }
          const corners = wallBoxCorners(mesh);
          if (!corners) { st.keptBehind++; this.noteKeep('wall', 'noBound', mesh, cellKey); continue; }
          const bounded = boxNdcRect(e, corners, rect);
          const j = this.judge(e, blockKey, cellIdx, false, bounded, rect, null, corners);
          if (j === 1) {
            this.countJudged(1);
            mesh.visible = false;
            mesh.userData[CULLED_KEY] = epoch;
            next.push(mesh);
            st.culled++;
            continue;
          }
          // Kept. The one the dry rules or the dry planes stage would hide is tagged for the census.
          if (j === 2) { this.countJudged(2); this.tagWouldCull(mesh); }
          if (bounded) st.keptOverlap++; else st.keptBehind++;
          this.noteKeep('wall', this.jWhy, mesh, cellKey);
        }
      }
    }
    if (T) this.lap(2); // 2: walls
    // Sections 3 and 3b must agree on three things: this one read of the switch, the reveal push, and the never-drawn-yet
    // guard (wallDrawnOnce). The list's one clear point is afterRender (release and releaseAfterFailure reach it).
    const cullCasters = this.cullCasters;
    // 3. Furniture of drawn clipped cells, for this draw only.
    for (const [blockKey, block] of registry) {
      for (const [cellIdx, cell] of block.meshes) {
        if (!cell.visible) continue;
        const cellKey = blockKey * 65536 + cellIdx;
        const walk = this.furnitureWalk;
        walk.length = 0;
        for (const c of cell.children) walk.push(c);
        while (walk.length > 0) {
          const o = walk.pop()!;
          if (!o.visible) continue;
          for (const c of o.children) walk.push(c);
          const mesh = o as THREE.Mesh;
          if (!mesh.isMesh || mesh.userData.cellGeometry || !furnitureClipped(mesh)) continue;
          st.furnitureClipped++;
          if (mesh.castShadow && sunShadowsLive.on && !threeOffOn() && !cullCasters) { this.noteKeep('furniture', 'casterKept', mesh, cellKey); continue; }
          const sphere = furnitureWorldSphereInUpdate(mesh);
          if (!sphere) { st.furnitureKeptBehind++; this.noteKeep('furniture', 'noBound', mesh, cellKey); continue; }
          const bounded = sphereNdcRect(sphere, e, rect);
          // Own room and the rooms sharing a cell portal with it: furniture can straddle two.
          const j = this.judge(e, blockKey, cellIdx, true, bounded, rect, sphere, null);
          if (j === 0) {
            if (!bounded) st.furnitureKeptBehind++;
            this.noteKeep('furniture', this.jWhy, mesh, cellKey);
            continue;
          }
          // As the walls: never before its first draw (that draw uploads it; see wallDrawnOnce).
          if (!wallDrawnOnce(mesh)) { st.keptFirstDraw++; this.noteKeep('furniture', 'firstDraw', mesh, cellKey); continue; }
          this.countJudged(j);
          if (j === 2) { if (!bounded) st.furnitureKeptBehind++; this.tagWouldCull(mesh); this.noteKeep('furniture', this.jWhy, mesh, cellKey); continue; }
          mesh.visible = false;
          mesh.userData[CULLED_KEY] = epoch;
          this.furnitureHidden.push(mesh);
          if (mesh.castShadow) cullHiddenCasters.push(mesh);
          st.furnitureCulled++;
        }
      }
    }
    if (T) this.lap(3); // 3: furniture
    // 3b. Parts of server objects held to the punch (objectClip.ts lists their roots), for this draw only.
    for (const root of objectClipRoots) {
      if (!root.visible) continue;
      const rootGroup = objectClipCellOf(root);
      const rootCell = rootGroup ? this.cellKeys.get(rootGroup) : undefined;
      const walk = this.furnitureWalk;
      walk.length = 0;
      walk.push(root);
      while (walk.length > 0) {
        const o = walk.pop()!;
        if (!o.visible) continue;
        for (const c of o.children) walk.push(c);
        const mesh = o as THREE.Mesh;
        // Never the root: the light carrier and ServerObjectManager.applyVisibility read the root's `visible`.
        if (o === root || !mesh.isMesh || !objectPartClipped(mesh)) continue;
        st.objectPartsClipped++;
        const partCell = rootCell ?? -1;
        if (mesh.castShadow && sunShadowsLive.on && !threeOffOn() && !cullCasters) { this.noteKeep('part', 'casterKept', mesh, partCell); continue; }
        if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) { this.noteKeep('part', 'skinned', mesh, partCell); continue; }
        const sphere = furnitureWorldSphereInUpdate(mesh);
        if (!sphere) { st.objectPartsKeptBehind++; this.noteKeep('part', 'noBound', mesh, partCell); continue; }
        const bounded = sphereNdcRect(sphere, e, rect);
        // Every room the object's gate reaches (its recorded cell can lag the mesh the server moved, and a part can span more than two cells); an object with no known cell is kept
        // where the union meets it. A door's own leaf is not exempt: it normally stands in an entry cell, which a closed gate's entry-only walk keeps.
        const cellKey = rootCell;
        const bk = cellKey === undefined ? 0 : Math.floor(cellKey / 65536), cc = cellKey === undefined ? -1 : cellKey % 65536;
        const j = this.judge(e, bk, cc, 'gate', bounded, rect, sphere, null);
        if (j === 0) {
          if (!bounded) st.objectPartsKeptBehind++;
          this.noteKeep('part', this.jWhy, mesh, partCell);
          continue;
        }
        if (!wallDrawnOnce(mesh)) { st.keptFirstDraw++; this.noteKeep('part', 'firstDraw', mesh, partCell); continue; }
        this.countJudged(j);
        if (j === 2) { if (!bounded) st.objectPartsKeptBehind++; this.tagWouldCull(mesh); this.noteKeep('part', this.jWhy, mesh, partCell); continue; }
        mesh.visible = false;
        mesh.userData[CULLED_KEY] = epoch;
        this.furnitureHidden.push(mesh);
        if (mesh.castShadow) cullHiddenCasters.push(mesh);
        st.objectPartsCulled++;
      }
    }
    if (T) this.lap(4); // 4: parts
    // 4. Restore what the previous update hid and this one did not.
    for (const m of this.hidden) if (m.userData[CULLED_KEY] !== epoch) this.restore(m);
    this.nextHidden = this.hidden;
    this.hidden = next;
    this.ran = true;
    if (T) this.lap(5); // 5: restore
  }

  private restore(m: THREE.Object3D): void {
    if (m.userData[CULLED_KEY] === undefined) return;
    delete m.userData[CULLED_KEY];
    m.visible = true;
  }

  private resetStats(): void {
    const st = this.stats;
    st.punches = 0; st.rects = 0; st.clippedMeshes = 0; st.keptBehind = 0; st.keptOverlap = 0; st.keptFirstDraw = 0; st.culled = 0; st.unreadablePunch = false;
    st.furnitureClipped = 0; st.furnitureCulled = 0; st.objectPartsClipped = 0; st.objectPartsCulled = 0;
    st.floodCulled = 0; st.floodGates = 0; st.floodFallbackGates = 0; st.floodRooms = 0; st.floodDry = false;
    st.doors = 0; st.doorsClosed = 0; st.doorsPaired = 0; st.doorsSeeThrough = 0; st.doorBlockedGates = 0;
    st.queryGates = 0; st.queryHiddenGates = 0; st.queryProxyHiddenGates = 0; st.erasesHidden = 0; st.tagged = 0; st.deadGatesActual = 0; st.deadGatesWould = 0;
    st.furnitureKeptBehind = 0; st.objectPartsKeptBehind = 0; st.planesCulled = 0; st.planesBehindResolved = 0; st.planesDry = false; st.planesOpenings = 0;
    this.keepLog.length = 0;
    for (const kind of ['wall', 'furniture', 'part'] as const) for (const r of KEEP_REASONS) this.keep[kind][r] = 0;
  }
}

/**
 * main.ts's whole per-frame cull call: the raw state it reads in, the guarded frame out (doorwayCullConditions ->
 * doorwayCullEnabled -> safeFrame). Kept here so a test drives exactly what the render loop runs.
 */
export function runDoorwayRectCull(cull: DoorwayRectCull, inputs: RunDoorwayCullInputs,
  registry: ReadonlyMap<number, DoorwayCullBlock>, camera: THREE.Camera): void {
  cull.cullCasters = cullCastersInput(inputs.cullCastersPage, inputs.cullCastersDebug);
  cull.floodMode = doorwayFloodMode(inputs.flood.pageSwitch, inputs.flood.debugOverride, inputs.flood.dry);
  cull.floodData = inputs.flood.cellData;
  cull.floodGeneration = inputs.flood.generation;
  const oc = inputs.occlusion;
  cull.doorMode = ruleMode(oc.close.pageSwitch, oc.close.debugOverride, oc.close.dry);
  cull.queryMode = ruleMode(oc.query.pageSwitch, oc.query.debugOverride, oc.query.dry);
  cull.proxyOn = oc.proxy;
  cull.planesMode = ruleMode(inputs.planes.pageSwitch, inputs.planes.debugOverride, inputs.planes.dry);
  cull.doorSource = oc.doors;
  cull.queries = oc.queries;
  cull.safeFrame(doorwayCullEnabled(doorwayCullConditions(inputs)), registry, camera);
}
