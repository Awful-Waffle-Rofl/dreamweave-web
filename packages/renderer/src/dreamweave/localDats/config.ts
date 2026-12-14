/**
 * DreamWeave fork: the switch and the phase table of local dat streaming (design: "Web client: stream game files
 * from local disk", 2026-12-12).
 *
 * Local streaming reads a dat's files on demand from the player's own file (OPFS copy or bound game folder) instead
 * of holding the whole dat in memory. It is rolled out in phases, and a phase is a change to LOCAL_DAT_PHASE below,
 * never to the mechanism:
 *   phase 1  cell and highres ranged; portal and local whole.
 *   phase 2  portal ranged with a large eager set (every file but Texture and Wave) and the pre-world art prefetched.
 *   phase 3  portal ranged with a small eager set.
 *
 * Two switches, both code constants: LOCAL_DAT_STREAM_DEFAULT turns the mechanism on at all, and LOCAL_DAT_ACTIVE_PHASE
 * says which row of LOCAL_DAT_PHASES it runs (phase 2 today; `?localPhase=1` is the A/B switch in a dev or agent build).
 * They are independent: flipping the master switch ships the active phase and nothing else.
 *
 * This module is imported by main.ts at boot whether or not the switch is on, so it imports nothing: the store, the
 * reader and the directory (open.ts and the files it pulls in) are loaded with a dynamic import only when the decision
 * below says yes. The switch is a code constant, never a config value (CLAUDE.md, Hard rules).
 */

/** The master switch. ON (phase 1 shipped on): the boot streams per LOCAL_DAT_PHASE. Set to false to roll back: the boot then reads every dat whole, exactly as before this feature existed. */
export const LOCAL_DAT_STREAM_DEFAULT = true;

export type LocalDatRole = 'portal' | 'cell' | 'local' | 'highres';

/** `whole`: read whole at boot (a DatDatabase over the bytes). `ranged`: a resident directory plus on-demand file reads. */
export type LocalDatMode = 'whole' | 'ranged';

/**
 * Which files of a ranged dat are loaded at open and kept for the session (never evicted). A file is eager when ANY
 * clause matches. All clauses empty: no eager set.
 */
export interface EagerRule {
  /** High-byte type prefixes (id >>> 24), as in LocalDatDirectory.listIds(typePrefix). */
  readonly typePrefixes?: readonly number[];
  /** `(id & mask) >>> 0 === value`, for example mask 0xffff value 0xffff: every landblock's terrain file. */
  readonly idMasks?: ReadonlyArray<{ readonly mask: number; readonly value: number }>;
  /** Exact ids. */
  readonly ids?: readonly number[];
  /**
   * Every file EXCEPT those whose high-byte type prefix is listed (phase 2: Texture 0x06 and Wave 0x0A). The clause matches
   * each id outside the list, so it makes a large set (what the dat holds minus the leaf types) and is the only clause that
   * selects by exclusion; the other clauses still add their ids to it.
   */
  readonly excludeTypePrefixes?: readonly number[];
}

/**
 * How a ranged dat groups its files into eviction units. `landblock`: a cell id whose low half is 0x0100..0xFFFE
 * belongs to its landblock's bundle, which a miss on any member loads and the LRU evicts as one. `file`: every file is
 * its own unit.
 */
export type LocalDatGrouping = 'landblock' | 'file';

export interface LocalDatRoleConfig {
  readonly mode: LocalDatMode;
  /** Ranged only. */
  readonly eager: EagerRule;
  /** Ranged only. */
  readonly grouping: LocalDatGrouping;
  /**
   * Ranged portal only: after the eager set loads, make the files the pre-world code reads synchronously resident (the splash,
   * the layouts' art, the terrain materials' textures, the sky, portal space, the HUD's preload art) BEFORE the open resolves.
   * The hosted set ships those in its boot, world and ui packs; a ranged portal without this would draw them blank.
   */
  readonly prefetchRoots?: boolean;
  /**
   * Ranged only; false: the OPFS index cache saves this dat's directory and NOT a copy of its eager files. Phase 2's portal
   * eager set is about 190 MB, and a copy would mean a second 190 MB of the player's storage plus a 190 MB buffer to encode it,
   * to save reading the same bytes from the same local disk. Default true.
   */
  readonly cacheEagerBytes?: boolean;
}

/** The iteration record every dat carries (file-types/Iteration.ts): `DatDatabase.totalIterations` reads it synchronously. */
export const ITERATION_RECORD_ID = 0xffff0001;

const NO_EAGER: EagerRule = {};

