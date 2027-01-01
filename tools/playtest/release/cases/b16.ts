/**
 * B-16: the web client's window layout, in a real browser. A plain character is given a 1920x1080 desktop layout straight in the
 * realm's database, then logs in at several browser sizes. Windows fit (no wider than the page, no taller than 95%, also while a
 * resize handle is held), real mouse drags move, resize and dock them, the web layout is stored as record v2 on the server (free
 * places and sizes come back), docked windows stay flush in other sizes (those closed at the first copy or at login too), a resize
 * survives a game event, /resetui puts all back, and the desktop client's saved places and sizes never change, also when the web
 * client saves the options. A staff character is the second one given the desktop layout: its first login opens nothing, which is
 * what a first copy of a closed panels window needs.
 *
 * It needs the private realm (tools/playtest/realm) and a server with record v2. It restarts that server, so it logs the runner's
 * staff client out first, opens its own pages (the runner's have no mouse and one size) and puts both characters back at the end.
 */
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Page } from 'playwright';
import { drawOneFrame } from '../../../lib/draw-one-frame.ts';
import { adminCommand, enterWorld, gameUrl, ownFilesBootParams, REPO, waitForWorld } from '../../../lib/game-session.ts';
import { defaultLayout, serializeUiLayout } from '../../../../packages/renderer/src/dreamweave/ui/snap/snapModel.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { playtestUrlParams } from '../../session.ts';
import { readReady, READY_ENV, type ReadyCharacter } from '../ready.ts';
import { realmControl, type RealmControl } from '../market-realm.ts';
import { picturesDir } from '../web.ts';
import { boxProblem, desktopBlob, desktopDiffs, DESKTOP, desktopTitle, fitProblem, flushProblem, fromHex, maxHeight, parseRecord, realmProblem, show, toHex, type Box, type WebRecord } from '../window-layout.ts';

const LAYOUT_PROPERTY = 9045;
const SIZES = { first: { width: 1500, height: 800 }, small: { width: 1100, height: 650 }, large: { width: 1900, height: 1050 }, shrunk: { width: 900, height: 620 } };
/** Step 8's logins, each taller than 800 so that a docked place differs from the place stored at 1500x800. */
const LOOP = [[1900, 1050], [1700, 950], [1600, 900], [1800, 1000], [1900, 1000], [1700, 1050]].map(([width, height]) => ({ width: width!, height: height! }));
/** The name step 4 gives a chat, the one shared setting the case changes. */
const RENAMED = 'B16 tab';
/** The assess window's size after step 3 drags its corner past both page edges of the 1500x800 page, from 300,20. */
const ASSESS = { x: 300, y: 20, w: 1200, h: 760 };
/** ACE's chat type for an error line, drawn red. */
const ERROR_TYPE = 0x1a;
type Size = { width: number; height: number };

interface Measured { w: number; h: number; win: Record<string, Box | null> }
/** Window id to its element's rect; 7 is the assess window, which is not in the snap set. */
const MEASURE = `(() => {
  const ui = window.__ac.gameUI;
  const box = (el) => { if (!el || !el.isConnected) return null; const s = getComputedStyle(el); if (s.display === 'none' || s.visibility === 'hidden') return null; const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
  const win = {};
  for (const [id, el] of ui.snapWindowElements()) win[id] = box(el);
  win[7] = box(ui.examinePanel);
  return { w: window.innerWidth, h: window.innerHeight, win };
})()`;
const LOADED = '!!(window.__ac && window.__ac.gameUI && window.__ac.gameUI.windowSnap && window.__ac.gameUI.windowSnap.loaded)';
const PANEL = { inventory: ['Show/Hide Inventory Panel', 'inventoryVisible'], character: ['Show/Hide Attributes Page', 'charPanelVisible'], options: ['Show/Hide Options Panel', 'optionsPanelVisible'] } as const;

const q = JSON.stringify;
const lit = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;

/** This job's own realm, or why it is not one. Nothing else can be reached through it, whatever the environment says. */
function ownRealm(): RealmControl | string {
  const problem = realmProblem(process.env, (p) => readFileSync(p, 'utf8'));
  return problem ?? realmControl() ?? 'the realm names no market service, log and key file';
}

async function js<T>(page: Page, code: string): Promise<T> { return page.evaluate(code) as Promise<T>; }

async function until(page: Page, code: string, ms = 10_000): Promise<boolean> {
  return page.waitForFunction(code, undefined, { timeout: ms, polling: 100 }).then(() => true, () => false);
}

const rest = (page: Page, ms = 700): Promise<void> => page.waitForTimeout(ms);

async function measure(page: Page): Promise<Measured> {
  await rest(page, 300);
  return js<Measured>(page, MEASURE);
}

function urlFor(who: ReadyCharacter): string {
  return gameUrl({ params: [...playtestUrlParams(2, null), ...ownFilesBootParams()], env: { ...process.env, AC_ACCOUNT: who.account, AC_PASSWORD: who.password, AC_URL: undefined } });
}

/** The character's browser records (window places, chat tabs) are dropped, so what comes back is what the server keeps. */
const FORGET = (name: string): string => `(() => { const k = Object.keys(localStorage).filter((x) => x.includes(${q(name)})); for (const x of k) localStorage.removeItem(x); return k.length; })()`;

/** A claim about the product that the rest of the case stands on: when it is not so, that is a failure and the case stops. */
function must(ctx: CaseContext, holds: unknown, label: string, evidence: string): asserts holds {
  if (!holds) ctx.check(label, false, evidence);
  ctx.require(holds, `${label}: ${evidence}`);
}

async function inWorld(page: Page, ctx: CaseContext, label: string): Promise<void> {
  must(ctx, await until(page, LOADED, 60_000), `${label}: the web layout loads`, 'not loaded 60 s after entering the world');
  await rest(page, 1500);
}

/** Log in again in the same tab at another size, as on another computer. */
async function logIn(ctx: CaseContext, page: Page, url: string, name: string, size: Size): Promise<void> {
  await page.bringToFront(); // a background tab runs no animation frame, and the resize reflow waits for one
  await page.setViewportSize(size);
  ctx.log(`  browser records of ${name} dropped: ${await js<number>(page, FORGET(name))}`);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  ctx.require(await waitForWorld(page, { timeoutMs: 180_000, url }), `no login at ${size.width}x${size.height}`);
  await inWorld(page, ctx, `${size.width}x${size.height}`);
}

async function logOut(ctx: CaseContext, page: Page): Promise<void> {
  await rest(page, 2000); // a held layout save goes out within 650 ms
  await page.evaluate('window.__acAgent.logout()').catch(() => undefined);
  ctx.require(await until(page, "window.__acAgent.status().screen === 'character-select'", 45_000), 'the logout did not reach character select');
  await rest(page, 3000); // the server writes the character and its properties after the logout
}

