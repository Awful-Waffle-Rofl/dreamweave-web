/**
 * I-6: a cast that fails for a missing Foci brings a popup, at most once a minute (ACE #2952). War Magic must be trained at creation
 * (`@trainskill` does nothing here), so a client logs out and makes a second character with it in the page's chargen; that
 * character starts with Flame Bolt I, a Training Wand, the Foci of Strife (which it cannot drop or sell), scarabs and tapers.
 */
import { randomBytes } from 'node:crypto';
import type { Page } from 'playwright';
import { createCharacterIfNeeded } from '../../../lib/game-session.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { api, clearMonsters, found, goTo, isPrivateServer, q, tail } from '../quest-kit.ts';
import { ensureHeld, landblockOf } from './common.ts';

const FOCI = 'Foci of Strife';
const DRUDGE = 7; // Drudge Skulker
const SPELL = 27; // Flame Bolt I
// An empty mountain lifestone far from the towns: the drudge is the only creature, and nobody else is there for the smite.
// Well clear of the Life Stone at 111.3 96, which the client counts as blocking the bolt's line.
const SPOT = { cell: 0x4fc30025, x: 100, y: 108, z: 0.01 };
const FOCI_WCID = 15271;
const WANT = /cannot cast this War Magic spell because you have no Foci of Strife or Infused War Magic augmentation/;
const WHERE = /Buy a Foci of Strife from Aun Amanaualuan/;

interface Popup { text: string; buttons: string[] }
const popups = async (c: ReleaseClient): Promise<Popup[]> => (await c.dialogs()).filter((d) => /Foci/.test(d.text));

const screen = (c: ReleaseClient): Promise<string> => c.evaluate<string>('String(window.__ac?.gameUI?.uiManager?.currentScreen)');

/** Log the character out and make (and enter) a new one on the same account, with War Magic trained. Returns its name. */
async function warMage(ctx: CaseContext, c: ReleaseClient): Promise<string> {
  const word = Array.from(randomBytes(7), (b) => String.fromCharCode(97 + (b % 26))).join('');
  const name = `Relwar ${word[0]!.toUpperCase()}${word.slice(1)}`;
  await c.evaluate('window.__acAgent.logout()');
  ctx.require(await c.waitFor(async () => (await screen(c)) === 'character-select', 40_000), `the logout did not reach character select (screen: ${await screen(c)})`);
  await c.sleep(4000);
  await c.evaluate('window.__ac.gameUI.showCharacterCreate()');
  await c.sleep(4000);
  const make = createCharacterIfNeeded(name, { skills: { 'War Magic': 'trained' } });
  const page = { evaluate: (js: string) => c.evaluate(js) } as unknown as Page;
  // A staff account's character gets a "+" before its name.
  const mine = `(window.__acAgent && window.__acAgent.self() && window.__acAgent.self().name.endsWith(${q(name)}) ? window.__acAgent.self().name : "")`;
  const inWorld = await c.waitFor(async () => {
    await make(page);
    return (await c.evaluate<string>(mine)) || false;
  }, 90_000);
  ctx.require(inWorld, `the War Magic character ${name} never entered the world (screen: ${await screen(c)})`);
  await c.sleep(5000);
  await c.dismissPopups(); // the Training Academy's welcome text
  return inWorld as string;
}

/**
 * What shows the bolt did something: its hit or resist line, else the drudge gone while the mage is alive and still in its landblock
 * (a dead mage stands at its lifestone and sees no drudge).
 */
export function boltEffect(hit: string | null, drudgeInView: boolean, me: { dead: boolean; cell: number }, spot: number): string | null {
  if (hit) return hit;
  return !drudgeInView && !me.dead && landblockOf(me.cell) === landblockOf(spot) ? 'the Drudge Skulker is dead' : null;
}

/** The client's own refusal, "<spell> not cast: <reason>": it sent nothing. A refusal by the server reads "not cast at <target>". */
export const CLIENT_REFUSED = /\bnot cast: /i;

async function cast(c: ReleaseClient, target: string, waitMs = 6000): Promise<string[]> {
  const since = await c.mark();
  const r = await api(c, `cast(${SPELL}, ${q(target)})`);
  await c.sleep(waitMs);
  return [...(await c.linesSince(since)), `cast: ${r.message}`];
}

const count = async (c: ReleaseClient, name: string): Promise<number> => (await c.inventory()).filter((i) => i.name === name).length;

