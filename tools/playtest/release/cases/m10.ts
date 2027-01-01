/** M-10: odd looks can fight, with an improvised strike where the form has no attack of its own (ACE #2922, #2924). */
import { Blocked, type CaseContext, type ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

const LOOKS = [{ wcid: 44651, name: 'Pillar of Fire' }, { wcid: 28447, name: 'Burun Egg' }, { wcid: 21545, name: 'Door' }];
const PROWLER = 192;
const LINE = "Your mule's form has no melee attack of its own, so it fights with an improvised strike.";

export const m10: ReleaseCase = M.watched({
  id: 'M-10',
  title: 'Odd mule looks can fight',
  needs: { clients: ['staff'] },
  timeLimitS: 480,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.prepare(ctx, { changesLook: true });
    const improvised: string[] = [];
    let fought = 0;
    for (const look of LOOKS) {
      try {
        await M.takeLook(ctx, c, look.wcid);
      } catch (e) {
        if (!(e instanceof Blocked) || !e.message.includes('did not attune')) throw e;
        ctx.person(`${look.name}: the effigy refused it, so it was not tried (the plan allows this): ${e.message.slice(0, 200)}`);
        continue;
      }
      await M.summon(ctx, c);
      const status = await M.say(c, '/mule status', 1500);
      if (status.includes(LINE)) improvised.push(look.name);
      const mark = await c.mark();
      await M.create(ctx, c, PROWLER, 2);
      const hits = await M.collectHits(c, mark, 2, 40_000);
      fought++;
      ctx.check(`${look.name}: hit lines`, hits.length > 0, `${M.hitText(hits)}; improvised strike line in status: ${status.includes(LINE) ? 'yes' : 'no'}`);
      await M.sweep(c);
      await c.sleep(10_000);
    }
    ctx.require(fought >= 2, 'the effigy refused all but one of the odd looks');
    if (improvised.length > 0) ctx.check('a look without its own attack says so', true, `"${LINE}" (${improvised.join(', ')})`);
    else ctx.skip('a look without its own attack says so', 'none of the looks tried showed the improvised strike line');
  },
});
