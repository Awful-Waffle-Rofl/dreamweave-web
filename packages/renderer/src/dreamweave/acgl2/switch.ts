import { GRASS_MAX_RADIUS_M, GRASS_STYLE_COUNT } from '@ac/acgl2/grass/contract.js';
import { FAR_DEFAULTS, type FarInput } from '@ac/acgl2/far/contract.js';
import { RAIN_DEFAULTS, type RainInput } from '@ac/acgl2/rain/contract.js';
import type { GpuPassHandle } from './gpuPassHandle.js';
import type { CoverLoad } from './coverLoad.js';
/**
 * The search string the acgl2 install reads its knobs from. A release build (no diagnostics) keeps nothing: every `?acgl2*` parameter is a debug knob and is dropped, so the
 * page runs on the defaults (acgl2, three off). `diagTools` true (the diagnostics build with its debug tools on) passes the search through.
 */
export function acgl2SearchFor(search: string, diagTools: boolean): string {
  return diagTools ? search : '';
}

/**
 * `?acgl2filter=linear` builds acgl2's texture arrays the way three.js filters (SRGB8_ALPHA8, mips averaged in linear light). A MEASUREMENT
 * switch for the gamma-vs-linear question (docs/acgl2-light-parity.md), not a look: anything else, or no parameter, is retail's gamma-space filtering.
 */
export function acgl2FilterSpace(search: string): 'gamma' | 'linear' {
  return new URLSearchParams(search).get('acgl2filter')?.trim().toLowerCase() === 'linear' ? 'linear' : 'gamma';
}

/**
 * `?acgl2texbudget=<MiB>` caps the level-0 bytes all of acgl2's texture arrays may hold (default 512). A MEASUREMENT switch: a long session fills the arrays and a texture that no
 * longer fits has to be drawn some other way, so the A/B tools shrink the budget to meet that case in a fresh page. A value that is not a whole number of MiB from 8 to 1024 is
 * ignored (undefined = the default).
 */
export function acgl2TextureBudgetBytes(search: string): number | undefined {
  const raw = new URLSearchParams(search).get('acgl2texbudget')?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const mib = Number(raw);
  return mib >= 8 && mib <= 1024 ? mib * 1024 * 1024 : undefined;
}

/**
 * The draw executor's two run-merging switches (acgl2 `Executor.ts`): `coalesce` turns consecutive records of one mesh over consecutive part rows into one
 * instanced draw, `multidraw` turns consecutive records sharing (pipeline, bucket, surface) into one WEBGL_multi_draw call and quietly falls back to the plain
 * draw loop where the extension is missing. `?acgl2exec=` picks them: `coalesce`, `multidraw`, `both` (or a comma list of those), `off` / `none` for neither; absent or
 * anything else keeps `ACGL2_EXEC_DEFAULT`. In a list the named switches win over `off` / `none` (`off,both` resolves to both).
 */
export interface Acgl2ExecSwitches {
  coalesce: boolean;
  multidraw: boolean;
}

export const ACGL2_EXEC_DEFAULT: Readonly<Acgl2ExecSwitches> = Object.freeze({ coalesce: false, multidraw: false });

export function acgl2ExecFromSearch(search: string): Acgl2ExecSwitches {
  const raw = new URLSearchParams(search).get('acgl2exec');
  if (raw === null) return { ...ACGL2_EXEC_DEFAULT };
  const words = raw.toLowerCase().split(',').map((w) => w.trim()).filter((w) => w !== '');
  if (words.length === 0 || !words.every((w) => w === 'coalesce' || w === 'multidraw' || w === 'both' || w === 'off' || w === 'none')) return { ...ACGL2_EXEC_DEFAULT };
  const has = (w: string): boolean => (words as string[]).includes(w);
  return { coalesce: has('coalesce') || has('both'), multidraw: has('multidraw') || has('both') };
}

/**
 * The server-object feed's switches (objectFeed.ts). `?acgl2objects=0` (also `off`, `false`, `no`) turns the whole feed off: acgl2 draws no server object and three draws them all;
 * `?acgl2skip=creature,player,item,held,self` leaves the named kinds on three (a creature is any non-player Creature, player is every OTHER player, an item is everything else in the world, held is
 * what a creature carries, self is the local player and what it holds: A4.7b); `?acgl2recolour=0` is the kill switch for the appearance layer (A3.1): objects that carry palette or texture changes
 * then stay on three (default on: acgl2 dresses them through `acgl2.appearance`). All of them are also `__ac.acgl2.knobs.objects`, read every frame.
 */
