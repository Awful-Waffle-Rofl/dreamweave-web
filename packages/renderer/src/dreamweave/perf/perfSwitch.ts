/**
 * DreamWeave perf (release-frame split): the shared parser for the split's
 * per-candidate URL switches (`?drainslice=`, and the later
 * `?collisionfirst=` / `?firstpumpskip=` /
 * `?audioearly=`). The same shape as ArrivalRing's arrivalSliceOn:
 *
 *   - `0` / `false` / `off` / `no` turns the switch off on every build;
 *   - `1` / `true` / `on` / `yes` turns it on only where URL overrides are
 *     honoured (a dev server or a VITE_ACJS_URL_OVERRIDES=1 build), in
 *     either edition;
 *   - otherwise the DreamWeave edition's default (`<NAME>_DREAMWEAVE_DEFAULT`,
 *     set per switch after measurement), and off in the upstream edition.
 *
 * A page reads each switch once and caches it. The switches that predate this
 * file (arrivalslice, hudfirst) keep their own parsers.
 */
import { earlyProgramsConfigOff, isDreamWeave, portalWorkerConfigOff } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';

/** The values that turn a switch off / on (compared lower-cased). */
const SWITCH_OFF = new Set(['0', 'false', 'off', 'no']);
const SWITCH_ON = new Set(['1', 'true', 'on', 'yes']);

export interface PerfSwitchInputs {
  /** The page URL's query string. */
  search: string;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** urlOverridesEnabled(). */
  urlOverrides: boolean;
  /** The DreamWeave edition's default for this switch. */
  dreamWeaveDefault: boolean;
}

/** One switch's value for these inputs (pure: the tests call it). */
export function perfSwitchOn(name: string, i: PerfSwitchInputs): boolean {
  const raw = new URLSearchParams(i.search).get(name);
  const v = raw === null ? null : raw.toLowerCase();
  if (v !== null && SWITCH_OFF.has(v)) return false;
  if (v !== null && SWITCH_ON.has(v) && i.urlOverrides) return true;
  return i.dreamWeave ? i.dreamWeaveDefault : false;
}

/** Whether the URL names this switch with an ON value and URL overrides are honoured (a page that forces the switch on, whatever else decides). */
export function perfSwitchExplicitOn(name: string, search: string, urlOverrides: boolean): boolean {
  const raw = new URLSearchParams(search).get(name);
  return raw !== null && SWITCH_ON.has(raw.toLowerCase()) && urlOverrides;
}

/** A page's switch: read from the URL and edition on the first call, then cached. */
export function pagePerfSwitch(name: string, dreamWeaveDefault: boolean): () => boolean {
  let on: boolean | null = null;
  return () => {
    on ??= perfSwitchOn(name, {
      search: typeof location !== 'undefined' ? location.search : '',
      dreamWeave: isDreamWeave(),
      urlOverrides: urlOverridesEnabled(),
      dreamWeaveDefault,
    });
    return on;
  };
}

/** One copy of each acgl2 scene program, at the highest colour look wanted (`Acgl2Init.oneCopy`). `?onecopy=0` brings back the plain, grade and vivid copies side by side, for a paired measurement. */
export const ONE_COPY_DREAMWEAVE_DEFAULT = true;
export const oneCopyOn: () => boolean = pagePerfSwitch('onecopy', ONE_COPY_DREAMWEAVE_DEFAULT);

/**
 * No wait for a shader link with the page stopped (acgl2 `Acgl2Init.linkQueue`): the build does not wait, the programs the settings will draw start under the portal
 * tunnel, and the tunnel waits for them. `?linkqueue=0` brings back the waiting, for a paired measurement.
 */
export const LINK_QUEUE_DREAMWEAVE_DEFAULT = true;
export const linkQueueOn: () => boolean = pagePerfSwitch('linkqueue', LINK_QUEUE_DREAMWEAVE_DEFAULT);

