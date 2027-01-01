/**
 * W-7: leaving a Thread on the World Event's teaser line costs no entry (ACE #2906). The control: the same walk out without an event does cost one.
 * It needs a server on which no event ended in the last 15 minutes: give it a group without W-1 to W-5 (cases run in id order).
 */
import { readFileSync } from 'node:fs';
import { FIELD, Listener, protect, shelterOpen, stopAfter, stopEvent } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { allowRecalls, endAfter, enter, ensureThreads, entries, giveGem, leave, REENTER_LINE, runOf, SHELTER_RETURN_LINE } from '../thread.ts';
import { summon, teleloc } from './common.ts';

const SAFE = /\[World Event\] A World Event is starting( at .+?)?\. Your Thread is safe: go and join in\./;

/** The control's verdict. A free return is no answer while an earlier event's shelter is open, and a fault when none is. */
export const judgeControl = (line: string, spent: number, sheltered: boolean): 'pass' | 'fail' | 'blocked' =>
  REENTER_LINE.test(line) && spent === 1 ? 'pass' : sheltered && SHELTER_RETURN_LINE.test(line) ? 'blocked' : 'fail';

export const w7: ReleaseCase = {
  id: 'W-7',
  title: 'Leaving a Thread at the first warning costs no entry',
  needs: { clients: ['staff', { role: 'plain', level: 150 }] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await ensureThreads(ctx);
    await teleloc(ctx, staff, FIELD);
    await summon(ctx, staff, plain);
    await protect(ctx, plain);
    await allowRecalls(ctx, plain);
    endAfter(ctx, [plain]);

    const gem = await giveGem(ctx, plain, { level: 185, tier: 1, mods: 0 });
    await enter(ctx, plain, gem);
    const opened = await entries(plain, gem);
    const log = process.env.AC_REALM_LOG;
    const sheltered = !!log && shelterOpen(readFileSync(log, 'utf8'));
    await leave(ctx, plain);
    const control = await enter(ctx, plain, gem);
    const afterControl = await entries(plain, gem);
    const verdict = judgeControl(control.line, opened - afterControl, sheltered);
    ctx.require(verdict !== 'blocked', 'an earlier World Event on this server still has its return window open, and the control used up its one free return: give W-7 a server without W-1 to W-5');
    ctx.check('control: without an event, coming back costs an entry', verdict === 'pass', `entries ${opened} -> ${afterControl}; "${control.line}"`);

    const instance = (await runOf(staff, plain.name))?.instance;
    ctx.require(instance, `@dd list shows no run for ${plain.name}`);
    const listener = await Listener.start([plain]);
    const idle = await staff.send('@worldevent status', { until: /World Events/, timeoutMs: 8000 });
    ctx.require(idle.some((l) => /World Events: idle/.test(l)), `an event is already running: ${idle.slice(-2).join(' | ') || 'no answer'}`);
    stopAfter(ctx);
    const since = await plain.mark();
    const started = await staff.send('@worldevent start random --here --teaser 60', { timeoutMs: 8000, quietMs: 1500 });
    const now = await staff.send('@worldevent status', { until: /World Events/, timeoutMs: 8000 });
    ctx.require(started.some((l) => /World event run \d+/.test(l)) || now.some((l) => /World Events(?!: idle)/.test(l)), `the event did not start: ${started.slice(-3).join(' | ') || 'no answer'}; ${now.slice(-2).join(' | ')}`);
    const warned = await plain.waitLine(SAFE, since, 20_000);
    await listener.poll();
    ctx.check('the "Your Thread is safe" line', warned.line !== null, warned.line ?? `not heard; staff heard: ${started.slice(-4).join(' | ')}; plain: ${listener.tail()}`);
    ctx.require(warned.line, 'no shelter line, so leaving cannot be tested at the first warning');
    await leave(ctx, plain);
    await summon(ctx, staff, plain);
    const back = await enter(ctx, plain, gem);
    const after = await entries(plain, gem);
    const run = await runOf(staff, plain.name);
    ctx.check('P is back in the same Thread', run?.instance === instance, `run ${instance} before, ${run?.instance ?? 'none'} after`);
    ctx.check('the gem has the same entries left', after === afterControl && SHELTER_RETURN_LINE.test(back.line), `entries ${afterControl} -> ${after}; "${back.line}"`);
    await stopEvent(staff);
  },
};
