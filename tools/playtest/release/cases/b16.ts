/**
 * B-16: the web client's window layout, in a real browser. A plain character is given a 1920x1080 desktop layout straight in the realm's
 * database, then logs in at several browser sizes: windows fit (no taller than 95%), real mouse drags move, resize and dock them, the
 * web layout is stored as record v2 on the server, docked windows stay flush in other sizes, /resetui puts all back, and the desktop
 * client's saved layout never changes. It needs the private realm (tools/playtest/realm) and a server with record v2.
 * It opens its own pages (the runner's have no mouse and one size), after the server restart that follows the database write.
 */
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { drawOneFrame } from '../../../lib/draw-one-frame.ts';
import { enterWorld, gameUrl, ownFilesBootParams, redactSecrets, REPO, waitForWorld } from '../../../lib/game-session.ts';
import { defaultLayout, serializeUiLayout } from '../../../../packages/renderer/src/dreamweave/ui/snap/snapModel.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { playtestUrlParams } from '../../session.ts';
import { readReady, READY_ENV, type ReadyCharacter } from '../ready.ts';
import { picturesDir } from '../web.ts';
import { boxProblem, desktopBlob, desktopDiffs, DESKTOP, fitProblem, flushProblem, fromHex, maxHeight, parseRecord, show, toHex, type Box, type WebRecord } from '../window-layout.ts';

const LAYOUT_PROPERTY = 9045;
const SIZES = { first: { width: 1500, height: 800 }, small: { width: 1100, height: 650 }, large: { width: 1900, height: 1050 }, shrunk: { width: 900, height: 620 } };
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

/** One statement on the realm's own private MySQL; never anything else (the shell opens only that instance). */
function sql(statement: string): string {
  return execFileSync(process.env.AC_REALM_MYSQL!, ['ace_shard', '-N', '-B', '--raw', '-e', statement], { encoding: 'utf8' }).trim();
}

const blobHex = (id: number): string => sql(`SELECT HEX(gameplay_Options) FROM \`character\` WHERE id=${id}`);
const record = (id: number): string | null => sql(`SELECT value FROM biota_properties_string WHERE object_Id=${id} AND type=${LAYOUT_PROPERTY}`) || null;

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

async function inWorld(page: Page, ctx: CaseContext, label: string): Promise<void> {
  ctx.require(await until(page, LOADED, 60_000), `${label}: the web layout never loaded`);
  await rest(page, 3000);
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
  await rest(page, 5000); // the server writes the character and its properties after the logout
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

/** A real press, move and release of the browser's mouse. */
async function drag(page: Page, from: { x: number; y: number }, by: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + by.x / 2, from.y + by.y / 2, { steps: 5 });
  await page.mouse.move(from.x + by.x, from.y + by.y, { steps: 5 });
  await page.mouse.up();
  await rest(page);
}

/** A real click in the middle of the first shown match. */
async function clickOn(ctx: CaseContext, page: Page, selector: string, button: 'left' | 'right' = 'left'): Promise<void> {
  const at = await js<{ x: number; y: number } | null>(page, `(() => { for (const e of document.querySelectorAll(${q(selector)})) { const b = e.getBoundingClientRect(); if (b.width > 0 && b.height > 0 && getComputedStyle(e).visibility !== 'hidden') return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; } return null; })()`);
  ctx.require(at, `nothing shown to click for ${selector}`);
  await page.mouse.click(at.x, at.y, { button });
  await rest(page);
}

/** Open a docked floaty chat the player's way: right click its tab, press Pop out. */
async function popOut(ctx: CaseContext, page: Page, tab: number, windowId: number): Promise<Box> {
  await clickOn(ctx, page, `[data-chat-tab="${tab}"]`, 'right');
  await clickOn(ctx, page, '[data-chat-popup-pop="pop-out"]');
  const box = (await measure(page)).win[windowId];
  ctx.require(box, `floaty chat window ${windowId} did not open from its tab`);
  return box;
}

/** Where a floaty chat is grabbed: its title bar, under the resize edge and left of the title's controls. */
const titleOf = (b: Box): { x: number; y: number } => ({ x: b.x + 40, y: b.y + 14 });

