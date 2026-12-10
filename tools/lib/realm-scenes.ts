/**
 * realm-scenes: the perf lab's realm-baked scenarios. A scenario that spawns server objects every run (population.spawn: @createliveops, about 10 s per object, a cleanup and a ledger)
 * gets a TWIN whose objects are world content of a realm of its own in the LOCAL ace_world (landblock_instance_realm rows). Entering the scene is then a teleport, restoring it is a
 * teleport home, and two exclusive queue jobs on the same landblock in different realms hold different scene locks (`--scene <realm>:0x<LLLL>`), so they run at the same time.
 *
 * Everything here is PURE (no database, no browser, no clock): the plan of one scenario (where each object stands, which guid it gets, which rows the realm copies) and the SQL text of all of
 * them. tools/gen-realm-scenes.ts writes the scenario files and the SQL and applies it to the local database (tools/lib/realm-scenes-db.ts).
 *
 * THE REALM IDS. Realms 130-199 are the perf lab's scenario realms ("generator-owned": tools/gen-realm-scenes.ts deletes and rebuilds exactly the ids of REALM_SCENES, never another). They sit above
 * the density realms 100-115 (tools/gen-ml-fight-replay.ts) and the particle sweep 120-128, and never in `Content/` (that tree ships to prod). The ids are recorded in REALM_SCENES below and in each
 * scenario file's `realm`.
 *
 * THE GUIDS. A realm's object takes a guid of the static band of the landblock it stands on (0x7LLLLxxx: ACE gives every landblock the 4096 guids 0x70000000 | LLLL << 12, and loads the shard's
 * persisted statics of a landblock by that band alone, never by realm). The perf lab's block is the 512 guids 0xC00-0xDFF of each band: free in every base and realm row of the local ace_world
 * and in no `Content/wcid-registry.d/guid-*.tsv` range and no `Content/**.sql` file of ACE master when this was written (the apply tool re-checks both against the live database and,
 * with PERF_ACE_CONTENT_DIR, against the ACE tree). Guids are never shared between two realms, so no object has a bare-guid twin that could share a shard row.
 *
 * THE STATEFUL OBJECTS. The realm also copies the content of the scene's landblocks (realm 1 rows for a realm-1 scene, base rows for a retail one), with the SAME guids as the source, and a static
 * object has ONE shard row per guid across every realm. ACE writes a static to the shard only when it already has a row, or when it is an owned House / SlumLord or a Hook or Storage holding
 * items (WorldObject_Database.IsStaticThatShouldPersistToShard), and a Container (a Chest too) saves itself when an item enters it (Container.cs). So the copy EXCLUDES those weenie types
 * (STATEFUL_WEENIE_TYPES; the SQL filters on the weenie table, so the list is applied to whatever the database holds) and the apply tool refuses when any copied guid already has a shard row.
 * What stays (doors, vendors, statues, generators, creatures) keeps no state a run in another realm could see.
 */
import { indoorCellAt } from '../gen-crowd-scenarios.ts';
import { groundZAt, hasTerrain } from './perf-terrain.ts';
import { planSpawns, scenarioOrigin, worldToCell } from './crowd-spawn.ts';
import { parseTeleport, quatForCompass, type PerfScenario, type SpawnEntry } from './perf-scenario.ts';

/** The perf lab's scenario realm range (inclusive): the generator creates, deletes and rebuilds only ids inside it. */
export const REALM_RANGE = { first: 130, last: 199 } as const;
/** Above every other perf realm (density 100-115, particle sweep 120-128). */
export const REALM_RANGE_FLOOR = 129;

