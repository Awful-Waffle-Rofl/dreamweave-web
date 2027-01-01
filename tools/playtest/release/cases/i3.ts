/** I-3: the Shield of the Rose (tinker locked) can be tailored, both ways; taking a look uses the item up (ACE #2931). */
import { useOn } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { create, newItem, pack } from '../thread.ts';

const ROSE = 1007451;
const ROUND = 93;
const KIT = 41956;
const ROSE_NAME = 'Shield of the Rose';
const ROUND_NAME = 'Round Shield';

export const i3: ReleaseCase = {
  id: 'I-3',
  title: 'Shield of the Rose can be tailored',
  needs: { clients: ['staff'] },
  timeLimitS: 240,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    await staff.evaluate("(async () => { await window.__acAgent.combatMode('peace'); return true; })()");
    const named = async (guid: number): Promise<string | null> => (await staff.inventory()).find((i) => i.guid === guid)?.name ?? null;
    /** Kit on `from` (takes the look), that look onto `onto`; what happened to each. */
    const tailor = async (from: number, fromName: string, onto: number, ontoName: string): Promise<void> => {
      const kit = await create(ctx, KIT);
      const before = await pack(staff);
      let since = await staff.mark();
      await useOn(staff, kit, from);
      const look = await newItem(staff, null, before, 10_000);
      const taken = (await staff.linesSince(since)).join(' | ');
      ctx.check(`a kit takes the look of the ${fromName}`, look !== null && look.name === fromName, look ? `new item "${look.name}" (wcid ${look.wcid}); ${taken}` : `no new item: ${taken || 'no line'}`);
      ctx.require(look, `no look was taken from the ${fromName}`);
      const gone = (await named(from)) === null && (await named(kit)) === null;
      ctx.check(`taking the ${fromName}'s look uses the item up`, gone, `the ${fromName} is ${(await named(from)) === null ? 'gone' : 'still held'}, the kit is ${(await named(kit)) === null ? 'gone' : 'still held'}`);
      await staff.sleep(1500);
      since = await staff.mark();
      await useOn(staff, look!.guid, onto);
      const applied = await staff.waitFor(async () => (await named(onto)) === fromName, 10_000);
      ctx.check(`that look goes onto the ${ontoName}`, applied !== null && (await named(look!.guid)) === null, `the ${ontoName} is now "${await named(onto)}"; ${(await staff.linesSince(since)).join(' | ') || 'no line'}`);
      await staff.sleep(1500);
    };
    const rose1 = await create(ctx, ROSE);
    const round1 = await create(ctx, ROUND);
    await tailor(rose1, ROSE_NAME, round1, ROUND_NAME);
    const round2 = await create(ctx, ROUND);
    const rose2 = await create(ctx, ROSE);
    await tailor(round2, ROUND_NAME, rose2, ROSE_NAME);
    ctx.person('look at the two tailored shields: the model on the arm, not only the name');
    ctx.person('the two tailored shields stay in the staff pack: delete them on a server that is kept');
  },
};
