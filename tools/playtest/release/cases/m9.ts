/** M-9: the shield on the arm and a blade in each hand (ACE #2915). A script lists what the mule wears; a person looks at the pictures. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

const LOOKS = [{ wcid: 2491, name: 'tumerok-overlord', pieces: 2 }, { wcid: 46508, name: 'spectral-blade-master', pieces: 2 }];
export const PICTURE_DIR = 'verification/release-check/pictures';

export const m9: ReleaseCase = {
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
      const held = (await M.things(c)).filter((t) => t.wielder === mule.guid).map((t) => t.name);
      ctx.check(`${look.name}: two hand pieces`, held.length >= look.pieces, `wielded by the mule: ${held.join(', ') || 'nothing'}`);
      // The mule stands on you, facing as you face: step ahead of it and look back (front), then to its side.
      const at = await M.me(c);
      for (const [view, dx, dy] of [['front', 0, 3], ['side', 3, 0]] as const) {
        await M.runTo(c, mule.x + dx, mule.y + dy, 8000);
        await c.evaluate(`window.__acAgent.turn(${mule.guid >>> 0}).then((r) => r.message)`);
        await c.sleep(2500);
        await c.raw.screenshot(join(PICTURE_DIR, `m9-${look.name}-${view}.png`));
      }
      ctx.log(`${look.name}: pictures taken from ${at.x.toFixed(1)}, ${at.y.toFixed(1)}`);
      await M.sweep(c);
    }
    ctx.skip('shield on the arm, a blade in each hand', `for a person: look at ${PICTURE_DIR}/m9-*.png`);
  },
};