async function press(ctx: CaseContext, page: Page, action: string): Promise<void> {
  const out = await js<{ ok: boolean; message: string }>(page, `window.__acAgent.press(${q(action)})`);
  ctx.require(out.ok, `could not press ${action}: ${out.message}`);
  await rest(page);
}

async function openPanel(ctx: CaseContext, page: Page, which: keyof typeof PANEL): Promise<void> {
  const [action, flag] = PANEL[which];
  if (!(await js<boolean>(page, `!!window.__ac.gameUI.${flag}`))) await press(ctx, page, action);
  ctx.require(await until(page, `!!window.__ac.gameUI.${flag}`), `the ${which} panel did not open`);
  await rest(page);
}

async function assess(ctx: CaseContext, page: Page): Promise<void> {
  await page.evaluate('window.__acAgent.select(window.__acAgent.self().guid)');
  await rest(page, 900);
  await press(ctx, page, 'Examine Selected Object');
  ctx.require(await until(page, '!!window.__ac.gameUI.examinePanel', 15_000), 'the assess window did not open');
  await rest(page, 1500);
}

type Point = { x: number; y: number };
/** Where a resize handle is grabbed and how far it is dragged, from the window's box now. */
type Grip = (b: Box) => { from: Point; by: Point };
const corner = (by: (b: Box) => Point): Grip => (b) => ({ from: { x: b.x + b.w - 2, y: b.y + b.h - 2 }, by: by(b) });

/** Null when the element at `from` belongs to window `id` (7 is the assess window), else what is there. */
const covering = (page: Page, id: number, from: Point): Promise<string | null> => js<string | null>(page, `(() => { const ui = window.__ac.gameUI; const el = ${id} === 7 ? ui.examinePanel : ui.snapWindowElements().get(${id}); const t = document.elementFromPoint(${from.x}, ${from.y}); return el && t && el.contains(t) ? null : t ? t.tagName + ' ' + JSON.stringify(t.dataset) + ' in ' + JSON.stringify(t.closest('[data-chat-tab-popup],[data-floaty-chat]')?.dataset ?? {}) : 'nothing'; })()`);

async function pressAndMove(page: Page, from: Point, by: Point): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + by.x / 2, from.y + by.y / 2, { steps: 10 });
  await page.mouse.move(from.x + by.x, from.y + by.y, { steps: 10 });
}

/** A real press, move and release of the browser's mouse on window `id`. A grab point something else covers blocks the case. */
async function drag(ctx: CaseContext, page: Page, id: number, from: Point, by: Point): Promise<void> {
  const hit = await covering(page, id, from);
  ctx.require(hit === null, `the grab point of window ${id} at ${Math.round(from.x)},${Math.round(from.y)} is covered by ${hit}`);
  await pressAndMove(page, from, by);
  await page.mouse.up();
  await rest(page);
}

/**
 * A resize drag by the first grip that nothing covers and that resizes: the box while the button is still held, and after it is
 * let go. Layout passes wait for the release, so a limit the drag itself misses shows only in the held box.
 */
async function resize(ctx: CaseContext, page: Page, label: string, id: number, grips: readonly Grip[]): Promise<{ held: Box; end: Box }> {
  const covered: string[] = [];
  let tried = 0;
  for (const grip of grips) {
    const before = (await measure(page)).win[id]!;
    const { from, by } = grip(before);
    const hit = await covering(page, id, from);
    if (hit !== null) { covered.push(`${Math.round(from.x)},${Math.round(from.y)} by ${hit}`); continue; }
    tried++;
    await pressAndMove(page, from, by);
    const held = (await measure(page)).win[id]!;
    await page.mouse.up();
    await rest(page);
    const end = (await measure(page)).win[id]!;
    if (held.w !== before.w || held.h !== before.h) return { held, end };
  }
  ctx.require(tried > 0, `${label}: every grab point of window ${id} is covered: ${covered.join('; ')}`);
  must(ctx, false, `${label}: a resize handle resizes`, `window ${id} kept its size at every grab point tried`);
  return ctx.blocked(label);
}

/**
 * A resize drag with a game key used while the button is still held, then a release with no further move: the size on screen
 * when the key was pressed must stay. `event` reads something the key must change, so a key that did nothing blocks the case.
 */
async function resizeThroughKey(ctx: CaseContext, page: Page, label: string, id: number, from: Point, by: Point, key: string, event: () => Promise<string>): Promise<Box> {
  const before = (await measure(page)).win[id]!;
  const hit = await covering(page, id, from);
  ctx.require(hit === null, `${label}: the grab point of window ${id} at ${Math.round(from.x)},${Math.round(from.y)} is covered by ${hit}`);
  await pressAndMove(page, from, by);
  await rest(page);
  const held = (await measure(page)).win[id]!;
  must(ctx, held && (held.w !== before.w || held.h !== before.h), `${label}: a resize handle resizes`, `window ${id}: ${show(before)} to ${show(held)}`);
  const was = await event();
  await page.keyboard.down(key);
  await rest(page);
  const now = await event();
  await page.keyboard.up(key);
  await rest(page);
  ctx.require(now !== was, `${label}: the key changed nothing while the button was held (${was})`);
  const during = (await measure(page)).win[id]!;
  await page.mouse.up();
  await rest(page);
  const end = (await measure(page)).win[id]!;
  ctx.check(`${label}: the new size is kept`, end.w === held.w && end.h === held.h, `was ${show(before)}, held ${show(held)}, after the key (${was} to ${now}) ${show(during)}, after release ${show(end)}`);
  return held;
}

/** A real click in the middle of the first shown match. Something else on top of that point blocks the case. */
async function clickOn(ctx: CaseContext, page: Page, selector: string, button: 'left' | 'right' = 'left'): Promise<void> {
  const at = await js<{ x: number; y: number; covered: string | null } | null>(page, `(() => { for (const e of document.querySelectorAll(${q(selector)})) { const b = e.getBoundingClientRect(); if (b.width > 0 && b.height > 0 && getComputedStyle(e).visibility !== 'hidden') { const x = b.x + b.width / 2, y = b.y + b.height / 2, t = document.elementFromPoint(x, y); return { x, y, covered: t && e.contains(t) ? null : t ? t.tagName + ' ' + JSON.stringify(t.dataset) + ' in #' + (t.closest('[id]')?.id ?? '') : 'nothing' }; } } return null; })()`);
  ctx.require(at, `nothing shown to click for ${selector}`);
  ctx.require(at.covered === null, `the button ${selector} at ${Math.round(at.x)},${Math.round(at.y)} is covered by ${at.covered}`);
  await page.mouse.click(at.x, at.y, { button });
  await rest(page);
}

