/** M-9: the shield on the arm and a blade in each hand (ACE #2915). A script lists what the mule wears; a person looks at the pictures. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

// ItemType: 0x1 melee weapon, 0x2 armor (a shield).
const LOOKS = [{ wcid: 2491, name: 'tumerok-overlord', want: 'a weapon and a shield', blades: 1, shields: 1 }, { wcid: 46508, name: 'spectral-blade-master', want: 'two blades', blades: 2, shields: 0 },
  // The control: two opaque blades (the Spectral Blade Master and its Tachis carry Translucency 0.5 in the weenie data).
  { wcid: 34618, name: 'nanjou-shou-jen', want: 'two blades', blades: 2, shields: 0 }];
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
    const wheel = (deltaY: number, n: number): string => `(() => { for (let i = 0; i < ${n}; i++) document.body.dispatchEvent(new WheelEvent('wheel', { deltaY: ${deltaY}, bubbles: true, cancelable: true })); return 1; })()`;
    ctx.restore('camera and clock back', (r) => r.staff.evaluate(`(() => { window.acDebug.freezeTimeOfDay(null); return ${wheel(120, 8)}; })()`));
    for (const look of LOOKS) {
      await M.takeLook(ctx, c, look.wcid);
      const mule = await M.summon(ctx, c);
      await c.sleep(4000);
      const held = (await M.things(c)).filter((t) => t.wielder === mule.guid);
      const blades = held.filter((t) => (t.itemType & 0x1) !== 0).length;
      const shields = held.filter((t) => (t.itemType & 0x2) !== 0).length;
      ctx.check(`${look.name}: holds ${look.want}`, blades === look.blades && shields >= look.shields, `wielded by the mule: ${held.map((t) => `${t.name} (type 0x${t.itemType.toString(16)})`).join(', ') || 'nothing'}`);
      // The summoned mule stands on you: walk ahead so it follows and faces you.
      const start = await M.me(c);
      await M.runTo(c, start.x, start.y + 7, 8000);
      await c.sleep(4000);
      const at = await M.me(c);
      // Noon, and first person (zoomed all the way in), so your own body hides nothing.
      await c.evaluate('(() => { window.acDebug.freezeTimeOfDay(0.5); return 1; })()');
      await c.evaluate(wheel(-120, 30));
      await c.sleep(1500);
      for (const view of ['front', 'side'] as const) {
        const mule0 = await M.findMule(c);
        ctx.require(mule0, 'the mule is gone');
        const here0 = await M.me(c);
        const d = M.groundDistance(mule0!, here0) || 1;
        // Front: stay on the line to it. Side: step to its flank; 2.5 m is too near for it to follow.
        if (view === 'side') await M.runTo(c, mule0!.x + 2.5, mule0!.y, 8000, 0.5);
        else if (d > 3) await M.runTo(c, mule0!.x + ((here0.x - mule0!.x) * 2.5) / d, mule0!.y + ((here0.y - mule0!.y) * 2.5) / d, 8000, 0.5);
        const seen = (await c.waitFor(() => M.findMule(c), 5000))!;
        ctx.require(seen, 'the mule is gone');
        await c.evaluate(`Promise.resolve(window.__acAgent.turn(${seen.guid >>> 0})).then(() => { window.acDebug.setCameraPitch(-0.25); return 1; })`);
        await c.sleep(2500);
        ctx.log(`${look.name} ${view}: the mule is ${M.groundDistance(seen, await M.me(c)).toFixed(1)} m from you`);
        await c.raw.screenshot(join(PICTURE_DIR, `m9-${look.name}-${view}.png`));
      }
      ctx.log(`${look.name}: pictures taken from ${at.x.toFixed(1)}, ${at.y.toFixed(1)}`);
      await M.sweep(c);
    }
    ctx.person(`shield on the arm, a blade in each hand: look at the m9-*.png pictures`);
  },
});
