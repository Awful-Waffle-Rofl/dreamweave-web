/**
 * What the two RynthLink live tools read from the page and do there as the player: chat, objects, the pack, Auto Play
 * and Rynth's icon in the status strip. No state of its own.
 */
import type { Page } from 'playwright';

export const ev = <T>(page: Page, js: string): Promise<T> => page.evaluate(js) as Promise<T>;
export const sleep = (page: Page, ms: number): Promise<void> => page.waitForTimeout(ms);
/** Whether `ok` came true within `ms`. */
export async function until(page: Page, ok: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await ok()) return true; await sleep(page, 150); }
  return ok();
}
export const chat = (page: Page, line: string): Promise<void> => ev(page, `window.acDebug.sendChat(${JSON.stringify(line)})`);
/** How often `text` is on the page, whatever the chat window's line wrapping did to its spaces. */
export const lineCount = (page: Page, text: string): Promise<number> =>
  ev(page, `document.body.textContent.replace(/\\s/g, '').split(${JSON.stringify(text.replace(/\s/g, ''))}).length - 1`);
/** Chat lines holding `text`, the hover text of Rynth's icon left out. */
export const chatCount = async (page: Page, text: string): Promise<number> => (await lineCount(page, text))
  - (await ev<number>(page, `[...document.querySelectorAll('[data-ac-tooltip-for="hud-indicator-rynth"]')].filter((e) => e.textContent.replace(/\\s/g, '').includes(${JSON.stringify(text.replace(/\s/g, ''))})).length`));
/** Sends a command and waits for the server to answer it with `answer`: whether it did. */
export async function answered(page: Page, command: string, answer: string): Promise<boolean> {
  const before = await lineCount(page, answer);
  await chat(page, command);
  return until(page, async () => (await lineCount(page, answer)) > before, 5000);
}

/** Chrome's names for a page reaching a program on this computer, newest first. */
const NETWORK_PERMISSIONS = ['loopback-network', 'local-network-access'];
/** What the browser says of each name for this page: granted, prompt, denied, or that it does not know the name. */
export const permissionStates = (page: Page): Promise<Record<string, string>> => ev(page, `(async () => { const out = {};
  for (const name of ${JSON.stringify(NETWORK_PERMISSIONS)}) { try { out[name] = (await navigator.permissions.query({ name })).state; } catch { out[name] = 'unknown name'; } }
  return out; })()`);
/** Gives this origin what a player who chose Allow has (the connector retries only then), and returns the browser's word. */
export async function allowLocalNetwork(page: Page, pageUrl: string): Promise<Record<string, string>> {
  await page.context().grantPermissions(['local-network-access'], { origin: new URL(pageUrl).origin });
  return permissionStates(page);
}
export const objects = (page: Page): Promise<Array<{ guid: number; type: number; name: string }>> =>
  ev(page, 'window.acDebug.getObjects().map((o) => ({ guid: o.guid >>> 0, type: o.type, name: String(o.name) }))');
export const carried = (page: Page): Promise<Array<{ guid: number; name: string }>> =>
  ev(page, 'window.__ac.playerState.inventory.getAll().map((i) => ({ guid: i.id >>> 0, name: String(i.name) }))');
export const worn = (page: Page): Promise<string[]> => ev(page, 'window.__ac.playerState.equipment.getAll().map((i) => String(i.name))');

export const autoPressed = (page: Page): Promise<string | null> => ev(page, "(() => { const e = document.querySelector('.dwap-auto'); return e ? e.getAttribute('aria-pressed') : null; })()");
export const zone = (page: Page): Promise<string | null> => ev(page, 'window.__ac.autoPlayZone ? String(window.__ac.autoPlayZone()) : null');
export const autoRunHook = (page: Page, on: boolean): Promise<unknown> => ev(page, `window.__ac.autoPlayRun ? window.__ac.autoPlayRun(${on}, false) : 'no hook'`);

/** Rynth's icon in the status strip, the one control of the Connect Rynth setting. */
export const rynthIcon = (page: Page) => page.locator('#hud-indicator-rynth');
/**
 * Clicks a control of the page, the pointer taken there first. Left on a Rynth window over a docked window, Rynth's canvas
 * takes the pointer all over the page, and Playwright's own hit test would wait on the control without moving the mouse.
 */
export async function pointAndClick(page: Page, target: ReturnType<Page['locator']>, options?: { button?: 'left' | 'right' }): Promise<void> {
  const box = await target.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(page, 200);
  }
  await target.click(options);
}
export const clickIcon = (page: Page, options?: { button?: 'left' | 'right' }): Promise<void> => pointAndClick(page, rynthIcon(page), options);
/** What the link is doing: the first line of the icon's hover text, shown or not. */
export const iconStatus = (page: Page): Promise<string> => ev(page, `(() => { const text = document.getElementById('hud-indicator-rynth')?.dataset.acTooltipText;
  if (!text) throw new Error('no Rynth icon with a hover text on the page');
  return text.split('\\n')[0]; })()`);
/** Yes or No on the client's own question. */
export const answerDialog = (page: Page, yes: boolean): Promise<void> => page.locator('.ac-dialog-button').nth(yes ? 0 : 1).click();