/**
 * Phase 1: portal and local whole; cell ranged with every landblock's terrain (`xxxxFFFF`) and LandblockInfo (`xxxxFFFE`)
 * resident (the gate and the scenery walk read them for blocks nobody has asked for yet); highres ranged with nothing
 * eager. The iteration record is eager everywhere it exists: it is one small file, and without it
 * `DatDatabase.totalIterations` would count a miss and log an error.
 */
export const LOCAL_DAT_PHASE_1: Readonly<Record<LocalDatRole, LocalDatRoleConfig>> = {
  portal: { mode: 'whole', eager: NO_EAGER, grouping: 'file' },
  local: { mode: 'whole', eager: NO_EAGER, grouping: 'file' },
  cell: {
    mode: 'ranged',
    eager: { idMasks: [{ mask: 0xffff, value: 0xffff }, { mask: 0xffff, value: 0xfffe }], ids: [ITERATION_RECORD_ID] },
    grouping: 'landblock',
  },
  highres: { mode: 'ranged', eager: { ids: [ITERATION_RECORD_ID] }, grouping: 'file' },
};

/** The portal's leaf types phase 2 leaves on disk: Texture (0x06) and Wave (0x0A). Everything else in portal.dat is resident. */
export const PORTAL_LEAF_TYPE_PREFIXES: readonly number[] = [0x06, 0x0a];

/**
 * Phase 2: phase 1 plus a ranged portal. Eager is every portal file except Texture and Wave (setups, GfxObjs, surfaces,
 * animations, palettes, environments, tables, layouts, fonts: all the structure the synchronous pre-world builders walk);
 * the textures and waves read on demand, and `prefetchRoots` makes resident the ones the boot draws from. The iteration
 * record falls under the exclusion rule already, and is listed anyway so the table says what it means. `local` stays whole
 * (1 MB), cell and highres are phase 1's.
 */
export const LOCAL_DAT_PHASE_2: Readonly<Record<LocalDatRole, LocalDatRoleConfig>> = {
  ...LOCAL_DAT_PHASE_1,
  portal: {
    mode: 'ranged',
    eager: { excludeTypePrefixes: PORTAL_LEAF_TYPE_PREFIXES, ids: [ITERATION_RECORD_ID] },
    grouping: 'file',
    prefetchRoots: true,
    cacheEagerBytes: false,
  },
};

export type LocalDatPhaseNumber = 1 | 2;

/** The phases that exist. A later phase is one more row here, then a change to LOCAL_DAT_ACTIVE_PHASE. */
export const LOCAL_DAT_PHASES: Readonly<Record<LocalDatPhaseNumber, Readonly<Record<LocalDatRole, LocalDatRoleConfig>>>> = {
  1: LOCAL_DAT_PHASE_1,
  2: LOCAL_DAT_PHASE_2,
};

/**
 * The phase the build runs when LOCAL_DAT_STREAM_DEFAULT (or a dev override) turns the mechanism on. 2: the portal is
 * ranged too (owner direction 2026-12-12: phase 2 is the target and is on by default).
 */
export const LOCAL_DAT_ACTIVE_PHASE: LocalDatPhaseNumber = 2;

/** The table of the active phase (what `localStreamApplies` and the open path default to). */
export const LOCAL_DAT_PHASE: Readonly<Record<LocalDatRole, LocalDatRoleConfig>> = LOCAL_DAT_PHASES[LOCAL_DAT_ACTIVE_PHASE];

/** The roles of `phase` in one mode, in boot order (portal, local, cell, highres). */
export function rolesWithMode(phase: Readonly<Record<LocalDatRole, LocalDatRoleConfig>>, mode: LocalDatMode): LocalDatRole[] {
  return (['portal', 'local', 'cell', 'highres'] as const).filter((r) => phase[r].mode === mode);
}

/** The minimum a directory must answer for `eagerIds` (LocalDatDirectory satisfies it). */
export interface EagerDirectory {
  has(id: number): boolean;
  listIds(typePrefix?: number): number[];
}

/** The ids of `dir` that `rule` makes eager, ascending, each once. */
export function eagerIds(dir: EagerDirectory, rule: EagerRule): number[] {
  const out = new Set<number>();
  for (const id of rule.ids ?? []) if (dir.has(id >>> 0)) out.add(id >>> 0);
  for (const p of rule.typePrefixes ?? []) for (const id of dir.listIds(p)) out.add(id >>> 0);
  if (rule.excludeTypePrefixes) {
    const skip = new Set(rule.excludeTypePrefixes);
    for (const id of dir.listIds()) if (!skip.has(id >>> 24)) out.add(id >>> 0);
  }
  const masks = rule.idMasks ?? [];
  if (masks.length > 0) {
    for (const id of dir.listIds()) {
      for (const m of masks) if (((id & m.mask) >>> 0) === (m.value >>> 0)) { out.add(id >>> 0); break; }
    }
  }
  return [...out].sort((a, b) => a - b);
}