/** The guids of a landblock band the perf lab owns: 0x7LLLLC00 .. 0x7LLLLDFF. */
export const GUID_BLOCK_OFFSET = 0xc00;
export const GUID_BLOCK_SIZE = 0x200;
/** The first guid of landblock `lb`'s static band (0x7LLLL000). */
export const bandBase = (lb: number): number => (0x70000000 + lb * 0x1000) >>> 0;
export const guidBlockStart = (lb: number): number => bandBase(lb) + GUID_BLOCK_OFFSET;
export const guidBlockEnd = (lb: number): number => guidBlockStart(lb) + GUID_BLOCK_SIZE - 1;

/** ACE WeenieType values (ACE.Entity/Enum/WeenieType.cs) whose static instances can hold state in the shard: see the header. */
export const STATEFUL_WEENIE_TYPES: Readonly<Record<string, number>> = { Chest: 20, Container: 21, House: 53, SlumLord: 55, Hook: 56, Storage: 57 };
export const CREATURE_WEENIE_TYPE = 10;
export const isStatefulWeenieType = (type: number): boolean => Object.values(STATEFUL_WEENIE_TYPES).includes(type);

export interface RealmSceneDef {
  /** The spawn scenario this realm bakes (a perf-lab/scenarios/<source>.json with population.spawn). */
  source: string;
  /** Its realm, inside REALM_RANGE. */
  realm: number;
}

/**
 * THE TABLE. One row per baked scenario; the baked scenario is `<source>-realm`. Append only: a guid is allocated by position (the n-th object of a landblock across this table, in order), so
 * inserting a row in the middle re-numbers the guids of every later row (harmless to a rebuild, which deletes and reinserts them, but noisy).
 */
export const REALM_SCENES: readonly RealmSceneDef[] = [
  { source: 'crowd-npcs', realm: 130 },
  { source: 'autoplay-fight', realm: 131 },
  { source: 'crowd-exc-n20', realm: 132 },
  { source: 'crowd-exc-n40', realm: 133 },
  { source: 'crowd-ml-n20-day', realm: 134 },
  { source: 'crowd-ml-n20-night', realm: 135 },
  { source: 'crowd-ml-n40-day', realm: 136 },
  { source: 'crowd-ml-n40-night', realm: 137 },
  { source: 'ml-fight-replay', realm: 138 },
  { source: 'ml-fight-replay-combat', realm: 139 },
  { source: 'ml-fight-replay-x2', realm: 140 },
  { source: 'ml-fight-replay-x2-combat', realm: 141 },
];

export const bakedName = (source: string): string => `${source}-realm`;
export const bakedNames = (defs: readonly RealmSceneDef[] = REALM_SCENES): string[] => defs.map((d) => bakedName(d.source));

