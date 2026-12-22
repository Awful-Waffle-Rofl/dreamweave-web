/** Step W's reading and typing on a page, and the ways it puts the switch back. */
import type { Page } from 'playwright';
import { PRESS_CHARSEL_ENTER_JS, inWorld, waitForCharSelect } from './game-session.ts';
import { chat, ev, sleep, until } from './rynthlink-page.ts';
import { parseKnown, parsePopulation, parseSwitch, SWITCH_KEY } from './rynthlink-switch-lib.ts';
import { serverId, setWhereKnown, type RouteOps, type Server } from './rynthlink-restore-lib.ts';
import { parseBuild, parseStarted } from './rynthlink-run-lib.ts';

/** Keeps every chat line as it is added: the log trims itself, so a position in it does not name a line. Returns how many. */
const TAP = `(() => { if (!window.__rlTap) { const lines = window.__rlTap = [];
  new MutationObserver((records) => { for (const r of records) if (r.target.id === 'chat-messages') for (const n of r.addedNodes) lines.push(n.textContent || ''); })
    .observe(document, { childList: true, subtree: true }); } return window.__rlTap.length; })()`;

/** Types `line` and returns what `read` makes of the lines that came after it, as soon as it makes anything. */
export async function ask<T>(page: Page, line: string, read: (lines: string[]) => T | null, ms = 4000): Promise<T | null> {
  const from = await ev<number>(page, TAP);
  await chat(page, line);
  let out: T | null = null;
  await until(page, async () => (out = read(await ev<string[]>(page, `window.__rlTap.slice(${from})`))) !== null, ms);
  return out;
}
export const fetchSwitch = (page: Page): Promise<boolean | null> => ask(page, `@fetchbool ${SWITCH_KEY}`, parseSwitch);
export const population = (page: Page): Promise<number | null> => ask(page, '@pop', parsePopulation);

/** For a session's initScript: keeps the world's name, which the client only logs. */
export const WORLD_SCRIPT = `(() => { const log = console.log; console.log = function (...args) {
  const m = /\\[AC\\] ServerName .{1,3} world="([^"]+)"/.exec(String(args[0])); if (m) window.__rlWorld = m[1];
  return log.apply(this, args); }; })()`;
export const serverHere = async (page: Page, pageUrl: string): Promise<Server> => serverId(pageUrl, await ev<string | null>(page, 'window.__rlWorld ?? null'));

/** The server's build where it says it, and when it started. */
export async function readServer(page: Page): Promise<{ serverBuild: string | null; serverStarted: string | null }> {
  const serverBuild = await ask(page, '@aceversion', (lines) => (lines.some((l) => !l.includes('@aceversion') && /version|build|commit|not currently enabled/i.test(l)) ? lines : null), 5000);
  const started = await ask(page, '@serverstatus', (lines) => parseStarted(lines, Date.now()), 5000);
  return { serverBuild: serverBuild ? parseBuild(serverBuild) : null, serverStarted: started };
}

/** In the world, from character select where it is there. */
async function enter(page: Page): Promise<void> {
  if (await inWorld(page)) return;
  if (!(await until(page, () => ev<boolean>(page, PRESS_CHARSEL_ENTER_JS), 10_000))) throw new Error('no Enter button at character select');
  if (!(await until(page, () => inWorld(page), 30_000))) throw new Error('the world did not come back');
  await sleep(page, 1000);
}
const setAndRead = (page: Page, value: boolean): Promise<boolean | null> => setWhereKnown({
  known: () => ask(page, `@fetchbool ${SWITCH_KEY}`, parseKnown),
  send: async () => { await chat(page, `@modifybool ${SWITCH_KEY} ${value}`); await sleep(page, 500); },
  read: () => fetchSwitch(page),
});

export function pageOps(page: Page, pageUrl: string, second: Page | null): RouteOps {
  return {
    page: async (value) => { await enter(page); return setAndRead(page, value); },
    ...(second ? { second: async (value: boolean) => { await enter(second); return setAndRead(second, value); } } : {}),
    reload: async () => {
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
      if (!(await waitForCharSelect(page, { timeoutMs: 60_000, reloadEveryMs: 0, pollMs: 500 }))) throw new Error('no character select after the reload');
    },
  };
}
