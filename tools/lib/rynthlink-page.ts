/**
 * What the two RynthLink live tools read from the page and do there as the player: chat, objects, the pack, Auto Play
 * and the Connect Rynth row. No state of its own.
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
/** Chat lines holding `text`, the Settings row's own status left out. */
export const chatCount = async (page: Page, text: string): Promise<number> => (await lineCount(page, text))
  - (await ev<number>(page, `[...document.querySelectorAll('.dw-rynth-status')].filter((e) => e.textContent.includes(${JSON.stringify(text)})).length`));
/** Sends a command and waits for the server to answer it with `answer`: whether it did. */
export async function answered(page: Page, command: string, answer: string): Promise<boolean> {
  const before = await lineCount(page, answer);
  await chat(page, command);
  return until(page, async () => (await lineCount(page, answer)) > before, 5000);
}

export const objects = (page: Page): Promise<Array<{ guid: number; type: number; name: string }>> =>
  ev(page, 'window.acDebug.getObjects().map((o) => ({ guid: o.guid >>> 0, type: o.type, name: String(o.name) }))');
export const carried = (page: Page): Promise<Array<{ guid: number; name: string }>> =>
  ev(page, 'window.__ac.playerState.inventory.getAll().map((i) => ({ guid: i.id >>> 0, name: String(i.name) }))');
export const worn = (page: Page): Promise<string[]> => ev(page, 'window.__ac.playerState.equipment.getAll().map((i) => String(i.name))');

export const autoPressed = (page: Page): Promise<string | null> => ev(page, "(() => { const e = document.querySelector('.dwap-auto'); return e ? e.getAttribute('aria-pressed') : null; })()");
export const zone = (page: Page): Promise<string | null> => ev(page, 'window.__ac.autoPlayZone ? String(window.__ac.autoPlayZone()) : null');
export const autoRunHook = (page: Page, on: boolean): Promise<unknown> => ev(page, `window.__ac.autoPlayRun ? window.__ac.autoPlayRun(${on}, false) : 'no hook'`);

/** The Connect Rynth row that is on screen, with the Options panel's Config page opened if need be. */
export async function settingsRow(page: Page) {
  // Only a row that shows: an earlier build of the panel can leave a hidden one behind, which no longer updates.
  const row = page.locator('.dw-rynth-wrap:visible').last();
  for (let attempt = 0; attempt < 3 && !(await row.count()); attempt++) {
    await ev(page, "window.__ac.gameUI.toggleOptionsPage('config')");
    await sleep(page, 1500);
  }
  if (!(await row.count())) {
    const state = await ev<string>(page, "JSON.stringify({ optionsPage: window.__ac.gameUI.optionsPanelPage, rows: document.querySelectorAll('.dw-rynth-wrap').length, setting: localStorage.getItem('dw.rynthLink') })");
    throw new Error(`no Connect Rynth row on screen: ${state}`);
  }
  await row.scrollIntoViewIfNeeded({ timeout: 5000 });
  return row;
}
export const rowStatus = (page: Page): Promise<string> => page.locator('.dw-rynth-status:visible').last().textContent({ timeout: 5000 }).then((t) => t ?? '');