export interface Acgl2ObjectKnobs {
  off: boolean;
  skipPlayer: boolean;
  skipCreature: boolean;
  skipItem: boolean;
  skipHeld: boolean;
  /** The local player (A4.7b): `?acgl2skip=self` leaves it, and its viewer fade, on three. */
  skipSelf: boolean;
  recolour: boolean;
  /** Recoloured objects (and held copies) dressed per frame (default 3 = DRESSES_PER_FRAME; `?acgl2dresscap=N`). Each decodes its palette-indexed textures on first sight; a recoloured object past the cap is absent for a frame or more under a frame with no three fallback, so such a frame raises it. */
  dressCap?: number;
  /**
   * H4 (default 0 = off). `?acgl2dynfeed=1` (or 1 here): the dynamic band composes a part's matrix only when its entry matrix, animation frame or env cells changed since
   * it was last composed (`DynamicParts.skipUnchanged`); the matrices the band holds are the same either way (A/B arm `acgl2-dynfeed`). `?acgl2dynfeed=2`: also
   * `DynamicParts.paddedFiling` (a part that moves inside the circle it was filed with is not re-filed; A/B arm `acgl2-dynfeed2`).
   */
  dynFeed?: 0 | 1 | 2;
  /** H12 (default on; `?acgl2listfix=0`, also `off`, `false`, `no`, or false here, turns it off): a static landscape part's visit (frustum, level, CYpt) is skipped while the camera state is the last frame's (`World.reuseStatic`); the lists are the same either way (A/B arm `acgl2-listfix`; the `acgl2` arm sets it false, so it is the off baseline). */
  listFix?: boolean;
  /** M6 (default on; `?acgl2feedfx=0`, also `off`, `false`, `no`, or false here, turns it off): a server object part whose sphere is larger than the 24 m grid can hold (a Sky Rift decor disc, ObjScale 10000) is drawn by acgl2 from the wide list; off, the feed unfiles it (acgl2 refuses the part) and three draws it (A/B arm `acgl2-nofeedfx`). */
  feedFx?: boolean;
}

export function objectKnobsFromSearch(search: string): Acgl2ObjectKnobs {
  const q = new URLSearchParams(search);
  const flag = (v: string | null): boolean => v !== null && /^(1|true|on|yes)$/i.test(v.trim());
  const objects = q.get('acgl2objects');
  const recolourParam = q.get('acgl2recolour');
  const dynFeedParam = q.get('acgl2dynfeed');
  const listFixParam = q.get('acgl2listfix');
  const feedFxParam = q.get('acgl2feedfx');
  const dressCapN = Number(q.get('acgl2dresscap'));
  const skip = new Set((q.get('acgl2skip') ?? '').toLowerCase().split(',').map((x) => x.trim()).filter((x) => x !== ''));
  return {
    off: objects !== null && /^(0|false|off|no)$/i.test(objects.trim()),
    skipPlayer: skip.has('player'),
    skipCreature: skip.has('creature'),
    skipItem: skip.has('item'),
    skipHeld: skip.has('held'),
    skipSelf: skip.has('self'),
    recolour: !(recolourParam !== null && /^(0|false|off|no)$/i.test(recolourParam.trim())),
    dynFeed: dynFeedParam !== null && dynFeedParam.trim() === '2' ? 2 : flag(dynFeedParam) ? 1 : 0,
    listFix: !(listFixParam !== null && /^(0|false|off|no)$/i.test(listFixParam.trim())),
    feedFx: !(feedFxParam !== null && /^(0|false|off|no)$/i.test(feedFxParam.trim())),
    ...(q.get('acgl2dresscap') !== null && Number.isInteger(dressCapN) && dressCapN > 0 ? { dressCap: dressCapN } : {}),
  };
}

/** Per-frame numbers acgl2 reports (`__ac.acgl2.stats`; names are the contract tools/lib/perf-frame-recorder.ts and pixel-twin-lib.ts read). */
export interface Acgl2HandleStats {
  draws: number;
  glCalls: number;
  programSwitches: number;
  textureBinds: number;
  triangles: number;
  partsTested: number;
  partsDrawn: number;
  cullMs: number;
  submitMs: number;
  /** World capacity (acgl2 landblock slots): in use now / total, and the cumulative requests refused or evicted for lack of a slot (non-zero = terrain is missing). */
  blocksLoaded: number;
  blocksCapacity: number;
  blocksRefused: number;
  blocksEvicted: number;
}

