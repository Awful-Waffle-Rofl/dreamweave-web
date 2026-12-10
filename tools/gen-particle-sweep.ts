/**
 * gen-particle-sweep: the particle-cost sweep's scenarios and local-database rows, from ONE place.
 *
 * WHAT IT MEASURES. Frame cost against the number of PARTICLE-BEARING objects, with no combat: realms holding 0, 10, 25, 50 and 100 copies of one object whose Setup plays a default
 * script that spawns DAT particle emitters as soon as it is created (the Weave Spiral), standing still in a wedge in front of the character. The character is unattackable
 * (`@attackable off`), so nothing aggroes. Each realm has TWO scenarios, one per pose:
 *   - `-face`: the character faces the wedge, so every emitter is in the frame;
 *   - `-away`: the same spot turned 180 degrees, so every emitter is behind the camera (the cost of emitters nobody can see).
 * The other variants (a portal; three creatures whose emitters belong to an attack animation, so they bear none while standing) are single 100-count realms.
 *
 * THE REALMS. They are world content in the LOCAL ace_world (landblock_instance_realm), like the ml-density realms (tools/gen-ml-fight-replay.ts): each realm copies realm 1's rows of
 * the Marae Lassel neighbourhood and adds its creatures, so nothing is spawned, ledgered or deleted. Realm 120 is the control (no extras). `--sql` writes the SQL (default
 * verification/density/particle-sweep-realms.sql, gitignored). LOCAL ace_world ONLY: never apply it to stage or prod.
 *
 * THE LAYOUT. One list of slots in a wedge of half-angle WEDGE_HALF_DEG about the character's heading, in rows WEDGE_ROW_STEP_M apart from WEDGE_NEAR_M to WEDGE_FAR_M, slots at least
 * about WEDGE_GAP_M apart along a row. The slots are ranked by the R2 low-discrepancy sequence (no random draw), so the first N slots spread over the whole depth of the wedge and every count
 * is a SUPERSET of the one below it (10 within 25 within 50 within 100). Heights are the ground of landblock 0x15B3 (tools/lib/ml-fight-terrain.ts) plus 0.005.
 *
 * Everything but the realm, heading, teleport quaternion, population and notes is the `ml-density-0` scenario's (camera, pins, tier, prep, measure), so a sweep run and a density run share
 * a camera and a clock.
 *
 * Usage:  npx tsx tools/gen-particle-sweep.ts           write perf-lab/scenarios/particles-*.json
 *         npx tsx tools/gen-particle-sweep.ts --check   exit 1 when a committed file differs from what the generator makes
 *         npx tsx tools/gen-particle-sweep.ts --sql [out.sql]   the local ace_world SQL
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DENSITY_COPY_LANDBLOCKS } from './gen-ml-fight-replay.ts';
import { groundZ, outdoorCell, ML_LANDBLOCK, TERRAIN_BLOCK_M } from './lib/ml-fight-terrain.ts';
import { SCENARIO_DIR, loadScenario, parseScenario, parseTeleport, quatForCompass, serializeScenario, telelocFor, type PerfScenario, type SpawnEntry } from './lib/perf-scenario.ts';

/** The scenario every sweep scenario is derived from (camera, pins, tier, prep, measure, base teleport). */
export const BASE_SCENARIO = 'ml-density-0';
export const SWEEP_SET = 'particle-sweep';
/** The control realm (no extras); the variant realms follow it, in VARIANTS order then count order. */
export const SWEEP_FIRST_REALM = 120;
/** Guids count down from here (below the density duplicates' lowest, 0x715B33C8). */
export const SWEEP_GUID_BASE = 0x715b33c7;
export const SWEEP_ORIGINAL_BAND_LO = 0x715b33c8;

export const WEDGE_HALF_DEG = 22;
export const WEDGE_NEAR_M = 6;
export const WEDGE_FAR_M = 52;
export const WEDGE_ROW_STEP_M = 2.4;
export const WEDGE_GAP_M = 2.3;
export const SWEEP_MAX = 100;
const R2_A1 = 0.7548776662466927;

