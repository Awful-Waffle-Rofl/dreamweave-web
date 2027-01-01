/** M-8: summons stay on the monster you aimed at, whatever else your ring hits (ACE #2913). Run once aiming at each of two. */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

const BOLT = 27;
const RING = 1785;

export const m8: ReleaseCase = M.watched({
  id: 'M-8',
  title: 'Summons stay on your target',
  needs: { clients: ['staff'] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.ensureCaster(ctx);
    await M.noComponents(ctx);
    await M.prepare(ctx, { changesLook: true });
    await M.takeLook(ctx, c, 2485, 200);
    await M.say(c, '/summonattackontarget on');
    await M.say(c, `@addspell ${BOLT}`);
    await M.say(c, `@addspell ${RING}`);
    const wand = await M.ci(ctx, c, 2472);
    await c.evaluate(`window.__acAgent.equip(${wand}).then((r) => r.message)`);
    await c.sleep(2000);
    await M.summon(ctx, c);
    const [a] = await M.create(ctx, c, M.TOUGH);
    const [b] = await M.create(ctx, c, M.TOUGH);
    await M.dress(c, a!.guid, { name: 'Alpha', resist: 0.2, harmless: true });
    await M.dress(c, b!.guid, { name: 'Bravo', resist: 0.2, harmless: true });
    const owner = (await c.self()).name;
    for (const [name, guid] of [['Alpha', a!.guid], ['Bravo', b!.guid], ['Alpha', a!.guid]] as const) {
      const said = [await c.evaluate<string>(`window.__acAgent.cast(${BOLT}, ${guid >>> 0}).then((r) => r.message)`)];
      await c.sleep(3000);
      const mark = await c.mark();
      for (let i = 0; i < 2; i++) { said.push(await c.evaluate<string>(`window.__acAgent.cast(${RING}, null).then((r) => r.message)`)); await c.sleep(4000); }
      const lines = await c.linesSince(mark);
      const hits = M.muleHits(lines, owner);
      const ringHit = ['Alpha', 'Bravo'].filter((n) => lines.some((l) => l.includes(n) && !/'s Mule|Audit/.test(l)));
      if (ringHit.length < 2) ctx.skip(`aimed at ${name}: the ring hits both`, `your own lines name only ${ringHit.join(', ') || 'none'}: ${said.join('; ').slice(0, 200)}`);
      else ctx.check(`aimed at ${name}: every mule hit is on it`, hits.length >= 2 && hits.every((h) => h.target === name), `${M.hitText(hits)}; your spells hit both`);
    }
  },
});
