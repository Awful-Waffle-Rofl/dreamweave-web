/**
 * Step U of tools/rynthlink-real.ts: Rynth's own windows over the game, in a real browser with the real Rynth
 * (docs/superpowers/specs/2026-12-28-rynth-windows.md). Where a window is comes from the pictures on the wire, and what
 * Rynth heard from the input frames beside them; what the game heard comes from the page.
 */
import type { Page } from 'playwright';
import { clickIcon, ev, pointAndClick, iconStatus, sleep, until } from './rynthlink-page.ts';
import { round, verdictOf, type StepResult } from './rynthlink-live-lib.ts';

export const UI = { view: 0x08, input: 0x09, texture: 0xb0, frame: 0xb1 } as const;
export interface Rect { x: number; y: number; w: number; h: number }

/** The bounds of each list of a UI_FRAME, in the picture's own pixels: ImGui draws a window as one list. */
export function pictureRects(body: Uint8Array): Rect[] {
  const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const out: Rect[] = [];
  let at = 9;
  for (let n = v.getUint32(5, true); n > 0; n--) {
    const [vertices, indices, commands] = [v.getUint32(at, true), v.getUint32(at + 4, true), v.getUint32(at + 8, true)];
    at += 12;
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < vertices; i++, at += 20) {
      const x = v.getFloat32(at, true), y = v.getFloat32(at + 4, true);
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    at += indices * 2 + commands * 36;
    if (vertices) out.push({ x: left, y: top, w: right - left, h: bottom - top });
  }
  return out;
}

/** The mouse buttons in a UI_INPUT body, down and up, but for those outside Rynth's area: they say "clicked elsewhere". */
export function buttonsIn(body: Uint8Array): number {
  const size: Record<number, number> = { 1: 9, 2: 3, 3: 9, 4: 4, 5: 5, 6: 1 };
  const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let n = 0;
  let inside = true;
  for (let at = 0; at < body.length; at += size[body[at]] ?? body.length) {
    if (body[at] === 1) inside = v.getFloat32(at + 1, true) >= 0;
    if (body[at] === 2 && inside) n++;
  }
  return n;
}

export interface WindowsSeen {
  /** Windows drawn at the start, and the size of the one used. */
  windows: number;
  dragged: { movedX: number; movedY: number; gamePresses: number; rynthButtons: number };
  beside: { gamePresses: number; rynthButtons: number };
  /** A press on a Rynth window lying over a window of ours that stays on screen (the chat), and whether that window saw the pointer. */
  overDocked: { gamePresses: number; rynthButtons: number; panelPresses: number; shielded: boolean };
  /** The same over the Quests window, which is on the body and not in the HUD. */
  overQuests: { gamePresses: number; rynthButtons: number; panelPresses: number; shielded: boolean };
  /** A press where a window the player opened (the inventory) lies over a Rynth window. */
  underOurs: { gamePresses: number; rynthButtons: number };
  hidden: { drawn: boolean; pictures: number; gamePresses: number; rynthButtons: number };
  shownAgain: { drawn: boolean; pictures: number };
  /** Read once character select is on the screen. */
  atSelect: { reached: boolean; drawn: boolean };
  nextLogin: { drawn: boolean; pictures: number; status: string };
  pageErrors: number;
}
export const DRAG = { x: 90, y: 60 };

export function windowsVerdict(s: WindowsSeen): StepResult['verdict'] {
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= 3;
  return verdictOf(s.windows > 0
    && near(s.dragged.movedX, DRAG.x) && near(s.dragged.movedY, DRAG.y) && s.dragged.gamePresses === 0 && s.dragged.rynthButtons === 2
    && s.beside.gamePresses === 1 && s.beside.rynthButtons === 0
    && [s.overDocked, s.overQuests].every((o) => o.gamePresses === 0 && o.rynthButtons === 2 && o.panelPresses === 0 && o.shielded)
    && s.underOurs.gamePresses === 0 && s.underOurs.rynthButtons === 0
    && !s.hidden.drawn && s.hidden.pictures === 0 && s.hidden.gamePresses === 1 && s.hidden.rynthButtons === 0
    && s.shownAgain.drawn && s.shownAgain.pictures > 0
    && s.atSelect.reached && !s.atSelect.drawn && s.nextLogin.drawn && s.nextLogin.pictures > 0 && s.nextLogin.status === 'Connected.'
    && s.pageErrors === 0);
}

/** What the tool's own ear on the link has: every frame's type and direction, and the bodies of the windows' frames. */
export interface WindowsEar { fromPage: boolean; type: number; body: Uint8Array }

export interface WindowsRig {
  heard: readonly WindowsEar[];
  pageErrors(): number;
  /** Out to character select, `atSelect` there, and into the world again. */
  relog(atSelect: () => Promise<void>): Promise<void>;
  screenshot(name: string): Promise<void>;
  log(line: string): void;
}