export interface Variant {
  tag: string;
  wcid: number;
  name: string;
  /** The particle source, from the local ace_world weenie rows [obs 2026-12-10]. */
  source: string;
  counts: readonly number[];
}
/**
 * The objects. The PRIMARY variant (the first) gets the whole count ladder; the others a single 100-count realm. `source` says where the emitters come from, and
 * it decides whether the variant can show a particle cost at all: only a Setup default script (CPhysicsObj::makeObject -> InitDefaults -> play_script_internal) runs
 * as soon as the object is created. The PhysicsDesc DefaultScript (PropertyDataId 30, a PlayScript key through the object's PhysicsEffectTable) plays only when an
 * animation's DefaultScript hook fires, so a creature that merely stands there bears no emitter; the first sweep run measured exactly that for the Moarsman
 * (the emitter census did not grow with 100 of them). Those three stay as single 100-count realms: the control that shows what 100 bodies cost without emitters.
 * Not generators: Grulsk the Doorwright (1000083) and the White Rabbit (2568) are.
 */
export const VARIANTS: readonly Variant[] = [
  { tag: 'spiral', wcid: 1002638, name: 'Weave Spiral', source: 'Setup 0x020019E4 default script 0x3300126D (steady emitter)', counts: [10, 25, 50, 100] },
  { tag: 'portal', wcid: 24037, name: 'Portal', source: 'Setup 0x02000EF6 default script 0x33000D94 (steady portal vortex)', counts: [100] },
  { tag: 'moarsman', wcid: 1000160, name: 'Drift-Touched Moarsman', source: 'PhysicsDesc DefaultScript PlayScript 84 (BreatheFlame), played by an animation hook only; no Setup default script', counts: [100] },
  { tag: 'legionary', wcid: 1000045, name: 'Driftmaw Legionary', source: 'PhysicsDesc DefaultScript PlayScript 86 (BreatheAcid), animation hook only; no Setup default script', counts: [100] },
  { tag: 'eclipse', wcid: 1002628, name: 'The Blackwing Eclipse', source: 'PhysicsDesc DefaultScript PlayScript 87 (BreatheLightning), animation hook only; no Setup default script', counts: [100] },
];
export const POSES = ['face', 'away'] as const;
export type Pose = (typeof POSES)[number];

export interface Slot { index: number; row: number; distM: number; bearingOffsetDeg: number }
export interface Placement { rank: number; distM: number; bearingDeg: number; x: number; y: number; z: number; cell: number; heading: number; eastM: number; northM: number }

