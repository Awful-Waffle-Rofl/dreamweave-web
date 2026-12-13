import { viewKnobsFromSearch, type Acgl2ViewKnobs } from './creatureViews.js';

const ON_WORD = /^(1|true|on|yes)$/i;
const OFF_WORD = /^(0|false|off|no)$/i;

/** Which renderer draws the world frame. */
export type RendererKind = 'acgl2' | 'three';

/** Why `rendererChoice` answered what it did (the tests and the page log read this, never the URL). */
export type RendererReason =
  | 'ac1999-world'
  | 'url-renderer-acgl2'
  | 'url-renderer-three'
  | 'url-acgl2-on'
  | 'url-acgl2-off'
  | 'software-gpu'
  | 'stored'
  | 'default';

export interface RendererChoice {
  renderer: RendererKind;
  /** acgl2 is the only drawer of the world frame (the handle's `knobs.threeOff` start value). Only meaningful with `renderer: 'acgl2'`; false for a three that was forced. */
  threeOff: boolean;
  reason: RendererReason;
}

export interface RendererContext {
  /** The booted world is an AC1999 one (`ac1999World` in main.ts): acgl2 has no dats for it, so three always draws it. */
  ac1999World: boolean;
  /** The probe's `softwareGpu` (boot/Capability.ts; the same flag GfxSettings pins Classic on). */
  softwareGpu: boolean;
  /** A stored player choice (none is persisted yet). Beats the default, loses to the URL, a 1999 world and a software GPU. */
  stored?: RendererKind | null;
}

/** The context a caller with nothing known about the page uses (tests, a handle built without the page's answer): no 1999 world, a hardware GPU, nothing stored. */
export const RENDERER_CONTEXT_NONE: Readonly<RendererContext> = Object.freeze({ ac1999World: false, softwareGpu: false });

/** `?acgl2threeoff=1` (also `on`, `true`, `yes`): the hybrid knob that makes acgl2 the only drawer of the world frame; anything else, or no parameter, keeps three in the frame. */
function acgl2ThreeOffFromSearch(search: string): boolean {
  const raw = new URLSearchParams(search).get('acgl2threeoff');
  return raw !== null && ON_WORD.test(raw.trim());
}

/** `?renderer=acgl2` or `?renderer=three` (case-insensitive); any other value, or none, is not a choice. */
function rendererParam(q: URLSearchParams): RendererKind | null {
  const v = q.get('renderer')?.trim().toLowerCase();
  return v === 'acgl2' || v === 'three' ? v : null;
}

/** `?acgl2=1` (also `true`, `on`, `yes`) is on, `?acgl2=0` (also `false`, `off`, `no`) is off, anything else, or no parameter, says nothing. */
function acgl2Param(q: URLSearchParams): boolean | null {
  const raw = q.get('acgl2')?.trim();
  if (raw === undefined) return null;
  return ON_WORD.test(raw) ? true : OFF_WORD.test(raw) ? false : null;
}

/**
 * THE renderer decision: the one place the URL, the world and the GPU are weighed. Everything that needs to know whether acgl2 draws this page (main's streaming check, the
 * page setup, the install, the handle's threeOff default) asks here and never reads the URL itself. Order, first match wins:
 * 1. A 1999 world is three, whatever the URL says (acgl2 has no dats for it and would fail).
 * 2. `?renderer=acgl2` is acgl2 with three off, on any GPU; `?renderer=three` is three.
 * 3. `?acgl2=1` is acgl2 on its hybrid terms (three stays in the frame unless `?acgl2threeoff=1`); `?acgl2=0` is three. An explicit URL spelling is honoured on a software GPU too.
 * 4. A software GPU is three (it overrides a stored choice and any later default flip; only the URL beats it).
 * 5. A stored choice (`acgl2` means acgl2 with three off).
 * 6. The default: three.
 * `threeOff` for a three that was forced (1999, software, `?renderer=three`, `?acgl2=0`) is false; for the default three it carries `?acgl2threeoff=1`, so a debug page that
 * turns acgl2 on at run time (`acDebug.setAcgl2`) keeps starting in the state its URL names.
 */
