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

    const one = await plain.agent.equip(names[0]!);
    ctx.require(one.ok, `could not equip ${names[0]}: ${one.text}`);
    await plain.sleep(2500);
    const afterOne = await activeSpells(plain);
    const two = await plain.agent.equip(names[1]!);
    ctx.require(two.ok, `could not equip ${names[1]}: ${two.text}`);
    await plain.sleep(2500);
    const afterTwo = await activeSpells(plain);
    // What the second piece adds beyond the spells its own appraisal lists is the set's.
    const bonus = afterTwo.filter((s) => !afterOne.includes(s) && !texts[1]!.includes(s));
    ctx.check('the 2-piece bonus appears with the second piece', bonus.length > 0,
      `spells after one piece: ${afterOne.join(', ') || 'none'}; after two: ${afterTwo.join(', ') || 'none'}; not from the second piece's own spells: ${bonus.join(', ') || 'none'}`);
  },
};
