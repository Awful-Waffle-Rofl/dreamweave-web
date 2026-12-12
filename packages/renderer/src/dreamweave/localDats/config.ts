/**
 * DreamWeave fork: the switch and the phase table of local dat streaming (design: "Web client: stream game files
 * from local disk", 2026-12-12).
 *
 * Local streaming reads a dat's files on demand from the player's own file (OPFS copy or bound game folder) instead
 * of holding the whole dat in memory. It is rolled out in phases, and a phase is a change to LOCAL_DAT_PHASE below,
 * never to the mechanism:
 *   phase 1  cell and highres ranged; portal and local whole.
 *   phase 2  portal ranged with a large eager set (the structural types the pre-world code parses).
 *   phase 3  portal ranged with a small eager set.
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
}

/** The iteration record every dat carries (file-types/Iteration.ts): `DatDatabase.totalIterations` reads it synchronously. */
export const ITERATION_RECORD_ID = 0xffff0001;

const NO_EAGER: EagerRule = {};

/**
 * The phase table. Phase 1: portal and local whole; cell ranged with every landblock's terrain (`xxxxFFFF`) and
 * LandblockInfo (`xxxxFFFE`) resident (the gate and the scenery walk read them for blocks nobody has asked for yet);
 * highres ranged with nothing eager. The iteration record is eager everywhere it exists: it is one small file, and
 * without it `DatDatabase.totalIterations` would count a miss and log an error.
 */
export const LOCAL_DAT_PHASE: Readonly<Record<LocalDatRole, LocalDatRoleConfig>> = {
  portal: { mode: 'whole', eager: NO_EAGER, grouping: 'file' },
  local: { mode: 'whole', eager: NO_EAGER, grouping: 'file' },
  cell: {
    mode: 'ranged',
    eager: { idMasks: [{ mask: 0xffff, value: 0xffff }, { mask: 0xffff, value: 0xfffe }], ids: [ITERATION_RECORD_ID] },
    grouping: 'landblock',
  },
  highres: { mode: 'ranged', eager: { ids: [ITERATION_RECORD_ID] }, grouping: 'file' },
};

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
  /** acgl2 is requested for this boot (`acgl2Requested`). It treats a null dat read as a permanently absent file, so streaming never applies with it on. */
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