export function rendererChoice(search: string, ctx: RendererContext): RendererChoice {
  const q = new URLSearchParams(search);
  if (ctx.ac1999World) return { renderer: 'three', threeOff: false, reason: 'ac1999-world' };
  const renderer = rendererParam(q);
  if (renderer === 'acgl2') return { renderer: 'acgl2', threeOff: true, reason: 'url-renderer-acgl2' };
  if (renderer === 'three') return { renderer: 'three', threeOff: false, reason: 'url-renderer-three' };
  const legacy = acgl2Param(q);
  if (legacy === true) return { renderer: 'acgl2', threeOff: acgl2ThreeOffFromSearch(search), reason: 'url-acgl2-on' };
  if (legacy === false) return { renderer: 'three', threeOff: false, reason: 'url-acgl2-off' };
  if (ctx.softwareGpu) return { renderer: 'three', threeOff: false, reason: 'software-gpu' };
  if (ctx.stored === 'acgl2') return { renderer: 'acgl2', threeOff: true, reason: 'stored' };
  if (ctx.stored === 'three') return { renderer: 'three', threeOff: false, reason: 'stored' };
  return { renderer: 'three', threeOff: acgl2ThreeOffFromSearch(search), reason: 'default' };
}

/**
 * The search string the acgl2 install reads its knobs from. A release build (no diagnostics) keeps the renderer choice and nothing else: `?renderer=acgl2|three` and `?acgl2=1|0`
 * (as `?acgl2=1` / `?acgl2=0`, valid spellings only) survive; every other `?acgl2*` parameter is a debug knob and is dropped, so the page runs on the defaults.
 * `diagTools` true (the diagnostics build with its debug tools on) passes the search through.
 */
export function acgl2SearchFor(search: string, diagTools: boolean): string {
  if (diagTools) return search;
  const q = new URLSearchParams(search);
  const out = new URLSearchParams();
  const renderer = rendererParam(q);
  if (renderer !== null) out.set('renderer', renderer);
  const legacy = acgl2Param(q);
  if (legacy !== null) out.set('acgl2', legacy ? '1' : '0');
  const text = out.toString();
  return text === '' ? '' : `?${text}`;
}

/** What main.ts reads of the renderer decision: every field is derived here, so a consumer never re-derives it from the URL. */
export interface PageRenderer {
  /** The release-filtered search the install reads its knobs from (`acgl2SearchFor`). */
  search: string;
  choice: RendererChoice;
  /** acgl2 draws the world frame on this boot: local dat streaming must not apply (it treats a not-yet-read file as absent), and the install turns acgl2 on. */
  drawsWorld: boolean;
  /** The page carries acgl2's feed hubs and pooled-mesh tracking: acgl2 draws, or the diagnostics build with its debug tools on may switch it on at run time. */
  page: boolean;
}

