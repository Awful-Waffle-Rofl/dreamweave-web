/**
 * B-11: the slow graphics card prompt (web #1040). The plain client's page is loaded again with `?gfxSlowPrompt=1` (which forces the card)
 * and with drawing on, since the prompt starts on a drawn frame. The real trigger needs a slow card and is not tested.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { forcedPage, snap, until, WORLD_FRAME } from '../web.ts';

const BODY = 'The game is running slowly on this computer. Choosing a lower setting here should make it smoother.';
/** Saved graphics choices, the prompt's own bookkeeping left out. */
const SETTINGS = "JSON.stringify(Object.entries(localStorage).filter(([k]) => /gfx|graphic|preset/i.test(k) && !/meta|tips|tab|card/i.test(k)).sort())";
/** The smallest elements holding the card's sentence: one per card on screen. */
const CARDS = `[...document.querySelectorAll('body *')].filter((e) => (e.textContent || '').includes(${JSON.stringify(BODY)}) && ![...e.children].some((k) => (k.textContent || '').includes(${JSON.stringify(BODY)})) && e.getBoundingClientRect().width > 0 && (!e.checkVisibility || e.checkVisibility({ visibilityProperty: true, opacityProperty: true }))).map((e) => (e.parentElement || e).textContent)`;

export const b11: ReleaseCase = {
  id: 'B-11',
  title: 'Slow graphics card prompt',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const c = ctx.plain;
    const settings = await c.evaluate<string>(SETTINGS);
    ctx.require((await c.evaluate<string[]>(CARDS)).length === 0, 'the card is on screen before the forced page');
    // The choices read now are what the card must leave alone: a card that lowers them as it opens must not set its own baseline.
    ctx.require(settings !== '[]', 'no saved graphics choice to compare with');
    await forcedPage(ctx, c, { gfxSlowPrompt: '1', norender: '0' }, (raw) => raw.plain);
    // The card opens only on a frame that drew the world, with no dialog, combat or target mode (gfx/slowPrompt.ts onFrame).
    await c.dismissPopups();
    const open = await c.dialogs();
    ctx.require(open.length === 0, `a dialog stays open, so the card cannot show: ${open.map((d) => d.text).join(' | ').slice(0, 200)}`);
    // A page that never draws the world never opens the card, which says nothing about the card.
    ctx.require(await until<boolean>(c, WORLD_FRAME, 60_000), 'the forced page drew no frame of the world');
    const first = await until<boolean>(c, `${CARDS}.length > 0`, 60_000);
    const chosen = await c.evaluate<string>(SETTINGS);
    await c.sleep(90_000);
    const cards = await c.evaluate<string[]>(CARDS);
    await snap(ctx, c, 'b11-card');
    ctx.check('one card with the sentence, after 90 s in the world', first !== null && cards.length === 1, cards.length > 0 ? `${cards.length} card(s): "${cards[0]!.slice(0, 260)}"` : 'no card');
    const after = await c.evaluate<string>(SETTINGS);
    ctx.check('it changes nothing by itself', chosen === settings && after === settings, `saved graphics settings before ${settings.slice(0, 200)}; with the card ${chosen.slice(0, 200)}; 90 s later ${after === settings ? 'the same as before' : after.slice(0, 200)}`);
  },
};
