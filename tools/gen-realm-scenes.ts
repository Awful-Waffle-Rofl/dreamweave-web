/**
 * gen-realm-scenes: the perf lab's realm-baked scenarios (design and rules: tools/lib/realm-scenes.ts header).
 *
 *   npx tsx tools/gen-realm-scenes.ts                 write perf-lab/scenarios/<source>-realm.json for every row of REALM_SCENES
 *   npx tsx tools/gen-realm-scenes.ts --check         exit 1 when a committed file differs from what the generator makes (and list which)
 *   npx tsx tools/gen-realm-scenes.ts --table         one line per scenario: realm, sim scene, objects, landblocks, guid range
 *   npx tsx tools/gen-realm-scenes.ts --sql [out.sql] write the SQL (default: ~/perf-lab/realm-scenes/realm-scenes.sql; never under ACE's Content/)
 *   npx tsx tools/gen-realm-scenes.ts --apply [--dry-run]   check, then apply the SQL to the LOCAL ace_world (--dry-run: the checks only, nothing written)
 *
 * --apply reads the connection settings from the local ACE server's Config.js (PERF_WORLD_DB_CONFIG, else $ACE_CONFIG_DIR/Config.js, else the usual install path), refuses a host that is not
 * loopback and a schema that is not ace_world, and never prints the password. PERF_ACE_CONTENT_DIR=<an ACE Content directory> adds the check against ACE's guid registry and its .sql files.
 * AFTER an apply the server must learn the rows once: `perf-scenario goto realm-reload` (sends @reload-realms; no restart).
 *
 * Exit codes: 0 ok; 1 --check found drift; 2 bad arguments, an unreadable config or a refused apply; 3 the database said no.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { SCENARIO_DIR, loadScenario, parseScenario, sceneFlagFor, serializeScenario, scenarioPath } from './lib/perf-scenario.ts';
import { REALM_SCENES, allGuids, bakedName, bakedScenario, guidProblems, planRealms, realmSql, spotLandblocks, type RealmPlan } from './lib/realm-scenes.ts';
import { RealmDbError, aceGuidRanges, applyRealmScenes, mysqlRunner, readWorldDbConfig } from './lib/realm-scenes-db.ts';

export const DEFAULT_SQL_OUT = join(homedir(), 'perf-lab', 'realm-scenes', 'realm-scenes.sql');

/** The plans of the table, from the committed spawn scenarios in `dir`. */
export function plansFrom(dir = SCENARIO_DIR): RealmPlan[] {
  const plans = planRealms((n) => loadScenario(n, dir));
  const problems = guidProblems(plans);
  if (problems.length) throw new Error(`gen-realm-scenes: ${problems.join('; ')}`);
  return plans;
}

/** The canonical text of every baked scenario file, by name (validated by parsing it back). */
export function bakedFiles(dir = SCENARIO_DIR): Map<string, string> {
  const files = new Map<string, string>();
  for (const p of plansFrom(dir)) {
    const s = bakedScenario(p);
    const text = serializeScenario(s);
    parseScenario(text, `${s.name} (generated)`);
    files.set(s.name, text);
  }
  return files;
}

/** The generated SQL must never land in a tree that ships (ACE's Content/{sql,realms,placements,outdoor,dungeons}); the check is on the path text, whatever the repo is called. */
export function sqlOutProblem(out: string): string | null {
  const parts = resolve(out).split(sep);
  for (let i = 0; i + 1 < parts.length; i++) if (parts[i] === 'Content' && ['sql', 'realms', 'placements', 'outdoor', 'dungeons'].includes(parts[i + 1]!)) return `${out} is inside Content/${parts[i + 1]}, which ships to prod`;
  return null;
}

const hex = (v: number): string => `0x${v.toString(16).toUpperCase()}`;

export function tableLines(plans: readonly RealmPlan[]): string[] {
  return plans.map((p) => {
    const gs = p.guids;
    return `${bakedName(p.def.source)}  realm ${p.def.realm}  ${sceneFlagFor(bakedScenario(p))}  ${p.spots.length} objects  landblocks ${spotLandblocks(p.spots).map((l) => l.toString(16).toUpperCase()).join(',')}  guids ${hex(Math.min(...gs))}-${hex(Math.max(...gs))}  copies realm ${p.copy.srcRealm} x ${p.copy.landblocks.length} landblock(s)`;
  });
}

async function main(argv: string[]): Promise<number> {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const known = new Set(['--check', '--table', '--sql', '--apply', '--dry-run']);
  for (const f of flags) if (!known.has(f)) { console.error(`gen-realm-scenes: unknown argument ${f}`); return 2; }
  if (flags.has('--dry-run') && !flags.has('--apply')) { console.error('gen-realm-scenes: --dry-run belongs to --apply'); return 2; }
  try {
    if (flags.has('--table')) { for (const l of tableLines(plansFrom())) console.log(l); return 0; }
    if (flags.has('--check')) {
      let drift = 0;
      const files = bakedFiles();
      for (const [name, text] of files) {
        const path = scenarioPath(name);
        const have = existsSync(path) ? readFileSync(path, 'utf8') : null;
        if (have !== text) { drift++; console.error(`[gen-realm-scenes] ${name}: ${have === null ? 'missing' : 'differs from the generator'}`); }
      }
      console.log(drift === 0 ? `[gen-realm-scenes] ${files.size} files match the generator` : `[gen-realm-scenes] ${drift} file(s) drifted`);
      return drift === 0 ? 0 : 1;
    }
    if (flags.has('--sql')) {
      const i = argv.indexOf('--sql');
      const out = argv[i + 1] && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : DEFAULT_SQL_OUT;
      const bad = sqlOutProblem(out);
      if (bad) { console.error(`gen-realm-scenes: refused: ${bad}`); return 2; }
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, realmSql(plansFrom()));
      console.log(`[gen-realm-scenes] wrote ${out} (${allGuids(plansFrom()).length} baked objects in ${REALM_SCENES.length} realms)`);
      return 0;
    }
    if (flags.has('--apply')) {
      const plans = plansFrom();
      const cfg = readWorldDbConfig();
      console.log(`[gen-realm-scenes] config: ${cfg.source} (${cfg.conn.user}@${cfg.conn.host}:${cfg.conn.port}/${cfg.conn.database})`);
      const dir = process.env.PERF_ACE_CONTENT_DIR;
      const ranges = dir ? aceGuidRanges(dir, plans) : [];
      const r = applyRealmScenes(plans, mysqlRunner(cfg), { dryRun: flags.has('--dry-run'), shardDatabase: cfg.conn.shardDatabase, aceRanges: ranges });
      for (const l of r.info) console.log(`[gen-realm-scenes] ${l}`);
      if (r.dryRun) { console.log('[gen-realm-scenes] dry run: every check passed, nothing written'); return 0; }
      for (const c of r.counts) console.log(`[gen-realm-scenes] realm ${c.realm}: ${c.rows} rows (expected ${c.expected})`);
      console.log('[gen-realm-scenes] applied. Next: perf-scenario goto realm-reload (@reload-realms), once.');
      return 0;
    }
    const files = bakedFiles();
    for (const [name, text] of files) { writeFileSync(scenarioPath(name), text); console.log(`[gen-realm-scenes] wrote ${scenarioPath(name)}`); }
    return 0;
  } catch (e) {
    if (e instanceof RealmDbError) { console.error(`[gen-realm-scenes] ${e.message}`); return 2; }
    throw e;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) void main(process.argv.slice(2)).then((c) => process.exit(c));
