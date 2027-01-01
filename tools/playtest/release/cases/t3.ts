/**
 * T-3: a Lure whose trial finds no room comes back; with a completely full pack its price goes to the bank (ACE #2932).
 * A Skyward Trial is outdoor only, so a dungeon Thread never has room for it. Outdoor gems are switched off for the case.
 */
import { bool, protect } from '../event.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { endAfter, enter, ensureThreads, leave, pack, parseBankedNotes, pressGem, toPress } from '../thread.ts';

const LURE = 1008703;
/** A Blank Augmentation Gem takes one slot each. */
const FILLER = 29295;
const FILLER_NAME = 'Blank Augmentation Gem';
/** One restore deletes them all: 110 took 149 s live, and a pack with side packs holds under 300. */
const DELETE_LIMIT_MS = 600_000;
const RETURNED = /The Skyward Trial could not find room in this thread\. Your Lure is returned to you\./;
const REFUNDED = /The Skyward Trial could not find room in this thread\. (\d+) Promissory Notes are returned to your bank for the Lure\./;

const freeSlots = (c: ReleaseClient): Promise<number> => c.evaluate<number>('window.__acAgent.self().packSlots?.free ?? -1');
const banked = async (c: ReleaseClient): Promise<number | null> => parseBankedNotes(await c.send('/b', { until: /Promissory Notes/i, timeoutMs: 8000 }));

const fillers = async (c: ReleaseClient, held: ReadonlySet<number>): Promise<number[]> =>
  (await c.inventory()).filter((i) => i.wcid === FILLER && !held.has(i.guid)).map((i) => i.guid);

/** The name in the server's "has deleted 0x...:Name" line when it is not the filler: `@delete` took something else. */
export function deletedOther(lines: readonly string[]): string | null {
  for (const line of lines) {
    const name = /has deleted 0x[0-9A-F]+:([^"]+?)"?\s*$/i.exec(line)?.[1];
    if (name !== undefined && name !== FILLER_NAME) return name;
  }
  return null;
}

/**
 * Delete the filler gems this case made. `@delete` acts on what the server holds as the target (a creature or mana target comes before the
 * appraised item), so each gem is appraised and selected first and must be gone after. The first answer that names anything else, or a gem
 * that stays, stops the deletes. The gem is attuned, so there is no dropping it instead.
 */
async function deleteFillers(ctx: CaseContext, c: ReleaseClient, held: ReadonlySet<number>): Promise<void> {
  const mine = await fillers(c, held);
  let said = '';
  for (const guid of mine) {
    await c.evaluate(`(async () => { await window.__acAgent.appraise(${guid}); window.__acAgent.select(${guid}); return true; })()`);
    await c.sleep(300);
    const lines = await c.send('@delete', { timeoutMs: 2000, quietMs: 500 });
    said = lines.slice(-2).join(' | ');
    const other = deletedOther(lines);
    if (other !== null) throw new Error(`@delete removed "${other}" instead of filler ${guid}; stopped`);
    const gone = await c.waitFor(async () => (!(await c.inventory()).some((i) => i.guid === guid) ? true : null), 5000);
    if (gone === null) throw new Error(`filler ${guid} is still in the pack after @delete (${said || 'no reply'}); stopped`);
  }
  const left = await fillers(c, held);
  if (left.length) throw new Error(`${left.length} filler gem(s) are still in the staff pack`);
  ctx.log(`filler gems deleted: ${mine.length}; last answer: ${said || 'none'}`);
}

export const t3: ReleaseCase = {
  id: 'T-3',
  title: 'A Lure that finds no room comes back',
  needs: { clients: ['staff'] },
  timeLimitS: 480,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    await ensureThreads(ctx, [bool('dynamic_dungeons_outdoor_enabled', false)]);
    endAfter(ctx, [staff]);
    await protect(ctx, staff);

    let press = await toPress(ctx);
    const first = await pressGem(ctx, press, LURE);
    const had = await staff.count(LURE);
    let since = await staff.mark();
    await enter(ctx, staff, first.gem);
    const back = await staff.waitLine(RETURNED, since, 30_000);
    ctx.check('the refusal is said', back.line !== null, back.line ?? `not said: ${back.lines.filter((l) => /Lure|Trial/.test(l)).join(' | ') || back.lines.slice(-6).join(' | ')}`);
    const returned = await staff.waitFor(async () => (await staff.count(LURE)) === had + 1, 8000);
    ctx.check('the Lure is back in the pack', returned !== null, `Skyward Lures held: ${had} before, ${await staff.count(LURE)} after`);
    await staff.send('@dd end', { until: /Ended|No such/, timeoutMs: 8000 });
    await ctx.sleep(3000);
    await leave(ctx, staff);

    press = await toPress(ctx);
    const second = await pressGem(ctx, press, LURE);
    const held = await pack(staff);
    ctx.restore('no filler gem left in the staff pack', async (c) => deleteFillers(ctx, c.staff, held), DELETE_LIMIT_MS);
    for (let i = 0; i < 300 && (await freeSlots(staff)) > 0; i++) { await staff.raw.sendRaw(`@ci ${FILLER}`); await ctx.sleep(200); }
    await ctx.sleep(1500);
    const free = await freeSlots(staff);
    ctx.require(free === 0, `the pack could not be filled: ${free} slot(s) still free`);
    const before = await banked(staff);
    ctx.require(before !== null, '/b showed no Promissory Notes balance');
    const lures = await staff.count(LURE);
    since = await staff.mark();
    await enter(ctx, staff, second.gem);
    const refunded = await staff.waitLine(REFUNDED, since, 30_000);
    const notes = Number(REFUNDED.exec(refunded.line ?? '')?.[1] ?? NaN);
    ctx.check('full pack: the line says 4 Promissory Notes went to the bank', notes === 4, refunded.line ?? `not said: ${refunded.lines.filter((l) => /Lure|Trial/.test(l)).join(' | ') || refunded.lines.slice(-6).join(' | ')}`);
    await ctx.sleep(2000);
    const after = await banked(staff);
    ctx.check('full pack: the bank holds 4 more, no Lure in the pack', after === before! + 4 && (await staff.count(LURE)) === lures, `banked Promissory Notes ${before} -> ${after}; Skyward Lures held ${lures} -> ${await staff.count(LURE)}`);
    ctx.person('the pack was full in the staff character\'s one pack (and any side pack it carries): "side packs too" holds only for the packs it had');
    await staff.send('@dd end', { until: /Ended|No such/, timeoutMs: 8000 });
    await ctx.sleep(2000);
    await leave(ctx, staff);
  },
};