/** Where a window is taken hold of: the middle of its title bar. */
export const gripOf = (r: Rect): { x: number; y: number } => ({ x: r.x + r.w / 2, y: r.y + 10 });
/**
 * The window to drag. Its grip is free of our own windows where it stands and where DRAG puts it (it is taken again there), and
 * no window of Rynth's lies over it: a later one in the picture is on top. Null when there is none.
 */
export async function windowToDrag(windows: readonly Rect[], free: (x: number, y: number) => Promise<boolean>): Promise<Rect | null> {
  for (const [i, r] of windows.entries()) {
    const g = gripOf(r);
    if (windows.slice(i + 1).some((o) => g.x >= o.x && g.x < o.x + o.w && g.y >= o.y && g.y < o.y + o.h)) continue;
    if (await free(g.x, g.y) && await free(g.x + DRAG.x, g.y + DRAG.y)) return r;
  }
  return null;
}

/** A point where a window of Rynth's and one of ours both are, by the left edge of what they share; null when they are apart. */
export function pointInBoth(a: Rect, b: Rect): { x: number; y: number } | null {
  const left = Math.max(a.x, b.x), top = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.w, b.x + b.w) - left, height = Math.min(a.y + a.h, b.y + b.h) - top;
  return width >= 2 && height >= 2 ? { x: left + Math.min(6, width / 2), y: top + height / 2 } : null;
}

const CANVAS = '#rynth-windows canvas';
const drawn = (page: Page): Promise<boolean> => ev(page, `(() => { const c = document.querySelector('${CANVAS}'); return !!c && c.getClientRects().length > 0; })()`);
/** Counts the presses that reach the world's canvas. */
const COUNT_PRESSES = `(() => { if (window.__rlPresses !== undefined) return; window.__rlPresses = 0;
  document.getElementById('game-canvas').addEventListener('mousedown', () => { window.__rlPresses++; }); })()`;
const presses = (page: Page): Promise<number> => ev(page, 'window.__rlPresses');
/** Whether no window of ours is at the point. Looks past Rynth's canvas, which takes the pointer while it rests over a docked window. */
const topIsWorld = (page: Page, x: number, y: number): Promise<boolean> => ev(page, `document.elementsFromPoint(${x}, ${y}).find((el) => el !== document.querySelector('${CANVAS}'))?.id === 'game-canvas'`);

