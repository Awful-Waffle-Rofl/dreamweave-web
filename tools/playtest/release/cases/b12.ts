/** B-12: the frame rate display (web #1036): `@framerate` shows FPS, MaxFPS CPU and MaxFPS GPU; `@framerate` again hides it. */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { hookText, snap, until, visibleTexts } from '../web.ts';

const METER = "(() => window.__ac.gameUI.framerateText)()";

export const b12: ReleaseCase = {
  id: 'B-12',
  title: 'Frame rate display',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 120,
  async run(ctx: CaseContext) {
    const c = ctx.plain;
    await hookText(c);
    const before = await c.evaluate<string | null>(METER);
    ctx.require(before === null, `the meter is already shown at the start: ${before}`);
    ctx.check('control: hidden before the command', (await visibleTexts(c, 'MaxFPS')).length === 0, 'no drawn text holds "MaxFPS"');
    await c.raw.sendRaw('@framerate');
    await until(c, "(window.__ac.gameUI.framerateText || '').includes('MaxFPS')", 8000);
    await c.sleep(2500);
    const text = await c.evaluate<string | null>(METER);
    const onScreen = await visibleTexts(c, 'MaxFPS');
    await snap(ctx, c, 'b12-framerate');
    ctx.check('first @framerate: FPS, MaxFPS CPU and MaxFPS GPU on screen',
      /^FPS: .*\n.*MaxFPS CPU: .*\n.*MaxFPS GPU: /s.test(text ?? '') && onScreen.length > 0,
      `meter "${(text ?? 'hidden').replace(/\n/g, ' / ')}"; drawn at ${onScreen.map((s) => `${s.x},${s.y} ${s.w}x${s.h}`).join(' ') || 'nowhere'}`);
    await c.raw.sendRaw('@framerate');
    await until(c, 'window.__ac.gameUI.framerateText === null', 8000);
    await c.sleep(1000);
    const after = await c.evaluate<string | null>(METER);
    const left = await visibleTexts(c, 'MaxFPS');
    ctx.check('second @framerate: hidden', after === null && left.length === 0, `meter ${after === null ? 'hidden' : `"${after}"`}; drawn texts holding "MaxFPS": ${left.length}`);
  },
};
