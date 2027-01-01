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
const WAIT_MS = 690_000;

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

/** The read of the account's vault index (ShardDatabase.GetAccountVaults): not the stack ledger, the classes or the barrel. */
export function isVaultIndexRead(statement: string): boolean {
  return /FROM\s+`account_vault`(?!\w)/i.test(statement); // no \b: a batch-mode newline arrives as the letters \n before FROM
}

/** The store was retired and loaded again: the immediate reopen read no vault index, the reopen after the wait did. */
export function storeReloaded(atOnce: number, later: number): boolean {
  return atOnce === 0 && later >= 1;
}

/**
 * Reads of the vault index this server made while `fn` ran, from the general log; null off a private server. A fan job runs several servers
 * on one MySQL under one user, so only connections on this server's shard schema are counted (performance_schema is off there).
 */
async function vaultReads(schema: string | null, fn: () => Promise<unknown>): Promise<number | null> {
  if (!schema) { await fn(); return null; }
  sql("SET GLOBAL log_output='TABLE'; TRUNCATE TABLE mysql.general_log; SET GLOBAL general_log=1");
  try {
    await fn();
    const out = sql(`SELECT CONVERT(argument USING utf8mb4) FROM mysql.general_log WHERE thread_id IN (SELECT ID FROM information_schema.PROCESSLIST WHERE DB='${schema}') AND CONVERT(argument USING utf8mb4) LIKE '%account%'`);
    return (out ?? '').split('\n').filter(isVaultIndexRead).length;
  } finally { sql('SET GLOBAL general_log=0'); }
}

export const c4: ReleaseCase = {
  id: 'C-4',
  title: 'Vault rows keep their id and spell order',
  needs: { clients: ['staff'] },
  timeLimitS: 1020,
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

    await openMule(ctx, staff);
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

    const schema = shardSchema();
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
    const atOnce = await vaultReads(schema, async () => { await openMule(ctx, staff); });
    const second = await find();
    ctx.check('two fresh windows show the rolled shield under one id', second.rolled?.guid === first.rolled!.guid, `"${name}": first window ${hex([first.rolled])}, second ${hex([second.rolled])}; control (count row, may change) ${ROSE_NAME}: ${hex([first.rose])} then ${hex([second.rose])}`);
    await shut(ctx, staff);

    const left = Date.now();
    while (Date.now() - left < WAIT_MS) await ctx.sleep(15_000);
    const later = await vaultReads(schema, async () => { await openMule(ctx, staff); });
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
