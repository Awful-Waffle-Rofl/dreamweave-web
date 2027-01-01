/**
 * M-9: the shield on the arm and a blade in each hand (ACE #2915). The script lists what the mule wears; a person judges the pictures.
 * The pictures are taken by a second character, so no body stands between the camera and the mule: the mule is made to stand, its owner
 * walks off, and the photographer stands 3.5 m from it on each of the four sides with the camera turned a little past it.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import * as M from '../mule.ts';
import { summon as bring } from './common.ts';

// ItemType: 0x1 melee weapon, 0x2 armor (a shield).
const LOOKS = [{ wcid: 2491, name: 'tumerok-overlord', want: 'a weapon and a shield', blades: 1, shields: 1 }, { wcid: 46508, name: 'spectral-blade-master', want: 'two blades', blades: 2, shields: 0 }];
export const PICTURE_DIR = 'verification/release-check/pictures';
const AWAY_M = 3.5;
/** The part of the 1280 x 720 picture that no panel covers. */
const FREE = { left: 380, right: 940, top: 80, bottom: 600 };

const screenPos = (c: ReleaseClient, guid: number): Promise<{ x: number; y: number } | null> => c.evaluate(`window.acDebug.screenPosOf(${guid >>> 0})`);

export const m9: ReleaseCase = M.watched({
  id: 'M-9',
  title: 'Shield and second weapon show',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await M.prepare(ctx, { changesLook: true });
    mkdirSync(PICTURE_DIR, { recursive: true });
    ctx.restore('the clock back', (r) => r.plain.evaluate('(() => { window.acDebug.freezeTimeOfDay(null); return 1; })()'));
    for (const look of LOOKS) {
      await M.takeLook(ctx, staff, look.wcid);
      await bring(ctx, staff, plain);
      const mule = await M.summon(ctx, staff);
      await staff.sleep(2000);
      const held = (await M.things(staff)).filter((t) => t.wielder === mule.guid);
      const blades = held.filter((t) => (t.itemType & 0x1) !== 0).length;
      const shields = held.filter((t) => (t.itemType & 0x2) !== 0).length;
      ctx.check(`${look.name}: holds ${look.want}`, blades === look.blades && shields >= look.shields, `wielded by the mule: ${held.map((t) => `${t.name} (type 0x${t.itemType.toString(16)})`).join(', ') || 'nothing'}`);

      // The mule stands; the owner walks off so that only the mule is in the picture.
      await M.appraise(staff, mule.guid);
      await M.say(staff, '@setproperty PropertyBool.AiImmobile true', 600);
      const stood = (await M.findMule(staff))!;
      await M.runTo(staff, stood.x - 9, stood.y - 9, 12_000, 1);
      await plain.evaluate('(() => { window.acDebug.freezeTimeOfDay(0.5); return 1; })()');
      for (const [side, dx, dy] of [['north', 0, 1], ['east', 1, 0], ['south', 0, -1], ['west', -1, 0]] as const) {
        await M.runTo(plain, stood.x + dx * AWAY_M, stood.y + dy * AWAY_M, 12_000, 0.4);
        const seen = await plain.waitFor(async () => (await M.things(plain)).find((t) => t.guid === mule.guid), 5000);
        ctx.require(seen, 'the second character does not see the mule');
        const here = await M.me(plain);
        const bearing = (Math.atan2(seen!.x - here.x, seen!.y - here.y) * 180) / Math.PI;
        const file = join(PICTURE_DIR, `m9-${look.name}-${side}.png`);
        let at: { x: number; y: number } | null = null;
        for (const off of [20, -20, 26]) {
          await plain.evaluate(`Promise.resolve(window.__acAgent.turn(${((bearing + off + 360) % 360).toFixed(1)})).then(() => 1)`);
          await plain.sleep(2000);
          await plain.raw.screenshot(file); // draws a frame, which the position below is read from
          at = await screenPos(plain, mule.guid);
          if (at && at.x >= FREE.left && at.x <= FREE.right && at.y >= FREE.top && at.y <= FREE.bottom && Math.abs(at.x - 640) > 70) break;
        }
        ctx.log(`${look.name} ${side}: ${M.groundDistance(seen!, here).toFixed(1)} m from the mule, it is at ${at ? `${Math.round(at.x)},${Math.round(at.y)}` : 'an unknown place'} on the screen`);
      }
      await M.sweep(staff);
    }
    ctx.person('shield on the arm, a blade in each hand: look at the m9-*.png pictures');
  },
});
