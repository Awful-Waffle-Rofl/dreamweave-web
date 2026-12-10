/**
 * realm-scenes-db: the LOCAL ace_world side of tools/gen-realm-scenes.ts: where the credentials come from, the read-only checks that run before a write, and the apply.
 *
 * NEVER stage or prod. Three independent refusals, none with an override: the connection settings come from the local ACE server's own Config.js and the host must be loopback
 * (readWorldDbConfig), the schema must be called `ace_world`, and every statement the generator writes only touches the realm ids of tools/lib/realm-scenes.ts REALM_SCENES, which sit
 * in the perf range 130-199 (realmSql refuses anything else). The password is read into memory, handed to the `mysql` client through a private option file (never on a command line, so never in `ps`),
 * and scrubbed from every error text; nothing here prints it.
 *
 * The database is reached through the `mysql` command-line client, as the existing density tooling's SQL files were applied; the tool takes a runner function so the tests drive every
 * check against a fake database.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREATURE_WEENIE_TYPE, GUID_BLOCK_OFFSET, GUID_BLOCK_SIZE, NOT_STATEFUL, STATEFUL_WEENIE_TYPES, allGuids, bandBase, guidsInRanges, parseGuidRegistryRow, realmSql, spotLandblocks, type GuidRange, type RealmPlan } from './realm-scenes.ts';

export class RealmDbError extends Error {}

export interface WorldDbConn { host: string; port: number; user: string; database: string; shardDatabase: string }

export interface WorldDbConfig { conn: WorldDbConn; password: string; source: string }

const DEFAULT_MYSQL_PORT = 3306;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

/** The candidate Config.js paths, in order: PERF_WORLD_DB_CONFIG, then $ACE_CONFIG_DIR/Config.js, then the usual local server install. */
export function configCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  if (env.PERF_WORLD_DB_CONFIG) out.push(env.PERF_WORLD_DB_CONFIG);
  if (env.ACE_CONFIG_DIR) out.push(join(env.ACE_CONFIG_DIR, 'Config.js'));
  out.push('/mnt/c/ACE/Server/Config.js');
  return out;
}

/** ACE's Config.js is JSON with whole-line // comments. */
export function parseAceConfig(text: string): Record<string, any> {
  const stripped = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
  return JSON.parse(stripped) as Record<string, any>;
}

/** The world database's connection settings from a Config.js text. Refuses a non-loopback host and any schema but `ace_world`. The password never leaves the returned object. */
export function worldDbConfigFrom(text: string, source: string, env: NodeJS.ProcessEnv = process.env): WorldDbConfig {
  let cfg: Record<string, any>;
  try { cfg = parseAceConfig(text); } catch { throw new RealmDbError(`${source}: not readable as an ACE Config.js`); }
  const w = cfg?.MySql?.World;
  if (!w || typeof w.Host !== 'string' || typeof w.Database !== 'string' || typeof w.Username !== 'string' || typeof w.Password !== 'string') throw new RealmDbError(`${source}: no MySql.World block`);
  if (!LOOPBACK.has(w.Host)) throw new RealmDbError(`${source}: the world database host is not loopback (this tool only ever writes the LOCAL ace_world)`);
  if (w.Database !== 'ace_world') throw new RealmDbError(`${source}: the world database is "${w.Database}", not ace_world`);
  const port = w.Port === undefined ? DEFAULT_MYSQL_PORT : Number(w.Port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RealmDbError(`${source}: the world database port "${String(w.Port)}" is not a port number`);
  // a loopback name on another port can be a tunnel to a database that is not the local one: that has to be said out loud, once, for exactly that port
  if (port !== DEFAULT_MYSQL_PORT && env.PERF_WORLD_DB_ALLOW_PORT !== String(port)) throw new RealmDbError(`${source}: the world database port is ${port}, not ${DEFAULT_MYSQL_PORT} (a loopback tunnel to another server?); set PERF_WORLD_DB_ALLOW_PORT=${port} to say it really is the local server`);
  const shard = cfg?.MySql?.Shard?.Database;
  return { conn: { host: w.Host === 'localhost' ? '127.0.0.1' : w.Host, port, user: w.Username, database: w.Database, shardDatabase: typeof shard === 'string' && /^[A-Za-z0-9_]+$/.test(shard) ? shard : 'ace_shard' }, password: w.Password, source };
}

export function readWorldDbConfig(env: NodeJS.ProcessEnv = process.env, read: (p: string) => string | null = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null)): WorldDbConfig {
  const tried: string[] = [];
  for (const p of configCandidates(env)) {
    const t = read(p);
    if (t === null) { tried.push(p); continue; }
    return worldDbConfigFrom(t, p, env);
  }
  throw new RealmDbError(`no ACE Config.js found (tried ${tried.join(', ')}); set PERF_WORLD_DB_CONFIG to the local server's Config.js`);
}