/**
 * The front door preview's acgl2 instance builds only the programs a creature viewport draws (`Acgl2Init.family` 'viewport') and waits for their links without
 * stopping the page (dreamweave/frontdoor/preview/stage.ts). `?dollprograms=0` brings back the whole family and the blocking wait.
 */
export const DOLL_PROGRAMS_DREAMWEAVE_DEFAULT = true;
export const dollProgramsOn: () => boolean = pagePerfSwitch('dollprograms', DOLL_PROGRAMS_DREAMWEAVE_DEFAULT);
/** The world's programs start linking while the front door is up (dreamweave/acgl2/earlyPrograms.ts): on in the DreamWeave edition. */
export const EARLY_PROGRAMS_DREAMWEAVE_DEFAULT = true;
const earlyProgramsPage = pagePerfSwitch('earlyprograms', EARLY_PROGRAMS_DREAMWEAVE_DEFAULT);
/** `?earlyprograms=0` is a player's own kill switch; config.json `"earlyPrograms": false` turns it off for a whole deployment, whatever the URL says. */
export const earlyProgramsOn: () => boolean = () => !earlyProgramsConfigOff() && earlyProgramsPage();

/** Candidate 1 (budgeted backlog drain after a gate release): the DreamWeave default, off until measured. */
export const DRAIN_SLICE_DREAMWEAVE_DEFAULT = false;

/** `?drainslice=`: the session gate's backlog drains in budgeted frame slices (dreamweave/perf/DrainSlice.ts). */
export const drainSliceOn: () => boolean = pagePerfSwitch('drainslice', DRAIN_SLICE_DREAMWEAVE_DEFAULT);

/** The create waiting line (dreamweave/net/createLane.ts): on in DreamWeave; `?createlane=0` creates every object in its message's own task, as before. */
export const CREATE_LANE_DREAMWEAVE_DEFAULT = true;
export const createLaneOn: () => boolean = pagePerfSwitch('createlane', CREATE_LANE_DREAMWEAVE_DEFAULT);

/** The portal tunnel drawn from a worker (dreamweave/acgl2/tunnelOverlay.ts): on in the DreamWeave edition. A browser that cannot (no OffscreenCanvas, no worker animation frames) keeps the main thread's tunnel. */
export const PORTAL_WORKER_DREAMWEAVE_DEFAULT = true;

const portalWorkerPage = pagePerfSwitch('portalworker', PORTAL_WORKER_DREAMWEAVE_DEFAULT);
/**
 * `?portalworker=`: a worker draws the portal tunnel on its own canvas, so it keeps moving while the main thread is busy. `?portalworker=0` is a player's own kill
 * switch; config.json `"portalWorker": false` turns it off for a whole deployment, whatever the URL says.
 */
export const portalWorkerOn: () => boolean = () => !portalWorkerConfigOff() && portalWorkerPage();

/**
 * Perf-lab candidate (elideparts, models/ElidedParts.ts): a server object's never-drawn placeholder parts (a human's 17 parts of GfxObj 0x010001EC)
 * are not live slots of the object's record (acgl2 never files them) unless something needs the part (a particle emitter on it). Pixels are unchanged: those parts
 * can never draw. On in DreamWeave; `?elideparts=0` makes every placement part live as before.
 */
export const ELIDE_PARTS_DREAMWEAVE_DEFAULT = true;

const elidePartsPage: () => boolean = pagePerfSwitch('elideparts', ELIDE_PARTS_DREAMWEAVE_DEFAULT);
let elidePartsOverride: boolean | null = null;

/** Tools and tests: force the switch on or off (null: the page's). The draw census runs in no edition, so it forces the DreamWeave default. */
export function setElidePartsOverride(on: boolean | null): void { elidePartsOverride = on; }

/** `?elideparts=`: a server object's never-drawn parts are not live on its record (ServerObjectManager asks SetupModelRenderer.livePartIndices with `elide` true), and the nametag height skips them (NametagHeight.nametagDegrade). */
export const elidePartsOn: () => boolean = () => elidePartsOverride ?? elidePartsPage();

