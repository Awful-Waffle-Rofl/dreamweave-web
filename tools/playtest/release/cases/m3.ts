/** M-3: the owner earns XP and Luminance from what the mule kills (ACE #2912). Staff creates the monster; the plain owner does nothing. */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import * as M from '../mule.ts';
import { summon as bring } from './common.ts';

const PROWLER = 192;
const AWARD = 1000;

/** `/bank b` lists the balances (`/bank` alone is the help text); a second bank command too soon is refused. */
const bankedLuminance = async (c: ReleaseClient): Promise<number> => {
  for (let tries = 0; tries < 4; tries++) {
    const found = /\[BANK\] Luminance: ([\d,]+)/.exec(await M.say(c, '/bank b', 1500));
    if (found) return Number(found[1]!.replace(/,/g, ''));
    await c.sleep(4000);
  }
  return NaN;
};
const status = async (c: ReleaseClient): Promise<{ text: string; level: number; toNext: number | null }> => {
  const text = await M.say(c, '/mule status', 1500);
  const s = M.parseStatus(text.split(/(?=Your )/));
  return { text, level: s?.level ?? NaN, toNext: s?.toNext ?? null };
};

export const m3: ReleaseCase = M.watched({
  id: 'M-3',
  title: 'Owner earns XP and Luminance from the mule',
  needs: { clients: ['staff', { role: 'plain', level: 50 }] },
  timeLimitS: 300,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await M.goToArena(ctx, staff);
    ctx.restore('clear the arena', async (r) => { await M.dismiss(r.plain); await M.say(r.staff, '@smite all', 600); });
    await M.say(staff, '@smite all', 600);
    await M.immortal(ctx);
    await bring(ctx, staff, plain);
    // A level 1 character would die beside a Drudge Prowler; immortality changes nothing about what it earns.
    const owner = await M.me(plain);
    const wasInvincible = (await M.property(staff, owner.guid, 'PropertyBool.Invincible')) === 'True';
    ctx.restore(`the owner's immortality: ${wasInvincible}`, async (r) => { await M.aim(r.staff, owner.guid); await M.say(r.staff, `@setproperty PropertyBool.Invincible ${wasInvincible}`, 600); });
    await M.aim(staff, owner.guid);
    await M.say(staff, '@setproperty PropertyBool.Invincible true');

    // The offline bonus doubles kill rewards while it lasts: off, so "paid once" is an exact number.
    const offline = await M.say(plain, '/offlinebonus', 1200);
    ctx.require(/Offline experience bonus/i.test(offline), `/offlinebonus gave no state: ${offline}`);
    const wasDisabled = /DISABLED/.test(offline);
    ctx.restore(`offline bonus ${wasDisabled ? 'off' : 'automatic'}`, (r) => M.say(r.plain, `/offlinebonus ${wasDisabled ? 'off' : 'auto'}`, 600));
    const bonus = await M.say(plain, '/offlinebonus off', 1200);
    const before = await status(plain);
    ctx.require(before.toNext !== null, `no mule status: ${before.text}`);
    const lumBefore = await bankedLuminance(plain);
    ctx.require(Number.isFinite(lumBefore), 'the Luminance balance could not be read');
    const xpBefore = (await M.me(plain)).xpTotal;
    ctx.require(typeof xpBefore === 'number', 'the total XP could not be read');

    const [monster] = await M.create(ctx, staff, PROWLER);
    await M.aim(staff, monster!.guid);
    await M.say(staff, `@setproperty PropertyInt.LuminanceAward ${AWARD}`);
    await M.summonDamageOn(ctx, 'plain');
    const mark = await plain.mark();
    await M.summon(ctx, plain);
    const dead = await plain.waitFor(async () => !(await M.things(plain)).some((t) => t.guid === monster!.guid), 60_000);
    const hits = M.muleHits(await plain.linesSince(mark), owner.name);
    ctx.require(dead, `the mule did not kill the monster in 60 s: ${M.hitText(hits)}`);
    await plain.sleep(3000);

    const xpAfter = (await M.me(plain)).xpTotal;
    ctx.require(typeof xpAfter === 'number', 'the total XP could not be read after the kill');
    const lumAfter = await bankedLuminance(plain);
    const after = await status(plain);
    ctx.require(Number.isFinite(lumAfter), 'the Luminance balance could not be read after the kill');
    ctx.require(Number.isFinite(after.level), `no mule status after the kill: ${after.text}`);
    const fought = `${M.hitText(hits)}; the owner stood still and never attacked`;
    ctx.check('the owner gains XP', xpAfter > xpBefore, `total XP ${xpBefore} -> ${xpAfter} (level ${owner.level}); ${fought}`);
    ctx.check('the owner gains Luminance', lumAfter > lumBefore, `banked Luminance ${lumBefore} -> ${lumAfter} (award ${AWARD})`);
    const gain = lumAfter - lumBefore;
    ctx.check('the kill pays the owner once', gain === AWARD, `Luminance gain ${gain} for an award of ${AWARD} with /offlinebonus off ("${bonus.slice(0, 120)}"); total XP gain ${xpAfter - xpBefore}`);
    const nearer = after.level > before.level || (after.level === before.level && after.toNext !== null && after.toNext < before.toNext!);
    ctx.check('the mule needs less XP to its next level', nearer, `level ${before.level}, ${before.toNext} to go -> level ${after.level}, ${after.toNext} to go`);
  },
});