/** `window.__ac.acgl2`. Present (even while off) on a page that can draw with acgl2, absent on one that cannot. */
export interface Acgl2Handle {
  /** The acgl2 path is on and drawing outdoor frames. False while off, after a failure and while acgl2 is not yet built. */
  enabled: boolean;
  /** CPU ms acgl2 spent last frame (beginFrame + drawOpaque + drawAlpha); 0 on a frame three drew alone. */
  frameMs: number;
  stats: Acgl2HandleStats;
  /** Diagnosis switches for the live tools (all false = the normal frame): a debug build only, read once per frame. */
  knobs: Acgl2Knobs;
  /** Debug: tell the world model to load the objects of EVERY loaded terrain block (the feed otherwise follows the object streamer). Returns the block count. */
  forceAllObjects?(): number;
  /** Debug (the A/B tool logs it): how many world emitters acgl2 draws right now (A4.4c). 0 on a frame three drew alone and with `knobs.particles` false. */
  worldParticles?(): number;
  /** Debug (the live tools): the built Acgl2 instance, null before the first enable. A debug page only; nothing in the host reads it. */
  debugInstance?(): unknown;
  /** Covered loading (coverLoad.ts): its books, and `budgetMs`, which a host that draws the tunnel off the main thread may raise. */
  coverLoad?: CoverLoad;
  /** Debug (tools/acgl2-feed-reject-probe.ts): the host's object feed (`traceWhy`, `whyOf`, `counts.declined`), null while the host feeds no objects. A debug page only; nothing in the host reads it. */
  objectFeed?(): unknown;
  /** The hidden-doorway rule's host surface (acgl2 `DoorwayQueries`), set when the instance is built; absent before the first enable. */
  doorwayQuery?: DoorwayQueryHandle;
  /** U0b: the per-pass GPU timer (acgl2 `GpuPassTimer`), off until a perf tool or the DreamWeave GPU meter (perf/gpuMeter.ts) enables it. Absent before the first enable and on a core without it. */
  gpuPass?: GpuPassHandle;
}

/** What the host's gate pass needs of the hidden-doorway rule (install.ts builds it over the Acgl2 instance). */
export interface DoorwayQueryHandle {
  /** Once per frame before the gate rule: the camera pose (position, unit view direction in one space). Reads finished answers and advances the verdicts. */
  begin(cam: ArrayLike<number>): void;
  /** The doorway `key` drew no samples last frame (its gate stays closed). */
  hidden(key: number): boolean;
  /** The degrade level the building shell filed under doorway key base `base` last settled on (255: none yet, or acgl2 holds no such shell). */
  shellLevel(base: number): number;
  /** Switch the rule on or off (off drops every verdict). */
  setOn(on: boolean): void;
  /** The view changed shape (canvas size or pixel ratio): forget every verdict and drop the answers in flight. */
  reset(): void;
  /** DRY mode: queries run and verdicts are kept, but no gate is closed and no pass is skipped (the pixel twin's control arm). */
  setDry(on: boolean): void;
  /** Whether the manager issues queries (false where a read is dear and the page does not force it). */
  readonly usesGl: boolean;
  /** Counters for the live report. */
  report(): { usesGl: boolean; active: boolean; issued: number; reads: number; results: number; zeroResults: number; hiddenDoorways: number; keys: number; skippedBusy: number; skippedForeign: number; droppedStale: number; droppedMoved: number; droppedGap: number; droppedEpoch: number; reopenedMoved: number; expired: number; fastFrames: number; resets: number; watchdog: boolean; closedGates: number; closedCells: number };
}

