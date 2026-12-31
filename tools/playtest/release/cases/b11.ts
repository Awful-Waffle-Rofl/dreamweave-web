/**
 * B-11: the slow graphics card prompt (web #1040). The plain client's page is loaded again with `?gfxSlowPrompt=1` (which forces the card)
 * and with drawing on, since the prompt starts on a drawn frame. The real trigger needs a slow card and is not tested.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { snap, until } from '../web.ts';

const BODY = 'The game is running slowly on this computer. Choosing a lower setting here should make it smoother.';
/** Saved graphics choices, the prompt's own bookkeeping left out. */
const SETTINGS = "JSON.stringify(Object.entries(localStorage).filter(([k]) => /gfx|graphic|preset/i.test(k) && !/meta|tips|tab|card/i.test(k)).sort())";
/** The smallest elements holding the card's sentence: one per card on screen. */
const CARDS = `[...document.querySelectorAll('body *')].filter((e) => (e.textContent || '').includes(${JSON.stringify(BODY)}) && ![...e.children].some((k) => (k.textContent || '').includes(${JSON.stringify(BODY)})) && e.getBoundingClientRect().width > 0).map((e) => (e.parentElement || e).textContent)`;

export const b11: ReleaseCase = {
  id: 'B-11',
  title: 'Slow graphics card prompt',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const c = ctx.plain;
    const settings = await c.evaluate<string>(SETTINGS);
    ctx.require((await c.evaluate<string[]>(CARDS)).length === 0, 'the card is on screen before the forced page');
    await c.evaluate("(() => { const u = new URL(location.href); u.searchParams.set('gfxSlowPrompt', '1'); u.searchParams.set('norender', '0'); setTimeout(() => location.assign(u.href), 100); })()");
    await c.sleep(5000);
    const inWorld = await c.waitFor(async () => c.evaluate<boolean>("!!(window.__acAgent && window.__acAgent.self() && window.__acAgent.status().screen === 'world')").catch(() => false), 180_000);
    ctx.require(inWorld, 'the page with ?gfxSlowPrompt=1 did not get back into the world');
    const first = await until<boolean>(c, `${CARDS}.length > 0`, 60_000);
    const chosen = await c.evaluate<string>(SETTINGS);
    await c.sleep(90_000);
    const cards = await c.evaluate<string[]>(CARDS);
    await snap(ctx, c, 'b11-card');
    ctx.check('one card with the sentence, after 90 s in the world', first !== null && cards.length === 1, cards.length > 0 ? `${cards.length} card(s): "${cards[0]!.slice(0, 260)}"` : 'no card');
    const after = await c.evaluate<string>(SETTINGS);
    ctx.check('it changes nothing by itself', after === chosen, `saved graphics settings before ${settings.slice(0, 200)}; with the card ${chosen.slice(0, 200)}; 90 s later ${after === chosen ? 'the same' : after.slice(0, 200)}`);
  },
};
