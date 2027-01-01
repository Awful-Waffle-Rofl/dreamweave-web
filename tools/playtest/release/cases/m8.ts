/** M-8: summons stay on the monster you aimed at, whatever else your ring hits (ACE #2913). Run once aiming at each of two. */
import { unprefixed, type CaseContext, type ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

const AIM = 7; // Harm Other I: a few points, no projectile
const FIRST = { wcid: M.TOUGH, name: 'Alpha' };
const SECOND = { wcid: M.TOUGH, name: 'Bravo' };
const RING = 1785;
/** Your own spell damage line on `name` ("You scorch Bravo for 45 points with Flame Bolt I."). */
const yours = (line: string, name: string, spell = ''): boolean => /^((Critical hit|Sneak Attack|Recklessness)!\s+)*(You |With )/.test(unprefixed(line)) && line.includes(name) && line.includes(spell);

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
    await M.say(c, `@addspell ${AIM}`);
    await M.say(c, `@addspell ${RING}`);
    const wand = await M.ci(ctx, c, 2472);
    await c.evaluate(`window.__acAgent.equip(${wand}).then((r) => r.message)`);
    await c.sleep(2000);
    // A fighter: a caster mule's own ring would name the other monster by design.
    ctx.restore('role auto', (r) => M.say(r.staff, '/mule role auto'));
    await M.say(c, '/mule role fighter');
    const [a] = await M.create(ctx, c, FIRST.wcid);
    const [b] = await M.create(ctx, c, SECOND.wcid);
    await M.dress(c, a!.guid, { name: FIRST.name, resist: 0.02, harmless: true });
    await M.dress(c, b!.guid, { name: SECOND.name, resist: 0.02, harmless: true });
    await M.summon(ctx, c);
    const owner = (await c.self()).name;
    for (const [name, guid] of [[FIRST.name, a!.guid], [SECOND.name, b!.guid], [FIRST.name, a!.guid]] as const) {
      const mark = await c.mark();
      const said: string[] = [];
      let landed: number | null = null;
      for (let i = 0; i < 3 && landed === null; i++) {
        said.push(await c.evaluate<string>(`window.__acAgent.cast(${AIM}, ${guid >>> 0}).then((r) => r.message)`));
        await c.waitFor(async () => { landed = (await M.timedLines(c, mark)).find((l) => yours(l.text, name, 'Harm Other'))?.t ?? null; return landed !== null; }, 5000);
      }
      if (landed === null) { ctx.skip(`aimed at ${name}`, `your aimed spell never landed on it: ${said.join('; ').slice(0, 200)}`); continue; }
      const ringed: string[] = [];
      for (let i = 0; i < 2; i++) {
        await c.sleep(1800);
        ringed.push(await c.evaluate<string>(`window.__acAgent.cast(${RING}, null).then((r) => r.message)`));
        if ((await c.waitFor(async () => { const l = await M.timedLines(c, mark); return [FIRST.name, SECOND.name].every((n) => l.some((x) => x.t >= landed! + 1500 && yours(x.text, n))); }, 2500)) !== null) break;
      }
      await c.sleep(4000);
      const held = (await M.timedLines(c, mark)).filter((l) => l.t >= landed! + 1500 && l.t <= landed! + 9000);
      const hits = held.flatMap((l) => M.muleHits([l.text], owner));
      const ringHit = [FIRST.name, SECOND.name].filter((n) => held.some((l) => yours(l.text, n)));
      if (ringHit.length < 2) ctx.skip(`aimed at ${name}: the ring hits both`, `your ring's lines within 9 s of the bolt name only ${ringHit.join(', ') || 'none'}; the ring's answer: ${ringed.join(' / ').replace(/\n/g, ' ').slice(0, 300)}`);
      else if (hits.length < 2) ctx.skip(`aimed at ${name}: every mule hit is on it`, `only ${hits.length} mule hit line(s) from 1.5 s to 9 s after the aimed spell landed`);
      else ctx.check(`aimed at ${name}: every mule hit is on it`, hits.every((h) => h.target === name), `${M.hitText(hits)} from 1.5 s to 9 s after your aimed spell landed; your ring hit both`);
    }
  },
});
