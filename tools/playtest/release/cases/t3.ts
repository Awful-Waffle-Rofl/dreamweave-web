/**
 * T-3: a Lure whose trial finds no room comes back; with a completely full pack its price goes to the bank (ACE #2932).
 * A Skyward Trial is outdoor only, so a dungeon Thread never has room for it. Outdoor gems are switched off for the case.
 */
import { bool, protect } from '../event.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { endAfter, enter, ensureThreads, leave, parseBankedNotes, pressGem, toPress } from '../thread.ts';

const LURE = 1008703;
/** A Blank Augmentation Gem takes one slot each. */
const FILLER = 29295;
const RETURNED = /The Skyward Trial could not find room in this thread\. Your Lure is returned to you\./;
const REFUNDED = /The Skyward Trial could not find room in this thread\. (\d+) Promissory Notes are returned to your bank for the Lure\./;

const freeSlots = (c: ReleaseClient): Promise<number> => c.evaluate<number>('window.__acAgent.self().packSlots?.free ?? -1');
const banked = async (c: ReleaseClient): Promise<number | null> => parseBankedNotes(await c.send('/b', { until: /Promissory Notes/i, timeoutMs: 8000 }));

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