/** Open a docked floaty chat the player's way: right click its tab, press Pop out. */
async function popOut(ctx: CaseContext, page: Page, tab: number, windowId: number): Promise<Box> {
  await clickOn(ctx, page, `[data-chat-tab="${tab}"]`, 'right');
  await clickOn(ctx, page, '[data-chat-popup-pop="pop-out"]');
  await clickOn(ctx, page, '[data-chat-popup-action="done"]'); // the popup stays open over the window it opened
  const box = (await measure(page)).win[windowId];
  must(ctx, box, `Pop out opens floaty chat window ${windowId}`, 'not shown after Pop out');
  return box;
}

/** Rename a chat the player's way: right click its tab, type the name in its settings, Enter. */
async function renameTab(ctx: CaseContext, page: Page, tab: number, name: string): Promise<void> {
  const selector = `[data-chat-tab="${tab}"]`;
  await clickOn(ctx, page, selector, 'right');
  must(ctx, await until(page, "!!document.querySelector('[data-chat-popup-name]')", 5000), `a right click on chat tab ${tab} opens its settings`, 'no name field 5 s after the click');
  await page.fill('[data-chat-popup-name]', name, { timeout: 10_000 });
  await page.keyboard.press('Enter');
  await rest(page);
}

/**
 * Where a floaty chat is grabbed: its title bar, under the resize edge and left of the title's controls. Further right when the
 * HUD buttons cover the left end (a chat at its default place).
 */
async function titleOf(page: Page, id: number, b: Box): Promise<Point> {
  const at = (dx: number): Point => ({ x: b.x + dx, y: b.y + 14 });
  return (await covering(page, id, at(40))) === null ? at(40) : at(120);
}

async function picture(ctx: CaseContext, page: Page, name: string): Promise<void> {
  const dir = picturesDir(process.argv, REPO);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.png`);
  try { await drawOneFrame(page).catch(() => false); await page.screenshot({ path, timeout: 20_000 }); ctx.log(`  picture ${relative(REPO, path)} (${statSync(path).size} bytes)`); } catch (e) { ctx.log(`  no picture ${name}: ${(e as Error).message}`); }
}

/** One check per listed window: laid out, inside the page and at most 95% tall. */
function checkFit(ctx: CaseContext, step: string, m: Measured, ids: readonly number[]): void {
  const problems = ids.map((id) => [id, fitProblem(m.win[id], m)] as const).filter(([, p]) => p !== null);
  ctx.check(`${step}: windows ${ids.join(', ')} fit the ${m.w}x${m.h} page`, problems.length === 0,
    `${ids.map((id) => `${id}=${show(m.win[id])}`).join('; ')}${problems.length ? `; wrong: ${problems.map(([id, p]) => `${id}: ${p}`).join('; ')}` : ''}`);
}

function checkBox(ctx: CaseContext, label: string, box: Box | null | undefined, want: Partial<Box>): void {
  const p = boxProblem(box, want);
  ctx.check(label, p === null, `${show(box)}${p ? `; ${p}` : ''}`);
}

/** The docks of step 3, in any browser size. */
function checkFlush(ctx: CaseContext, step: string, m: Measured): void {
  const w = m.win;
  const edges: Array<[string, string | null]> = [
    ['panels right', flushProblem(w[9], 'right', m.w)], ['panels top', flushProblem(w[9], 'top', 0)],
    ['toolbar right', flushProblem(w[10], 'right', m.w)], ['toolbar bottom', flushProblem(w[10], 'bottom', m.h)],
    ['radar right', flushProblem(w[14], 'right', m.w)], ['radar top', flushProblem(w[14], 'top', 0)],
    ['main chat left', flushProblem(w[8], 'left', 0)], ['main chat bottom', flushProblem(w[8], 'bottom', m.h)],
    ['chat window 3 bottom', flushProblem(w[3], 'bottom', m.h)],
    ['chat window 4 onto the main chat', w[8] ? flushProblem(w[4], 'bottom', w[8].y) : 'no main chat'],
    ['chat window 4 left with the main chat', w[8] ? flushProblem(w[4], 'left', w[8].x) : 'no main chat'],
  ];
  const bad = edges.filter(([, p]) => p !== null);
  ctx.check(`${step}: docked windows sit flush at ${m.w}x${m.h}`, bad.length === 0,
    bad.length === 0 ? `${edges.length} edges within 1 px (3=${show(w[3])}, 4=${show(w[4])}, 8=${show(w[8])}, 9=${show(w[9])}, 10=${show(w[10])}, 14=${show(w[14])})` : bad.map(([n, p]) => `${n}: ${p}`).join('; '));
}

/** The case's three reads of the realm's shard database. */
const reader = (realm: RealmControl) => {
  const one = (statement: string): string => realm.sql(statement)[0]?.[0] ?? '';
  return {
    one,
    blobHex: (id: number): string => one(`SELECT HEX(gameplay_Options) FROM \`character\` WHERE id=${id}`),
    record: (id: number): string | null => one(`SELECT value FROM biota_properties_string WHERE object_Id=${id} AND type=${LAYOUT_PROPERTY}`) || null,
  };
};
type Db = ReturnType<typeof reader>;

