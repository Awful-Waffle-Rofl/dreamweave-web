/**
 * I-5: a monster's dispel leaves the rare buffs on (ACE #2928, #2936). The target is a new plain character: a staff character's Magic
 * Defense resists the dispel every time. The cast is Bael'Zharon's, asked for with @monsterspell, so nothing is left to chance.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import * as M from '../mule.ts';
import { summon as bring } from './common.ts';

const RARES = [30181, 43473, 43474, 52023, 52025];
const BAELZHARON = 8503;
const STRENGTH = 1337; // Strength Other VI: the ordinary buff
const NULLIFY = 1877; // Nullify All Magic Other

const buffs = (c: ReleaseClient): Promise<string[]> => c.evaluate<string[]>("(window.__acAgent.observe({ radius: 1, max: 1 }).buffs || []).map((b) => b.name || String(b.spellId))");
const isStrength = (n: string): boolean => /^Strength (Other )?VI$/.test(n);

export const i5: ReleaseCase = {
  id: 'I-5',
  title: 'Monster dispels leave rare buffs on',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await M.goToArena(ctx, staff);
    ctx.restore('clear the arena', (r) => M.say(r.staff, '@smite all', 600));
    await M.say(staff, '@smite all', 600);
    await bring(ctx, staff, plain);
    const target = await M.me(plain);

    for (const wcid of RARES) {
      const item = await M.ci(ctx, staff, wcid, true);
      const gave = await staff.evaluate<string>(`window.__acAgent.give(${item}, ${target.guid}, 1).then((r) => r.message)`);
      const got = await plain.waitFor(async () => (await plain.inventory()).find((i) => i.wcid === wcid)?.guid, 6000);
      ctx.require(got, `the staff could not hand item ${wcid} over: ${gave}`);
      const had = (await buffs(plain)).length;
      const used = await M.useItem(plain, got!);
      if ((await plain.waitFor(async () => (await plain.dialogs()).length > 0, 1500)) !== null) await plain.answerDialog('Yes');
      ctx.require(await plain.waitFor(async () => (await buffs(plain)).length > had, 12_000), `item ${wcid} put no buff on: ${used}`);
      await plain.sleep(1500);
    }
    const rare = await buffs(plain);
    await M.appraise(staff, target.guid);
    await M.say(staff, `@castspell ${STRENGTH}`);
    ctx.require(await plain.waitFor(async () => (await buffs(plain)).some(isStrength), 10_000), `the ordinary buff did not land: ${(await buffs(plain)).join(', ')}`);
    const all = await buffs(plain);

    // The caster stands far from the plain character, so only the dispel reaches it.
    const here = await M.me(staff);
    await M.runTo(staff, here.x, here.y + 55);
    const [boss] = await M.create(ctx, staff, BAELZHARON);
    ctx.restore("delete Bael'Zharon", (r) => M.remove(r.staff, boss!.guid));
    let gone = false;
    const mark = await plain.mark();
    for (let i = 0; i < 6 && !gone; i++) {
      await M.appraise(staff, boss!.guid);
      await M.say(staff, `@monsterspell ${NULLIFY} ${target.guid.toString(16)}`, 500);
      gone = (await plain.waitFor(async () => !(await buffs(plain)).some(isStrength), 5000)) !== null;
    }
    await M.remove(staff, boss!.guid);
    const left = await buffs(plain);
    const dispel = (await plain.linesSince(mark)).filter((l) => /dispel|casts|resist/i.test(l)).slice(-3).join(' | ');
    ctx.require(gone, `the ordinary buff never went: ${dispel || 'no line'}; buffs ${left.join(', ')}`);
    ctx.check('the ordinary buff is gone', !left.some(isStrength), `before: ${all.join(', ')}; ${dispel}`);
    ctx.check('the five rare buffs are still there', rare.length >= RARES.length && rare.every((b) => left.includes(b)), `rare: ${rare.join(', ')}; after the dispel: ${left.join(', ')}`);
  },
};
