/**
 * C-4: a vault row keeps its id and spell order after the vault was left alone past its idle eviction (ACE #2941). The lasting id belongs
 * to an item stored on its own (PersonalVendor.cs, GetOrCreateDisplayAlias), so the item under test is a rolled shield with several
 * spells. The Shield of the Rose beside it is stored as a count, whose row is built anew per window (ClaimOrBuild): it is the control that
 * may change. The eviction is a compiled 10 minutes (AccountVaultStore.IdleEvictionSeconds), so the case really waits; only the vendor's
 * own lifetime is shortened. That the store was really retired is read from the private server's MySQL: reopening queries account_vault.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { long, nearby } from '../event.ts';
import { Blocked, type CaseContext, type ReleaseCase, type ReleaseClient } from '../lib.ts';
import { create, newItem, pack, serverSettings } from '../thread.ts';
import { recall } from './common.ts';

const ROSE = 1007451;
const ROSE_NAME = 'Shield of the Rose';
const ROUND = 93;
/** Worst case before the store is retired: about 65 s for the summoned vendor to go, 600 s idle, then up to 60 s for the next sweep. */
const WAIT_MS = 780_000;

interface Row { guid: number; name: string }
const rows = (c: ReleaseClient): Promise<Row[]> => c.evaluate<Row[]>('(() => (window.__acAgent.vendorData()?.items ?? []).map((i) => ({ guid: i.guid >>> 0, name: i.name })))()');
const hex = (r: ReadonlyArray<Row | undefined>): string => r.flatMap((x) => (x ? [`0x${x.guid.toString(16)}`] : [])).join(', ') || 'no such row';

const spellsOf = (c: ReleaseClient, guid: number): Promise<number[]> =>
  c.evaluate<number[]>(`(async () => { const r = await window.__acAgent.appraise(${guid}); return (r.ok && r.data?.spellIds) || []; })()`);

/** `/mule` and open the vendor it brings. */
async function openMule(ctx: CaseContext, c: ReleaseClient): Promise<number> {
  const before = new Set((await nearby(c, 20)).map((s) => s.guid));
  const said = await c.send('/mule', { timeoutMs: 8000, quietMs: 1500 });
  const vendor = await c.waitFor(async () => (await nearby(c, 20)).find((s) => s.kind === 'vendor' && !before.has(s.guid)), 20_000);
  if (!vendor) throw new Blocked(`/mule brought no vendor: ${said.join(' | ') || 'no answer'}`);
  await ctx.sleep(1000);
  const view = await c.evaluate<{ ok: boolean; message: string }>(`(async () => await window.__acAgent.vendorAt(${vendor.guid}))()`);
  ctx.require(view.ok, `the mule vendor's window did not open: ${view.message}`);
  await ctx.sleep(2000);
  return vendor.guid;
}

const shut = async (ctx: CaseContext, c: ReleaseClient): Promise<void> => { await c.evaluate('(() => { window.__acAgent.close("all"); return true; })()'); await ctx.sleep(3000); };

/** The private server's MySQL: one statement's output, or null off a private server. */
function sql(q: string): string | null {
  const mysql = process.env.AC_REALM_MYSQL;
  return mysql ? execFileSync(mysql, ['-N', '-B', '-e', q], { encoding: 'utf8' }).trim() : null;
}

/** This server's shard schema (a fan job runs several servers on one MySQL). */
function shardSchema(): string | null {
  const info = process.env.AC_REALM_INFO;
  if (!info) return null;
  const realm = JSON.parse(readFileSync(info, 'utf8')) as { servers: Array<{ console: string; shardSchema: string }> };
  return realm.servers.find((s) => s.console === process.env.AC_REALM_CONSOLE)?.shardSchema ?? null;
}

/** The read of one account's vault index (ShardDatabase.GetAccountVaults): not the all-account lists, the stack ledger, the classes or the barrel. */
export function isVaultIndexRead(statement: string): boolean {
  return /FROM\s+`account_vault`(?!\w)[\s\S]*WHERE[\s\S]*`account_id`\s*=/i.test(statement); // no \b: a batch-mode newline arrives as the letters \n before FROM
}

