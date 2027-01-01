/** I-8: a summon's damage line names the damage type (ACE #2928). The fighting mule is the combat pet used. */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

export const i8: ReleaseCase = M.watched({
  id: 'I-8',
  title: 'Summon damage names the type',
  needs: { clients: ['staff'] },
  timeLimitS: 180,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.prepare(ctx);
    await M.summon(ctx, c);
    const mark = await c.mark();
    await M.create(ctx, c, 192, 2);
    const hits = await M.collectHits(c, mark, 2, 40_000);
    const lines = (await c.linesSince(mark)).filter((l) => M.parseHit(l.replace(/^\([a-z]+\) /, '')) !== null);
    ctx.require(hits.length >= 2, `the mule wrote too few hit lines to judge: ${M.hitText(hits)}`);
    ctx.check('a hit line with its damage type', hits.some((h) => h.type !== null), lines.slice(0, 3).join(' | ') || 'no hit line');
    ctx.check('every hit line names a type', hits.length > 0 && hits.every((h) => h.type !== null), M.hitText(hits));
  },
});