export interface Acgl2Knobs {
  /** Return from the frame early, after the named step (the rest of the frame is not drawn): what the frame holds at that point. */
  stopAfter: 'none' | 'sky' | 'opaque' | 'main';
  /** The server-object feed (A3.3): see Acgl2ObjectKnobs. */
  objects: Acgl2ObjectKnobs;
  /** GPU bisect (H5): while acgl2 draws sky pass 0, its opaque pass and its alpha pass (NOT sky pass 1, which runs after the three main pass), `discard` turns RASTERIZER_DISCARD on (vertex work only, no fragments) and `scissor` clips to one pixel (setup and clipping, almost no fragments). A measurement arm, never a look. With ground cover on, `discard` ends at the grass: its capture turns the discard off when it is done, so what is drawn after it is rasterised again; measure that arm with the grass off. */
  gpuProbe: 'none' | 'discard' | 'scissor';
  /**
   * The post chain's diagnostics switch (F1): `target` draws the world through the chain's offscreen target with no stage (the resolve and the composite alone), `identity` adds the built-in identity stage
   * (one more fullscreen copy), `depth` is `target` that also resolves the scene depth. A measurement and test arm, never a look; the effects switch the chain on through their own stages. Read every frame.
   */
  post: 'none' | 'target' | 'identity' | 'depth';
  /**
   * The lightweight sun shadow (M6): acgl2 draws its near casters depth-only into the near cascade map and its `land` and `mesh` programs sample it with one hardware-PCF tap. On a frame where
   * it runs, the host fits the near cascade itself and hands the map over. `?acgl2shadow=1` (also `on`, `true`, `yes`) forces it on, `?acgl2shadow=0` (also `off`, `false`, `no`) forces it off,
   * and with no parameter (`null`) it is ON (the host's `shadows` Enhanced effect, the High tier's, decides whether a shadow is fitted and drawn). Read every frame.
   */
  shadow: boolean | null;
  /**
   * Passive grass (grassHost.ts): `?acgl2grass=1` (also `on`, `true`, `yes`) forces it on at the default density, `0` (also `off`, `false`, `no`) forces it off, a positive number forces it on at that
   * density, and no parameter or anything else (`null`) leaves it to the `grass` Enhanced effect. Medium and High only either way. Read once, at handle creation.
   */
  grass: boolean | number | null;
  /**
   * Look selector for the passive grass (grassHost.ts, `GRASS_STYLES` in acgl2 grass/contract.ts): `null` (absent, or anything that is not a whole number 0..9) is the shipped look, `GRASS_DEFAULT_STYLE`
   * (ground cover: the cards in patches, drawn from plant pictures); `?acgl2grassstyle=N` (an integer 0..9) selects another look for comparison. Only the programs the selected look draws with are compiled. Read every frame, so the live tool sets
   * `__ac.acgl2.knobs.grassStyle` per shot. Only matters while grass is on.
   */
  grassStyle: number | null;
  /**
   * Whether the passive grass receives the sun shadow (one shadow-map tap at each blade's root, five over a card's footprint, acgl2 shaders/shadow.ts GLSL_SHADOW_RECEIVE_GRASS and _CARD): `?acgl2grassshadow=1` forces it on, `0` forces it off
   * (the grass programs are then compiled without the receiver: the cost of grass as it was), absent or `null` follows the `shadows` Enhanced effect (High). Read every frame, so the live tools set
   * `__ac.acgl2.knobs.grassShadow` per arm. Only matters while grass is on.
   */
  grassShadow: boolean | null;
  /**
   * `false` places the passive grass as it was before it followed the drawn ground (the bilinear mix of the corner densities; acgl2 grass/contract.ts `GrassInput.ground`). A runtime knob only, set by the live
   * tools (`__ac.acgl2.knobs.grassGround`; the cost A/B's old arm); absent or anything else is the shipped placement. Read every frame. Only matters while grass is on.
   */
  grassGround?: boolean | null;
  /**
   * The distance, metres, over which a blade or card of the passive grass rises out of the ground as the character approaches (acgl2 `GrassInput.fadeBandM`): `?acgl2grassband=N` (0..32), or live
   * `__ac.acgl2.knobs.grassBand = 6`. 0 = a hard on / off switch with no fade at the outer edge either (not the look before the band). Absent or `null`: the look's own band. Read every frame. Only matters while grass is on.
   */
  grassBand?: number | null;
  /**
   * How far from the character the passive grass reaches, metres (acgl2 `GrassInput.radiusM`): `?acgl2grassradius=N` (2..70), or live `__ac.acgl2.knobs.grassRadius = 64`. Absent or `null`: the shipped look's
   * 64 at High (grassHost.ts GRASS_HIGH_RADIUS_M), else the look's own radius (32 for the shipped one). Read every frame. Only matters while grass is on.
   */
  grassRadius?: number | null;
  /**
   * Far scenery (acgl2 far/FarScenery.ts): trees, large bushes and rocks past the object ring, as cards baked from their real models. Absent or `null`: the Distant Trees
   * row decides (gfx/farTerrain.ts). `?acgl2far=1` / `?acgl2far=0`, or live `__ac.acgl2.knobs.farScenery = true` / `false`, forces it; an object forces it on with parts of the shipped settings changed (`{ minPx: 4 }`). Read every frame.
   */
  farScenery?: boolean | Partial<FarInput> | null;
  /**
   * Falling rain drops in place of the two rain sheets (acgl2 rain/RainPass.ts). Absent or `null`: on with every preset but Classic (gfx/rain.ts). `?acgl2rain=1` / `?acgl2rain=0`, or live
   * `__ac.acgl2.knobs.rain = true` / `false`, forces it; an object forces it on with parts of the shipped settings changed (`{ drops: 12000 }`). Read every frame.
   */
  rain?: boolean | Partial<RainInput> | null;
}

