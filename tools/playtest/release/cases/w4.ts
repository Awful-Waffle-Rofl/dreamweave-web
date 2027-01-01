/** W-4: every fighter gets the Beast Effigy charge (ACE #2935). Two new plain characters hit one champion; one kills it. Private server only. */
import { appraiseText, arm, attack, BLANK_EFFIGY, effigyCount, createFor, findChampion, gather, killChampion, Listener, peace, startEvent, useOn, waitState, wield } from '../event.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';

const BOSS = 'Vhaleth, Matron of the Black Clutch';
const HIT = /\d+ points?/i;

export const w4: ReleaseCase = {
  id: 'W-4',
  title: 'Every fighter gets the effigy charge',
  needs: { clients: ['staff', 'plain', 'plain'] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    const [a, b] = ctx.all.filter((c) => c.role === 'plain') as [ReleaseClient, ReleaseClient];
    await gather(ctx, [a, b]);
    await createFor(ctx, a, BLANK_EFFIGY);
    await createFor(ctx, b, BLANK_EFFIGY);
    // Weak blades to take part, and a second strong one for the character that kills.
    const killer = await arm(ctx, b, 1_000_000);
    await arm(ctx, b, 60);
    await arm(ctx, a, 60);
    const listener = await Listener.start([staff, a, b]);
    ctx.log(await startEvent(ctx, { source: 'sky_rift', family: 'drudge', goal: 'kill_boss', boss: 'vhaleth', minDuration: 30 }));
    ctx.require(await waitState(ctx, 'Active', 180_000), 'the event never went Active');
    ctx.require(await listener.until(ctx, () => listener.event('arrived') ?? null, 200_000), `the champion was never announced: ${listener.tail()}`);

    const effigies = new Map<ReleaseClient, number>();
    for (const c of [a, b]) {
      const champion = await findChampion(ctx, c, BOSS);
      ctx.require(champion, `${c.name} does not see ${BOSS}`);
      const effigy = (await c.inventory()).find((i) => i.wcid === BLANK_EFFIGY);
      ctx.require(effigy, `${c.name} has no effigy`);
      effigies.set(c, effigy!.guid);
      await c.agent.walkTo(`#${champion!.guid.toString(16)}`, { within: 3, timeoutS: 30, clear: false });
      await listener.poll();
      const from = listener.lines.length;
      await useOn(c, effigy!.guid, champion!.guid);
      const attuned = await c.waitFor(async () => {
        const text = await appraiseText(c, effigy!.guid);
        if (effigyCount(text)) return text;
        await ctx.sleep(1000);
        return null;
      }, 15_000);
      ctx.require(attuned, `${c.name}'s effigy did not attune: ${listener.lines.slice(from).filter((l) => l.who === c.name).map((l) => l.text).slice(-4).join(' | ')}`);
      ctx.log(`${c.name} attuned: ${effigyCount(attuned!)!.have} of ${effigyCount(attuned!)!.of}`);
    }

    const hits: string[] = [];
    for (const c of [a, b]) {
      const champion = (await findChampion(ctx, c, BOSS))!;
      ctx.require(champion, `${BOSS} is gone before ${c.name} hit it`);
      await listener.poll();
      const from = listener.lines.length;
      await attack(c, champion.guid, 0.3);
      const hit = await listener.until(ctx, () => listener.lines.slice(from).find((l) => l.who === c.name && HIT.test(l.text) && /^\(combat\)/.test(l.text) && !/evade|resist/i.test(l.text)) ?? null, 60_000,
        async () => { await attack(c, champion.guid, 0.3); await ctx.sleep(2500); });
      ctx.require(hit, `${c.name} never damaged the champion: ${listener.tail()}`);
      hits.push(`${c.name}: ${hit!.text}`);
      await peace(c);
    }

    await wield(b, killer);
    const champion = (await findChampion(ctx, b, BOSS))!;
    ctx.require(champion, `${BOSS} died before the second character could kill it`);
    const by = await killChampion(ctx, listener, b, champion);
    await ctx.sleep(5000);
    for (const c of [a, b]) {
      const text = await appraiseText(c, effigies.get(c)!);
      const count = effigyCount(text);
      const role = c === b && by === 'attack' ? 'killed it' : 'did not kill it';
      ctx.check(`${c === a ? 'first' : 'second'} fighter's effigy shows 1 of 50`, count?.have === 1 && count.of === 50,
        `${c.name} (${role}): ${count ? `${count.have} of ${count.of} slain` : text.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
    ctx.log(`hits: ${hits.join(' || ')}; the killing blow: ${by === 'attack' ? b.name : 'staff @smite (neither fighter)'}`);
  },
};
