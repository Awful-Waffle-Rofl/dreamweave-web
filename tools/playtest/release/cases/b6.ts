/** B-6: the main chat stays maximized over a logout (web #1041). Element sizes of the chat window, its own maximize box clicked. */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { relog, snap } from '../web.ts';

interface Chat { y: number; w: number; h: number; maximized: boolean }
const chat = (c: ReleaseClient): Promise<Chat> => c.evaluate<Chat>("(() => { const g = window.__ac.gameUI; const r = g.chatContainer.getBoundingClientRect(); return { y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), maximized: g.isMainChatMaximized() }; })()");
/** The maximize box of the chat window (element 0x1000046f of layout 0x2100006f). */
const clickBox = (c: ReleaseClient): Promise<boolean> => c.evaluate<boolean>('(() => { const e = window.__ac.gameUI.chatHandle.elements.get(0x1000046f); if (!e) return false; e.click(); return true; })()');
const size = (s: Chat): string => `${s.w}x${s.h} at y ${s.y}${s.maximized ? ', maximized' : ''}`;

export const b6: ReleaseCase = {
  id: 'B-6',
  title: 'Main chat stays maximized',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 180,
  async run(ctx: CaseContext) {
    const c = ctx.plain;
    const start = await chat(c);
    ctx.require(!start.maximized, `the chat is maximized already: ${size(start)}`);
    ctx.require(await clickBox(c), 'the chat window has no maximize box');
    await c.sleep(1000);
    const big = await chat(c);
    ctx.require(big.maximized && big.h > start.h + 50, `the maximize box did not grow the chat: ${size(start)} to ${size(big)}`);
    await relog(ctx, c);
    const after = await chat(c);
    await snap(ctx, c, 'b6-after-login');
    ctx.check('still maximized after logout and login', after.maximized && after.h === big.h && after.y === big.y, `normal ${size(start)}; maximized ${size(big)}; after login ${size(after)}`);
    await clickBox(c);
    await c.sleep(1000);
    const back = await chat(c);
    ctx.check('one click brings the old size back', !back.maximized && back.h === start.h && back.y === start.y, `after one click ${size(back)}; before maximizing ${size(start)}`);
  },
};