/** `?acgl2rain=1` (also `on`, `true`, `yes`) forces the rain drops on, `?acgl2rain=0` (also `off`, `false`, `no`) forces them off; anything else is `null`: the preset decides. */
export function acgl2RainFromSearch(search: string): boolean | null {
  const v = (new URLSearchParams(search).get('acgl2rain') ?? '').trim();
  return /^(1|true|on|yes)$/i.test(v) ? true : /^(0|false|off|no)$/i.test(v) ? false : null;
}

/** An object knob merged with the defaults: one reused object, refilled each call, so the frame allocates nothing. */
const rainMerged: RainInput = { ...RAIN_DEFAULTS };
/** `knobs.rain` over the preset's answer (`on`, gfx/rain.ts), as the frame's input: null = off. */
export function rainInput(knob: Acgl2Knobs['rain'], on: boolean): RainInput | null {
  if (knob === null || knob === undefined) return on ? RAIN_DEFAULTS : null;
  if (knob === false) return null;
  if (knob === true) return RAIN_DEFAULTS;
  rainMerged.drops = knob.drops ?? RAIN_DEFAULTS.drops;
  rainMerged.fallMps = knob.fallMps ?? RAIN_DEFAULTS.fallMps;
  rainMerged.windX = knob.windX ?? RAIN_DEFAULTS.windX;
  rainMerged.windZ = knob.windZ ?? RAIN_DEFAULTS.windZ;
  rainMerged.shutterSec = knob.shutterSec ?? RAIN_DEFAULTS.shutterSec;
  rainMerged.brightness = knob.brightness ?? RAIN_DEFAULTS.brightness;
  rainMerged.cover = knob.cover; // absent: on (rain/contract.ts)
  return rainMerged;
}

/** `?acgl2far=1` (also `on`, `true`, `yes`) forces far scenery on, `?acgl2far=0` (also `off`, `false`, `no`) forces it off; anything else is `null`: the Distant Trees row decides. */
export function acgl2FarFromSearch(search: string): boolean | null {
  const v = (new URLSearchParams(search).get('acgl2far') ?? '').trim();
  return /^(1|true|on|yes)$/i.test(v) ? true : /^(0|false|off|no)$/i.test(v) ? false : null;
}

/** `knobs.farScenery` over the Distant Trees row's answer, as the frame's input: null = off. */
export function farSceneryInput(knob: Acgl2Knobs['farScenery'], row: boolean): FarInput | null {
  const v = knob ?? row;
  if (v === false) return null;
  return v === true ? FAR_DEFAULTS : { ...FAR_DEFAULTS, ...v };
}

/**
 * `?acgl2shadow=1` (also `on`, `true`, `yes`) forces acgl2's own sun shadow on, `?acgl2shadow=0` (also `off`, `false`, `no`) forces it off; no parameter, or anything else, is `null`:
 * the default, which `shadowWanted` resolves to on (the host's `shadows` effect, High tier, still gates the fit).
 */
export function acgl2ShadowFromSearch(search: string): boolean | null {
  const raw = new URLSearchParams(search).get('acgl2shadow');
  if (raw === null) return null;
  if (/^(1|true|on|yes)$/i.test(raw.trim())) return true;
  if (/^(0|false|off|no)$/i.test(raw.trim())) return false;
  return null;
}

/** `?acgl2grass`: `1|on|true|yes` -> true, `0|off|false|no` -> false, a finite number above 0 -> that number (the density), anything else or absent -> null. */
export function acgl2GrassFromSearch(search: string): boolean | number | null {
  const raw = new URLSearchParams(search).get('acgl2grass');
  if (raw === null) return null;
  const t = raw.trim();
  if (/^(1|true|on|yes)$/i.test(t)) return true;
  if (/^(0|false|off|no)$/i.test(t)) return false;
  if (/^[0-9]*\.?[0-9]+(e[+-]?[0-9]+)?$/i.test(t)) { const n = Number(t); if (Number.isFinite(n) && n > 0) return n; }
  return null;
}

