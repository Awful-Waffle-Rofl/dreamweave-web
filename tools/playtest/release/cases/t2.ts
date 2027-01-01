/** T-2: a Lure brings its own encounter, a Taut Lure a Taut one (ACE #2932). The Lure goes onto a fragment and the press makes the gem. */
import { protect } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { encounterList, endAfter, enter, ensureThreads, leave, pressGem, toPress } from '../thread.ts';

const LURES = [
  { wcid: 1008702, name: 'Lure of the Elemental Pillar', slot: 'defense (defense)' },
  { wcid: 1008707, name: 'Taut Lure of the Elemental Pillar', slot: 'defense_taut (defense)' },
];

export const t2: ReleaseCase = {
  id: 'T-2',
  title: 'A Lure brings its own encounter',
  needs: { clients: ['staff'] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    await ensureThreads(ctx);
    endAfter(ctx, [staff]);
    await protect(ctx, staff);
    for (const lure of LURES) {
      const press = await toPress(ctx);
      const made = await pressGem(ctx, press, lure.wcid);
      ctx.log(`pressed with ${lure.name}: ${made.loaded} / ${made.pressed}`);
      await enter(ctx, staff, made.gem);
      let list = '';
      await staff.waitFor(async () => { list = await encounterList(staff); if (/slot \d+: |Not rolled: /.test(list) && !/Not rolled yet/.test(list)) return true; await ctx.sleep(3000); return null; }, 45_000);
      const slot = list.split('\n').find((l) => /slot -?\d+: /.test(l) && l.includes(lure.slot));
      const lureLine = list.split('\n').find((l) => /^Lure: /.test(l.replace(/^\(\w+\) /, '')));
      ctx.check(`${lure.name}: the list shows the Lure`, lureLine !== undefined && /defense/i.test(lureLine), lureLine?.replace(/^\(\w+\) /, '') ?? `no "Lure:" line: ${list.slice(0, 500)}`);
      ctx.check(`${lure.name}: a ${lure.slot.split(' ')[0]} pillar slot`, slot !== undefined, slot?.trim() ?? `no ${lure.slot} slot: ${list.slice(0, 500)}`);
      await staff.send('@dd end', { until: /Ended|No such/, timeoutMs: 8000 });
      await ctx.sleep(3000);
      await leave(ctx, staff);
    }
  },
};
