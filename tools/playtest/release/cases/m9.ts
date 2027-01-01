/** M-9: the shield on the arm and a blade in each hand (ACE #2915). A script lists what the mule wears; a person looks at the pictures. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

// ItemType: 0x1 melee weapon, 0x2 armor (a shield).
const LOOKS = [{ wcid: 2491, name: 'tumerok-overlord', want: 'a weapon and a shield', blades: 1, shields: 1 }, { wcid: 46508, name: 'spectral-blade-master', want: 'two blades', blades: 2, shields: 0 }];
export const PICTURE_DIR = 'verification/release-check/pictures';

export const m9: ReleaseCase = M.watched({
  id: 'M-9',
  title: 'Shield and second weapon show',
  needs: { clients: ['staff'] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.prepare(ctx, { changesLook: true });
    mkdirSync(PICTURE_DIR, { recursive: true });
    for (const look of LOOKS) {
      await M.takeLook(ctx, c, look.wcid);
      const mule = await M.summon(ctx, c);
      await c.sleep(4000);
      const held = (await M.things(c)).filter((t) => t.wielder === mule.guid);
      const blades = held.filter((t) => (t.itemType & 0x1) !== 0).length;
      const shields = held.filter((t) => (t.itemType & 0x2) !== 0).length;
      ctx.check(`${look.name}: holds ${look.want}`, blades === look.blades && shields >= look.shields, `wielded by the mule: ${held.map((t) => `${t.name} (type 0x${t.itemType.toString(16)})`).join(', ') || 'nothing'}`);
      // The summoned mule stands on you: walk ahead so it follows and faces you, then aim the camera a little to one side of it.
      const start = await M.me(c);
      await M.runTo(c, start.x, start.y + 7, 8000);
      await c.sleep(4000);
      const at = await M.me(c);
      for (const view of ['front', 'side'] as const) {
        if (view === 'side') {
          const beside = await M.findMule(c);
          ctx.require(beside, 'the mule is gone');
          await M.runTo(c, beside!.x + 2.5, beside!.y, 8000);
          await c.sleep(1500);
        }
        const seen = await M.findMule(c);
        ctx.require(seen, 'the mule is gone');
        const here = await M.me(c);
        const bearing = (Math.atan2(seen!.x - here.x, seen!.y - here.y) * 180) / Math.PI;
        await c.evaluate(`Promise.resolve(window.__acAgent.turn(${((bearing + 382) % 360).toFixed(1)})).then(() => 1)`);
        await c.sleep(2500);
        ctx.log(`${look.name} ${view}: the mule is ${M.groundDistance(seen!, here).toFixed(1)} m from you`);
        await c.raw.screenshot(join(PICTURE_DIR, `m9-${look.name}-${view}.png`));
      }
      ctx.log(`${look.name}: pictures taken from ${at.x.toFixed(1)}, ${at.y.toFixed(1)}`);
      await M.sweep(c);
    }
    ctx.person(`shield on the arm, a blade in each hand: look at the m9-*.png pictures`);
  },
});