async function picture(ctx: CaseContext, page: Page, name: string): Promise<void> {
  const dir = picturesDir(process.argv, REPO);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.png`);
  try { await drawOneFrame(page).catch(() => false); await page.screenshot({ path, timeout: 20_000 }); ctx.log(`  picture ${path} (${statSync(path).size} bytes)`); } catch (e) { ctx.log(`  no picture ${name}: ${(e as Error).message}`); }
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

function checkDesktop(ctx: CaseContext, step: string, id: number): void {
  const hex = blobHex(id);
  const diffs = hex ? desktopDiffs(fromHex(hex)) : ['the column is empty'];
  const same = hex.toLowerCase() === toHex(desktopBlob());
  ctx.check(`${step}: the desktop layout is as given, every x, y, w, h and visible of ${Object.keys(DESKTOP).length} windows`, diffs.length === 0,
    diffs.length === 0 ? `equal${same ? ', and the column is byte for byte the bytes written' : `; the column's bytes differ (now ${hex.length / 2} bytes)`}` : diffs.slice(0, 8).join('; '));
}

function checkUnchanged(ctx: CaseContext, step: string, before: string, id: number): void {
  const now = record(id);
  ctx.check(`${step}: the stored web layout is unchanged byte for byte`, now === before,
    now === before ? `${Buffer.byteLength(before)} bytes, equal` : `was ${before} now ${now}`);
}

export const b16: ReleaseCase = {
  id: 'B-16',
  title: 'Web window layout: fit, own layout on the server, docks, desktop layout untouched',
  needs: {},
  timeLimitS: 1200,
  async run(ctx: CaseContext) {
    ctx.require(process.env.AC_REALM_MYSQL && process.env.AC_REALM_CONTROL && process.env.AC_BASE && process.env.AC_BRIDGE, 'this case writes to the database: it runs only inside the private realm (tools/playtest/realm/realm.ts run)');
    const ready = readReady(process.env[READY_ENV], (p) => readFileSync(p, 'utf8'));
    const plain = ready.find((c) => c.key === 'plain275');
    const staff = ready.find((c) => c.key === 'admin1');
    ctx.require(plain && staff, 'the realm names no plain275 and admin1');
    const attach = process.env.AC_ATTACH || undefined;

    // Step 1: the desktop layout, written while nobody is logged in, then a restart so the server reads it.
    const id = Number(sql(`SELECT id FROM \`character\` WHERE name=${lit(plain.name)} AND is_Deleted=0`));
    ctx.require(Number.isInteger(id) && id > 0, `no character ${plain.name} in the database`);
    const write = (): void => {
      sql(`UPDATE \`character\` SET gameplay_Options=X'${toHex(desktopBlob())}' WHERE id=${id}`);
      sql(`DELETE FROM biota_properties_string WHERE object_Id=${id} AND type=${LAYOUT_PROPERTY}`);
    };
    write();
    const restart = spawnSync('node_modules/.bin/tsx', ['tools/playtest/realm/realm.ts', 'restart'], { cwd: REPO, encoding: 'utf8', timeout: 300_000 });
    ctx.require(restart.status === 0, `the server did not restart: ${redactSecrets(String(restart.stderr)).slice(-300)}`);
    ctx.require(blobHex(id).toLowerCase() === toHex(desktopBlob()) && record(id) === null, 'after the restart the database does not hold the layout written');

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
        await s.page.close().catch(() => undefined);
        await s.browser.close().catch(() => undefined);
      }
    });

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
    checkBox(ctx, 'step 2: the assess window takes the desktop size, shrunk', m.win[7], { w: 600, h: maxHeight(800) });
    await picture(ctx, page, 'b16-1500x800');

    // Step 3: real mouse. Panels shrunk by the bottom edge.
    const panels = m.win[9]!;
    await drag(page, { x: panels.x + panels.w / 2, y: panels.y + panels.h - 2 }, { x: 0, y: 680 - panels.h });
    m = await measure(page);
    checkBox(ctx, 'step 3: the bottom edge shrinks the panels window to 680', m.win[9], { h: 680, w: 310, y: 0 });
    // The assess window: moved by its title, then sized by its lower right corner.
    const title = await js<{ x: number; y: number } | null>(page, `(() => { const e = window.__ac.gameUI.examinePanel.querySelector('[data-element-id="0x1000012d"]'); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
    ctx.require(title, 'the assess window has no title element');
    const before = m.win[7]!;
    await drag(page, title, { x: 300 - before.x, y: 20 - before.y });
    m = await measure(page);
    checkBox(ctx, 'step 3: the title moves the assess window and keeps its size', m.win[7], { x: 300, y: 20, w: before.w, h: before.h });
    const a = m.win[7]!;
    await drag(page, { x: a.x + a.w - 2, y: a.y + a.h - 2 }, { x: 460 - a.w, y: 690 - a.h });
    m = await measure(page);
    checkBox(ctx, 'step 3: the lower right corner sizes the assess window', m.win[7], { x: 300, y: 20, w: 460, h: 690 });
    await clickOn(ctx, page, '[data-element-id="0x100005f3"]');
    ctx.require(await until(page, '!window.__ac.gameUI.examinePanel'), 'the assess window did not close');
    await assess(ctx, page);
    m = await measure(page);
    checkBox(ctx, 'step 3: opened again, the assess window has the size and place it was given', m.win[7], { x: 300, y: 20, w: 460, h: 690 });
    await clickOn(ctx, page, '[data-element-id="0x100005f3"]');
    ctx.require(await until(page, '!window.__ac.gameUI.examinePanel'), 'the assess window did not close');
    // A floaty chat to a free spot.
    m = await measure(page);
    const two = m.win[2]!;
    await drag(page, titleOf(two), { x: 480 - two.x, y: 180 - two.y });
    m = await measure(page);
    checkBox(ctx, 'step 3: the floaty chat is dragged to a free spot', m.win[2], { x: 480, y: 180, w: 350, h: 160 });
    // The closed chat is opened and docked to the bottom edge; another is docked onto the main chat.
    const three = await popOut(ctx, page, 2, 3);
    await drag(page, titleOf(three), { x: 760 - three.x, y: 800 - three.h - 4 - three.y });
    m = await measure(page);
    checkBox(ctx, 'step 3: the opened chat snaps to the bottom edge', m.win[3], { x: 760, y: 800 - three.h });
    const four = await popOut(ctx, page, 3, 4);
    const main = (await measure(page)).win[8]!;
    await drag(page, titleOf(four), { x: main.x + 4 - four.x, y: main.y - four.h - 4 - four.y });
    m = await measure(page);
    checkBox(ctx, 'step 3: a second chat snaps onto the main chat', m.win[4], { x: main.x, y: main.y - four.h });
    await picture(ctx, page, 'b16-1500x800-after-drags');
    m = await measure(page);
    const sizes = { two: m.win[2]!, three: m.win[3]!, four: m.win[4]! };

    // Step 4: log out, read the database.
    await logOut(ctx, page);
    checkDesktop(ctx, 'step 4', id);
    const stored = record(id);
    const rec: WebRecord | null = parseRecord(stored);
    ctx.check('step 4: property 9045 holds a v2 record', rec !== null, stored ?? 'nothing stored');
    ctx.require(stored && rec, 'no v2 record: nothing later can be judged');
    const has = (label: string, got: unknown, want: Record<string, unknown>): void => {
      const o = (got ?? {}) as Record<string, unknown>;
      ctx.check(`step 4: the record holds ${label}`, Object.entries(want).every(([k, v]) => o[k] === v), `${q(got)} (expected ${q(want)})`);
    };
    has('the panels height', rec.rects['9'], { w: 310, h: 680 });
    has('the assess place and size', rec.rects['7'], { x: 300, y: 20, w: 460, h: 690 });
    has('the dragged chat', rec.rects['2'], { x: 480, y: 180, w: 350, h: 160, open: true });
    has('the opened chat', rec.rects['3'], { open: true });
    has('the second opened chat', rec.rects['4'], { open: true });
    has('the bottom dock', rec.windows['3'], { v: 'bottom', dy: 0 });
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
      checkBox(ctx, `step 5 ${label}: the assess window is drawn at 460x${Math.min(690, cap)} of the chosen 460x690`, m.win[7], { w: 460, h: Math.min(690, cap) });
      checkBox(ctx, `step 5 ${label}: the dragged chat keeps its size`, m.win[2], { w: sizes.two.w, h: sizes.two.h });
      await picture(ctx, page, `b16-${label}`);
      await logOut(ctx, page);
      checkUnchanged(ctx, `step 5 ${label}`, stored, id);
      checkDesktop(ctx, `step 5 ${label}`, id);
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
      checkBox(ctx, `${step}: assess 460x${Math.min(690, cap)}`, m.win[7], { w: 460, h: Math.min(690, cap) });
      if (label === 'small') await picture(ctx, page, 'b16-resized-900x620');
    }
    await logOut(ctx, page);
    checkUnchanged(ctx, 'step 6', stored, id);
    checkDesktop(ctx, 'step 6', id);

    // Step 7: /resetui, with a second character standing by.
    const other = await enterWorld({ url: urlFor(staff), attach, viewport: { width: 1280, height: 720 }, timeoutMs: 240_000 });
    opened.push(other);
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
    const marker = `layout check ${Date.now() % 100000}`;
    let since = await mark(other.page);
    await say(marker);
    const near = await until(other.page, `window.__acAgent.events(${since}).some((e) => e.type === 'chat' && e.text.includes(${q(marker)}))`, 15_000);
    ctx.check('step 7 control: the bystander hears a line typed in this chat', near, near ? `it heard "${marker}"` : (await heard(other.page, since)).slice(-3).join(' | ') || 'nothing');
    since = await mark(other.page);
    const mine = await mark(page);
    const logAt = statSync(process.env.AC_REALM_LOG!).size;
    await say('/resetui');
    const DONE = 'Window layout reset.';
    const shown = await until(page, `window.__acAgent.events(${mine}).some((e) => e.type === 'chat' && e.text.includes(${q(DONE)})) || document.body.innerText.includes(${q(DONE)}) || !!document.querySelector('[data-ac-text*="Window layout reset"]')`, 8000);
    const own = (await heard(page, mine)).join(' | ');
    ctx.check('step 7: the line "Window layout reset." shows', shown, own || 'no chat line');
    await rest(page, 4000);
    const theirs = await heard(other.page, since);
    const leaked = theirs.filter((t) => /resetui|window layout/i.test(t));
    const logged = readFileSync(process.env.AC_REALM_LOG!).subarray(logAt).toString('utf8').split('\n').filter((l) => /resetui/i.test(l));
    const heardNothing = `bystander lines since: ${theirs.length}, of them about the reset: ${leaked.length}; server log lines naming resetui: ${logged.length}`;
    if (!near) ctx.skip('step 7: other players are sent nothing', `the bystander did not hear the control line, so its silence says nothing; ${heardNothing}`);
    else ctx.check('step 7: other players are sent nothing', leaked.length === 0 && logged.length === 0, heardNothing);

    m = await measure(page);
    checkFit(ctx, 'step 7', m, [9, 8, 10, 14]);
    checkBox(ctx, 'step 7: the main chat is back bottom left at 410x100', m.win[8], { x: 0, y: 800 - 100, w: 410, h: 100 });
    checkBox(ctx, 'step 7: the toolbar is back bottom right', m.win[10], { x: 1500 - 310, y: 700, w: 310, h: 100 });
    checkBox(ctx, 'step 7: the panels window is back on the toolbar at its authored height', m.win[9], { x: 1500 - 310, y: 700 - 372, w: 310, h: 372 });
    checkBox(ctx, 'step 7: the radar is back top right', m.win[14], { x: m.win[14] ? 1500 - m.win[14].w : 0, y: 0 });
    ctx.check('step 7: the floaty chats are closed', !m.win[2] && !m.win[3] && !m.win[4], `2=${show(m.win[2])}; 3=${show(m.win[3])}; 4=${show(m.win[4])}`);
    await picture(ctx, page, 'b16-after-reset');
    await assess(ctx, page);
    m = await measure(page);
    checkBox(ctx, 'step 7: the assess window is back at 310x400', m.win[7], { w: 310, h: 400 });
    await logOut(ctx, page);
    const after = record(id);
    const reset = parseRecord(after);
    const kept = Object.entries(reset?.rects ?? {}).filter(([, v]) => v.x !== undefined || v.y !== undefined || v.w !== undefined || v.h !== undefined);
    const wantDocks = (JSON.parse(serializeUiLayout(defaultLayout())) as WebRecord).windows;
    ctx.check('step 7: the stored record is the reset one: default docks, no places or sizes', reset !== null && kept.length === 0 && q(reset.windows) === q(wantDocks), after ?? 'nothing stored');
    checkDesktop(ctx, 'step 7', id);
  },
};