export function pageRenderer(rawSearch: string, diagTools: boolean, ctx: RendererContext): PageRenderer {
  const search = acgl2SearchFor(rawSearch, diagTools);
  const choice = rendererChoice(search, ctx);
  const drawsWorld = choice.renderer === 'acgl2';
  return { search, choice, drawsWorld, page: diagTools || drawsWorld };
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
  /** The feed remembers each object's part walk until its PartWatch is dirtied (default on; `?acgl2partwatch=0`, or false here, walks every part of every object every frame, the A/B arm `acgl2-nowatch`). */
  partWatch?: boolean;
  /**
   * `?acgl2detach=1` (default off): for an object acgl2 drew, the host hides its ROOT from three's main pass instead of its parts, and the object batch leaves it out of
   * its walk (hypothesis H2: three's per-frame work for objects acgl2 draws). Only while the sun shadow pass is off (three's casters need the parts' matrices), and never
   * for the local player or an object holding a light.
   */
  detach?: boolean;
  /**
   * `?acgl2batchskip=0` turns it off (default ON): the object batch leaves out the roots acgl2 drew last frame (the batch otherwise still shows their instances, which draws them a second time).
   * Unlike `detach` it applies while the sun shadow pass is on (the casters are the parts, not the batch). `detach` implies it.
   */
  batchSkip?: boolean;
  /**
   * `?acgl2batchempty=0` turns it off (default ON): the object batch hides a class's BatchedMesh while none of its instances is shown. With `batchSkip` on, every class whose roots acgl2 drew is
   * left with no instance, and three still ran its draw path for it (program and uniform setup) to draw nothing. No pixel changes (a draw of no instance writes none).
   */
  batchEmpty?: boolean;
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
  const watchParam = q.get('acgl2partwatch');
  const detachParam = q.get('acgl2detach');
  const batchSkipParam = q.get('acgl2batchskip');
  const batchEmptyParam = q.get('acgl2batchempty');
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
    partWatch: !(watchParam !== null && /^(0|false|off|no)$/i.test(watchParam.trim())),
    detach: flag(detachParam),
    batchSkip: !(batchSkipParam !== null && /^(0|false|off|no)$/i.test(batchSkipParam.trim())),
    batchEmpty: !(batchEmptyParam !== null && /^(0|false|off|no)$/i.test(batchEmptyParam.trim())),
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
  /** Diagnosis switches for tools/acgl2-live-probe.ts (all false = the normal frame): a debug build only, read once per frame. */
  knobs: Acgl2Knobs;
  /** Debug: tell the world model to load the objects of EVERY loaded terrain block (the feed otherwise follows the object streamer). Returns the block count. */
  forceAllObjects?(): number;
  /** Debug (the A/B tool logs it): how many world emitters acgl2 draws right now (A4.4c). 0 on a frame three drew alone and with `knobs.particles` false. */
  worldParticles?(): number;
  /** Debug (tools/acgl2-live-lightdump.ts): the built Acgl2 instance, null before the first enable. A debug page only; nothing in the host reads it. */
  debugInstance?(): unknown;
  /** Debug (tools/acgl2-feed-reject-probe.ts): the host's object feed (`traceWhy`, `whyOf`, `counts.declined`), null while the host feeds no objects. A debug page only; nothing in the host reads it. */
  objectFeed?(): unknown;
}

