/** I-2: the upgraded jewelry rares belong to the Defender's Set (ACE #2943). The "owned before the deploy" part is not automated. */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { handOver, recall, summon } from './common.ts';

const PIECES = [1008421, 1008422]; // Band of Elemental Harmony, Love's Favor

const activeSpells = (c: ReleaseClient): Promise<string[]> =>
  c.evaluate<string[]>('(window.__acAgent.observe({ radius: 1, max: 1 }).buffs || []).map((b) => typeof b === "string" ? b : b.name)');

export const i2: ReleaseCase = {
  id: 'I-2',
  title: "Jewelry rares belong to the Defender's Set",
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 150,
  async run(ctx: CaseContext) {
    // A new character takes the pieces, so nothing has to be deleted afterwards (they have no wield requirement).
    const { staff, plain } = ctx;
    await recall(ctx, staff, '/mp', 0x01f5);
    await summon(ctx, staff, plain);
    ctx.person('A player who owned one of the rares before the deploy logs in wearing it, takes it off and puts it on: the 2-piece bonus must come (works once per item, right after the update).');
    const names: string[] = [];
    const texts: string[] = [];
    for (const wcid of PIECES) {
      await handOver(ctx, staff, plain, wcid);
      const item = (await plain.inventory()).find((i) => i.wcid === wcid)!;
      names.push(item.name);
      const r = await plain.agent.appraise!(item.name);
      ctx.require(r.ok, `could not appraise ${item.name}: ${r.text}`);
      texts.push(r.text);
      const set = /Set: ([^\n;|]+)/.exec(r.text)?.[1]?.trim();
      ctx.check(`${item.name} names the Defender's Set`, set !== undefined && /Defender/i.test(set), set !== undefined ? `appraisal: "Set: ${set}"` : `no "Set:" line in the appraisal: ${r.text.replace(/\s+/g, ' ').slice(0, 300)}`);
    }

    // The spell list once it has stopped changing and holds what it should; null when that does not come.
    const settled = async (want: (s: string[]) => boolean): Promise<string[] | null> => {
      let before = '';
      let same = 0;
      return plain.waitFor(async () => {
        const now = await activeSpells(plain);
        const text = [...now].sort().join('|');
        same = text === before ? same + 1 : 0;
        before = text;
        return same >= 12 && want(now) ? now : null; // 12 polls of 250 ms unchanged
      }, 25_000);
    };
    const own = (s: string): boolean => texts.some((t) => t.includes(s));

    const one = await plain.agent.equip(names[0]!);
    ctx.require(one.ok, `could not equip ${names[0]}: ${one.text}`);
    const afterOne = await settled((s) => s.some((x) => texts[0]!.includes(x)));
    ctx.require(afterOne, `the spells of ${names[0]} never showed`);
    const two = await plain.agent.equip(names[1]!);
    ctx.require(two.ok, `could not equip ${names[1]}: ${two.text}`);
    const afterTwo = await settled((s) => s.some((x) => texts[1]!.includes(x) && !afterOne.includes(x)));
    ctx.require(afterTwo, `the spells of ${names[1]} never showed`);
    // What neither piece lists itself is the set's.
    const bonus = afterTwo.filter((s) => !afterOne.includes(s) && !own(s));
    ctx.check('the 2-piece bonus appears with the second piece', bonus.length > 0,
      `spells after one piece: ${afterOne.join(', ') || 'none'}; after two: ${afterTwo.join(', ') || 'none'}; from neither piece's own spells: ${bonus.join(', ') || 'none'}`);
    if (bonus.length === 0) return;
    // A take-off that did not happen would read as a bonus that stays.
    const off = await plain.evaluate<{ ok?: boolean; message?: string } | null>(`window.__acAgent.unequip(${JSON.stringify(names[1])})`);
    ctx.require(off?.ok !== false, `could not take ${names[1]} off: ${off?.message ?? 'no reason given'}`);
    const gone = await plain.waitFor(async () => { const now = await activeSpells(plain); return !bonus.some((b) => now.includes(b)) ? now : null; }, 20_000);
    ctx.check('the bonus goes with the second piece', gone !== null, gone !== null ? `after taking ${names[1]} off: ${gone.join(', ')}` : `still active: ${(await activeSpells(plain)).filter((s) => bonus.includes(s)).join(', ')}`);
  },
};
