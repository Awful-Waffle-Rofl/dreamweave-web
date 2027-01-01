/**
 * I-5: a monster's dispel leaves the rare buffs on (ACE #2928, #2936). The target is a new plain character: a staff character's Magic
 * Defense resists the dispel every time. The cast is Bael'Zharon's, asked for with @monsterspell, so nothing is left to chance.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import * as M from '../mule.ts';
import { summon as bring } from './common.ts';

/** Four rares buff the character; the Bane lands on what he wears (a line per piece), so it is read off a piece's appraisal. */
const RARES: Array<{ wcid: number; buff?: string }> = [
  { wcid: 30181 }, // Pearl of Acid Baning: Prodigal Acid Bane
  { wcid: 43473, buff: 'Surging Strength' }, { wcid: 43474, buff: 'Towering Defense' },
  { wcid: 52023, buff: 'Rare Armor Damage Boost V' }, { wcid: 52025, buff: 'Rare Damage Reduction V' },
];
const ACID_BANE = 3679; // Prodigal Acid Bane
const BAELZHARON = 8503;
const STRENGTH = 1337; // Strength Other VI: the ordinary buff
const NULLIFY = 1877; // Nullify All Magic Other

const buffs = (c: ReleaseClient): Promise<string[]> => c.evaluate<string[]>("(window.__acAgent.observe({ radius: 1, max: 1 }).buffs || []).map((b) => b.name || String(b.spellId))");
const hasBane = async (c: ReleaseClient, piece: number): Promise<boolean> => {
  const a = await M.appraise(c, piece);
  return a.activeSpellIds.some((s) => (s & 0x7fffffff) === ACID_BANE) || /Prodigal Acid Bane/.test(a.text);
};
const isStrength = (n: string): boolean => /^Strength (Other )?VI$/.test(n);