export interface Acgl2Knobs {
  /** The CreatureMode views (A4.8c.2): which kinds acgl2 draws, see creatureViews.ts `Acgl2ViewKnobs`. */
  views: Acgl2ViewKnobs;
  /** Do not hide the ported roots from three's main pass (three draws its own world as well as acgl2). With the cell feed attached acgl2 still draws the cells, and three's cell drawables are not hidden either, so every cell renders twice: a debug A/B only. */
  noPorted: boolean;
  /** Return from the frame early, after the named step (the rest of the frame is not drawn): what the frame holds at that point. */
  stopAfter: 'none' | 'sky' | 'opaque' | 'main';
  /** Draw three's sun shadow maps with the ported roots in them, as before the host-tax work (the A/B arm `acgl2-legacy`). */
  keepShadowCasters: boolean;
  /** Render the sky pre-pass through the world scene with everything else hidden, as before the host-tax work (the A/B arm `acgl2-legacy`). */
  legacyPrepass: boolean;
  /** Draw the sky with three.js as before A4.5 (the A/B arm for the sky): the pre-pass keeps the sky objects and acgl2 draws no sky pass. */
  threeSky: boolean;
  /** The server-object feed (A3.3): see Acgl2ObjectKnobs. */
  objects: Acgl2ObjectKnobs;
  /** GPU bisect (H5): while acgl2 draws sky pass 0, its opaque pass and its alpha pass (NOT sky pass 1, which runs after the three main pass), `discard` turns RASTERIZER_DISCARD on (vertex work only, no fragments) and `scissor` clips to one pixel (setup and clipping, almost no fragments). A measurement arm, never a look. */
  gpuProbe: 'none' | 'discard' | 'scissor';
  /** The world emitters (A4.4c): acgl2 draws the particle systems of statics, scenery, server objects and the player (default on). `?acgl2particles=0` (also `off`, `false`, `no`) keeps them on three; read every frame. */
  particles: boolean;
  /** The horizon ring (M6): acgl2 draws DreamWeave's distant terrain ring that three.js builds (default on). `?acgl2horizon=0` (also `off`, `false`, `no`) keeps it on three; read every frame. */
  horizon: boolean;
  /** The world markers (M6): acgl2 draws the quest glyphs, pin and Nav beams, labels and Patrol's rings after its alpha pass (default on). `?acgl2markers=0` (also `off`, `false`, `no`) keeps them on three; read every frame. */
  markers: boolean;
  /**
   * The sky takeover (M6): while acgl2 draws the retail sky objects, it draws the gradient sphere under them too and three's sky pre-pass shrinks to a bare clear (default ON). `?acgl2sky=0`
   * (also `off`, `false`, `no`) turns it off (a diagnostic, debug builds only): the gradient and the pre-pass stay on three (the sky objects stay acgl2's: `threeSky` is the knob for those).
   * Under `threeOff` it is forced on whatever the knob says (three has no pre-pass to keep the gradient in); read every frame.
   */
  sky: boolean;
  /**
   * The lightweight sun shadow (M6, default OFF): acgl2 draws its near casters depth-only into the near cascade map and its `land` and `mesh` programs sample it with one
   * hardware-PCF tap. On a frame where it runs, three's shadow pass does not run at all (no far cascade, no caster draws, no traversal); the host fits the near cascade
   * itself and hands the map over. `?acgl2shadow=1` (also `on`, `true`, `yes`); read every frame.
   */
  shadow: boolean;
  /**
   * The cloud detail (M6, a sky layer port): acgl2 draws DreamWeave's `clouds` effect on the cloud layers of the sky objects (default ON). `?acgl2skyclouds=0` (also `off`,
   * `false`, `no`) turns it off (a diagnostic): the sky stays on three whenever the `clouds` layer is on. Forced on under `threeOff`; read every frame.
   */
  skyClouds: boolean;
  /**
   * The sky detail (M6, a sky layer port): acgl2 draws DreamWeave's `skydetail` effect (the dome's B-spline sampling and dither, the baked moon and sun discs, the 1.5x moon scale; default ON).
   * `?acgl2skydetail=0` (also `off`, `false`, `no`) turns it off (a diagnostic): the sky stays on three whenever the `skydetail` layer is on. Forced on under `threeOff`; read every frame.
   */
  skyDetail: boolean;
  /**
   * The Veil (M6, a sky layer port): acgl2 draws DreamWeave's `sky` effect (the Veil night sky: the baked cube sphere and the star points) at the retail star dome's place (default ON).
   * `?acgl2skyveil=0` (also `off`, `false`, `no`) turns it off (a diagnostic): the sky stays on three whenever the `sky` layer is on. Forced on under `threeOff`; read every frame.
   */
  skyVeil: boolean;
  /**
   * M6 step 5: three.js renders NOTHING in the world frame (default OFF). `?acgl2threeoff=1` (also `on`, `true`, `yes`) turns it on; read every frame. The frame is the matrix walk, an acgl2 clear
   * to the fog colour, the sky, the world and the overlay hook; what acgl2 cannot draw is absent that frame and is never handed to three (no `plain()` hand-back, no hide lists, no pre-pass,
   * no Enhanced scene target or composite). `threeSky` and `legacyPrepass` have no meaning under it.
   */
  threeOff: boolean;
}

/** `?acgl2skyveil=0` (also `off`, `false`, `no`) keeps the sky on three while the `sky` layer is on; anything else, or no parameter, lets acgl2 draw the Veil. */
export function acgl2SkyVeilFromSearch(search: string): boolean {
  const raw = new URLSearchParams(search).get('acgl2skyveil');
  return !(raw !== null && /^(0|false|off|no)$/i.test(raw.trim()));
}

/** `?acgl2skydetail=0` (also `off`, `false`, `no`) keeps the sky on three while the `skydetail` layer is on; anything else, or no parameter, lets acgl2 draw the sky detail. */
export function acgl2SkyDetailFromSearch(search: string): boolean {
  const raw = new URLSearchParams(search).get('acgl2skydetail');
  return !(raw !== null && /^(0|false|off|no)$/i.test(raw.trim()));
}

/** `?acgl2skyclouds=0` (also `off`, `false`, `no`) keeps the sky on three while the `clouds` layer is on; anything else, or no parameter, lets acgl2 draw the cloud detail. */
export function acgl2SkyCloudsFromSearch(search: string): boolean {
  const raw = new URLSearchParams(search).get('acgl2skyclouds');
  return !(raw !== null && /^(0|false|off|no)$/i.test(raw.trim()));
}