export type SqlRunner = (sql: string) => string;

/** The text of the option file (`--defaults-file`) that carries the login: the password is quoted and escaped the way the client's option-file parser reads it. */
export function clientOptionFile(c: WorldDbConfig): string {
  const q = (v: string): string => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return `[client]\nhost=${c.conn.host}\nport=${c.conn.port}\nuser=${q(c.conn.user)}\npassword=${q(c.password)}\n`;
}

/**
 * A runner over the `mysql` client: SQL on stdin, tab-separated rows without a header back. The login goes in a mode-0600 option file read with --defaults-file (the only option file the client then reads: the user's own ~/.my.cnf would otherwise be read after an --defaults-extra-file and override the login) in a private temp directory that is removed straight
 * after the call (the password is never on a command line, so never in `ps`; MYSQL_PWD is not used: the 8.4 client ignores it).
 */
export function mysqlRunner(c: WorldDbConfig, spawn: typeof spawnSync = spawnSync): SqlRunner {
  return (sql) => {
    const dir = mkdtempSync(join(tmpdir(), 'realm-scenes-'));
    try {
      const cnf = join(dir, 'client.cnf');
      writeFileSync(cnf, clientOptionFile(c), { mode: 0o600 });
      const r = spawn('mysql', [`--defaults-file=${cnf}`, '--batch', '--skip-column-names', c.conn.database], { input: sql, encoding: 'utf8', maxBuffer: 1 << 26 });
      const scrub = (s: string): string => (c.password ? s.split(c.password).join('***') : s); // an empty password has nothing to hide, and split('') would garble the text
      if (r.error) throw new RealmDbError(`mysql could not run: ${scrub(String(r.error.message))}`);
      if (r.status !== 0) throw new RealmDbError(`mysql exited ${r.status}: ${scrub(String(r.stderr)).trim().slice(0, 600)}`);
      return String(r.stdout);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

const rows = (out: string): string[][] => out.split('\n').filter((l) => l.length > 0).map((l) => l.split('\t'));
const inList = (xs: readonly (number | string)[]): string => xs.map((x) => String(x)).join(', ');

export interface PreflightResult {
  /** Reasons the apply must not run (empty = sound). */
  problems: string[];
  /** What the checks found, for the log. */
  info: string[];
  /** Per realm id: the number of rows the rebuild is expected to leave in landblock_instance_realm (copied + baked). */
  expectedRows: Map<number, number>;
}

/**
 * The read-only checks before a write. A problem is a refusal; nothing here writes.
 *  - every realm id of the table is either free or already one of ours (its name starts `Perf Scene `): another realm in the range is never overwritten;
 *  - none of the guids the plans hand out is used by a base row or by a realm row of a realm that is NOT being rebuilt;
 *  - every baked wcid exists in the weenie table and is a Creature (a stateful or unknown weenie is not baked);
 *  - no copied row has a row in the shard's biota table (a persisted static would carry its state into every realm that copies it);
 *  - the guid block of each landblock is not inside a reservation of the ACE tree (`aceContentDir`, optional).
 */
export function preflight(plans: readonly RealmPlan[], run: SqlRunner, shardDatabase = 'ace_shard', aceRanges: readonly GuidRange[] = []): PreflightResult {
  const problems: string[] = [], info: string[] = [];
  const ids = plans.map((p) => p.def.realm);
  const expectedRows = new Map<number, number>();

  const existing = rows(run(`SELECT \`id\`, \`name\` FROM \`realm\` WHERE \`id\` IN (${inList(ids)});`));
  for (const [id, name] of existing) if (!String(name).startsWith('Perf Scene ')) problems.push(`realm ${id} already exists and is not a perf scene realm ("${name}"): it is not overwritten`);
  info.push(`${existing.length} of ${ids.length} scene realm(s) already present (they are rebuilt)`);

  const guids = allGuids(plans);
  const baseClash = rows(run(`SELECT \`guid\` FROM \`landblock_instance\` WHERE \`guid\` IN (${inList(guids)});`));
  if (baseClash.length) problems.push(`${baseClash.length} guid(s) of the perf blocks are already base content: ${baseClash.slice(0, 5).map((r) => r[0]).join(', ')}`);
  const realmClash = rows(run(`SELECT \`realm_id\`, \`guid\` FROM \`landblock_instance_realm\` WHERE \`guid\` IN (${inList(guids)}) AND \`realm_id\` NOT IN (${inList(ids)});`));
  if (realmClash.length) problems.push(`${realmClash.length} guid(s) of the perf blocks are already used by another realm: ${realmClash.slice(0, 5).map((r) => `${r[0]}:${r[1]}`).join(', ')}`);

  const wcids = [...new Set(plans.flatMap((p) => p.spots.map((s) => s.wcid)))].sort((a, b) => a - b);
  const types = new Map(rows(run(`SELECT \`class_Id\`, \`type\` FROM \`weenie\` WHERE \`class_Id\` IN (${inList(wcids)});`)).map((r) => [Number(r[0]), Number(r[1])]));
  for (const w of wcids) {
    if (!types.has(w)) problems.push(`wcid ${w} is not in the weenie table`);
    else if (types.get(w) !== CREATURE_WEENIE_TYPE) problems.push(`wcid ${w} has weenie type ${types.get(w)}, not Creature (${CREATURE_WEENIE_TYPE}): a stateful or unexpected weenie is not baked`);
  }

  // a shard biota row under a baked guid would show its saved state in the twin: the static band is loaded by landblock alone, for every realm
  const bakedShard = Number(rows(run(`SELECT COUNT(*) FROM \`${shardDatabase}\`.\`biota\` WHERE \`id\` IN (${inList(guids)});`))[0]?.[0] ?? 0);
  if (bakedShard > 0) problems.push(`${bakedShard} of the baked guids have a shard biota row (a saved object would answer for them in every realm)`);

  for (const p of plans) {
    const src = p.copy.srcRealm, lbs = inList(p.copy.landblocks.map((l) => `0x${l.toString(16)}`));
    const from = src === 0 ? '`landblock_instance` l' : `\`landblock_instance_realm\` l`;
    const where = `${src === 0 ? '' : `l.\`realm_id\` = ${src} AND `}l.\`landblock\` IN (${lbs})`;
    const copied = Number(rows(run(`SELECT COUNT(*) FROM ${from} WHERE ${where} AND ${NOT_STATEFUL('l.`weenie_Class_Id`')};`))[0]?.[0] ?? 0);
    const excluded = rows(run(`SELECT w.\`type\`, COUNT(*) FROM ${from} JOIN \`weenie\` w ON w.\`class_Id\` = l.\`weenie_Class_Id\` WHERE ${where} AND w.\`type\` IN (${inList(Object.values(STATEFUL_WEENIE_TYPES))}) GROUP BY w.\`type\`;`));
    const names = Object.fromEntries(Object.entries(STATEFUL_WEENIE_TYPES).map(([k, v]) => [String(v), k]));
    expectedRows.set(p.def.realm, copied + p.spots.length);
    info.push(`realm ${p.def.realm} ${p.def.source}: copies ${copied} row(s) of landblocks ${p.copy.landblocks.map((l) => l.toString(16).toUpperCase()).join(',')}; excludes ${excluded.length ? excluded.map((r) => `${r[1]} ${names[String(r[0])] ?? 'type ' + r[0]}`).join(', ') : 'no stateful rows'}; bakes ${p.spots.length}`);
    const shard = rows(run(`SELECT COUNT(*) FROM \`${shardDatabase}\`.\`biota\` b JOIN ${from} ON l.\`guid\` = b.\`id\` WHERE ${where} AND ${NOT_STATEFUL('l.`weenie_Class_Id`')};`));
    if (Number(shard[0]?.[0] ?? 0) > 0) problems.push(`realm ${p.def.realm} ${p.def.source}: ${shard[0]![0]} copied static(s) have a shard biota row, so their persisted state would show in every realm that copies them`);
  }

  for (const [g, label] of guidsInRanges(guids, aceRanges)) problems.push(`guid 0x${g.toString(16).toUpperCase()} is inside the ACE reservation ${label}`);
  info.push(aceRanges.length ? `checked ${guids.length} guid(s) against ${aceRanges.length} ACE reservation range(s)` : 'ACE guid registry NOT checked (set PERF_ACE_CONTENT_DIR to an ACE Content directory)');
  return { problems, info, expectedRows };
}

/** The guid reservations of an ACE `Content` directory: every `wcid-registry.d/guid-*.tsv` range, plus a one-guid range for every guid of the perf blocks that a `.sql` file under it mentions (decimal or 0x hex). */
export function aceGuidRanges(contentDir: string, plans: readonly RealmPlan[]): GuidRange[] {
  const out: GuidRange[] = [];
  const reg = join(contentDir, 'wcid-registry.d');
  if (!existsSync(reg)) throw new RealmDbError(`${contentDir} has no wcid-registry.d (is it an ACE Content directory?)`);
  for (const f of readdirSync(reg)) if (/^guid-.*\.tsv$/.test(f)) out.push(...parseGuidRegistryRow(readFileSync(join(reg, f), 'utf8'), f));
  const lo = new Map<number, number>();
  for (const p of plans) for (const sp of p.spots) lo.set(sp.landblock, bandBase(sp.landblock) + GUID_BLOCK_OFFSET);
  const blocks = [...lo.values()];
  const inBlock = (v: number): boolean => blocks.some((b) => v >= b && v < b + GUID_BLOCK_SIZE);
  const walk = (dir: string): void => {
    for (const f of readdirSync(dir)) {
      const full = join(dir, f);
      const st = statSync(full);
      if (st.isDirectory()) { walk(full); continue; }
      if (!f.endsWith('.sql')) continue;
      const text = readFileSync(full, 'utf8');
      for (const m of text.matchAll(/0x([0-9A-Fa-f]{8})\b|\b(\d{9,10})\b/g)) {
        const v = m[1] ? parseInt(m[1], 16) : Number(m[2]);
        if (inBlock(v)) out.push({ start: v, end: v, label: `${full.slice(contentDir.length + 1)} mentions it` });
      }
    }
  };
  walk(contentDir);
  return out;
}

export interface ApplyResult { applied: boolean; dryRun: boolean; info: string[]; counts: Array<{ realm: number; rows: number; expected: number }> }

/**
 * Check, then (unless dryRun) apply `realmSql` in one run and read the row counts back. A failed check refuses the apply with every problem listed; a count that differs from the
 * expectation after the apply is an error (the transaction has committed by then: the message says so).
 */
export function applyRealmScenes(plans: readonly RealmPlan[], run: SqlRunner, opts: { dryRun: boolean; shardDatabase?: string; aceRanges?: readonly GuidRange[] }): ApplyResult {
  const pre = preflight(plans, run, opts.shardDatabase, opts.aceRanges ?? []);
  if (pre.problems.length) throw new RealmDbError(`refused:\n  ${pre.problems.join('\n  ')}`);
  if (opts.dryRun) return { applied: false, dryRun: true, info: pre.info, counts: [] };
  run(realmSql(plans));
  const ids = plans.map((p) => p.def.realm);
  const got = new Map(rows(run(`SELECT \`realm_id\`, COUNT(*) FROM \`landblock_instance_realm\` WHERE \`realm_id\` IN (${inList(ids)}) GROUP BY \`realm_id\`;`)).map((r) => [Number(r[0]), Number(r[1])]));
  const counts = ids.map((realm) => ({ realm, rows: got.get(realm) ?? 0, expected: pre.expectedRows.get(realm) ?? 0 }));
  const bad = counts.filter((c) => c.rows !== c.expected);
  if (bad.length) throw new RealmDbError(`applied (committed), but the row counts differ from the plan: ${bad.map((c) => `realm ${c.realm} has ${c.rows}, expected ${c.expected}`).join('; ')}`);
  return { applied: true, dryRun: false, info: pre.info, counts };
}

export { spotLandblocks };
