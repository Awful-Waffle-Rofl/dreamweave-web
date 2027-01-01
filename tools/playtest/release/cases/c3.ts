/**
 * C-3: a mule has the extra pack slot (ACE #2928). The new one has it from the conversion. The one "from before the patch" is the same
 * character with the augmentation and the capacity set back by staff, then logged out and in: Ozawa Nen grants the slot once.
 * The capacity is read from the server (`@getproperty` on the appraised character).
 */
import { PRESS_CHARSEL_ENTER_JS } from '../../../lib/game-session.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { api, appraiseClient, found, goTo, makeMuleHere, q, tail, useThing } from '../quest-kit.ts';
import { BY_OZAWA, OZAWA } from '../prepare.ts';

const SLOT_LINE = /You gain an extra pack slot\. If you do not see it, log out and back in\./;

async function property(ctx: CaseContext, staff: ReleaseClient, of: ReleaseClient, name: string): Promise<string> {
  await appraiseClient(ctx, staff, of);
  const lines = await staff.send(`@getproperty PropertyInt.${name}`, { timeoutMs: 4000, quietMs: 700 });
  const line = lines.find((l) => l.includes(`${name} =`));
  ctx.require(line, `@getproperty ${name} was not answered: ${tail(lines)}`);
  return line!;
}
const value = (line: string): number => Number(/(-?\d+)\s*$/.exec(line)?.[1] ?? NaN);

/** Talk to Ozawa and answer whatever Yes/No dialogs come (a mule may or may not be asked again). */
async function talk(ctx: CaseContext, c: ReleaseClient): Promise<string[]> {
  const since = await c.mark();
  await useThing(ctx, c, OZAWA, /./);
  let last: string | undefined;
  for (let i = 0; i < 2; i++) {
    const open = await c.waitFor(async () => (await c.dialogs()).find((d) => d.buttons.length === 2 && d.text !== last), 5000);
    if (!open) break;
    last = await c.answerDialog('Yes', { timeoutMs: 3000, after: last });
  }
  await c.sleep(3000);
  const lines = await c.linesSince(since);
  // A missing slot line only means something once Ozawa Nen has answered this talk.
  ctx.require(found(lines, /Ozawa Nen tells you/), `Ozawa Nen did not answer: ${tail(lines)}`);
  return lines;
}

const screen = (c: ReleaseClient): Promise<string> => c.evaluate<string>('String(window.__ac?.gameUI?.uiManager?.currentScreen)');

async function relog(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  await c.evaluate('window.__acAgent.logout()');
  ctx.require(await c.waitFor(async () => (await screen(c)) === 'character-select', 40_000), `the logout did not reach character select (screen: ${await screen(c)})`);
  await c.sleep(4000);
  const back = await c.waitFor(async () => {
    if (await c.evaluate<boolean>(`window.__ac.gameUI.uiManager.currentScreen !== "character-select" && !!(window.__acAgent && window.__acAgent.self())`)) return true;
    await c.evaluate(PRESS_CHARSEL_ENTER_JS);
    await c.sleep(4000);
    return false;
  }, 60_000);
  ctx.require(back, `the mule did not come back after the logout (screen: ${await screen(c)})`);
  await c.sleep(8000);
}

export const c3: ReleaseCase = {
  id: 'C-3',
  title: 'Extra pack slot for mule characters',
  needs: { clients: ['staff', { role: 'plain', maxLevel: 50 }] },
  timeLimitS: 300,
  async run(ctx: CaseContext) {
    const { staff, plain: mule } = ctx;
    const made = await makeMuleHere(ctx, staff, mule);
    const fresh = await property(ctx, staff, mule, 'ContainersCapacity');
    ctx.check('a new mule has 8 pack slots from the start', value(fresh) === 8 && found(made, SLOT_LINE) !== null, `${fresh}; at the conversion: ${found(made, SLOT_LINE) ?? tail(made)}`);

    await appraiseClient(ctx, staff, mule);
    await staff.send('@setproperty PropertyInt.AugmentationExtraPackSlot 0', { timeoutMs: 4000, quietMs: 700 });
    await staff.send('@setproperty PropertyInt.ContainersCapacity 7', { timeoutMs: 4000, quietMs: 700 });
    const aug = await property(ctx, staff, mule, 'AugmentationExtraPackSlot');
    ctx.require(value(aug) === 0, `the augmentation could not be set back: ${aug}`);
    const old = await property(ctx, staff, mule, 'ContainersCapacity');
    ctx.require(value(old) === 7, `the capacity could not be set back to 7: ${old}`);
    await relog(ctx, mule);
    await goTo(ctx, staff, { ...BY_OZAWA, realm: 1 }, mule);
    ctx.require(value(await property(ctx, staff, mule, 'ContainersCapacity')) === 7, 'the set-back capacity did not survive the relog');

    const first = await talk(ctx, mule);
    const slots = await property(ctx, staff, mule, 'ContainersCapacity');
    ctx.check('the old mule gets the slot from Ozawa Nen', found(first, SLOT_LINE) !== null && value(slots) === 8, `${found(first, SLOT_LINE) ?? `no line; got: ${tail(first)}`}; ${slots}`);
    const second = await talk(ctx, mule);
    ctx.check('the line comes the first time only', found(second, SLOT_LINE) === null && value(await property(ctx, staff, mule, 'ContainersCapacity')) === 8, `second talk: ${tail(second)}`);
    await api(mule, `close(${q('all')})`);
  },
};