const r2 = (v: number): number => Math.round(v * 100) / 100;
const r1 = (v: number): number => Math.round(v * 10) / 10;
const frac = (v: number): number => v - Math.floor(v);
const rad = (deg: number): number => (deg * Math.PI) / 180;
const hex8 = (v: number): string => `0x${(v >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
const f6 = (v: number): string => (Math.round(v * 1e6) / 1e6 + 0).toFixed(6);

/** Every slot of the wedge, row by row (near to far), left to right; the slots of a row are evenly spread across the arc. */
export function wedgeSlots(): Slot[] {
  const out: Slot[] = [];
  let row = 0;
  for (let d = WEDGE_NEAR_M; d <= WEDGE_FAR_M + 1e-9; d += WEDGE_ROW_STEP_M, row++) {
    const dist = r2(d);
    const n = Math.max(1, Math.floor((2 * dist * Math.sin(rad(WEDGE_HALF_DEG))) / WEDGE_GAP_M));
    for (let i = 0; i < n; i++) out.push({ index: out.length, row, distM: dist, bearingOffsetDeg: r2(-WEDGE_HALF_DEG + ((i + 0.5) * 2 * WEDGE_HALF_DEG) / n) });
  }
  return out;
}

/** The player's base position and facing (the `ml-density-0` teleport). */
export function basePlayer(dir = SCENARIO_DIR): { cell: number; x: number; y: number; z: number; heading: number } {
  const base = loadScenario(BASE_SCENARIO, dir);
  const t = parseTeleport(base.teleport);
  return { cell: t.cell, x: t.x, y: t.y, z: t.z, heading: base.heading };
}

/**
 * The SWEEP_MAX placements in rank order: slot ranking by the R2 key of its index, the first SWEEP_MAX taken. Count N uses the first N. Pure; every placement is in landblock 0x15B3 with the
 * creature facing the character.
 */
export function placements(dir = SCENARIO_DIR): Placement[] {
  const p = basePlayer(dir);
  const slots = wedgeSlots();
  if (slots.length < SWEEP_MAX) throw new Error(`gen-particle-sweep: the wedge holds ${slots.length} slots, ${SWEEP_MAX} needed`);
  const ranked = slots.map((s) => ({ s, key: frac(0.5 + s.index * R2_A1) })).sort((a, b) => a.key - b.key || a.s.index - b.s.index).slice(0, SWEEP_MAX);
  return ranked.map(({ s }, rank) => {
    const bearing = (p.heading + s.bearingOffsetDeg + 360) % 360;
    const eastM = r2(s.distM * Math.sin(rad(bearing))), northM = r2(s.distM * Math.cos(rad(bearing)));
    const x = r2(p.x + eastM), y = r2(p.y + northM);
    if (x < 1 || y < 1 || x > TERRAIN_BLOCK_M - 1 || y > TERRAIN_BLOCK_M - 1) throw new Error(`gen-particle-sweep: slot ${s.index} (${x}, ${y}) leaves landblock 0x${ML_LANDBLOCK.toString(16)}`);
    // The creature faces the character: the compass bearing from the spot back to the player, 0.1 degree.
    const heading = r1(((Math.atan2(p.x - x, p.y - y) * 180) / Math.PI + 360) % 360);
    return { rank, distM: s.distM, bearingDeg: r2(bearing), x, y, z: Math.round((groundZ(x, y) + 0.005) * 1000) / 1000, cell: outdoorCell(x, y), heading, eastM: r2(x - p.x), northM: r2(y - p.y) };
  });
}

/** One realm of the sweep: its id, the variant it holds (null for the control) and the count. */
export interface SweepRealm { realm: number; variant: Variant | null; count: number }
export function sweepRealms(): SweepRealm[] {
  const out: SweepRealm[] = [{ realm: SWEEP_FIRST_REALM, variant: null, count: 0 }];
  for (const v of VARIANTS) for (const count of v.counts) out.push({ realm: SWEEP_FIRST_REALM + out.length, variant: v, count });
  return out;
}

export const sweepName = (r: SweepRealm, pose: Pose): string => `particles-${r.variant ? `${r.variant.tag}-` : ''}n${r.count}-${pose}`;
export const sweepNames = (): string[] => sweepRealms().flatMap((r) => POSES.map((pose) => sweepName(r, pose)));

export function buildSweepScenario(r: SweepRealm, pose: Pose, dir = SCENARIO_DIR): PerfScenario {
  const base = loadScenario(BASE_SCENARIO, dir);
  const p = basePlayer(dir);
  const heading = pose === 'face' ? p.heading : r2((p.heading + 180) % 360);
  const mine = placements(dir).slice(0, r.count);
  const fixed: SpawnEntry[] | undefined = r.variant ? [{ wcid: r.variant.wcid, offsets: mine.map((m) => ({ eastM: m.eastM, northM: m.northM })) }] : undefined;
  const what = r.variant ? `${r.count} x ${r.variant.name} (wcid ${r.variant.wcid}, ${r.variant.source})` : 'NO extra creatures (the control)';
  const notes = `PARTICLE SWEEP, realm ${r.realm}, pose ${pose}: ${what}, standing still in the LOCAL ace_world as world content (landblock_instance_realm), nothing spawned or deleted. Generated by tools/gen-particle-sweep.ts (do not edit by hand): `
    + `the character is unattackable (prep @attackable off), so nothing fights; the creatures stand in a ${2 * WEDGE_HALF_DEG} degree wedge ${WEDGE_NEAR_M}-${WEDGE_FAR_M} m ahead of the base heading, each count a superset of the one below. `
    + `${pose === 'face' ? 'The character faces the wedge: every emitter is in the frame.' : 'The character is turned 180 degrees: every emitter is behind the camera.'} `
    + `Camera, pins, tier, prep and measure are ${BASE_SCENARIO}'s. The realm copy also carries realm 1's natural generator creatures, which expect does not count: do not run it with --settle-population. `
    + `Restore with perf-crowd-restore --crowd ${sweepName(r, pose)} --restore (nothing to delete; it sends @attackable on and @telerealm 0). Needs the rows in the local ace_world: tools/gen-particle-sweep.ts --sql. LOCAL server only.`;
  return {
    ...base, name: sweepName(r, pose), realm: r.realm, heading,
    teleport: telelocFor(p.cell, p.x, p.y, p.z, heading),
    population: { mode: 'live', ...(fixed ? { fixed } : {}), expect: { radiusM: 60, byWcid: r.variant ? { [String(r.variant.wcid)]: r.count } : {}, tolerancePct: 10 } },
    source: { capturedFrom: 'local', buildId: 'gen-particle-sweep', at: '2026-12-10T00:00:00.000Z' },
    notes,
  };
}

export function sweepScenarioFile(r: SweepRealm, pose: Pose, dir = SCENARIO_DIR): string {
  const s = buildSweepScenario(r, pose, dir);
  const text = serializeScenario(s);
  parseScenario(text, `${s.name} (generated)`);
  return text;
}

/** The rows of every non-control realm: (realm, guid, wcid, placement), guids counting down from SWEEP_GUID_BASE in realm then rank order. */
export function sweepRows(dir = SCENARIO_DIR): { realm: number; guid: number; variant: Variant; m: Placement }[] {
  const all = placements(dir);
  const rows: ReturnType<typeof sweepRows> = [];
  let offset = 0;
  for (const r of sweepRealms()) {
    if (!r.variant) continue;
    all.slice(0, r.count).forEach((m) => { rows.push({ realm: r.realm, guid: SWEEP_GUID_BASE - offset, variant: r.variant!, m }); offset++; });
  }
  return rows;
}

/** The SQL for the LOCAL ace_world: one transaction that deletes the sweep realms (instance rows first), rebuilds them with realm 1's neighbourhood copy and adds the creatures. */
export function sweepSql(dir = SCENARIO_DIR): string {
  const realms = sweepRealms();
  const lo = realms[0].realm, hi = realms[realms.length - 1].realm;
  const rows = sweepRows(dir);
  const guids = rows.map((r) => r.guid);
  if (Math.max(...guids) >= SWEEP_ORIGINAL_BAND_LO || Math.min(...guids) < 1) throw new Error('gen-particle-sweep: the guid band overlaps the density realms or runs out of range');
  const cols = '(`realm_id`, `guid`, `weenie_Class_Id`, `obj_Cell_Id`, `origin_X`, `origin_Y`, `origin_Z`, `angles_W`, `angles_X`, `angles_Y`, `angles_Z`, `is_Link_Child`)';
  const lines: string[] = [
    `-- particle-sweep realms ${lo}-${hi}: 0 / 10 / 25 / 50 / 100 particle-bearing objects, landblock 0x${ML_LANDBLOCK.toString(16).toUpperCase()}. GENERATED by tools/gen-particle-sweep.ts --sql; do not edit, do not commit.`,
    `-- LOCAL ace_world ONLY: never apply to stage or prod. Idempotent: one transaction that deletes realms ${lo}-${hi} (instance rows, then the realm rows), then rebuilds them. Realms 100-115 are untouched.`,
    `-- creature guids: ${hex8(Math.min(...guids))}-${hex8(Math.max(...guids))} (${rows.length} rows), below the density duplicates' lowest guid ${hex8(SWEEP_ORIGINAL_BAND_LO)}.`,
    `START TRANSACTION;`, ``,
    `DELETE FROM \`landblock_instance_realm\` WHERE \`realm_id\` BETWEEN ${lo} AND ${hi};`,
    `DELETE FROM \`realm\` WHERE \`id\` BETWEEN ${lo} AND ${hi};`, ``,
    `INSERT INTO \`realm\` (\`id\`, \`type\`, \`name\`, \`parent_realm_id\`, \`default_strip_statics\`, \`default_strip_encounters\`) VALUES`,
    ...realms.map((r, i) => `  ${i === 0 ? ' ' : ','} (${r.realm}, 1, 'Particle Sweep ${r.variant ? `${r.variant.tag} ` : 'control '}${r.count}', NULL, b'1', b'1')`),
    `;`, ``,
    `-- The realm-1 copy of the neighbourhood landblocks (\`landblock\` is a generated column and is never inserted).`,
    `INSERT INTO \`landblock_instance_realm\``, `  ${cols}`,
    `SELECT r.\`id\`, l.\`guid\`, l.\`weenie_Class_Id\`, l.\`obj_Cell_Id\`, l.\`origin_X\`, l.\`origin_Y\`, l.\`origin_Z\`, l.\`angles_W\`, l.\`angles_X\`, l.\`angles_Y\`, l.\`angles_Z\`, l.\`is_Link_Child\``,
    `FROM \`landblock_instance_realm\` l JOIN \`realm\` r ON r.\`id\` BETWEEN ${lo} AND ${hi}`,
    `WHERE l.\`realm_id\` = 1 AND l.\`landblock\` IN (${DENSITY_COPY_LANDBLOCKS.map((b) => '0x' + b.toString(16).toUpperCase()).join(',')});`, ``,
  ];
  for (const r of realms) {
    if (!r.variant) continue;
    const mine = rows.filter((row) => row.realm === r.realm);
    lines.push(`-- realm ${r.realm}: ${r.count} x ${r.variant.name}`, 'INSERT INTO `landblock_instance_realm`', `  ${cols}`, 'VALUES');
    mine.forEach((row, i) => {
      const q = quatForCompass(row.m.heading);
      lines.push(`  ${i === 0 ? ' ' : ','} (${row.realm}, ${hex8(row.guid)}, ${row.variant.wcid}, ${hex8(row.m.cell)}, ${f6(row.m.x)}, ${f6(row.m.y)}, ${f6(row.m.z)}, ${f6(q.qw)}, ${f6(q.qx)}, ${f6(q.qy)}, ${f6(q.qz)}, 0)`);
    });
    lines[lines.length - 1] += ';';
    lines.push('');
  }
  lines.push('COMMIT;', '', `-- AFTER APPLYING: run \`@reload-realms\` on the server (every sweep scenario's first prep command does it).`, '');
  return lines.join('\n');
}

export const DEFAULT_SWEEP_SQL = join('verification', 'density', 'particle-sweep-realms.sql');

function main(argv: string[]): number {
  const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  if (argv.includes('--sql')) {
    const out = flag('--sql') ?? DEFAULT_SWEEP_SQL;
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, sweepSql());
    console.log(`[gen-particle-sweep] wrote ${out}`);
    return 0;
  }
  const files = sweepRealms().flatMap((r) => POSES.map((pose) => ({ name: sweepName(r, pose), text: sweepScenarioFile(r, pose) })));
  if (argv.includes('--check')) {
    const bad = files.filter((f) => { const p = join(SCENARIO_DIR, `${f.name}.json`); return !existsSync(p) || readFileSync(p, 'utf8') !== f.text; });
    if (bad.length) { console.error(`[gen-particle-sweep] ${bad.length} file(s) differ from the generator: ${bad.map((f) => f.name).join(', ')}`); return 1; }
    console.log(`[gen-particle-sweep] ${files.length} files match`);
    return 0;
  }
  for (const f of files) writeFileSync(join(SCENARIO_DIR, `${f.name}.json`), f.text);
  console.log(`[gen-particle-sweep] wrote ${files.length} files`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));
