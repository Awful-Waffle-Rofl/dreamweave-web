/**
 * Accounts through the server console, characters through the web client: a case asks for "an Admin" or "a plain
 * character of level N" and gets one that stands in the open world.
 *
 * A character's weenie follows the account's access at CREATION, so a plain character is made while its account is
 * a plain account; a staff helper in the world then grants its XP and summons it out of the Training Academy.
 */
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { DatDatabase } from '../../../packages/dat-parser/src/DatDatabase.ts';
import { DatReader } from '../../../packages/dat-parser/src/DatReader.ts';
import { FileDatBytes } from '../../../packages/dat-parser/src/node/FileDatBytes.ts';
import { XpTable } from '../../../packages/dat-parser/src/file-types/XpTable.ts';
import { adminCommand, chatLine, enterWorld, gameUrl, sessionArgs } from '../../lib/game-session.ts';
import { type CharacterSpec, lastRealmId } from './lib.ts';
import { sleep, waitUntil, type Ace } from './stack.ts';

/** `accountcreate`: 0 Player, 1 Advocate, 2 Sentinel, 3 Envoy, 4 Developer, 5 Admin. */
export async function makeAccount(server: Ace, account: string, password: string, access: number): Promise<void> {
  await server.command(`accountcreate ${account} ${password} ${access}`, /Account successfully created|Account already exists/);
}

export async function setAccess(server: Ace, account: string, access: number): Promise<void> {
  await server.command(`set-accountaccess ${account} ${access}`, /updated with access rights|does not exist/);
}

export interface Login { base: string; bridge: string; account: string; password: string }
export interface Player { browser: Browser; page: Page; chat: string[]; close(): Promise<void> }

/** The page's login URL: the agent TEST build, no drawing. */
export function loginUrl(l: Login): string {
  const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: l.base, AC_BRIDGE: l.bridge, AC_ACCOUNT: l.account, AC_PASSWORD: l.password, AC_NORENDER: '1' };
  delete env.AC_URL;
  return gameUrl({ env, params: [['agent', '1'], ['debug', '1'], ['diag', '1']] });
}

/** Log `l` in (making `create` when the account has no character) and wait until it is in the world. */
export async function login(l: Login, create?: string, timeoutMs = 420_000): Promise<Player> {
  const { browser, page } = await enterWorld({ ...sessionArgs([], process.env), url: loginUrl(l), createCharacter: create, timeoutMs, settleMs: 2000 });
  const chat: string[] = [];
  page.on('console', (m) => { const t = m.text(); if (t.startsWith('[AC:Chat] ')) chat.push(t.slice(10)); });
  return { browser, page, chat, close: async () => { await page.close().catch(() => {}); await browser.close().catch(() => {}); } };
}

/**
 * The realm this client stands in, asked with `@realm`. ACE sends `[REALM]` by itself only at login and on a change,
 * and the login line can be printed before the chat listener is on. Null when no answer comes.
 */
export async function askRealm(p: Player, ms = 20_000): Promise<number | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const mark = p.chat.length;
    await chatLine(p.page, '@realm');
    const answer = Math.min(end, Date.now() + 5000);
    while (Date.now() < answer) {
      const id = lastRealmId(p.chat.slice(mark));
      if (id !== null) return id;
      await sleep(100);
    }
  }
  return null;
}

export interface Self { name: string; level: number; cell: string; guid: number }
export const self = (p: Player): Promise<Self | null> => p.page.evaluate('window.__acAgent && window.__acAgent.self()') as Promise<Self | null>;

export async function waitSelf(p: Player, what: string, ok: (s: Self) => boolean, ms = 90_000): Promise<Self> {
  let last: Self | null = null;
  try {
    await waitUntil(what, ms, async () => { last = await self(p).catch(() => null); return !!last && ok(last); });
  } catch (e) {
    throw new Error(`${(e as Error).message}; self=${JSON.stringify(last)}; chat: ${p.chat.slice(-8).join(' | ')}`);
  }
  return last!;
}

/** Total XP at which each level starts (portal.dat 0x0E000018). */
export function levelXp(datDir: string): bigint[] {
  const db = new DatDatabase(new FileDatBytes(join(datDir, 'client_portal.dat')));
  const data = db.getFileData(0x0e000018);
  if (!data) throw new Error('client_portal.dat has no XP table');
  return new XpTable(new DatReader(data)).characterLevelXpList;
}

const HOLTBURG = 'Holtburg';
export const HOLTBURG_BLOCK = '0XA9B4';
/** Porter-Master Ozawa Nen's landblock cell and place (Content/placements/marketplace_mule_conversion.sql). */
const PORTER = { name: 'Porter-Master Ozawa Nen', loc: '0x01F50257 [26.4 -123.3 6.005] -0.9077 0 0 0.4195' };
const block = (cell: string): string => cell.slice(0, 6).toUpperCase();