/**
 * `?blackframe=`: the black-frame watcher (dreamweave/perf/blackFrameInstall.ts), a debug tool for the owner's irregular single
 * black frame. Off by default in every edition; `=1` is honoured only where URL overrides are (a dev server or a URL-overrides
 * build, like every switch here), and main.ts builds it only behind DW_DIAG_BUILD, so a deployed bundle carries none of it.
 * `acDebug.blackFrame(true)` turns it on at runtime on the same pages. Off: nothing is installed and no hook runs.
 */
export const BLACK_FRAME_DREAMWEAVE_DEFAULT = false;
export const blackFrameOn: () => boolean = pagePerfSwitch('blackframe', BLACK_FRAME_DREAMWEAVE_DEFAULT);

/** The outdoor doorway cull (world-geom doorwayCull.ts; fdf0e334 parity): on in DreamWeave (it is the clip that keeps an interior part from showing through a non-portal window of a building shell); `?doorwaycull=0` stands it down. */
export const DOORWAY_CULL_DREAMWEAVE_DEFAULT = true;
const doorwayCullPage: () => boolean = pagePerfSwitch('doorwaycull', DOORWAY_CULL_DREAMWEAVE_DEFAULT);
let doorwayCullOverride: boolean | null = null;

/**
 * The hidden-doorway rule (world-geom gateQuery.ts, acgl2 DoorwayQueries): a building doorway that drew no samples last frame keeps its gate closed. On in DreamWeave (a new setting defaults on);
 * `?doorwayquery=0` stands it down. Where a query read is dear (Firefox) no manager is built whatever this says, unless `?doorwayquery=1` forces it where URL overrides are honoured.
 */
export const DOORWAY_QUERY_DREAMWEAVE_DEFAULT = true;
const doorwayQueryPage: () => boolean = pagePerfSwitch('doorwayquery', DOORWAY_QUERY_DREAMWEAVE_DEFAULT);
let doorwayQueryOverride: boolean | null = null;
export function setDoorwayQueryOverride(on: boolean | null): void { doorwayQueryOverride = on; }
export const doorwayQueryOverrideValue = (): boolean | null => doorwayQueryOverride;
export const doorwayQueryOn: () => boolean = () => doorwayQueryOverride ?? doorwayQueryPage();
/** Whether the page forces the rule's manager on whatever the read-cost probe says (`?doorwayquery=1` where URL overrides are honoured). */
export function doorwayQueryForced(search: string, urlOverrides: boolean): boolean { return perfSwitchExplicitOn('doorwayquery', search, urlOverrides); }
/** Tools: force the cull on or off at runtime (null: the page's switch). `acDebug.setDoorwayCull` calls it; the same-frame doorway A/B (tools/acgl2-doorway-twin.ts) flips it between captures of one frame. */
export function setDoorwayCullOverride(on: boolean | null): void { doorwayCullOverride = on; }
export const doorwayCullOverrideValue = (): boolean | null => doorwayCullOverride;
export const doorwayCullOn: () => boolean = () => doorwayCullOverride ?? doorwayCullPage();
/** The planes stage of that cull (fdf0e334 `?doorwayplanes=`): OFF by default (owner decision 2026-12-19: 0.168 ms CPU and 0.160 ms GPU faster at Eastham High, and 0 px different in the doorway twin across five scenes); `?doorwayplanes=1` (where URL overrides are honoured) or `acDebug.setDoorwayPlanes(true)` turns it back on. */
export const DOORWAY_PLANES_DREAMWEAVE_DEFAULT = false;
const doorwayPlanesPage: () => boolean = pagePerfSwitch('doorwayplanes', DOORWAY_PLANES_DREAMWEAVE_DEFAULT);
let doorwayPlanesOverride: boolean | null = null;
/** As `setDoorwayCullOverride`, for the planes stage. */
export function setDoorwayPlanesOverride(on: boolean | null): void { doorwayPlanesOverride = on; }
export const doorwayPlanesOverrideValue = (): boolean | null => doorwayPlanesOverride;
export const doorwayPlanesOn: () => boolean = () => doorwayPlanesOverride ?? doorwayPlanesPage();

