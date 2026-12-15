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
import { isDreamWeave } from '../edition.js';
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

/** Candidate 1 (budgeted backlog drain after a gate release): the DreamWeave default, off until measured. */
export const DRAIN_SLICE_DREAMWEAVE_DEFAULT = false;

/** `?drainslice=`: the session gate's backlog drains in budgeted frame slices (dreamweave/perf/DrainSlice.ts). */
export const drainSliceOn: () => boolean = pagePerfSwitch('drainslice', DRAIN_SLICE_DREAMWEAVE_DEFAULT);

/**
 * Perf-lab candidate 3 (oneprog, dreamweave/perf/oneProgramMesh.ts): a server object's opaque double-sided sub-meshes draw FrontSide with a reversed
 * copy of each triangle, so a part's sub-meshes share one shader program and one cull state. Pixels are meant to be unchanged. On in DreamWeave
 * pending the in-game A/B; `?oneprog=0` restores the old sub-meshes.
 */
export const ONE_PROG_DREAMWEAVE_DEFAULT = true;

/** `?oneprog=`: build a server object's opaque double-sided sub-meshes FrontSide (ModelRenderer.createMesh `oneProgram`). */
export const oneProgOn: () => boolean = pagePerfSwitch('oneprog', ONE_PROG_DREAMWEAVE_DEFAULT);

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

/** The outdoor doorway cull (world-geom doorwayCull.ts; fdf0e334 parity): on in DreamWeave; `?doorwaycull=0` stands it down. */
export const DOORWAY_CULL_DREAMWEAVE_DEFAULT = true;
const doorwayCullPage: () => boolean = pagePerfSwitch('doorwaycull', DOORWAY_CULL_DREAMWEAVE_DEFAULT);
let doorwayCullOverride: boolean | null = null;
/** Tools: force the cull on or off at runtime (null: the page's switch). `acDebug.setDoorwayCull` calls it; the same-frame doorway A/B (tools/acgl2-doorway-twin.ts) flips it between captures of one frame. */
export function setDoorwayCullOverride(on: boolean | null): void { doorwayCullOverride = on; }
export const doorwayCullOverrideValue = (): boolean | null => doorwayCullOverride;
export const doorwayCullOn: () => boolean = () => doorwayCullOverride ?? doorwayCullPage();
/** The planes stage of that cull (fdf0e334 `?doorwayplanes=`): on in DreamWeave; `?doorwayplanes=0` leaves the rectangle stages alone. */
export const DOORWAY_PLANES_DREAMWEAVE_DEFAULT = true;
const doorwayPlanesPage: () => boolean = pagePerfSwitch('doorwayplanes', DOORWAY_PLANES_DREAMWEAVE_DEFAULT);
let doorwayPlanesOverride: boolean | null = null;
/** As `setDoorwayCullOverride`, for the planes stage. */
export function setDoorwayPlanesOverride(on: boolean | null): void { doorwayPlanesOverride = on; }
export const doorwayPlanesOverrideValue = (): boolean | null => doorwayPlanesOverride;
export const doorwayPlanesOn: () => boolean = () => doorwayPlanesOverride ?? doorwayPlanesPage();