/** `?acgl2sky=0` (also `off`, `false`, `no`) keeps the sky gradient and the pre-pass on three; anything else, or no parameter, lets acgl2 take them (under `threeOff` the takeover is forced on regardless). */
export function acgl2SkyFromSearch(search: string): boolean {
  const raw = new URLSearchParams(search).get('acgl2sky');
  return !(raw !== null && /^(0|false|off|no)$/i.test(raw.trim()));
}

/** `?acgl2shadow=1` (also `on`, `true`, `yes`) turns acgl2's own sun shadow on; anything else keeps it off (default). */
export function acgl2ShadowFromSearch(search: string): boolean {
  const raw = new URLSearchParams(search).get('acgl2shadow');
  return raw !== null && /^(1|true|on|yes)$/i.test(raw.trim());
}

/** `?acgl2horizon=0` (also `off`, `false`, `no`) keeps the horizon ring on three; anything else, or no parameter, lets acgl2 draw it. */
export function acgl2HorizonFromSearch(search: string): boolean {
  const raw = new URLSearchParams(search).get('acgl2horizon');
  return !(raw !== null && /^(0|false|off|no)$/i.test(raw.trim()));
}

/** `?acgl2markers=0` (also `off`, `false`, `no`) keeps the world markers on three; anything else, or no parameter, lets acgl2 draw them. */
export function acgl2MarkersFromSearch(search: string): boolean {
  const raw = new URLSearchParams(search).get('acgl2markers');
  return !(raw !== null && /^(0|false|off|no)$/i.test(raw.trim()));
}

/** `?acgl2particles=0` (also `off`, `false`, `no`) keeps the world emitters on three; anything else, or no parameter, lets acgl2 draw them. */
export function acgl2ParticlesFromSearch(search: string): boolean {
  const raw = new URLSearchParams(search).get('acgl2particles');
  return !(raw !== null && /^(0|false|off|no)$/i.test(raw.trim()));
}

export const ACGL2_STAT_KEYS = ['draws', 'glCalls', 'programSwitches', 'textureBinds', 'triangles', 'partsTested', 'partsDrawn', 'cullMs', 'submitMs', 'blocksLoaded', 'blocksCapacity', 'blocksRefused', 'blocksEvicted'] as const;

export function zeroStats(): Acgl2HandleStats {
  return { draws: 0, glCalls: 0, programSwitches: 0, textureBinds: 0, triangles: 0, partsTested: 0, partsDrawn: 0, cullMs: 0, submitMs: 0, blocksLoaded: 0, blocksCapacity: 0, blocksRefused: 0, blocksEvicted: 0 };
}

/** A shared all-zero stats object (read-only), so a frame three drew alone costs no allocation. */
export const ZERO_STATS: Readonly<Acgl2HandleStats> = Object.freeze(zeroStats());

export function createAcgl2Handle(search = '', choice: RendererChoice = rendererChoice(search, RENDERER_CONTEXT_NONE)): Acgl2Handle {
  return { enabled: false, frameMs: 0, stats: zeroStats(), knobs: { noPorted: false, stopAfter: 'none', keepShadowCasters: false, legacyPrepass: false, threeSky: false, gpuProbe: 'none', particles: acgl2ParticlesFromSearch(search), horizon: acgl2HorizonFromSearch(search), markers: acgl2MarkersFromSearch(search), sky: acgl2SkyFromSearch(search), skyClouds: acgl2SkyCloudsFromSearch(search), skyDetail: acgl2SkyDetailFromSearch(search), skyVeil: acgl2SkyVeilFromSearch(search), shadow: acgl2ShadowFromSearch(search), threeOff: choice.threeOff, objects: objectKnobsFromSearch(search), views: viewKnobsFromSearch(search) } };
}

/** Copy acgl2's FrameStats into the handle's stats object in place (the page holds a reference to it). */
export function copyStats(into: Acgl2HandleStats, from: Readonly<Acgl2HandleStats>): void {
  for (const k of ACGL2_STAT_KEYS) into[k] = from[k];
}