function checkDesktop(ctx: CaseContext, db: Db, step: string, id: number): void {
  const hex = db.blobHex(id);
  const diffs = hex ? desktopDiffs(fromHex(hex)) : ['the column is empty'];
  const same = hex.toLowerCase() === toHex(desktopBlob());
  ctx.check(`${step}: the desktop layout is as given, every x, y, w, h and visible of ${Object.keys(DESKTOP).length} windows`, diffs.length === 0,
    diffs.length === 0 ? `equal${same ? ', and the column is byte for byte the bytes written' : `; the column's bytes differ (now ${hex.length / 2} bytes)`}` : diffs.slice(0, 8).join('; '));
}

function checkUnchanged(ctx: CaseContext, db: Db, step: string, before: string, id: number): void {
  const now = db.record(id);
  ctx.check(`${step}: the stored web layout is unchanged byte for byte`, now === before,
    now === before ? `${Buffer.byteLength(before)} bytes, equal` : `was ${before} now ${now}`);
}

export const b16: ReleaseCase = {
  id: 'B-16',
  title: 'Web window layout: fit, own layout on the server, docks, desktop layout untouched',
  needs: { clients: ['staff'] },
  timeLimitS: 1500,
  async run(ctx: CaseContext) {
    const realm = ownRealm();
    if (typeof realm === 'string') ctx.blocked(realm);
    const db = reader(realm);
    const { blobHex, record } = db;
    const ready = readReady(process.env[READY_ENV], (p) => readFileSync(p, 'utf8'));
    const plain = ready.find((c) => c.key === 'plain275');
    const staff = ready.find((c) => c.key === 'admin1');
    ctx.require(plain && staff, 'the realm names no plain275 and admin1');
    ctx.person('not covered by B-16: /resetui on the transaction dock (window 6), the Options page\'s layout reset button, a server with layout record v1 or none, and a second computer (only this browser\'s storage is dropped between logins)');
    // The restart below would leave the runner's staff tab dead, and it may hold the character this case logs in. It is logged out
    // and its page blanked (no resume at character select), so the next case that needs staff gets a new client.
    await ctx.staff.logOut();
    await ctx.staff.evaluate("setTimeout(() => location.replace('about:blank'), 0)");
    await ctx.sleep(5000); // the server saves the character on logout; the layout written below must come after that
    const attach = process.env.AC_ATTACH || undefined;

    // Step 1: the desktop layout, written while nobody is logged in, then a restart so the server reads it.
    const idOf = (name: string): number => Number(db.one(`SELECT id FROM \`character\` WHERE name=${lit(name)} AND is_Deleted=0`));
    const id = idOf(plain.name);
    ctx.require(Number.isInteger(id) && id > 0, `no character ${plain.name} in the database`);
    const second = idOf(staff.name.replace(/^\+/, '')) || idOf(staff.name);
    ctx.require(Number.isInteger(second) && second > 0, `no character ${staff.name} in the database`);
    // A restart saves what the server still holds of characters that have logged out, over whatever the database says. So it is
    // restarted before the originals are read here, and again before they are written back.
    await realm.restart();
    // Both characters are put back as they were. Registered first, so it runs after the pages are closed.
    const original = [id, second].map((who) => ({ who, blob: blobHex(who), web: record(who) }));
    const write = (who: number, blob: string, web: string | null): void => {
      realm.sql(`UPDATE \`character\` SET gameplay_Options=${blob === 'NULL' ? 'NULL' : `X'${blob}'`} WHERE id=${who}`);
      realm.sql(`DELETE FROM biota_properties_string WHERE object_Id=${who} AND type=${LAYOUT_PROPERTY}`);
      if (web !== null) realm.sql(`INSERT INTO biota_properties_string (object_Id, type, value) VALUES (${who}, ${LAYOUT_PROPERTY}, ${lit(web)})`);
    };
    ctx.restore('both characters as they were', async () => {
      // A server that does not come back holds nothing, so the writes go ahead; its failure is reported after them.
      let failed: unknown;
      const restart = (): Promise<void> => realm.restart().catch((e: unknown) => { failed ??= e; });
      await restart();
      for (const o of original) write(o.who, o.blob, o.web);
      await restart();
      const wrong = original.flatMap((o) => {
        const blob = blobHex(o.who), web = record(o.who);
        return [
          ...(blob === o.blob ? [] : [`character ${o.who} gameplay_Options (${o.blob.length / 2} bytes, now ${blob.length / 2})`]),
          ...(web === o.web ? [] : [`character ${o.who} property ${LAYOUT_PROPERTY} (${o.web?.length ?? 0} characters, now ${web?.length ?? 0})`]),
        ];
      });
      if (wrong.length > 0) throw new Error(`not as they were: ${wrong.join('; ')}`);
      if (failed) throw failed;
      ctx.log(`  both characters are as they were before the case: columns and property ${LAYOUT_PROPERTY} equal`);
    }, 360_000);
    for (const who of [id, second]) write(who, toHex(desktopBlob()), null);
    await realm.restart();
    ctx.require([id, second].every((who) => blobHex(who).toLowerCase() === toHex(desktopBlob()) && record(who) === null), 'after the restart the database does not hold the layouts written');

    // The control: the comparison fails on a copy with one value changed.
    const changed = { ...DESKTOP, 9: { ...DESKTOP[9]!, h: 999 } };
    const control = desktopDiffs(fromHex(blobHex(id)), changed);
    ctx.check('control: the desktop comparison fails against a copy with one value changed', control.length === 1, control.join('; ') || 'it found no difference');

    const name = plain.name;
    const url = urlFor(plain);
    const opened: Array<Awaited<ReturnType<typeof enterWorld>>> = [];
    ctx.restore('close the pages', async () => {
      for (const s of opened) {
        await s.page.evaluate('window.__acAgent.logout()').catch(() => undefined);
        // The character must be out of the world before the restore restarts the server and writes.
        await until(s.page, "window.__acAgent.status().screen === 'character-select'", 30_000);
        await s.page.close().catch(() => undefined);
        await s.browser.close().catch(() => undefined);
      }
    }, 150_000);

    // A first login that opens nothing: the panels window, closed all along, must still be docked by the first copy.
    const otherUrl = urlFor(staff);
    const other = await enterWorld({ url: otherUrl, attach, viewport: SIZES.first, timeoutMs: 240_000 });
    opened.push(other);
    await inWorld(other.page, ctx, 'first login of the second character');
    ctx.check('first copy: the panels window is closed at the first login', !(await measure(other.page)).win[9], 'nothing opened');
    await logOut(ctx, other.page);
    const copied = parseRecord(record(second));
    const dock = copied?.windows['9'];
    ctx.check('first copy: the record written by the first login docks the closed panels window to the right edge', dock?.['h'] === 'right', `window 9: dock ${q(dock ?? null)}, rect ${q(copied?.rects['9'] ?? null)}`);
    checkDesktop(ctx, db, 'first copy', second);
    await logIn(ctx, other.page, otherUrl, staff.name.replace(/^\+/, ''), SIZES.large);
    await openPanel(ctx, other.page, 'inventory');
    const wide = await measure(other.page);
    const off = [flushProblem(wide.win[9], 'right', wide.w), flushProblem(wide.win[9], 'top', 0)].filter((x) => x !== null);
    ctx.check('first copy: at 1900x1050 it opens flush right and top, never docked by the player', off.length === 0, `${show(wide.win[9])}${off.length ? `; ${off.join(', ')}` : ''}`);
    await picture(ctx, other.page, 'b16-first-copy-closed-panels-1900x1050');
    await logOut(ctx, other.page);

    // Step 2: the first login, 1500x800.
    const session = await enterWorld({ url, attach, viewport: SIZES.first, timeoutMs: 240_000 });
    opened.push(session);
    const page = session.page;
    await inWorld(page, ctx, 'first login');
    let m = await measure(page);
    await openPanel(ctx, page, 'inventory');
    m = await measure(page);
    checkFit(ctx, 'step 2, Inventory', m, [9, 8, 2, 10, 14]);
    checkBox(ctx, 'step 2: the panels window is the desktop one shrunk to 95%', m.win[9], { w: 310, h: maxHeight(800), x: 1190, y: 0 });
    checkBox(ctx, 'step 2: the main chat is copied, on the page', m.win[8], { x: 0, y: 500, w: 700, h: 300 });
    checkBox(ctx, 'step 2: the open floaty chat is copied', m.win[2], { x: 60, y: 300, w: 350, h: 160 });
    ctx.check('step 2: the closed floaty chat stays closed', !m.win[3], show(m.win[3]));
    for (const which of ['character', 'options'] as const) {
      await openPanel(ctx, page, which);
      m = await measure(page);
      checkFit(ctx, `step 2, ${which}`, m, [9]);
    }
    await openPanel(ctx, page, 'inventory');
    await assess(ctx, page);
    m = await measure(page);
    checkFit(ctx, 'step 2, assess', m, [7, 9, 8, 2]);
    checkBox(ctx, 'step 2: the assess window takes the desktop size, shrunk to the page', m.win[7], { x: 0, w: 1500, h: maxHeight(800) });
    await picture(ctx, page, 'b16-1500x800');

    // Logging in alone must leave the desktop layout as it was, and stores the first copy.
    await logOut(ctx, page);
    checkDesktop(ctx, db, 'step 2, after the first login alone', id);
    const first = parseRecord(record(id));
    ctx.check('step 2: the first login stores a v2 record', first !== null, record(id) ?? 'nothing stored');
    ctx.log(`  first copy, panels window: rect ${q(first?.rects['9'])}, dock ${q(first?.windows['9'] ?? null)}`);
    ctx.check('step 2: the first copy docks the panels window', first?.windows['9']?.['h'] === 'right', `dock ${q(first?.windows['9'] ?? null)}`);
    await logIn(ctx, page, url, name, SIZES.first);
    await openPanel(ctx, page, 'inventory');

    // Step 3: real mouse. The Quests window opens by itself on the left and covers other windows: the player closes it.
    await clickOn(ctx, page, '#dw-quests-pins .dwqp-x[title="Close"]');
    ctx.require(await until(page, "!document.querySelector('#dw-quests-pins') || document.querySelector('#dw-quests-pins').getBoundingClientRect().width === 0"), 'the Quests window did not close');
    await assess(ctx, page);
    // The assess window fills the page's width: narrowed by an edge or its corner, moved by its title, sized by its corner.
    const narrowed = await resize(ctx, page, 'step 3, assess narrowed', 7, [
      (b) => ({ from: { x: b.x + 2, y: b.y + 200 }, by: { x: b.w - 600, y: 0 } }),
      corner((b) => ({ x: 600 - b.w, y: 0 })),
    ]);
    checkBox(ctx, 'step 3: the assess window is narrowed to 600', narrowed.end, { w: 600 });
    const title = await js<Point | null>(page, `(() => { const e = window.__ac.gameUI.examinePanel.querySelector('[data-element-id="0x1000012d"]'); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
    ctx.require(title, 'the assess window has no title element');
    const before = (await measure(page)).win[7]!;
    await drag(ctx, page, 7, title, { x: ASSESS.x - before.x, y: ASSESS.y - before.y });
    m = await measure(page);
    checkBox(ctx, 'step 3: the title moves the assess window and keeps its size', m.win[7], { x: ASSESS.x, y: ASSESS.y, w: before.w, h: before.h });
    const smaller = await resize(ctx, page, 'step 3, assess sized', 7, [corner((b) => ({ x: 460 - b.w, y: 690 - b.h }))]);
    checkBox(ctx, 'step 3: the lower right corner sizes the assess window', smaller.end, { x: ASSESS.x, y: ASSESS.y, w: 460, h: 690 });
    // Far past the right and bottom edges of the page, measured while the button is held.
    const past = await resize(ctx, page, 'step 3, assess past the page edges', 7, [corner(() => ({ x: 2000, y: 2000 }))]);
    const size = { w: 1500, h: 800 };
    ctx.check('step 3: while held, the assess window stops at the page edges and 95% of the height', fitProblem(past.held, size) === null, `${show(past.held)}${fitProblem(past.held, size) ? `; ${fitProblem(past.held, size)}` : ''}`);
    checkBox(ctx, 'step 3: let go, it keeps that size', past.end, ASSESS);
    await clickOn(ctx, page, '[data-element-id="0x100005f3"]');
    ctx.require(await until(page, '!window.__ac.gameUI.examinePanel'), 'the assess window did not close');
    await assess(ctx, page);
    m = await measure(page);
    checkBox(ctx, 'step 3: opened again, the assess window has the size and place it was given', m.win[7], ASSESS);
    await clickOn(ctx, page, '[data-element-id="0x100005f3"]');
    ctx.require(await until(page, '!window.__ac.gameUI.examinePanel'), 'the assess window did not close');
    // The panels window: its bottom edge shrinks it, drags it past the height limit, and shrinks it again.
    const bottom = (by: (b: Box) => number): Grip => (b) => ({ from: { x: b.x + b.w / 2, y: b.y + b.h - 2 }, by: { x: 0, y: by(b) } });
    await resize(ctx, page, 'step 3, panels shrunk', 9, [bottom((b) => 680 - b.h)]);
    const taller = await resize(ctx, page, 'step 3, panels past the height limit', 9, [bottom(() => 600)]);
    checkBox(ctx, `step 3: while held, the panels window stops at ${maxHeight(800)} (95% of 800)`, taller.held, { h: maxHeight(800) });
    const shrunk = await resize(ctx, page, 'step 3, panels shrunk again', 9, [bottom((b) => 680 - b.h)]);
    checkBox(ctx, 'step 3: the bottom edge shrinks the panels window to 680', shrunk.end, { h: 680, w: 310, y: 0 });
    // A floaty chat to a free spot, and given a size the desktop layout does not have.
    m = await measure(page);
    const two = m.win[2]!;
    await drag(ctx, page, 2, await titleOf(page, 2, two), { x: 480 - two.x, y: 180 - two.y });
    await resize(ctx, page, 'step 3, the floaty chat sized', 2, [corner((b) => ({ x: 400 - b.w, y: 200 - b.h }))]);
    m = await measure(page);
    checkBox(ctx, 'step 3: the floaty chat is dragged to a free spot and sized', m.win[2], { x: 480, y: 180, w: 400, h: 200 });
    // One shared setting changed the player's way, after the drags above, so that the save at logout is made with all of them in
    // effect. It is done before a chat is docked onto the main chat, which covers the tabs.
    await renameTab(ctx, page, 4, RENAMED);
    // The closed chat is opened and docked to the bottom edge; another is docked onto the main chat.
    const three = await popOut(ctx, page, 2, 3);
    await drag(ctx, page, 3, await titleOf(page, 3, three), { x: 760 - three.x, y: 800 - three.h - 4 - three.y });
    m = await measure(page);
    checkBox(ctx, 'step 3: the opened chat snaps to the bottom edge', m.win[3], { x: 760, y: 800 - three.h });
    const four = await popOut(ctx, page, 3, 4);
    const main = (await measure(page)).win[8]!;
    await drag(ctx, page, 4, await titleOf(page, 4, four), { x: main.x + 4 - four.x, y: main.y - four.h - 4 - four.y });
    m = await measure(page);
    checkBox(ctx, 'step 3: a second chat snaps onto the main chat', m.win[4], { x: main.x, y: main.y - four.h });
    await picture(ctx, page, 'b16-1500x800-after-drags');
    m = await measure(page);
    const sizes = { two: m.win[2]!, three: m.win[3]!, four: m.win[4]! };

    // Step 4: log out, read the database.
    await logOut(ctx, page);
    const saved = blobHex(id);
    ctx.check('step 4: the chat rename made the client save the options', saved.toLowerCase() !== toHex(desktopBlob()), `${saved.length / 2} bytes stored, ${desktopBlob().length} written at the start`);
    ctx.check('step 4: the new chat name arrived', desktopTitle(fromHex(saved), 5) === RENAMED, `window 5 is named ${q(desktopTitle(fromHex(saved), 5) ?? null)}`);
    checkDesktop(ctx, db, 'step 4, after the options save', id);
    const stored = record(id);
    const rec: WebRecord | null = parseRecord(stored);
    ctx.check('step 4: property 9045 holds a v2 record', rec !== null, stored ?? 'nothing stored');
    ctx.require(stored && rec, 'no v2 record: nothing later can be judged');
    const has = (label: string, got: unknown, want: Record<string, unknown>): void => {
      const o = (got ?? {}) as Record<string, unknown>;
      ctx.check(`step 4: the record holds ${label}`, Object.entries(want).every(([k, v]) => o[k] === v), `${q(got)} (expected ${q(want)})`);
    };
    has('the panels height', rec.rects['9'], { w: 310, h: 680 });
    has('the assess place and size', rec.rects['7'], ASSESS);
    has('the dragged chat', rec.rects['2'], { x: 480, y: 180, w: 400, h: 200, open: true });
    has('the opened chat', rec.rects['3'], { open: true });
    has('the second opened chat', rec.rects['4'], { open: true });
    has('the bottom dock', rec.windows['3'], { v: 'bottom', dy: 0 });
    has('the panels dock the first copy made', rec.windows['9'], { h: 'right', v: 'top' });
    has('the dock onto the main chat', rec.windows['4'], { to: '8', edge: 'top', align: 'left' });
    ctx.check('step 4: the record has no window the web client does not draw', rec.rects['16'] === undefined, `rects ids ${Object.keys(rec.rects).join(',')}`);

    // Step 5: other browser sizes, each logged in and out.
    for (const [label, size] of [['1100x650', SIZES.small], ['1900x1050', SIZES.large]] as const) {
      await logIn(ctx, page, url, name, size);
      await openPanel(ctx, page, 'inventory');
      await assess(ctx, page);
      m = await measure(page);
      checkFit(ctx, `step 5 ${label}`, m, [9, 7, 8, 2, 3, 4, 10, 14]);
      checkFlush(ctx, `step 5 ${label}`, m);
      const cap = maxHeight(size.height);
      checkBox(ctx, `step 5 ${label}: the panels window is drawn at ${Math.min(680, cap)} of the chosen 680`, m.win[9], { h: Math.min(680, cap), w: 310 });
      const wide = Math.min(ASSESS.w, size.width), tall = Math.min(ASSESS.h, cap);
      // The stored place, brought onto a page too small for it.
      const at = { x: Math.max(0, Math.min(ASSESS.x, size.width - wide)), y: Math.max(0, Math.min(ASSESS.y, size.height - tall)) };
      checkBox(ctx, `step 5 ${label}: the assess window is at its stored place, drawn ${wide}x${tall} of the chosen ${ASSESS.w}x${ASSESS.h}`, m.win[7], { ...at, w: wide, h: tall });
      checkBox(ctx, `step 5 ${label}: the dragged chat is at its stored place and size`, m.win[2], { x: 480, y: 180, w: sizes.two.w, h: sizes.two.h });
      await picture(ctx, page, `b16-${label}`);
      await logOut(ctx, page);
      checkUnchanged(ctx, db, `step 5 ${label}`, stored, id);
      checkDesktop(ctx, db, `step 5 ${label}`, id);
    }

    // Step 6: the browser resized while in the world.
    await logIn(ctx, page, url, name, SIZES.large);
    await openPanel(ctx, page, 'inventory');
    await assess(ctx, page);
    for (const [label, size] of [['large', SIZES.large], ['small', SIZES.shrunk], ['large again', SIZES.large]] as const) {
      await page.setViewportSize(size);
      await rest(page, 2500);
      m = await measure(page);
      const step = `step 6 ${label}`;
      checkFit(ctx, step, m, [9, 7, 8, 2, 3, 4, 10, 14]);
      checkFlush(ctx, step, m);
      const cap = maxHeight(size.height);
      checkBox(ctx, `${step}: panels ${Math.min(680, cap)}`, m.win[9], { h: Math.min(680, cap) });
      const wide = Math.min(ASSESS.w, size.width), tall = Math.min(ASSESS.h, cap);
      checkBox(ctx, `${step}: assess ${wide}x${tall}`, m.win[7], { w: wide, h: tall });
      if (label === 'small') await picture(ctx, page, 'b16-resized-900x620');
    }
    await logOut(ctx, page);
    checkUnchanged(ctx, db, 'step 6', stored, id);
    checkDesktop(ctx, db, 'step 6', id);

    // Step 8: a docked window that is closed at login opens at its dock. It failed intermittently before the fix, so it is looped.
    await logIn(ctx, page, url, name, SIZES.first);
    const tries: string[] = [];
    let good = 0;
    for (const size of LOOP) {
      for (const tab of [2, 3]) await clickOn(ctx, page, `[data-chat-tab-dock="${tab}"]`);
      m = await measure(page);
      must(ctx, !m.win[3] && !m.win[4], 'step 8: Dock closes the two chats', `3=${show(m.win[3])}, 4=${show(m.win[4])}`);
      await logOut(ctx, page);
      await logIn(ctx, page, url, name, size);
      m = await measure(page);
      must(ctx, !m.win[3] && !m.win[4], 'step 8: chats closed before logout stay closed at login', `3=${show(m.win[3])}, 4=${show(m.win[4])}`);
      const hidden = await js<string>(page, `window.__ac.gameUI.floatyChatInstances.filter((i) => i.def.windowId === 3 || i.def.windowId === 4).map((i) => i.def.windowId + ' at ' + i.panelEl.style.left + ',' + i.panelEl.style.top).join('; ')`);
      const late3 = await popOut(ctx, page, 2, 3);
      const late4 = await popOut(ctx, page, 3, 4);
      m = await measure(page);
      const main = m.win[8];
      const wrong = [flushProblem(late3, 'bottom', m.h), main ? flushProblem(late4, 'bottom', main.y) : 'no main chat', main ? flushProblem(late4, 'left', main.x) : null].filter((x) => x !== null);
      if (wrong.length === 0) good++;
      tries.push(`${size.width}x${size.height}: 3=${show(late3)}, 4=${show(late4)}, before opening ${hidden}${wrong.length ? `, WRONG ${wrong.join(', ')}` : ''}`);
      ctx.log(`  step 8 login ${tries.length}: ${tries.at(-1)}`);
    }
    ctx.check(`step 8: chats closed at login open on their docks in every one of ${LOOP.length} logins`, good === LOOP.length, `${good} of ${LOOP.length}: ${tries.join(' | ')}`);
    await picture(ctx, page, 'b16-closed-docked-chats');

    // Step 9: a window its dock made shorter, dragged away from the dock, stays on the page.
    await page.setViewportSize(SIZES.first);
    await rest(page, 2500);
    await openPanel(ctx, page, 'inventory');
    m = await measure(page);
    const tall = m.win[9]!;
    await drag(ctx, page, 9, { x: tall.x + tall.w / 2, y: tall.y + 2 }, { x: 0, y: 700 - tall.h - tall.y });
    m = await measure(page);
    checkBox(ctx, 'step 9: the panels window is dragged onto the toolbar', m.win[9], { x: 1190, y: 700 - tall.h, h: tall.h });
    await page.setViewportSize(SIZES.small);
    await rest(page, 2500);
    m = await measure(page);
    const held = m.win[9]!;
    checkBox(ctx, 'step 9: in a smaller browser its dock makes it shorter', held, { x: 790, y: 0, h: 550 });
    await drag(ctx, page, 9, { x: held.x + held.w / 2, y: held.y + 2 }, { x: -360, y: 80 }); // 50 px clear of the toolbar and every other window: nothing to dock to
    m = await measure(page);
    checkBox(ctx, 'step 9: the panels window is dragged away to a free spot', m.win[9], { x: 430 });
    checkFit(ctx, 'step 9, dragged away from the dock', m, [9]);
    await picture(ctx, page, 'b16-dragged-off-dock-1100x650');
    // The same with a floaty chat, which a refit only resizes: made tall on the main chat, then dragged off in a smaller browser.
    await page.setViewportSize(SIZES.first);
    await rest(page, 2500);
    m = await measure(page);
    const short4 = m.win[4]!;
    await drag(ctx, page, 4, { x: short4.x + short4.w / 2, y: short4.y + 2 }, { x: 0, y: short4.h - 450 });
    m = await measure(page);
    checkBox(ctx, 'step 9: a chat on the main chat is sized up by its top edge', m.win[4], { x: 0, y: m.win[8]!.y - 450, h: 450 });
    await page.setViewportSize(SIZES.small);
    await rest(page, 2500);
    m = await measure(page);
    const held4 = m.win[4]!;
    checkBox(ctx, 'step 9: in a smaller browser the main chat dock makes that chat shorter', held4, { x: 0, y: 0, h: m.win[8]!.y });
    await drag(ctx, page, 4, { x: held4.x + 165, y: held4.y + 14 }, { x: 420, y: 280 });
    m = await measure(page);
    checkBox(ctx, 'step 9: that chat is dragged away to a free spot', m.win[4], { x: 420 });
    checkFit(ctx, 'step 9, a chat dragged away from its dock', m, [4]);
    await picture(ctx, page, 'b16-chat-dragged-off-dock-1100x650');
    await logOut(ctx, page);
    checkDesktop(ctx, db, 'step 9', id);

    // Step 7: /resetui, with a second character standing by.
    await logIn(ctx, other.page, otherUrl, staff.name.replace(/^\+/, ''), { width: 1280, height: 720 });
    await logIn(ctx, page, url, name, SIZES.first);
    await openPanel(ctx, page, 'inventory');
    await page.bringToFront();
    await picture(ctx, page, 'b16-before-reset');
    const mark = (p: Page): Promise<number> => js<number>(p, '(() => { const e = window.__acAgent.events(); return e.length ? e[e.length - 1].seq : 0; })()');
    const heard = (p: Page, since: number): Promise<string[]> => js<string[]>(p, `window.__acAgent.events(${since}).filter((e) => e.type === 'chat').map((e) => e.text)`);
    const say = async (line: string): Promise<void> => {
      await page.keyboard.press('Enter');
      await rest(page, 300);
      await page.keyboard.type(line, { delay: 20 });
      await page.keyboard.press('Enter');
    };
    // The bystander comes to this character, wherever either of them was left.
    await adminCommand(other.page, `@teleto ${name}`);
    await rest(other.page, 6000);
    const marker = `layout check ${Date.now() % 100000}`;
    let since = await mark(other.page);
    await say(marker);
    const near = await until(other.page, `window.__acAgent.events(${since}).some((e) => e.type === 'chat' && e.text.includes(${q(marker)}))`, 15_000);
    const hears = 'step 7 control: the bystander hears a line typed in this chat';
    if (near) ctx.check(hears, true, `it heard "${marker}"`);
    else ctx.skip(hears, `not heard after @teleto: ${(await heard(other.page, since)).slice(-3).join(' | ') || 'nothing'}`);
    since = await mark(other.page);
    const mine = await mark(page);
    const logAt = statSync(process.env.AC_REALM_LOG!).size;
    await say('/resetui');
    const DONE = 'Window layout reset.';
    const shown = await until(page, `window.__acAgent.events(${mine}).some((e) => e.type === 'chat' && e.text.includes(${q(DONE)})) || document.body.innerText.includes(${q(DONE)}) || !!document.querySelector('[data-ac-text*="Window layout reset"]')`, 8000);
    const own = (await heard(page, mine)).join(' | ');
    ctx.check('step 7: the line "Window layout reset." shows', shown, own || 'no chat line');
    const types = await js<Array<number | null>>(page, `window.__acAgent.events(${mine}).filter((e) => e.type === 'chat' && e.text.includes(${q(DONE)})).map((e) => e.chatType ?? null)`);
    ctx.check('step 7: the line is not of the red error chat type', types.length > 0 && types.every((t) => t !== ERROR_TYPE), `chat type(s) ${q(types)}; the error type is ${ERROR_TYPE}`);
    await rest(page, 4000);
    const theirs = await heard(other.page, since);
    const leaked = theirs.filter((t) => /resetui|window layout/i.test(t));
    const logged = readFileSync(process.env.AC_REALM_LOG!).subarray(logAt).toString('utf8').split('\n').filter((l) => /resetui/i.test(l));
    const heardNothing = `bystander lines since: ${theirs.length}, of them about the reset: ${leaked.length}; server log lines naming resetui: ${logged.length}`;
    if (!near) ctx.skip('step 7: other players are sent nothing', `the bystander did not hear the control line, so its silence says nothing; ${heardNothing}`);
    else ctx.check('step 7: other players are sent nothing', leaked.length === 0 && logged.length === 0, heardNothing);

    m = await measure(page);
    checkFit(ctx, 'step 7', m, [9, 8, 2, 3, 4, 10, 14]);
    checkBox(ctx, 'step 7: the main chat is back bottom left at 410x100', m.win[8], { x: 0, y: 800 - 100, w: 410, h: 100 });
    checkBox(ctx, 'step 7: the toolbar is back bottom right', m.win[10], { x: 1500 - 310, y: 700, w: 310, h: 100 });
    checkBox(ctx, 'step 7: the panels window is back on the toolbar at its authored height', m.win[9], { x: 1500 - 310, y: 700 - 372, w: 310, h: 372 });
    checkBox(ctx, 'step 7: the radar is back top right at its default size', m.win[14], { x: 1500 - 310, y: 0, w: 310, h: 310 });
    // A reset moves and sizes the floaty chats; one that is open stays open (GameUI.resetSnapWindowSizes keeps the flag).
    for (const [win, y] of [[2, 35], [3, 145], [4, 255]] as const) checkBox(ctx, `step 7: floaty chat window ${win} is back at its default place and size`, m.win[win], { x: 0, y, w: 250, h: 104 });
    await picture(ctx, page, 'b16-after-reset');
    await assess(ctx, page);
    m = await measure(page);
    checkBox(ctx, 'step 7: the assess window is back at 310x400', m.win[7], { w: 310, h: 400 });
    // The options are sent only when a shared setting changes, so whatever the logins, resizes and the reset since step 4 might
    // have put into the live copy shows only after another save.
    const again = `${RENAMED} 2`;
    await renameTab(ctx, page, 4, again);
    await logOut(ctx, page);
    const renamed = desktopTitle(fromHex(blobHex(id)), 5);
    ctx.check('step 7: a rename after the reset saved the options', renamed === again, `window 5 is named ${q(renamed ?? null)}`);
    const after = record(id);
    const reset = parseRecord(after);
    const kept = Object.entries(reset?.rects ?? {}).filter(([, v]) => v.x !== undefined || v.y !== undefined || v.w !== undefined || v.h !== undefined);
    const wantDocks = (JSON.parse(serializeUiLayout(defaultLayout())) as WebRecord).windows;
    ctx.check('step 7: the stored record is the reset one: default docks, no places or sizes', reset !== null && kept.length === 0 && q(reset.windows) === q(wantDocks), after ?? 'nothing stored');
    checkDesktop(ctx, db, 'step 7, after the second options save', id);

    // Step 10: after a reset one drag gives the panels window a stored place and no size; it still opens on its dock.
    await logIn(ctx, page, url, name, SIZES.first);
    await openPanel(ctx, page, 'inventory');
    const p = (await measure(page)).win[9]!;
    await drag(ctx, page, 9, { x: p.x + p.w / 2, y: p.y + 2 }, { x: -p.x, y: 800 - p.h - p.y });
    m = await measure(page);
    checkBox(ctx, 'step 10: the panels window is dragged into the bottom left corner', m.win[9], { x: 0, y: 800 - 372, h: 372 });
    await logOut(ctx, page);
    const cornered = parseRecord(record(id));
    const nine = cornered?.rects['9'];
    ctx.check('step 10: the record holds a place and no size for the panels window', nine?.x !== undefined && nine.y !== undefined && nine.w === undefined && nine.h === undefined, q(nine ?? null));
    ctx.check('step 10: the record docks it to the bottom left', cornered?.windows['9']?.['h'] === 'left' && cornered.windows['9']['v'] === 'bottom', q(cornered?.windows['9'] ?? null));
    await logIn(ctx, page, url, name, SIZES.large);
    await openPanel(ctx, page, 'inventory');
    m = await measure(page);
    checkBox(ctx, 'step 10: at 1900x1050 it opens in that corner', m.win[9], { x: 0, y: 1050 - 372, h: 372 });
    await picture(ctx, page, 'b16-cornered-panels-1900x1050');
    await logOut(ctx, page);
    checkDesktop(ctx, db, 'step 10', id);

    // Step 11: a game event while a resize handle is held must not throw the resize away.
    const mode = (): Promise<string> => js<string>(page, `'combat mode ' + window.__ac.gameUI.hud.combatMode`);
    const bar = async (): Promise<string> => ((await measure(page)).win[13] ? 'power bar shown' : 'power bar hidden');
    for (const [label, key, event, by] of [
      ['step 11, combat key while a chat is resized', '`', mode, { x: 100, y: 50 }],
      ['step 11, jump key while a chat is resized', ' ', bar, { x: 30, y: 40 }],
    ] as const) {
      await logIn(ctx, page, url, name, SIZES.first);
      const chat = (await measure(page)).win[4];
      must(ctx, chat, `${label}: the chat left open is open at login`, 'window 4 is not shown');
      const held = await resizeThroughKey(ctx, page, label, 4, { x: chat.x + chat.w - 2, y: chat.y + chat.h - 2 }, by, key, event);
      if (key === '`') { await page.keyboard.press('`'); await rest(page); } // back to peace
      await logOut(ctx, page);
      const r = parseRecord(record(id))?.rects['4'];
      ctx.check(`${label}: the record stores the new size`, r?.w === held.w && r.h === held.h, `held ${held.w}x${held.h}, stored ${q(r ?? null)}`);
    }
    checkDesktop(ctx, db, 'step 11', id);
  },
};