/** Staff leave the academy by their own command; a helper summons everyone else. */
export async function moveOut(helper: Player): Promise<Self> {
  await adminCommand(helper.page, `@telepoi ${HOLTBURG}`);
  return await waitSelf(helper, 'telepoi Holtburg', (s) => block(s.cell) === '0XA9B4');
}

export async function raiseAndSummon(helper: Player, target: Player, spec: CharacterSpec, xp: bigint[]): Promise<void> {
  const at = await self(helper);
  if (!at) throw new Error('the helper is not in the world');
  const me = await waitSelf(target, `${spec.name} in the world`, (s) => !!s.name);
  if (spec.level > me.level) await adminCommand(helper.page, `@grantxp ${spec.name} ${xp[spec.level]}`);
  await adminCommand(helper.page, `@teletome ${spec.name}`);
  await waitSelf(target, `${spec.name} level ${spec.level} beside the helper`, (s) => s.level >= spec.level && block(s.cell) === block(at.cell));
}

/** Setup 4: a level 50 or lower character takes the strap from the porter. Two Yes/No windows; there is no way back. */
export async function makeMule(helper: Player, target: Player, spec: CharacterSpec): Promise<void> {
  // The Marketplace recall first: a later @teleloc stays in the realm the recall arrived in, where the porter stands.
  // A recall needs a helper whose academy recall block is already gone (the build's second pass).
  await chatLine(helper.page, '/mp');
  await waitSelf(helper, 'the Marketplace recall', (s) => block(s.cell) === '0X01F5', 45_000);
  await sleep(2500);
  await adminCommand(helper.page, `@teleloc ${PORTER.loc}`);
  await sleep(2500);
  const at = await waitSelf(helper, 'teleloc to the porter', (s) => block(s.cell) === '0X01F5');
  await adminCommand(helper.page, `@teletome ${spec.name}`);
  await waitSelf(target, `${spec.name} in the Marketplace`, (s) => block(s.cell) === block(at.cell));
  await sleep(3000);
  let answered = 0;
  let used = 0;
  const seen = new Set<string>();
  await waitUntil(`${spec.name} becomes a mule`, 120_000, async () => {
    const dialog = await target.page.evaluate('window.__acAgent.observe().dialogs[0] || null') as { text: string; buttons: string[] } | null;
    if (dialog) {
      // The porter's two questions are Yes; any other window in the way is closed by its OK or No.
      const theirs = /bearer|undone/i.test(dialog.text) && dialog.buttons.includes('Yes');
      const button = theirs ? 'Yes' : (dialog.buttons.find((b) => b === 'OK' || b === 'No') ?? dialog.buttons[0]);
      if (!seen.has(dialog.text)) { seen.add(dialog.text); console.log(`[realm] popup [${dialog.buttons.join('/')}] -> ${button}: ${dialog.text.slice(0, 160)}`); }
      if (await target.page.evaluate(`window.__acAgent.dialog(${JSON.stringify(button)}).ok`) && theirs) answered++;
      await sleep(2000);
    } else if (Date.now() - used > 30_000) {
      used = Date.now();
      // `use` walks up to the porter first; it is not awaited, so a walk that never ends cannot hang the wait.
      await target.page.evaluate(`void window.__acAgent.use(${JSON.stringify(PORTER.name)}).then((r) => console.log('[AC:Chat] [realm] porter: ' + r.message))`);
    }
    return answered >= 2;
  }).catch((e) => { throw new Error(`${(e as Error).message}; chat: ${target.chat.slice(-8).join(' | ')}`); });
  await sleep(5000);
}

/**
 * The helper and `others` back to Holtburg in the base world, checked by the server's own [REALM] line. A Marketplace
 * recall leaves a character in realm 1, where `@telepoi` keeps it and the old world's people are absent.
 */
export async function returnHome(helper: Player, others: ReadonlyArray<{ player: Player; name: string }>): Promise<void> {
  await adminCommand(helper.page, '@telerealm 0');
  await sleep(5000);
  await adminCommand(helper.page, `@telepoi ${HOLTBURG}`);
  await waitSelf(helper, 'the helper back at Holtburg', (s) => block(s.cell) === HOLTBURG_BLOCK, 45_000);
  await sleep(3000);
  for (const o of others) {
    await adminCommand(helper.page, `@teletome ${o.name}`);
    await waitSelf(o.player, `${o.name} back at Holtburg`, (s) => block(s.cell) === HOLTBURG_BLOCK, 45_000);
  }
  for (const [who, p] of [['the helper', helper] as const, ...others.map((o) => [o.name, o.player] as const)]) {
    const realm = await askRealm(p);
    if (realm !== 0) throw new Error(`${who} is not in the base world ([REALM] id=${realm})`);
  }
}