/** The store was retired and loaded again: the immediate reopen read no vault index, the reopen after the wait did. */
export function storeReloaded(atOnce: number, later: number): boolean {
  return atOnce === 0 && later >= 1;
}

/** One logged statement: the connection's thread, the schema that connection is on ('' when unknown) and the text. */
export interface Logged { thread: string; schema: string; statement: string }

/** `mysql -N -B` rows of thread, schema and statement. */
export function parseLogged(out: string): Logged[] {
  return out.split('\n').filter(Boolean).map((l) => { const [thread, schema, ...rest] = l.split('\t'); return { thread: thread ?? '', schema: !schema || schema === 'NULL' ? '' : schema, statement: rest.join('\t') }; });
}

/** This server's reads of the vault index, and a line saying what every index read in the log belonged to. */
export function ownIndexReads(rows: readonly Logged[], own: string): { count: number; seen: string } {
  const index = rows.filter((r) => isVaultIndexRead(r.statement));
  const by = new Map<string, number>();
  for (const r of index) by.set(`${r.schema || 'unknown schema'} (thread ${r.thread})`, (by.get(`${r.schema || 'unknown schema'} (thread ${r.thread})`) ?? 0) + 1);
  return { count: index.filter((r) => r.schema === own).length, seen: `${rows.length} statement(s) naming account_vault, ${index.length} of them index reads${[...by].map(([k, n]) => `; ${n} on ${k}`).join('')}` };
}

/**
 * Reads of the vault index this server made while `fn` ran, from the general log; null off a private server. A fan job runs several servers
 * on one MySQL under one user (performance_schema off), so a read counts only when its connection is on this server's shard schema: what the
 * process list says now, else what the log says the connection was opened on.
 */
async function vaultReads(ctx: CaseContext, schema: string | null, label: string, fn: () => Promise<unknown>): Promise<number | null> {
  if (!schema) { await fn(); return null; }
  sql("SET GLOBAL log_output='TABLE'; TRUNCATE TABLE mysql.general_log; SET GLOBAL general_log=1");
  try {
    await fn();
    const out = sql(`SELECT g.thread_id, COALESCE(p.DB, (SELECT SUBSTRING_INDEX(SUBSTRING_INDEX(CONVERT(c.argument USING utf8mb4), ' on ', -1), ' using', 1) FROM mysql.general_log c WHERE c.thread_id = g.thread_id AND c.command_type = 'Connect' LIMIT 1)), CONVERT(g.argument USING utf8mb4) FROM mysql.general_log g LEFT JOIN information_schema.PROCESSLIST p ON p.ID = g.thread_id WHERE CONVERT(g.argument USING utf8mb4) LIKE '%account\\_vault%' AND g.command_type IN ('Query', 'Execute') AND CONVERT(g.argument USING utf8mb4) NOT LIKE '%general\\_log%'`);
    const got = ownIndexReads(parseLogged(out ?? ''), schema);
    ctx.log(`vault index reads, ${label}: ${got.count} on ${schema}; ${got.seen}`);
    return got.count;
  } finally { sql('SET GLOBAL general_log=0'); }
}

