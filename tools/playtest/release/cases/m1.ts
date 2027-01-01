/** M-1: /mule role and /mule element per look, and the summoned mule obeys them (ACE #2919, #2920, #2940). */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

const TUMEROK = 2485;
const THIEF = 1218;
const ZHARALIM = 11506;
const PROWLER = 192;

export const m1: ReleaseCase = M.watched({
  id: 'M-1',
  title: 'Mule role and element commands',
  needs: { clients: ['staff'] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.prepare(ctx, { changesLook: true });

    await M.takeLook(ctx, c, TUMEROK, 100);
    const tumerokChoice = await M.keepChoice(ctx, c);
    await M.say(c, '/mule role auto');
    await M.say(c, '/mule element auto');
    const roles = await M.say(c, '/mule role');
    ctx.check('Tumerok role list', roles.includes('Your Augmented Tumerok mule can be: mage, melee hybrid, melee fighter. Now: automatic (melee hybrid).'), roles);
    const elements = await M.say(c, '/mule element');
    ctx.check('element list names weapon and spell types separately', /mule can use, weapon: [a-z, ]+\. Spells: [a-z, ]+\./.test(elements), elements);
    const set = `${await M.say(c, '/mule role mage')} ${await M.say(c, '/mule element fire')}`;
    ctx.check('mage and fire accepted', /will be a mage from its next summon/.test(set) && /will cast only fire spells/.test(set), set);
    const mage = await M.summon(ctx, c);
    const status = await M.say(c, '/mule status', 1500);
    ctx.check('status shows the choice', status.includes('Role: mage. Element: fire.'), status);

    const melee = (await M.things(c)).filter((t) => t.wielder === mage.guid && (t.itemType & 0x1) !== 0).map((t) => t.name);
    ctx.check('the mage holds no melee weapon', melee.length === 0, `melee weapons wielded: ${melee.join(', ') || 'none'}`);
    await M.startSampler(c, mage.guid);
    let mark = await c.mark();
    await M.create(ctx, c, PROWLER, 4);
    const cast = await M.collectHits(c, mark, 4, 40_000);
    const { seen } = await M.readSampler(c);
    const spells = [...new Set(seen.map((s) => s.name).filter((n) => M.projectileElement(n) !== null))];
    const seenElements = [...new Set(spells.map((n) => M.projectileElement(n)))];
    const evidence = `${M.hitText(cast)}; war projectiles seen: ${spells.join(', ') || 'none'}`;
    ctx.require(cast.length >= 4, `the mage wrote too few hit lines to judge: ${evidence}`);
    if (seenElements.length === 0) ctx.skip('the mage casts fire only', `no war projectile was seen: ${evidence}`);
    else ctx.check('the mage casts fire only', seenElements.join() === 'fire' && cast.every((h) => h.type === 'fire'), evidence);

    const changed = await M.say(c, '/mule role fighter');
    ctx.check('a change with the mule out says it does not change', changed.includes('Your summoned mule does not change.'), changed);
    await M.sweep(c);
    await c.sleep(11_000);
    const fighter = await M.summon(ctx, c);
    const held = (await M.things(c)).filter((t) => t.wielder === fighter.guid).map((t) => t.name);
    ctx.check('the fighter holds its Fire Tachi', held.includes('Fire Tachi'), `wielded: ${held.join(', ') || 'nothing'}`);
    mark = await c.mark();
    await M.create(ctx, c, PROWLER, 4);
    const swung = await M.collectHits(c, mark, 3, 40_000);
    ctx.require(swung.length >= 3, `the fighter wrote too few hit lines to judge: ${M.hitText(swung)}`);
    ctx.check('the fighter fights with fire', swung.length >= 3 && swung.every((h) => h.type === 'fire'), M.hitText(swung));
    await M.sweep(c);

    const back = `${await M.say(c, '/mule role auto')} ${await M.say(c, '/mule element auto')}`;
    ctx.check('auto accepted', /automatic role/.test(back) && /automatic element/.test(back), back);
    await tumerokChoice();

    await M.takeLook(ctx, c, THIEF);
    const thiefChoice = await M.keepChoice(ctx, c);
    const thief = await M.say(c, '/mule role');
    ctx.check('Thief: missile fighter only', /can only be a missile fighter\./.test(thief), thief);
    const frost = await M.say(c, '/mule element frost');
    ctx.check('Thief: frost accepted', !/cannot use/.test(frost) && /(frost|cold)/.test(frost) && /from its next summon/.test(frost), frost);
    const fire = await M.say(c, '/mule element fire');
    ctx.check('Thief: fire refused with its list', /mule cannot use fire\. It can use: [a-z, ]+\./.test(fire), fire);
    await thiefChoice();

    await M.takeLook(ctx, c, ZHARALIM);
    const zharalim = await M.say(c, '/mule role mage');
    ctx.check('Zharalim cannot be a mage', zharalim.includes('cannot be a mage: this creature has no damage spells a mule can cast.'), zharalim);
  },
});