export async function lookAtWindows(page: Page, rig: WindowsRig): Promise<{ seen: WindowsSeen; cost: Record<string, unknown> }> {
  const errorsFrom = rig.pageErrors();
  await ev(page, COUNT_PRESSES);
  const mark = (): number => rig.heard.length;
  const since = (from: number, type: number): WindowsEar[] => rig.heard.slice(from).filter((f) => f.type === type);
  const buttons = (from: number): number => since(from, UI.input).reduce((n, f) => n + buttonsIn(f.body), 0);
  /** The windows of the newest picture, in the page's own pixels. */
  const windows = async (): Promise<Rect[]> => {
    const picture = rig.heard.filter((f) => f.type === UI.frame).at(-1);
    const view = rig.heard.filter((f) => f.type === UI.view && f.body[12] === 1).at(-1);
    if (!picture || !view) return [];
    const scale = (await ev<number>(page, 'innerWidth')) / new DataView(view.body.buffer, view.body.byteOffset).getFloat32(0, true);
    return pictureRects(picture.body).map((r) => ({ x: r.x * scale, y: r.y * scale, w: r.w * scale, h: r.h * scale })).filter((r) => r.w > 60 && r.h > 40);
  };
  const drag = async (from: { x: number; y: number }, by: { x: number; y: number }): Promise<void> => {
    await page.mouse.move(from.x, from.y);
    await sleep(page, 300); // Rynth says the pointer is over its window
    await page.mouse.down();
    await sleep(page, 100);
    await page.mouse.move(from.x + by.x, from.y + by.y, { steps: 12 });
    await sleep(page, 200);
    await page.mouse.up();
    await sleep(page, 500);
  };
  const click = async (x: number, y: number): Promise<{ gamePresses: number; rynthButtons: number }> => {
    const [from, before] = [mark(), await presses(page)];
    await page.mouse.move(x, y);
    await sleep(page, 300);
    await page.mouse.down();
    await sleep(page, 60);
    await page.mouse.up();
    await sleep(page, 400);
    return { gamePresses: (await presses(page)) - before, rynthButtons: buttons(from) };
  };

  if (!(await until(page, async () => (await windows()).length > 0, 15_000))) {
    await rig.screenshot('windows-0-none.png');
    const kinds = Object.entries(UI).map(([name, type]) => `${name} ${rig.heard.filter((f) => f.type === type).length}`).join(', ');
    const pictures = rig.heard.filter((f) => f.type === UI.frame && f.body.length >= 9);
    const views = rig.heard.filter((f) => f.type === UI.view).slice(-3).map((f) => { const v = new DataView(f.body.buffer, f.body.byteOffset); return `${v.getFloat32(0, true)}x${v.getFloat32(4, true)}@${v.getFloat32(8, true)} ${f.body[12]}`; });
    throw new Error(`Rynth drew no window; heard ${kinds}; views ${views.join(' | ')}; drawn ${await drawn(page)}; lists ${pictures.slice(-3).map((f) => pictureRects(f.body).map((x) => `${Math.round(x.w)}x${Math.round(x.h)}`).join(',') || 'none').join(' | ')}`);
  }
  await sleep(page, 1500);
  const first = await windows();
  await rig.screenshot('windows-1.png');
  const before = await windowToDrag(first, (x, y) => topIsWorld(page, x, y));
  if (!before) throw new Error('no window of Rynth has a title bar that is free before and after the drag');
  const grip = gripOf;
  /** The same window now: a pressed window moves to the end of the picture, so it is known by its size. */
  const now = async (): Promise<Rect> => {
    const same = (await windows()).filter((r) => Math.abs(r.w - before.w) <= 4 && Math.abs(r.h - before.h) <= 4);
    if (same.length !== 1) throw new Error(`${same.length} windows have the size of the one used`);
    return same[0];
  };
  rig.log(`Rynth's windows: ${first.map((r) => [r.x, r.y, r.w, r.h].map(Math.round).join(',')).join(' | ')}`);

  let [from, pressesFrom] = [mark(), await presses(page)];
  await drag(grip(before), DRAG);
  const after = await now();
  const dragged = { movedX: round(after.x - before.x, 1), movedY: round(after.y - before.y, 1), gamePresses: (await presses(page)) - pressesFrom, rynthButtons: buttons(from) };

  // Beside: a free spot of the world outside every window of Rynth's.
  const all = await windows();
  let free: { x: number; y: number } | null = null;
  const size = await ev<{ w: number; h: number }>(page, '({ w: innerWidth, h: innerHeight })');
  for (let y = 60; y < size.h - 60 && !free; y += 40) {
    for (let x = 60; x < size.w - 60 && !free; x += 40) {
      if (!all.some((r) => x > r.x - 20 && x < r.x + r.w + 20 && y > r.y - 20 && y < r.y + r.h + 20) && await topIsWorld(page, x, y)) free = { x, y };
    }
  }
  if (!free) throw new Error('no free spot of the world');
  const beside = await click(free.x, free.y);

  const rectOf = (selector: string): Promise<Rect> => ev(page, `(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
  const topIsRynth = (p: { x: number; y: number }): Promise<boolean> => ev(page, `document.elementFromPoint(${p.x}, ${p.y}) === document.querySelector('${CANVAS}')`);

  let held = after;
  let inventory = false;
  /** The window is pulled towards a window of ours, as far as Rynth lets it (it stays on the screen): where to press both. */
  const pullOver = async (selector: string): Promise<{ x: number; y: number }> => {
    const under = await rectOf(selector);
    await drag(grip(held), { x: under.x + under.w / 2 - grip(held).x, y: Math.min(under.y + 30, size.h - 5) - grip(held).y });
    held = await now();
    const at = pointInBoth(held, under);
    if (!at) throw new Error(`the window and ${selector} do not overlap`);
    return at;
  };
  const pressOver = async (selector: string, shot: string): Promise<WindowsSeen['overDocked']> => {
    const at = await pullOver(selector);
    await ev(page, `(() => { window.__rlPanelPresses = 0; document.querySelector('${selector}').addEventListener('pointerdown', () => { window.__rlPanelPresses++; }, true); })()`);
    await page.mouse.move(at.x, at.y);
    await sleep(page, 300);
    const shielded = await topIsRynth(at);
    await rig.screenshot(shot);
    const pressed = await click(at.x, at.y);
    return { ...pressed, panelPresses: await ev<number>(page, 'window.__rlPanelPresses'), shielded };
  };
  let overDocked: WindowsSeen['overDocked'], overQuests: WindowsSeen['overQuests'], underOurs: WindowsSeen['underOurs'];
  try {
    overDocked = await pressOver('#hud-chat', 'windows-2-over-chat.png');
    // The Quests window is opened from its HUD icon when the player has it closed.
    if (!(await ev<boolean>(page, `!!document.querySelector('#dw-quests-pins')?.getClientRects().length`))) {
      await pointAndClick(page, page.locator('.dwap-quests'));
      await sleep(page, 800);
    }
    overQuests = await pressOver('#dw-quests-pins', 'windows-2a-over-quests.png');

    // Under ours: the inventory is opened, the window pulled under it, and pressed where both are.
    await ev(page, 'window.__ac.gameUI.toggleInventory()');
    inventory = true;
    await sleep(page, 1000);
    const both = await pullOver('[data-panels-window-frame]');
    if (await topIsWorld(page, both.x, both.y) || await topIsRynth(both)) throw new Error('the window did not come to lie under the inventory');
    await rig.screenshot('windows-2b-under-inventory.png');
    underOurs = await click(both.x, both.y);
  } finally {
    // Also after a failure: the next step finds no inventory open and no window of Rynth's left over ours.
    await (async () => {
      if (inventory) {
        await ev(page, 'window.__ac.gameUI.toggleInventory()');
        await sleep(page, 500);
      }
      const there = await now();
      await drag(grip(there), { x: grip(before).x - grip(there).x, y: grip(before).y - grip(there).y });
    })().catch((e) => rig.log(`Rynth's window was not put back: ${e}`)); // the first failure is the one to tell
  }

  const cost = await costOf(page, rig);

  const spot = grip(await now());
  await clickIcon(page);
  await sleep(page, 500);
  from = mark();
  const hiddenClick = await click(spot.x, spot.y);
  await sleep(page, 2000);
  const hidden = { drawn: await drawn(page), pictures: since(from, UI.frame).length, ...hiddenClick };
  from = mark();
  await clickIcon(page);
  await until(page, () => since(from, UI.frame).length > 0, 5000);
  const shownAgain = { drawn: await drawn(page), pictures: since(from, UI.frame).length };

  let atSelect: WindowsSeen['atSelect'] = { reached: false, drawn: true };
  await rig.relog(async () => {
    // The logout plays for some seconds in the world first.
    const reached = await until(page, () => ev<boolean>(page, "window.__ac.gameUI.uiManager.currentScreen === 'character-select'"), 30_000);
    atSelect = { reached, drawn: await drawn(page) };
    await rig.screenshot('windows-3-character-select.png');
    from = mark();
  });
  await until(page, () => since(from, UI.frame).length > 0, 10_000);
  const nextLogin = { drawn: await drawn(page), pictures: since(from, UI.frame).length, status: await iconStatus(page) };
  await rig.screenshot('windows-4-next-login.png');

  return {
    seen: { windows: first.length, dragged, beside, overDocked, overQuests, underOurs, hidden, shownAgain, atSelect, nextLogin, pageErrors: rig.pageErrors() - errorsFrom },
    cost,
  };
}