/**
 * `?indoorclipcells=`: in an indoor view, the parts of OTHER buildings' cells (drawn with the landscape) are held to the landscape openings like the rest of the landscape
 * (acgl2 BackdropClip; the pre-acgl2 client did). On in DreamWeave; `=0` lists them all.
 */
export const INDOOR_CLIP_CELLS_DREAMWEAVE_DEFAULT = true;
const indoorClipCellsPage: () => boolean = pagePerfSwitch('indoorclipcells', INDOOR_CLIP_CELLS_DREAMWEAVE_DEFAULT);
let indoorClipCellsOverride: boolean | null = null;
/** As `setDoorwayCullOverride`: tools flip it between captures of one frame. */
export function setIndoorClipCellsOverride(on: boolean | null): void { indoorClipCellsOverride = on; }
export const indoorClipCellsOn: () => boolean = () => indoorClipCellsOverride ?? indoorClipCellsPage();

/**
 * `?indoormask=`: in an indoor view, the landscape side of the frame (sky, terrain and everything drawn with them, before the depth clear) draws only inside the openings'
 * screen rectangles (acgl2 BackdropClip.openingPixels). On in DreamWeave; `=0` draws it over the whole frame.
 */
export const INDOOR_MASK_DREAMWEAVE_DEFAULT = true;
const indoorMaskPage: () => boolean = pagePerfSwitch('indoormask', INDOOR_MASK_DREAMWEAVE_DEFAULT);
let indoorMaskOverride: boolean | null = null;
export function setIndoorMaskOverride(on: boolean | null): void { indoorMaskOverride = on; }
export const indoorMaskOn: () => boolean = () => indoorMaskOverride ?? indoorMaskPage();

/** Write both switches into the indoor view's record, each frame. The `gpuProbe: 'scissor'` bisect needs the frame's one scissor to itself, so the mask stands aside under it. */
export function applyIndoorClipSwitches(record: { clipOtherCells?: boolean; maskOpenings?: boolean }, gpuProbe?: string): void {
  record.clipOtherCells = indoorClipCellsOn();
  record.maskOpenings = gpuProbe !== 'scissor' && indoorMaskOn();
}

/** `acDebug.setIndoorClip`: a boolean-like value overrides the page's switch (so `0` is off), null returns to it, undefined only reports. */
export function setIndoorClip(cells?: unknown, mask?: unknown): { cells: boolean; mask: boolean } {
  if (cells !== undefined) setIndoorClipCellsOverride(cells === null ? null : !!cells);
  if (mask !== undefined) setIndoorMaskOverride(mask === null ? null : !!mask);
  return { cells: indoorClipCellsOn(), mask: indoorMaskOn() };
}

/**
 * `?portalfastexit=`: an ARRIVAL's portal-space exit leaves TunnelContinue as soon as the destination is ready instead of after retail's 2-5 s of padding
 * (effects/PortalSpaceModel.ts, PR #853). On in EVERY edition (the default is true whatever isDreamWeave() says, unlike the switches above); `=0` is the
 * kill switch and the A/B tools' retail arm (retail's CONTINUE timing, with the warm/ring hold still honoured as on origin/main), honoured on every build
 * like the other off values. A logoff never reads it: it keeps retail's timing.
 */
export const PORTAL_FAST_EXIT_DEFAULT = true;

let portalFastExitPage: boolean | null = null;

export const portalFastExitOn: () => boolean = () => {
  portalFastExitPage ??= perfSwitchOn('portalfastexit', {
    search: typeof location !== 'undefined' ? location.search : '',
    dreamWeave: true,
    urlOverrides: urlOverridesEnabled(),
    dreamWeaveDefault: PORTAL_FAST_EXIT_DEFAULT,
  });
  return portalFastExitPage;
};