export const c4: ReleaseCase = {
  id: 'C-4',
  title: 'Vault rows keep their id and spell order',
  needs: { clients: ['staff'] },
  timeLimitS: 1140,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    await serverSettings(ctx, [long('account_vault_summon_rot_seconds', 60)]);
    await recall(ctx, staff, '/mp', 0x01f5);
    await staff.dismissPopups();

    // A rolled shield with at least two spells.
    let rolled = 0;
    let tried = 0;
    for (; tried < 12 && !rolled; tried++) {
      const before = await pack(staff);
      await staff.send(`@lootgen ${ROUND} 8`, { timeoutMs: 1500, quietMs: 400 });
      const made = await newItem(staff, null, before, 8000);
      ctx.require(made, '@lootgen put nothing in the staff pack');
      await ctx.sleep(700);
      if ((await spellsOf(staff, made!.guid)).length >= 2) rolled = made!.guid;
    }
    ctx.require(rolled, `no shield with two spells in ${tried} rolls of @lootgen ${ROUND} 8`);
    const rose = await create(ctx, ROSE);

    // Positive control: the first `/mule` on this server loads the vault, so the counter must see that read or it cannot judge the later ones.
    const schema = shardSchema();
    const cold = await vaultReads(ctx, schema, 'first open', async () => { await openMule(ctx, staff); });
    ctx.require(cold === null || cold >= 1, `the counter saw no vault index read on the first open, so it cannot judge the reload`);
    const deposit = async (item: number): Promise<Row> => {
      const had = new Set((await rows(staff)).map((r) => r.guid));
      const sold = await staff.evaluate<string>(`(async () => (await window.__acAgent.sell(${item})).message)()`);
      const row = await staff.waitFor(async () => (await rows(staff)).find((r) => !had.has(r.guid)), 15_000);
      ctx.require(row, `the deposit of 0x${item.toString(16)} added no vault row: ${sold}`);
      await ctx.sleep(2000);
      return row!;
    };
    const name = (await deposit(rolled)).name;
    await deposit(rose);
    await shut(ctx, staff);

    if (schema) {
      await ctx.sleep(5000);
      const own = sql(`SELECT COUNT(*) FROM \`${schema}\`.biota WHERE id=${rolled}`);
      ctx.require(own === '1', `the rolled shield is not stored on its own (biota rows for its id: ${own})`);
      ctx.log(`stored on its own: biota rows for the rolled shield ${own}, for the Shield of the Rose ${sql(`SELECT COUNT(*) FROM \`${schema}\`.biota WHERE id=${rose}`)}`);
    }

    const find = async (): Promise<{ rolled: Row | undefined; rose: Row | undefined }> => {
      const all = (await staff.waitFor(async () => { const r = await rows(staff); return r.some((x) => x.name === name) ? r : null; }, 10_000)) ?? [];
      return { rolled: all.find((r) => r.name === name), rose: all.find((r) => r.name === ROSE_NAME) };
    };
    await openMule(ctx, staff);
    const first = await find();
    ctx.require(first.rolled, `no "${name}" row on reopening the vault`);
    const spells = await spellsOf(staff, first.rolled!.guid);
    ctx.require(spells.length >= 2, `the vault row "${name}" shows no spell list to compare`);
    await shut(ctx, staff);

    // A second fresh window at once: the store is still in memory.
    const atOnce = await vaultReads(ctx, schema, 'immediate reopen', async () => { await openMule(ctx, staff); });
    const second = await find();
    ctx.check('two fresh windows show the rolled shield under one id', second.rolled?.guid === first.rolled!.guid, `"${name}": first window ${hex([first.rolled])}, second ${hex([second.rolled])}; control (count row, may change) ${ROSE_NAME}: ${hex([first.rose])} then ${hex([second.rose])}`);
    await shut(ctx, staff);

    const left = Date.now();
    while (Date.now() - left < WAIT_MS) await ctx.sleep(15_000);
    const later = await vaultReads(ctx, schema, 'reopen after the wait', async () => { await openMule(ctx, staff); });
    const away = Math.round((Date.now() - left) / 1000);
    if (later === null || atOnce === null) ctx.skip('the store was retired during the wait', 'no private server MySQL to read (AC_REALM_MYSQL unset)');
    else {
      // A store that stayed in memory means the starting point was not reached (blocked), not that the game answered wrongly.
      ctx.require(storeReloaded(atOnce, later), `the store was not shown to have been retired: vault index reads on reopen at once ${atOnce} (must be 0), after ${away} s alone ${later} (must be at least 1)`);
      ctx.check('the idle store was retired and reloaded', true, `this server's vault index reads on reopen: at once ${atOnce}, after ${away} s alone ${later}`);
    }
    const third = await find();
    ctx.check('after the idle time the row keeps its id', third.rolled?.guid === first.rolled!.guid, `"${name}" before ${hex([first.rolled])}, after ${away} s ${hex([third.rolled])}; control ${ROSE_NAME}: ${hex([first.rose])} then ${hex([third.rose])}`);
    const after = third.rolled ? await spellsOf(staff, third.rolled.guid) : [];
    ctx.check('the spell order is the same', JSON.stringify(after) === JSON.stringify(spells), `spell ids before ${spells.join(',')}; after ${after.join(',') || 'none'}`);
    ctx.person('mark the row in a plugin that marks items and see the mark still there');
    await shut(ctx, staff);
  },
};