/** Problems with the table itself (empty = sound): ids inside the range, no duplicate id or source. */
export function tableProblems(defs: readonly RealmSceneDef[] = REALM_SCENES): string[] {
  const out: string[] = [];
  const realms = new Set<number>(), sources = new Set<string>();
  for (const d of defs) {
    if (!Number.isInteger(d.realm) || d.realm < REALM_RANGE.first || d.realm > REALM_RANGE.last) out.push(`${d.source}: realm ${d.realm} is outside the perf scenario range ${REALM_RANGE.first}-${REALM_RANGE.last}`);
    if (realms.has(d.realm)) out.push(`${d.source}: realm ${d.realm} is used twice`);
    if (sources.has(d.source)) out.push(`${d.source}: listed twice`);
    realms.add(d.realm); sources.add(d.source);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The plan of one scenario

/** One object of a baked realm: where it stands (landblock-local, in the cell it stands in) and how it faces. */
export interface BakedSpot {
  wcid: number;
  /** Index of the entry of population.spawn it came from, and of the object within that entry. */
  entry: number;
  index: number;
  landblock: number;
  cell: number;
  x: number;
  y: number;
  z: number;
  /** Compass degrees, clockwise from north. */
  heading: number;
  /** Metres from the scenario's position (the population.fixed form). */
  eastM: number;
  northM: number;
}

const r3 = (v: number): number => Math.round(v * 1000) / 1000 + 0;
const lbOfCell = (cell: number): number => (cell >>> 16) & 0xffff;
const isIndoorCell = (cell: number): boolean => (cell & 0xffff) >= 0x100;

/** The realm a scenario's content is copied from: 0 (retail) when it names none. */
export const sourceRealmOf = (s: Pick<PerfScenario, 'realm'>): number => s.realm ?? 0;

/**
 * Every object a spawn scenario would create, as a placed row. The XY is the spawn plan's (planSpawns: the spot is where ACE puts the created object, 5 m ahead of the stand point); the
 * ground height is the terrain table's plus 5 mm (an outdoor object stands ON the ground, the density rows' convention), or the stand's own height indoors (no terrain); the facing is the
 * one `@createliveops` gives (the creature takes the character's facing: the stand's heading, else the scenario's). Throws for a scenario with nothing to bake, or whose ground this repo cannot give.
 */
export function bakeSpots(s: PerfScenario): BakedSpot[] {
  if (!s.population.spawn?.length) throw new Error(`realm-scenes: ${s.name} has no population.spawn, so there is nothing to bake`);
  const t = parseTeleport(s.teleport);
  const o = scenarioOrigin(s);
  const indoor = isIndoorCell(t.cell);
  const spots = planSpawns(s);
  return spots.map((p) => {
    let landblock: number, cell: number, x: number, y: number, z: number;
    if (indoor) {
      if (!p.stand) throw new Error(`realm-scenes: ${s.name} stands indoors with a ring or offsets spawn: only explicit stands carry the cell and height an indoor row needs`);
      landblock = lbOfCell(t.cell);
      if (landblock !== 0x02e7) throw new Error(`realm-scenes: ${s.name}: no indoor cell table for landblock 0x${landblock.toString(16).toUpperCase()} (only 0x02E7, the Excavations corridor)`);
      const st = parseTeleport(p.stand.teleloc);
      x = p.wx - (st.cell >>> 24) * 192;
      y = p.wz - ((st.cell >>> 16) & 0xff) * 192;
      cell = indoorCellAt(y).cell;
      z = st.z;
    } else {
      const c = worldToCell(p.wx, p.wz);
      landblock = (c.bx << 8) | c.by;
      cell = c.cell; x = c.x; y = c.y;
      if (!hasTerrain(landblock)) throw new Error(`realm-scenes: ${s.name}: an object lands on landblock 0x${landblock.toString(16).toUpperCase().padStart(4, '0')}, which tools/lib/perf-terrain.ts has no ground table for`);
      z = groundZAt(landblock, x, y) + 0.005;
    }
    return { wcid: p.wcid, entry: p.entry, index: p.index, landblock, cell, x: r3(x), y: r3(y), z: r3(z), heading: p.stand ? p.stand.heading : s.heading, eastM: r3(p.wx - o.wx), northM: r3(p.wz - o.wz) };
  });
}

/** The landblocks the realm holds objects on, ascending. */
export const spotLandblocks = (spots: readonly BakedSpot[]): number[] => [...new Set(spots.map((p) => p.landblock))].sort((a, b) => a - b);

export interface RealmCopy {
  /** The realm whose rows are copied (0 = the base landblock_instance table). */
  srcRealm: number;
  /** The landblocks copied, ascending. */
  landblocks: number[];
  /** The new realm's strip defaults: a copied (authored) landblock replaces the source content; every other landblock follows the default. */
  strip: boolean;
}

/**
 * What the new realm copies. A retail scene (source realm 0): the base rows of the landblocks that hold baked objects (authored rows REPLACE the base rows of their landblock, so the copy
 * keeps the retail content); every other landblock inherits retail on its own (strip 0). A realm-1 scene: realm 1 has no content outside its own rows and strips both by default, so the new
 * realm does the same and copies realm 1's rows of every landblock the client can load around the scene (the 3x3 around each baked landblock, as the density realms do; an indoor scene is
 * one landblock). Any other source realm is not baked.
 */
export function realmCopy(s: PerfScenario, spots: readonly BakedSpot[]): RealmCopy {
  const src = sourceRealmOf(s);
  const lbs = spotLandblocks(spots);
  if (src === 0) return { srcRealm: 0, landblocks: lbs, strip: false };
  if (src !== 1) throw new Error(`realm-scenes: ${s.name} stands in realm ${src}; only realm 0 and realm 1 scenes are baked`);
  const indoor = isIndoorCell(parseTeleport(s.teleport).cell);
  const set = new Set<number>();
  for (const lb of lbs) {
    if (indoor) { set.add(lb); continue; }
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const bx = (lb >> 8) + dx, by = (lb & 0xff) + dy;
      if (bx >= 0 && bx <= 0xff && by >= 0 && by <= 0xff) set.add((bx << 8) | by);
    }
  }
  return { srcRealm: 1, landblocks: [...set].sort((a, b) => a - b), strip: true };
}

export interface RealmPlan {
  def: RealmSceneDef;
  scenario: PerfScenario;
  spots: BakedSpot[];
  /** One guid per spot, same order. */
  guids: number[];
  copy: RealmCopy;
}

/**
 * The plans of every row of the table, in table order. Guids are handed out per landblock from the start of its perf block, in table order and then spot order, so the result depends on the
 * table and the scenarios and nothing else (no clock, no random draw, no database). Throws when a landblock's block runs out.
 */
export function planRealms(load: (name: string) => PerfScenario, defs: readonly RealmSceneDef[] = REALM_SCENES): RealmPlan[] {
  const problems = tableProblems(defs);
  if (problems.length) throw new Error(`realm-scenes: ${problems.join('; ')}`);
  const next = new Map<number, number>();
  return defs.map((def) => {
    const scenario = load(def.source);
    const spots = bakeSpots(scenario);
    const guids = spots.map((p) => {
      const n = next.get(p.landblock) ?? 0;
      if (n >= GUID_BLOCK_SIZE) throw new Error(`realm-scenes: landblock 0x${p.landblock.toString(16).toUpperCase().padStart(4, '0')} needs more than the ${GUID_BLOCK_SIZE} guids of its perf block (${def.source})`);
      next.set(p.landblock, n + 1);
      return guidBlockStart(p.landblock) + n;
    });
    return { def, scenario, spots, guids, copy: realmCopy(scenario, spots) };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The baked scenario file

/** The baked twin of a spawn scenario: same place, camera, pins, prep, measure and expectation; the objects are world content (population.fixed) in the scenario's own realm, and nothing is spawned or ledgered. */
export function bakedScenario(plan: RealmPlan): PerfScenario {
  const src = plan.scenario;
  const entries = new Map<number, SpawnEntry>();
  for (const p of plan.spots) {
    const e = entries.get(p.entry) ?? { wcid: p.wcid, offsets: [] };
    e.offsets!.push({ eastM: p.eastM, northM: p.northM });
    entries.set(p.entry, e);
  }
  const fixed = [...entries.keys()].sort((a, b) => a - b).map((k) => entries.get(k)!);
  const lbs = spotLandblocks(plan.spots).map((lb) => `0x${lb.toString(16).toUpperCase().padStart(4, '0')}`).join(', ');
  const g0 = Math.min(...plan.guids), g1 = Math.max(...plan.guids);
  const hex = (v: number): string => `0x${v.toString(16).toUpperCase()}`;
  return {
    ...src,
    name: bakedName(src.name),
    realm: plan.def.realm,
    population: {
      mode: src.population.mode,
      fixed,
      ...(src.population.expect ? { expect: src.population.expect } : {}),
      ...(src.population.combat ? { combat: true as const } : {}),
    },
    notes: `REALM-BAKED twin of ${src.name} (realm ${plan.def.realm}, landblock${spotLandblocks(plan.spots).length === 1 ? '' : 's'} ${lbs}): the same teleport, heading, camera, preset, tier, pins, prep, measure and population.expect as ${src.name}, but its ${plan.spots.length} object(s) are world content of realm ${plan.def.realm} in the LOCAL ace_world (landblock_instance_realm rows, guids ${hex(g0)}-${hex(g1)}), so the run spawns, ledgers and deletes nothing: setup is a teleport into the realm, and the restore is perf-crowd-restore --restore (@telerealm 0${src.population.combat ? ', @ungod' : ''}, @attackable on). Its sim scene is ${plan.def.realm}:0x${lbOfCell(parseTeleport(src.teleport).cell).toString(16).toUpperCase().padStart(4, '0')} (perf-scenario scene prints the flag), so it does not queue behind a job in another realm on the same landblock. Generated by tools/gen-realm-scenes.ts (do not edit by hand). Needs the realm rows in the local ace_world (tools/gen-realm-scenes.ts --apply) and one @reload-realms afterwards (perf-scenario goto realm-reload). The realm also holds ${plan.copy.srcRealm === 0 ? 'the retail rows of its landblocks' : 'realm 1\'s rows of the landblocks around the scene'} (not the stateful weenie types), which expect does not count where they share a wcid. LOCAL server only.`,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// SQL

const hex8 = (v: number): string => `0x${(v >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
const f6 = (v: number): string => (Math.round(v * 1e6) / 1e6 + 0).toFixed(6);
const lbHex = (v: number): string => `0x${v.toString(16).toUpperCase().padStart(4, '0')}`;
const INSTANCE_COLS = '`guid`, `weenie_Class_Id`, `obj_Cell_Id`, `origin_X`, `origin_Y`, `origin_Z`, `angles_W`, `angles_X`, `angles_Y`, `angles_Z`, `is_Link_Child`';
const statefulTypeList = (): string => Object.values(STATEFUL_WEENIE_TYPES).join(', ');
/** The statement that excludes the stateful weenie types from a copy (applied against the weenie table, so it holds for whatever the database has). */
export const NOT_STATEFUL = (col: string): string => `${col} NOT IN (SELECT w.\`class_Id\` FROM \`weenie\` w WHERE w.\`type\` IN (${statefulTypeList()}))`;

/** The SQL of one realm's rebuild (no transaction wrapper, no delete: realmSql adds both). */
function oneRealmSql(p: RealmPlan): string[] {
  const id = p.def.realm;
  const lbs = p.copy.landblocks.map(lbHex).join(', ');
  const src = p.copy.srcRealm;
  const lines: string[] = [];
  lines.push(`-- realm ${id}: ${bakedName(p.def.source)} (${p.spots.length} object(s); source ${p.def.source}; copies ${src === 0 ? 'the base rows' : `realm ${src}'s rows`} of landblocks ${lbs}, minus the stateful weenie types)`);
  lines.push(`INSERT INTO \`realm\` (\`id\`, \`type\`, \`name\`, \`parent_realm_id\`, \`default_strip_statics\`, \`default_strip_encounters\`) VALUES (${id}, 1, 'Perf Scene ${p.def.source}', NULL, b'${p.copy.strip ? 1 : 0}', b'${p.copy.strip ? 1 : 0}');`);
  const table = src === 0 ? '`landblock_instance`' : '`landblock_instance_realm`';
  const cols = INSTANCE_COLS.split(', ').map((c) => `l.${c}`).join(', ');
  lines.push(`INSERT INTO \`landblock_instance_realm\` (\`realm_id\`, ${INSTANCE_COLS})`);
  lines.push(`SELECT ${id}, ${cols} FROM ${table} l WHERE ${src === 0 ? '' : `l.\`realm_id\` = ${src} AND `}l.\`landblock\` IN (${lbs}) AND ${NOT_STATEFUL('l.`weenie_Class_Id`')};`);
  // The links of the copied rows: parent and child must both have been copied (a link to an excluded chest is dropped with it).
  if (src === 0) {
    lines.push(`INSERT INTO \`landblock_instance_link_realm\` (\`realm_id\`, \`parent_GUID\`, \`child_GUID\`)`);
    lines.push(`SELECT ${id}, k.\`parent_GUID\`, k.\`child_GUID\` FROM \`landblock_instance_link\` k JOIN \`landblock_instance_realm\` a ON a.\`realm_id\` = ${id} AND a.\`guid\` = k.\`parent_GUID\` JOIN \`landblock_instance_realm\` b ON b.\`realm_id\` = ${id} AND b.\`guid\` = k.\`child_GUID\`;`);
  } else {
    lines.push(`INSERT INTO \`landblock_instance_link_realm\` (\`realm_id\`, \`parent_GUID\`, \`child_GUID\`)`);
    lines.push(`SELECT ${id}, k.\`parent_GUID\`, k.\`child_GUID\` FROM \`landblock_instance_link_realm\` k JOIN \`landblock_instance_realm\` a ON a.\`realm_id\` = ${id} AND a.\`guid\` = k.\`parent_GUID\` JOIN \`landblock_instance_realm\` b ON b.\`realm_id\` = ${id} AND b.\`guid\` = k.\`child_GUID\` WHERE k.\`realm_id\` = ${src};`);
    lines.push(`INSERT INTO \`realm_landblock_rule\` (\`realm_id\`, \`landblock\`, \`strip_statics\`, \`strip_encounters\`) SELECT ${id}, r.\`landblock\`, r.\`strip_statics\`, r.\`strip_encounters\` FROM \`realm_landblock_rule\` r WHERE r.\`realm_id\` = ${src} AND r.\`landblock\` IN (${lbs});`);
  }
  lines.push(`INSERT INTO \`landblock_instance_realm\` (\`realm_id\`, ${INSTANCE_COLS}) VALUES`);
  p.spots.forEach((sp, i) => {
    const q = quatForCompass(sp.heading);
    lines.push(`  ${i === 0 ? ' ' : ','} (${id}, ${hex8(p.guids[i]!)}, ${sp.wcid}, ${hex8(sp.cell)}, ${f6(sp.x)}, ${f6(sp.y)}, ${f6(sp.z)}, ${f6(q.qw)}, ${f6(q.qx)}, ${f6(q.qy)}, ${f6(q.qz)}, 0)`);
  });
  lines[lines.length - 1] += ';';
  lines.push('');
  return lines;
}

/**
 * The SQL for the LOCAL ace_world (never committed, never for stage or prod): ONE transaction that deletes the realms of the table (links, instance rows, rules, then the realm rows: only those ids) and
 * rebuilds each. Run it twice and the second run leaves the same rows. The apply tool wraps it in its checks; `@reload-realms` makes the server read it.
 */
export function realmSql(plans: readonly RealmPlan[]): string {
  const ids = plans.map((p) => p.def.realm);
  for (const id of ids) if (id < REALM_RANGE.first || id > REALM_RANGE.last) throw new Error(`realm-scenes: realm ${id} is outside the perf scenario range ${REALM_RANGE.first}-${REALM_RANGE.last}; the SQL never touches it`);
  const list = ids.join(', ');
  const lines: string[] = [
    `-- Perf scene realms ${ids.join(', ')}: the realm-baked twins of the perf lab's spawn scenarios. GENERATED by tools/gen-realm-scenes.ts; do not edit, do not commit.`,
    `-- LOCAL ace_world ONLY: never apply to stage or prod, never copy into Content/. Idempotent: one transaction that deletes ONLY these realm ids (links, instance rows, landblock rules, realm rows) and rebuilds them.`,
    `-- Object guids: the perf block 0xC00-0xDFF of each landblock's static band (one guid per object, none shared between realms). Copied rows keep their source guids; the stateful weenie types (${Object.entries(STATEFUL_WEENIE_TYPES).map(([k, v]) => `${k} ${v}`).join(', ')}) are NOT copied.`,
    `START TRANSACTION;`,
    ``,
    `DELETE FROM \`landblock_instance_link_realm\` WHERE \`realm_id\` IN (${list});`,
    `DELETE FROM \`landblock_instance_realm\` WHERE \`realm_id\` IN (${list});`,
    `DELETE FROM \`realm_landblock_rule\` WHERE \`realm_id\` IN (${list});`,
    `DELETE FROM \`realm\` WHERE \`id\` IN (${list});`,
    ``,
  ];
  for (const p of plans) lines.push(...oneRealmSql(p));
  lines.push(`COMMIT;`, ``, `-- AFTER APPLYING: run @reload-realms once (perf-scenario goto realm-reload) so the server reads the new realms and rows. No restart.`, ``);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// Guid checks

export interface GuidRange {
  start: number;
  end: number;
  label: string;
  /**
   * Set for an ENVELOPE reservation (its notes say "NOT a dense range"): the unit takes only these per-landblock slot bands, given as the low 12 bits of a guid, inside the span
   * start..end, so a guid in the span but outside every band is free (Content/wcid-registry.d/README.md: a raw overlap check on guid rows reports false positives for exactly these).
   */
  slots?: Array<[number, number]>;
}

/** The guid reservations of a `Content/wcid-registry.d/guid-*.tsv` file's text (one data row, tab separated: kind, start, end, realm, owner, notes, status ...): empty for a comment-only text. */
export function parseGuidRegistryRow(text: string, label: string): GuidRange[] {
  const out: GuidRange[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const c = line.split('\t');
    if (c[0] !== 'guid') continue;
    const start = Number(c[1]), end = Number(c[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    // An envelope names its slot bands as 3-digit hex pairs ("0xF20-0xF9B") in its notes; one with no parsable band is held to its whole span (the safe reading).
    const bands = /NOT a dense|envelope/i.test(line) ? [...line.matchAll(/0x([0-9A-Fa-f]{3})\s*-\s*0x([0-9A-Fa-f]{3})\b/g)].map((m): [number, number] => [parseInt(m[1]!, 16), parseInt(m[2]!, 16)]) : [];
    const slots = bands.filter((b, i) => bands.findIndex((o) => o[0] === b[0] && o[1] === b[1]) === i); // the same band is usually named twice
    out.push({ start, end, label, ...(slots.length ? { slots } : {}) });
  }
  return out;
}

/** The guids (of those given) that fall inside a reserved range: [guid, range label]. */
export function guidsInRanges(guids: readonly number[], ranges: readonly GuidRange[]): Array<[number, string]> {
  const out: Array<[number, string]> = [];
  for (const g of guids) for (const r of ranges) if (g >= r.start && g <= r.end && (!r.slots || r.slots.some(([lo, hi]) => (g & 0xfff) >= lo && (g & 0xfff) <= hi))) out.push([g, r.label]);
  return out;
}

/** Every guid the plans hand out. */
export const allGuids = (plans: readonly RealmPlan[]): number[] => plans.flatMap((p) => p.guids);

/** Problems with the guids of the plans (empty = sound): inside the owning landblock's perf block, none twice. */
export function guidProblems(plans: readonly RealmPlan[]): string[] {
  const out: string[] = [];
  const seen = new Set<number>();
  for (const p of plans) p.spots.forEach((sp, i) => {
    const g = p.guids[i]!;
    if (g < guidBlockStart(sp.landblock) || g > guidBlockEnd(sp.landblock)) out.push(`${p.def.source}: guid ${hex8(g)} is outside the perf block of landblock ${lbHex(sp.landblock)}`);
    if (seen.has(g)) out.push(`${p.def.source}: guid ${hex8(g)} is handed out twice`);
    seen.add(g);
  });
  return out;
}