export const i6: ReleaseCase = {
  id: 'I-6',
  title: 'Missing Foci popup',
  // The second character is a staff one: only its owner can take the Foci out of its own pack (the starter Foci cannot be
  // dropped or sold). The popup does not look at the access level.
  needs: { clients: ['staff', { role: 'staff', as: 'mage' }] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    // The War Magic character stays on its account and would be that account's next login.
    ctx.require(isPrivateServer(), 'this case leaves a new level 1 War Magic character on a staff account: it needs a private server');
    const account = ctx.client('mage');
    // Registered first, so it runs last: the War Mage must not stay standing where the next case fights.
    ctx.restore('log the War Magic character out', (raw) => raw.client('mage').logOut());
    const name = await warMage(ctx, account);
    const mage = Object.create(account, { name: { get: () => name } }) as ReleaseClient;
    await goTo(ctx, staff, SPOT);
    await clearMonsters(ctx, staff, [mage]);
    await goTo(ctx, staff, SPOT, mage);
    const known = await mage.evaluate<string>(`JSON.stringify(window.__acAgent.spells('Flame Bolt', 10).map((s) => s.name))`);
    ctx.require(known.includes('Flame Bolt I'), `the new character does not know Flame Bolt I: ${known}`);
    const foci = (await mage.inventory()).find((i) => i.name === FOCI);
    ctx.require(foci, `the new character starts without ${FOCI}: ${(await mage.inventory()).map((i) => i.name).join(', ')}`);
    await mage.evaluate(`window.__acAgent.appraise(${foci!.guid})`);
    await mage.sleep(1500);
    const gone = await mage.send('@delete', { timeoutMs: 4000, quietMs: 700 });
    ctx.require(await mage.waitFor(async () => (await count(mage, FOCI)) === 0, 6000), `the starter Foci was not removed: ${tail(gone)}`);
    await api(mage, `equip(${q('Training Wand')})`);
    await mage.sleep(2000);
    ctx.restore('smite the drudge', (raw) => clearMonsters(ctx, raw.staff, [mage]));
    await staff.send(`@create ${DRUDGE}`, { timeoutMs: 3000, quietMs: 300 });
    ctx.require(await mage.waitFor(async () => mage.evaluate<boolean>(`window.__acAgent.observe({ radius: 30, max: 60, full: true }).nearby.some((o) => o.name === 'Drudge Skulker')`), 8000), 'the created Drudge Skulker is not in view');

    await api(mage, `combatMode('magic')`);
    await mage.sleep(3000);
    const first = await cast(mage, 'Drudge Skulker');
    // Only the client's refusal blocks: a server that let the bolt fly without the Foci must fail the checks below.
    ctx.require(!found(first, CLIENT_REFUSED), `the first cast did not reach the server: ${tail(first)}`);
    const shown = await popups(mage);
    const text = shown[0]?.text ?? '';
    ctx.check('the popup says what is missing', WANT.test(text), text || `no popup; chat: ${tail(first)}`);
    ctx.check('the popup says where to buy it', WHERE.test(text), text || 'no popup');
    while ((await popups(mage)).length > 0) { if (!(await mage.raw.press('OK'))) break; await mage.sleep(500); }

    const repeat = await cast(mage, 'Drudge Skulker');
    // "No popup" only means something once the server has refused this second cast too.
    ctx.require(found(repeat, /don't have all the components/i), `the second cast did not reach the server: ${tail(repeat)}`);
    const again = await popups(mage);
    ctx.check('no second popup within a minute', text !== '' && again.length === 0, `${again.length} popup(s) after a second cast; chat: ${tail(repeat)}`);

    await api(mage, `combatMode('peace')`);
    await mage.sleep(1500);
    await ensureHeld(ctx, mage, FOCI_WCID, 1);
    await api(mage, `equip(${q('Training Wand')})`);
    await mage.sleep(1000);
    await api(mage, `combatMode('magic')`);
    await mage.sleep(3000);
    // A fizzle is a cast the components let through that lost its skill roll, so cast again until one does not fizzle.
    let third: string[] = [];
    for (let i = 0; i < 6; i++) {
      third = await cast(mage, 'Drudge Skulker', 8000);
      ctx.require(found(third, /Casting Flame Bolt I/), `the cast with the Foci was not sent: ${tail(third)}`);
      if (!found(third, /fizzle/i)) break;
    }
    ctx.require(!found(third, /fizzle/i), `six casts in a row fizzled: ${tail(third)}`);
    const bad = found(third, /don't have all the components|missing/i);
    const words = found(third, /You say, "/);
    // Words are said before the cast resolves, so the bolt must also have done something.
    const inView = await mage.evaluate<boolean>(`window.__acAgent.observe({ radius: 30, max: 60, full: true }).nearby.some((o) => o.name === 'Drudge Skulker')`);
    const effect = boltEffect(found(third, /points with Flame Bolt I\b|Drudge Skulker resists your spell/i), inView, await mage.self(), SPOT.cell);
    ctx.check('with the Foci the spell goes off', words !== null && effect !== null && !bad && (await popups(mage)).length === 0, `${words ?? 'no spell words'}; ${effect ?? 'no hit or resist'}; chat: ${tail(third, 6)}`);
    await api(mage, `combatMode('peace')`);
  },
};