/** `?acgl2grassstyle`: a whole number from 0 to the last style of GRASS_STYLES, else null (the shipped look, GRASS_DEFAULT_STYLE). */
export function acgl2GrassStyleFromSearch(search: string): number | null {
  const raw = new URLSearchParams(search).get('acgl2grassstyle');
  if (raw === null) return null;
  const t = raw.trim();
  if (!/^[0-9]{1,2}$/.test(t)) return null;
  const n = Number(t);
  return n < GRASS_STYLE_COUNT ? n : null;
}

/** `?acgl2grassradius`: a number of metres the grass window can cover, else null (the look's own radius). */
export function acgl2GrassRadiusFromSearch(search: string): number | null {
  const t = (new URLSearchParams(search).get('acgl2grassradius') ?? '').trim();
  if (!/^[0-9]{1,2}(\.[0-9]+)?$/.test(t)) return null;
  const n = Number(t);
  return n >= 2 && n <= GRASS_MAX_RADIUS_M ? n : null;
}

/** `?acgl2grassband`: a number of metres from 0 to 32, else null (the look's own band). */
export function acgl2GrassBandFromSearch(search: string): number | null {
  const raw = new URLSearchParams(search).get('acgl2grassband');
  if (raw === null) return null;
  const t = raw.trim();
  if (!/^[0-9]{1,2}(\.[0-9]+)?$/.test(t)) return null;
  const n = Number(t);
  return n <= 32 ? n : null;
}

/** `?acgl2grassshadow`: `1|on|true|yes` -> true, `0|off|false|no` -> false, anything else or absent -> null (follow the `shadows` effect). */
export function acgl2GrassShadowFromSearch(search: string): boolean | null {
  const raw = new URLSearchParams(search).get('acgl2grassshadow');
  if (raw === null) return null;
  const t = raw.trim();
  if (/^(1|true|on|yes)$/i.test(t)) return true;
  if (/^(0|false|off|no)$/i.test(t)) return false;
  return null;
}

/** Whether acgl2 takes over the sun shadow this frame, as far as the knobs go: an explicit `shadow` wins, else on (the host's `shadows` effect still gates the fit). */
export function shadowWanted(knobs: { readonly shadow: boolean | null }): boolean {
  return knobs.shadow ?? true;
}

export const ACGL2_STAT_KEYS = ['draws', 'glCalls', 'programSwitches', 'textureBinds', 'triangles', 'partsTested', 'partsDrawn', 'cullMs', 'submitMs', 'blocksLoaded', 'blocksCapacity', 'blocksRefused', 'blocksEvicted'] as const;

export function zeroStats(): Acgl2HandleStats {
  return { draws: 0, glCalls: 0, programSwitches: 0, textureBinds: 0, triangles: 0, partsTested: 0, partsDrawn: 0, cullMs: 0, submitMs: 0, blocksLoaded: 0, blocksCapacity: 0, blocksRefused: 0, blocksEvicted: 0 };
}

/** A shared all-zero stats object (read-only), so a frame three drew alone costs no allocation. */
export const ZERO_STATS: Readonly<Acgl2HandleStats> = Object.freeze(zeroStats());

export function createAcgl2Handle(search = ''): Acgl2Handle {
  return { enabled: false, frameMs: 0, stats: zeroStats(), knobs: { stopAfter: 'none', gpuProbe: 'none', post: 'none', shadow: acgl2ShadowFromSearch(search), farScenery: acgl2FarFromSearch(search), rain: acgl2RainFromSearch(search), grass: acgl2GrassFromSearch(search), grassStyle: acgl2GrassStyleFromSearch(search), grassShadow: acgl2GrassShadowFromSearch(search), grassBand: acgl2GrassBandFromSearch(search), grassRadius: acgl2GrassRadiusFromSearch(search), objects: objectKnobsFromSearch(search) } };
}

/** Copy acgl2's FrameStats into the handle's stats object in place (the page holds a reference to it). */
export function copyStats(into: Acgl2HandleStats, from: Readonly<Acgl2HandleStats>): void {
  for (const k of ACGL2_STAT_KEYS) into[k] = from[k];
}
