/**
 * I-6: a cast that fails for a missing Foci brings a popup, at most once a minute (ACE #2952). War Magic must be trained at creation
 * (`@trainskill` does nothing here), so the plain client logs out and makes a second character with it in the page's chargen; that
 * character starts with Flame Bolt I, a Training Wand, the Foci of Strife (attuned: sold, not dropped), scarabs and tapers.
 */
import { randomBytes } from 'node:crypto';
import type { Page } from 'playwright';
import { createCharacterIfNeeded } from '../../../lib/game-session.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { api, clearMonsters, found, goTo, q, tail } from '../quest-kit.ts';
import { handOver, walkTo } from './common.ts';

const FOCI = 'Foci of Strife';
const DRUDGE = 7; // Drudge Skulker
const SPELL = 27; // Flame Bolt I
// An empty mountain lifestone far from the towns: the drudge is the only creature, and nobody else is there for the smite.
const SPOT = { cell: 0x4fc30025, x: 111, y: 96, z: 0.01 };
const SHOP = { cell: 0xa9b40141, x: 139.2, y: 20, z: 94.005 };
const BUYER = 'Shopkeeper Renald the Elder';
const FOCI_WCID = 15271;
const WANT = /cannot cast this War Magic spell because you have no Foci of Strife or Infused War Magic augmentation/;
const WHERE = /Buy a Foci of Strife from Aun Amanaualuan/;

interface Popup { text: string; buttons: string[] }
const popups = async (c: ReleaseClient): Promise<Popup[]> => (await c.dialogs()).filter((d) => /Foci/.test(d.text));

/** Log the character out and make (and enter) a new one on the same account, with War Magic trained. */
async function warMage(ctx: CaseContext, c: ReleaseClient): Promise<string> {
  const word = Array.from(randomBytes(7), (b) => String.fromCharCode(97 + (b % 26))).join('');
  const name = `Relwar ${word[0]!.toUpperCase()}${word.slice(1)}`;
  await c.evaluate('window.__acAgent.logout()');
  const atList = await c.waitFor(async () => c.evaluate<boolean>('!!(window.__ac && window.__ac.gameUI && window.__ac.gameUI.ui && window.__ac.gameUI.ui.currentScreen !== "world" && Array.isArray(window.__ac.gameUI.lastCharacterSlots))'), 30_000);
  ctx.require(atList, 'the logout did not reach character select');
  await c.sleep(4000);
  await c.evaluate('window.__ac.gameUI.showCharacterCreate()');
  await c.sleep(4000);
  const make = createCharacterIfNeeded(name, { skills: { 'War Magic': 'trained' } });
  const page = { evaluate: (js: string) => c.evaluate(js) } as unknown as Page;
  const inWorld = await c.waitFor(async () => {
    await make(page);
    return c.evaluate<boolean>(`!!(window.__acAgent && window.__acAgent.self() && window.__acAgent.self().name === ${q(name)})`);
  }, 90_000);
  ctx.require(inWorld, `the War Magic character ${name} never entered the world (screen: ${await c.evaluate<string>('String(window.__ac?.gameUI?.ui?.currentScreen)')})`);
  await c.sleep(5000);
  await c.dismissPopups(); // the Training Academy's welcome text
  return name;
}

async function cast(c: ReleaseClient, target: string, waitMs = 6000): Promise<string[]> {
  const since = await c.mark();
  const r = await api(c, `cast(${SPELL}, ${q(target)})`);
  await c.sleep(waitMs);
  return [...(await c.linesSince(since)), `cast: ${r.message}`];
}

const mana = (c: ReleaseClient): Promise<number> => c.evaluate<number>('window.__acAgent.self().mana.current');
const count = async (c: ReleaseClient, name: string): Promise<number> => (await c.inventory()).filter((i) => i.name === name).length;

export const i6: ReleaseCase = {
  id: 'I-6',
  title: 'Missing Foci popup',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    const name = await warMage(ctx, plain);
    const mage = Object.create(plain, { name: { get: () => name } }) as ReleaseClient;
    await goTo(ctx, staff, SHOP, mage);
    const known = await mage.evaluate<string>(`JSON.stringify(window.__acAgent.spells('Flame Bolt', 10).map((s) => s.name))`);
    ctx.require(known.includes('Flame Bolt I'), `the new character does not know Flame Bolt I: ${known}`);
    ctx.require((await count(mage, FOCI)) > 0, `the new character starts without ${FOCI}: ${(await mage.inventory()).map((i) => i.name).join(', ')}`);
    await walkTo(ctx, mage, BUYER);
    const sold = await api(mage, `sell(${q(FOCI)}, null, ${q(BUYER)})`);
    await mage.sleep(2000);
    ctx.require((await count(mage, FOCI)) === 0, `the starter Foci (attuned, so it cannot be dropped) was not sold: ${sold.message}`);
    await api(mage, 'close()');
    await goTo(ctx, staff, SPOT);
    await clearMonsters(ctx, staff, [mage]);
    await goTo(ctx, staff, SPOT, mage);
    await api(mage, `equip(${q('Training Wand')})`);
    await mage.sleep(2000);
    await staff.send(`@create ${DRUDGE}`, { timeoutMs: 3000, quietMs: 300 });
    ctx.require(await mage.waitFor(async () => mage.evaluate<boolean>(`window.__acAgent.observe({ radius: 30, max: 60, full: true }).nearby.some((o) => o.name === 'Drudge Skulker')`), 8000), 'the created Drudge Skulker is not in view');
    ctx.restore('smite the drudge', (raw) => raw.staff.send('@smite all', { timeoutMs: 2000, quietMs: 300 }));

    await api(mage, `combatMode('magic')`);
    await mage.sleep(3000);
    const first = await cast(mage, 'Drudge Skulker');
    const shown = await popups(mage);
    const text = shown[0]?.text ?? '';
    ctx.check('the popup says what is missing', WANT.test(text), text || `no popup; chat: ${tail(first)}`);
    ctx.check('the popup says where to buy it', WHERE.test(text), text || 'no popup');
    while ((await popups(mage)).length > 0) { if (!(await mage.raw.press('OK'))) break; await mage.sleep(500); }

    const second = await cast(mage, 'Drudge Skulker');
    const again = await popups(mage);
    ctx.check('no second popup within a minute', text !== '' && again.length === 0, `${again.length} popup(s) after a second cast; chat: ${tail(second)}`);

    await api(mage, `combatMode('peace')`);
    await mage.sleep(1500);
    await handOver(ctx, staff, mage, FOCI_WCID);
    await api(mage, `equip(${q('Training Wand')})`);
    await mage.sleep(1000);
    await api(mage, `combatMode('magic')`);
    await mage.sleep(3000);
    const before = await mana(mage);
    const third = await cast(mage, 'Drudge Skulker', 8000);
    const spent = before - (await mana(mage));
    const fizzle = found(third, /fizzle|don't have all the components|missing/i);
    ctx.check('with the Foci the spell goes off', spent > 0 && !fizzle && (await popups(mage)).length === 0, `mana ${before} -> ${before - spent}; chat: ${tail(third)}`);
    await api(mage, `combatMode('peace')`);
  },
};
