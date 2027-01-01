/**
 * C-4: a vault row keeps its id and spell order after the vault was left alone past its idle eviction (ACE #2941). The eviction is a
 * compiled 10 minutes (AccountVaultStore.IdleEvictionSeconds), so the case really waits; only the vendor's own lifetime is shortened.
 * That the store was really retired is read from the private server's MySQL: reopening queries account_vault again.
 */
import { execFileSync } from 'node:child_process';
import { long, nearby, setSettings } from '../event.ts';
import { Blocked, type CaseContext, type ReleaseCase, type ReleaseClient } from '../lib.ts';
import { create } from '../thread.ts';
import { recall } from './common.ts';

const ROSE = 1007451;
const ROSE_NAME = 'Shield of the Rose';
const WAIT_MS = 690_000;

interface Row { guid: number; name: string }
const rows = (c: ReleaseClient): Promise<Row[]> => c.evaluate<Row[]>('(() => (window.__acAgent.vendorData()?.items ?? []).map((i) => ({ guid: i.guid >>> 0, name: i.name })))()');

const spellsOf = (c: ReleaseClient, guid: number): Promise<number[] | null> =>
  c.evaluate<number[] | null>(`(async () => { const r = await window.__acAgent.appraise(${guid}); const ids = r.ok ? r.data?.spellIds : null; return ids && ids.length ? ids : null; })()`);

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

const shut = async (c: ReleaseClient): Promise<void> => { await c.evaluate('(() => { window.__acAgent.close("all"); return true; })()'); };

/** account_vault SELECTs the server runs while `fn` runs, from the private MySQL's general log; null off a private server. */
async function vaultQueries(fn: () => Promise<unknown>): Promise<number | null> {
  const mysql = process.env.AC_REALM_MYSQL;
  const sql = (q: string): string => execFileSync(mysql!, ['-N', '-B', '-e', q], { encoding: 'utf8' }).trim();
  if (!mysql) { await fn(); return null; }
  sql("SET GLOBAL log_output='TABLE'; TRUNCATE TABLE mysql.general_log; SET GLOBAL general_log=1");
  try {
    await fn();
    return Number(sql("SELECT COUNT(*) FROM mysql.general_log WHERE CONVERT(argument USING utf8mb4) LIKE 'SELECT%account_vault%'"));
  } finally { sql('SET GLOBAL general_log=0; TRUNCATE TABLE mysql.general_log'); }
}

export const c4: ReleaseCase = {
  id: 'C-4',
  title: 'Vault rows keep their id and spell order',
  needs: { clients: ['staff'] },
  timeLimitS: 960,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    await setSettings(ctx, [long('account_vault_summon_rot_seconds', 60)]);
    await recall(ctx, staff, '/mp', 0x01f5);
    await staff.dismissPopups();
    const item = await create(ctx, ROSE);
    await openMule(ctx, staff);
    const had = new Set((await rows(staff)).map((r) => r.guid));
    const sold = await staff.evaluate<string>(`(async () => (await window.__acAgent.sell(${item})).message)()`);
    const deposited = await staff.waitFor(async () => (await rows(staff)).find((r) => r.name === ROSE_NAME && !had.has(r.guid)), 15_000);
    ctx.require(deposited, `the ${ROSE_NAME} did not show as a vault row after: ${sold}`);
    await shut(staff);

    // The baseline is a row of a freshly opened window: what the window shows right after a deposit is logged, not compared.
    const roses = async (): Promise<Row[]> => (await staff.waitFor(async () => { const r = (await rows(staff)).filter((x) => x.name === ROSE_NAME); return r.length ? r : null; }, 10_000)) ?? [];
    const hex = (r: readonly Row[]): string => r.map((x) => `0x${x.guid.toString(16)}`).join(', ') || 'no such row';
    await ctx.sleep(3000);
    await openMule(ctx, staff);
    const first = await roses();
    ctx.log(`vault row ids: right after the deposit ${hex([deposited!])}; on the next open ${hex(first)}`);
    const row = first[0];
    ctx.require(row, `no ${ROSE_NAME} row on reopening the vault`);
    await ctx.sleep(1500);
    const spells = await spellsOf(staff, row!.guid);
    ctx.require(spells && spells.length > 1, 'the vault row shows no spell list to compare');
    await shut(staff);

    // Control for the server-side read: a reopen at once is served from memory.
    await ctx.sleep(3000);
    const atOnce = await vaultQueries(async () => { await openMule(ctx, staff); });
    const again = await roses();
    ctx.check('a reopen at once shows the same row id', again.some((r) => r.guid === row!.guid), `before ${hex([row!])}; at once ${hex(again)}`);
    await shut(staff);

    const left = Date.now();
    while (Date.now() - left < WAIT_MS) await ctx.sleep(15_000);
    const later = await vaultQueries(async () => { await openMule(ctx, staff); });
    const away = Math.round((Date.now() - left) / 1000);
    if (later === null || atOnce === null) ctx.skip('the store was retired during the wait', 'no private server MySQL to read (AC_REALM_MYSQL unset)');
    else {
      // A store that stayed in memory means the starting point was not reached (blocked), not that the game answered wrongly.
      ctx.require(later > atOnce, `the store was not shown to have been retired: account_vault SELECTs on reopen at once ${atOnce}, after ${away} s alone ${later}`);
      ctx.check('the idle store was retired and reloaded', true, `account_vault SELECTs on reopen: at once ${atOnce}, after ${away} s alone ${later}`);
    }
    const now = await roses();
    const kept = now.find((r) => r.guid === row!.guid);
    ctx.check('the row keeps its id', kept !== undefined, `row id 0x${row!.guid.toString(16)} before; after ${away} s: ${now.map((r) => `0x${r.guid.toString(16)}`).join(', ') || 'no such row'}`);
    const after = kept ? await spellsOf(staff, kept.guid) : now[0] ? await spellsOf(staff, now[0].guid) : null;
    ctx.check('the spell order is the same', JSON.stringify(after) === JSON.stringify(spells), `spell ids before ${spells!.join(',')}; after ${after?.join(',') ?? 'none'}`);
    ctx.person("mark the row in a plugin that marks items and see the mark still there");
    await shut(staff);
  },
};