/** Shown and hidden by turns, the pointer moving over the windows so that Rynth draws new pictures: what the page's thread spends a frame. */
async function costOf(page: Page, rig: WindowsRig, rounds = 4, blockMs = 4000): Promise<Record<string, unknown>> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const busy = async (): Promise<number> => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration')!.value * 1000;
  await ev(page, `(() => { if (window.__rlFrames !== undefined) return; window.__rlFrames = 0; const f = () => { window.__rlFrames++; requestAnimationFrame(f); }; requestAnimationFrame(f); })()`);
  const pictures = rig.heard.filter((f) => f.type === UI.frame);
  const r = pictureRects(pictures.at(-1)!.body)[0];
  const blocks: Array<{ shown: boolean; ms: number; fps: number; pictures: number }> = [];
  for (let i = 0; i < rounds * 2; i++) {
    const shown = i % 4 === 0 || i % 4 === 3; // on, off, off, on
    if (shown !== (await drawn(page))) { await clickIcon(page); await sleep(page, 700); }
    const [from, busyFrom, framesFrom, at] = [rig.heard.length, await busy(), await ev<number>(page, 'window.__rlFrames'), Date.now()];
    for (let n = 0; Date.now() - at < blockMs; n++) { await page.mouse.move(r.x + 20 + (n * 7) % Math.max(20, r.w - 40), r.y + 30 + (n * 5) % Math.max(20, r.h - 40)); await sleep(page, 40); }
    const frames = (await ev<number>(page, 'window.__rlFrames')) - framesFrom;
    blocks.push({ shown, ms: round(((await busy()) - busyFrom) / frames, 3), fps: round(frames / ((Date.now() - at) / 1000), 1), pictures: rig.heard.slice(from).filter((f) => f.type === UI.frame).length });
  }
  if (!(await drawn(page))) { await clickIcon(page); await sleep(page, 700); }
  await cdp.detach();
  const mean = (on: boolean): number => { const b = blocks.filter((x) => x.shown === on); return b.reduce((n, x) => n + x.ms, 0) / b.length; };
  return { mainThreadMsPerFrame: { shown: round(mean(true), 3), hidden: round(mean(false), 3), difference: round(mean(true) - mean(false), 3) }, largestPictureBytes: Math.max(...pictures.map((f) => f.body.length)), blocks };
}