/** What kind of build this is, as far as the override needs to know. Both are false in the player build. */
export interface LocalStreamBuildFlags {
  /** `urlOverridesEnabled()` (config/urlOverrides.ts): the Vite dev server, or a build made with VITE_ACJS_URL_OVERRIDES=1. */
  readonly urlOverrides: boolean;
  /** `DW_AGENT_BUILD` (dreamweave/agentBuild.ts): the agent test build. */
  readonly agentBuild: boolean;
}

/**
 * Whether this boot streams the player's dats from their local file. The constant decides, and `?localStream=1` or
 * `?localStream=0` overrides it ONLY in a dev or agent build: in the player build the query is ignored, so a link
 * cannot switch the mechanism on or off for a player. `base` is the constant; it is a parameter so tests can exercise
 * both values of it.
 */
export function localStreamEnabled(urlSearch: string, flags: LocalStreamBuildFlags, base: boolean = LOCAL_DAT_STREAM_DEFAULT): boolean {
  if (!flags.urlOverrides && !flags.agentBuild) return base;
  const v = new URLSearchParams(urlSearch).get('localStream');
  if (v === '1') return true;
  if (v === '0') return false;
  return base;
}

/**
 * Which phase this boot runs. The constant decides, and `?localPhase=1` or `?localPhase=2` overrides it ONLY in a dev or
 * agent build (the same rule as `?localStream`): in the player build the query is ignored. It matters only when
 * `localStreamEnabled` is true; a phase number alone never turns the mechanism on. An unknown value keeps the constant.
 * `base` is the constant, a parameter so tests can exercise both values of it.
 */
export function localDatPhaseNumber(urlSearch: string, flags: LocalStreamBuildFlags, base: LocalDatPhaseNumber = LOCAL_DAT_ACTIVE_PHASE): LocalDatPhaseNumber {
  if (!flags.urlOverrides && !flags.agentBuild) return base;
  const v = new URLSearchParams(urlSearch).get('localPhase');
  if (v === '1') return 1;
  if (v === '2') return 2;
  return base;
}

/** The phase table this boot runs (`localDatPhaseNumber` picks the row). */
export function localDatPhaseTable(urlSearch: string, flags: LocalStreamBuildFlags, base: LocalDatPhaseNumber = LOCAL_DAT_ACTIVE_PHASE): Readonly<Record<LocalDatRole, LocalDatRoleConfig>> {
  return LOCAL_DAT_PHASES[localDatPhaseNumber(urlSearch, flags, base)];
}

/** What main.ts knows when it decides. */
export interface LocalStreamPlanInput {
  search: string;
  flags: LocalStreamBuildFlags;
  /** The runtime config names a hosted DAT set (`runtimeConfig.datSet`): that path wins, streaming from local never applies. */
  hostedSet: boolean;
  /** An era with its own world portal (AC1999): not streamed from local files. */
  separateWorld: boolean;
  /** The era plan's sources (`eraDatPlan.sources`). Only a `local` source is the player's own file. */
  sources: Readonly<Record<LocalDatRole, { readonly kind: string }>>;
  /** `isDreamWeave()`. */
  dreamweave: boolean;
  /** acgl2 draws the world (always, in a DreamWeave boot: `acgl2Page` in main.ts). It treats a null dat read as a permanently absent file, so streaming never applies with it on. */
  acgl2Enabled?: boolean;
  base?: boolean;
}

/**
 * The one decision main.ts asks: does this boot take the local streaming path. Every role the phase table keeps whole
 * or ranged must come from the player's own file (`local` source); with any other source the boot reads whole, as today.
 */
export function localStreamApplies(input: LocalStreamPlanInput, phase: Readonly<Record<LocalDatRole, LocalDatRoleConfig>> = LOCAL_DAT_PHASE): boolean {
  if (!input.dreamweave || input.hostedSet || input.separateWorld) return false;
  if (input.acgl2Enabled) return false; // acgl2 caches a missing file as absent, so a not-yet-read cell/highres file would lose geometry (see packages/acgl2/README.md, Known limitations)
  if (!localStreamEnabled(input.search, input.flags, input.base)) return false;
  return (['portal', 'cell', 'local', 'highres'] as const).every((r) => input.sources[r].kind === 'local') && rolesWithMode(phase, 'ranged').length > 0;
}
