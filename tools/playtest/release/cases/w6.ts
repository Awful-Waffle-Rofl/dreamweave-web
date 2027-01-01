/**
 * W-6: an announced allegiance event keeps an outsider's Thread open (ACE #2905). The empty Thread grace is set to its 5 minute floor
 * (ThreadDungeonManager.EmptyGraceMinutesMin; prod 10) and the wait outlasts it. The control is the monarch's own Thread, left empty before
 * any event: it is gone after the same grace.
 */
import { openShop, prepare, swear, waitForAvatar } from '../avatar.ts';
import { FIELD, Listener, long, protect, stopAfter } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { allowRecalls, endAfter, enter, ensureThreads, entries, giveGem, leave, runOf, runs, SHELTER_RETURN_LINE } from '../thread.ts';
import { summon } from './common.ts';

const ANNOUNCED_EVENT = 'Private World Event (announced)';
const GRACE_MIN = 5;
const MARGIN_MS = 40_000;
const SAFE = /\[World Event\] A World Event is starting at .+?\. Your Thread is safe: go and join in\./;

export const w6: ReleaseCase = {
  id: 'W-6',
  title: "Announced allegiance event protects everyone's Thread",
  needs: { clients: ['staff', { role: 'plain', as: 'monarch', level: 150 }, { role: 'plain', as: 'vassal' }, { role: 'plain', as: 'outsider', level: 150 }] },
  timeLimitS: 1380,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    const monarch = ctx.client('monarch');
    const vassal = ctx.client('vassal');
    const outsider = ctx.client('outsider');
    await ensureThreads(ctx, [long('dynamic_dungeons_empty_grace_minutes', GRACE_MIN)]);
    const a = await prepare(ctx);
    endAfter(ctx, [monarch, outsider]);

    await allowRecalls(ctx, monarch);
    // Control: the monarch's Thread, left empty with no event running.
    const control = await giveGem(ctx, monarch, { level: 185, tier: 1, mods: 0 });
    await enter(ctx, monarch, control);
    ctx.require(await runOf(staff, monarch.name), 'the control Thread is not in @dd list');
    await leave(ctx, monarch);
    const controlLeft = Date.now();
    await summon(ctx, staff, monarch);

    ctx.log(`sworn: ${await swear(ctx, { monarch, vassal: a.vassal })}`);
    await waitForAvatar(ctx, monarch);

    while (Date.now() - controlLeft < GRACE_MIN * 60_000 + MARGIN_MS) await ctx.sleep(10_000);
    const live = await runs(staff);
    const controlGone = !live.some((r) => r.owner === monarch.name);
    const controlAge = Math.round((Date.now() - controlLeft) / 1000);
    ctx.require(controlGone, `the control Thread is still open ${controlAge} s after it was left, so the grace under test did not apply`);
    ctx.check('control: with no event, an empty Thread is closed by its grace', controlGone, `${controlAge} s after the monarch left (grace ${GRACE_MIN} min) @dd list ${controlGone ? 'no longer shows the run' : 'still shows it'}`);

    await summon(ctx, staff, outsider);
    await protect(ctx, outsider);
    await allowRecalls(ctx, outsider);
    const gem = await giveGem(ctx, outsider, { level: 185, tier: 1, mods: 0 });
    await enter(ctx, outsider, gem);
    const instance = (await runOf(staff, outsider.name))?.instance;
    ctx.require(instance, `@dd list shows no run for ${outsider.name}`);
    const had = await entries(outsider, gem);

    const listener = await Listener.start([monarch, outsider]);
    stopAfter(ctx);
    const idle = await staff.send('@worldevent status', { until: /World Events/, timeoutMs: 8000 });
    ctx.require(idle.some((l) => /World Events: idle/.test(l)), `an event is already running, so the purchase cannot be judged: ${idle.slice(-2).join(' | ') || 'no answer'}`);
    const since = await outsider.mark();
    await openShop(ctx, monarch);
    const bought0 = await monarch.mark();
    // Not avatar.ts's buy(): the Avatar's sale gives no item, so the page can report "has not answered" for a purchase the server took
    // ("Your private World Event is called"). The proof of the purchase is the shelter line the outsider hears.
    const pressed = await monarch.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.buy(${JSON.stringify(ANNOUNCED_EVENT)})`);
    const bought = pressed.message.split('\n').join(' | ').slice(0, 300);
    ctx.log(`the purchase answered: ${bought}`);
    // Without an event there is nothing to be warned of, so the event is shown to exist first.
    const called = await monarch.waitLine(/being arranged|is called/, bought0, 30_000);
    const status = called.line === null ? await staff.send('@worldevent status', { until: /World Events/, timeoutMs: 8000 }) : [];
    ctx.require(called.line !== null || status.some((l) => /World Events(?!: idle)/.test(l)), `the purchase started no event: ${bought}; ${status.slice(-2).join(' | ')}`);
    const warned = await outsider.waitLine(SAFE, since, 60_000);
    ctx.check('the outsider inside a Thread hears "Your Thread is safe"', warned.line !== null, warned.line ?? `not heard; the purchase answered: ${bought}`);
    ctx.require(warned.line, `no shelter line after the purchase: ${bought}`);
    await leave(ctx, outsider);
    const left = Date.now();
    await summon(ctx, staff, outsider);
    const seen: string[] = [];
    while (Date.now() - left < GRACE_MIN * 60_000 + MARGIN_MS) {
      await listener.poll();
      await ctx.sleep(30_000);
      const s = await staff.send('@worldevent status', { until: /World Events/, timeoutMs: 5000 });
      seen.push(s.filter((l) => /World Events|state /.test(l)).join(' ').replace(/^\(\w+\) /, '').slice(0, 120));
    }
    const away = Math.round((Date.now() - left) / 1000);
    const run = await runOf(staff, outsider.name);
    // A closed run is the game's answer to this case (the control showed the grace applies), so it is judged before the gem is used.
    ctx.check('the Thread is still open after the grace', run?.instance === instance, `away ${away} s (grace ${GRACE_MIN * 60} s): @dd list shows ${run?.instance ?? 'no run'}, was ${instance}`);
    ctx.require(run, 'no run to come back to');
    const back = await enter(ctx, outsider, gem);
    const now = await runOf(staff, outsider.name);
    const has = await entries(outsider, gem);
    ctx.check('the outsider is back in the same Thread', run?.instance === instance && now?.instance === instance,
      `away ${away} s (grace ${GRACE_MIN * 60} s), at FIELD 0x${FIELD.cell.toString(16)}; run ${instance} before, ${now?.instance ?? 'none'} after; entries ${had} -> ${has}; "${back.line}"; event at the end of the wait: ${seen.at(-1) ?? 'not read'}`);
    ctx.check('coming back cost no entry', has === had && SHELTER_RETURN_LINE.test(back.line), `entries ${had} -> ${has}; "${back.line}"`);
    ctx.person('the outsider does not join the event itself: staff only summons the character to where it runs');
    ctx.person('the plan\'s own wait (over 10 minutes against prod\'s 10 minute grace) was run as over 5 minutes against a 5 minute grace');
  },
};
