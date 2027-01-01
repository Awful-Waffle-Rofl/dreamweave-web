/** M-2: a weapon aura leaves with the weapon; other buffs come back with the next summon (ACE #2920). */
import type { ReleaseCase, ReleaseClient, CaseContext } from '../lib.ts';
import * as M from '../mule.ts';

const TUMEROK = 2485;
const BLOOD_DRINKER = 5995; // Aura of Blood Drinker Other VI
const STRENGTH = 1337; // Strength Other VI
const WAND = 2472;

/** What the mule holds, its Strength, and which of the two buffs are on it (`@getenchantments`; a weapon's appraisal lists a wielder's
 * aura only with show_aura_buff on, which is off by default). */
async function look(c: ReleaseClient, mule: M.WorldThing): Promise<{ weapon: string | null; aura: boolean; buff: boolean; strength: number; text: string }> {
  const a = await M.appraise(c, mule.guid);
  const weapon = (await M.things(c)).find((t) => t.wielder === mule.guid && (t.itemType & 0x1) !== 0) ?? null; // a melee weapon
  const on = await M.enchantments(c, mule.guid);
  const aura = on.includes(BLOOD_DRINKER);
  const buff = on.includes(STRENGTH);
  const strength = M.parseStat(a.text, 'Strength') ?? NaN;
  return { weapon: weapon?.name ?? null, aura, buff, strength, text: `Strength ${strength}; weapon ${weapon?.name ?? 'none'}; Blood Drinker VI ${aura ? 'on' : 'off'}; Strength Other VI ${buff ? 'on' : 'off'}` };
}

/** Cast from the wand in hand, again after a fizzle, until `done`. */
async function cast(ctx: CaseContext, c: ReleaseClient, spell: number, target: number, done: () => Promise<boolean>): Promise<boolean> {
  const mark = await c.mark();
  for (let i = 0; i < 4; i++) {
    await c.evaluate(`window.__acAgent.cast(${spell}, ${target >>> 0}).then((r) => r.message)`);
    if ((await c.waitFor(done, 8000)) !== null) return true;
  }
  ctx.skip(`cast ${spell} on the mule`, (await c.linesSince(mark)).slice(-4).join(' | ') || 'no effect and no line');
  return false;
}

export const m2: ReleaseCase = M.watched({
  id: 'M-2',
  title: 'A weapon aura leaves with the weapon',
  needs: { clients: ['staff'] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.ensureCaster(ctx);
    await M.noComponents(ctx);
    await M.prepare(ctx, { changesLook: true });
    ctx.restore('role auto', (r) => M.say(r.staff, '/mule role auto'));
    await M.takeLook(ctx, c, TUMEROK);
    await M.say(c, '/mule role fighter');
    await M.say(c, `@addspell ${BLOOD_DRINKER}`);
    await M.say(c, `@addspell ${STRENGTH}`);
    const wand = await M.ci(ctx, c, WAND);
    await c.evaluate(`window.__acAgent.equip(${wand}).then((r) => r.message)`);
    await c.sleep(2000);

    let mule = await M.summon(ctx, c);
    const bare = await look(c, mule);
    ctx.require(bare.weapon !== null, `the fighter holds no weapon: ${bare.text}`);
    const onFighter = await cast(ctx, c, BLOOD_DRINKER, mule.guid, async () => (await look(c, mule)).aura)
      && await cast(ctx, c, STRENGTH, mule.guid, async () => (await look(c, mule)).buff);
    const buffed = await look(c, mule);
    ctx.require(onFighter && buffed.aura && buffed.buff && buffed.strength > bare.strength, `the two buffs are not on the fighter: before ${bare.text}; after ${buffed.text}`);
    ctx.check('both buffs land on the armed fighter', true, `before: ${bare.text}; after: ${buffed.text}`);

    await M.dismiss(c);
    await c.sleep(10_000);
    await M.say(c, '/mule role mage');
    mule = await M.summon(ctx, c);
    const mage = await look(c, mule);
    ctx.check('the mage has its Strength back', mage.buff && !mage.aura && mage.weapon === null, `mage: ${mage.text} (fighter had ${bare.strength} unbuffed, ${buffed.strength} buffed; a level or role change moves Strength too)`);

    // A mage holds no weapon to appraise: the next fighter shows whether the aura was dropped at the mage's summon.
    await M.dismiss(c);
    await c.sleep(10_000);
    await M.say(c, '/mule role fighter');
    mule = await M.summon(ctx, c);
    const again = await look(c, mule);
    ctx.check('Blood Drinker did not come back', again.weapon !== null && !again.aura && again.buff, `next fighter: ${again.text}`);
  },
});