export const i5: ReleaseCase = M.watched({
  id: 'I-5',
  title: 'Monster dispels leave rare buffs on',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await M.goToArena(ctx, staff);
    ctx.restore('clear the arena', (r) => M.say(r.staff, '@smite all', 600));
    await M.say(staff, '@smite all', 600);
    // A private server's staff has about 30 health and stands beside the boss. The plain character must stay mortal: an immortal resists.
    await M.immortal(ctx);
    await bring(ctx, staff, plain);
    const target = await M.me(plain);

    const held = new Map<number, number>();
    for (const { wcid } of RARES) {
      const item = await M.ci(ctx, staff, wcid, true);
      await M.aim(staff, item);
      await M.say(staff, '@setproperty PropertyInt.Attuned 0', 600);
      const gave = await staff.evaluate<string>(`window.__acAgent.give(${item}, ${target.guid}, 1).then((r) => r.message)`);
      const got = await plain.waitFor(async () => (await plain.inventory()).find((i) => i.wcid === wcid)?.guid, 6000);
      ctx.require(got, `the staff could not hand item ${wcid} over: ${gave}`);
      held.set(wcid, got!);
    }

    // The caster stands far from the plain character, so only the dispel reaches it.
    const here = await M.me(staff);
    await M.runTo(staff, here.x, here.y + 55);
    let boss = 0;
    ctx.restore("delete Bael'Zharon", async (r) => { if (boss) await M.remove(r.staff, boss); });

    boss = (await M.create(ctx, staff, BAELZHARON))[0]!.guid;
    // Tolerance NoAttack: only the cast asked for below reaches the plain character.
    await M.aim(staff, boss);
    await M.say(staff, '@setproperty PropertyInt.Tolerance 1', 600);
    await M.appraise(staff, target.guid);

    const state = (): Promise<string> => plain.evaluate<string>("(window.__acAgent.observe({ radius: 1, max: 1 }).buffs || []).map((b) => (b.name || b.spellId) + ' ' + Math.round(b.remaining) + 's').join(', ')");
    const trail: string[] = [];
    let piece = 0;
    // The longer-lasting ones first, then the ordinary buff, and the two crystals (about 15 s) last, so they are fresh at the dispel.
    const use = async (wcid: number): Promise<void> => {
      const { buff } = RARES.find((r) => r.wcid === wcid)!;
      const mark = await plain.mark();
      const used = await M.useItem(plain, held.get(wcid)!);
      if ((await plain.waitFor(async () => (await plain.dialogs()).length > 0, 1500)) !== null) await plain.answerDialog('Yes');
      if (buff) ctx.require(await plain.waitFor(async () => (await buffs(plain)).includes(buff), 12_000), `item ${wcid} did not put ${buff} on: ${used}; buffs ${await state()}`);
      else {
        const { line, lines } = await plain.waitLine(/You cast Prodigal Acid Bane on /, mark, 12_000);
        ctx.require(line, `item ${wcid} cast no Bane: ${used}; ${lines.slice(-3).join(' | ')}`);
        const name = /You cast Prodigal Acid Bane on (.+)$/.exec(line!)![1]!.trim();
        piece = (await plain.inventory()).find((i) => i.name === name)?.guid ?? 0;
        ctx.require(piece, `no worn piece named ${name}`);
      }
      trail.push(`after ${wcid}: ${await state()}`);
    };
    for (const wcid of [30181, 52023, 52025]) await use(wcid);
    await M.say(staff, `@castspell ${STRENGTH}`, 300);
    ctx.require(await plain.waitFor(async () => (await buffs(plain)).some(isStrength), 10_000), `the ordinary buff did not land: ${await state()}`);
    for (const wcid of [43474, 43473]) await use(wcid);
    const before = await state();
    const readAt = Date.now();
    const all = await buffs(plain);
    const named = RARES.flatMap((r) => (r.buff ? [r.buff] : []));

    let gone = false;
    const mark = await plain.mark();
    for (let i = 0; i < 4 && !gone; i++) {
      await M.aim(staff, boss);
      await M.say(staff, `@monsterspell ${NULLIFY} ${target.guid.toString(16)}`, 300);
      gone = (await plain.waitFor(async () => !(await buffs(plain)).some(isStrength), 4000)) !== null;
    }
    const left = await buffs(plain);
    const elapsed = (Date.now() - readAt) / 1000;
    const bane = await hasBane(plain, piece);
    const dispel = (await plain.linesSince(mark)).filter((l) => /dispel|casts|resist/i.test(l)).slice(-3).join(' | ');
    ctx.require(named.every((n) => all.includes(n)), `not all rare buffs were on before the dispel. ${trail.join('; ')}; before the dispel: ${before}`);
    ctx.require(gone, `the ordinary buff never went: ${dispel || 'no line'}; buffs ${left.join(', ')}`);
    ctx.require((await plain.self()).dead === false && !(await plain.linesSince(mark)).some((l) => /You died|Vitae/.test(l)), 'the plain character died, so the buffs that went say nothing about the dispel');
    ctx.check('the ordinary buff is gone', !left.some(isStrength), `before: ${before}; ${dispel}`);
    const secondsLeft = (n: string): number => Number(new RegExp(`${n} (\\d+)s`).exec(before)?.[1] ?? 0);
    const { verdict, lost, ranOut } = M.buffOutcome(named, left, secondsLeft, elapsed);
    ctx.require(/dispels:/.test(dispel), `no dispel line: ${dispel || 'none'}`);
    ctx.check('the dispel names no rare buff', !named.some((n) => dispel.includes(n)) && !/Prodigal/.test(dispel), dispel);
    // Prodigal Acid Bane sits on the worn piece and a dispel selects only from the character's own spells, so it is not judged.
    const evidence = `after the dispel (${elapsed.toFixed(0)} s after the last reading): ${left.join(', ')}; ran out before it could be checked: ${ranOut.map((n) => `${n} (had ${secondsLeft(n)} s)`).join(', ') || 'none'}; lost: ${lost.join(', ') || 'none'}; Acid Bane on the worn piece (cannot be taken by this dispel, not judged): ${bane ? 'yes' : 'no'}`;
    if (verdict === 'skip') ctx.skip('the four rare buffs on the character are still there', evidence);
    else ctx.check('the four rare buffs on the character are still there', verdict === 'pass', evidence);
  },
});
