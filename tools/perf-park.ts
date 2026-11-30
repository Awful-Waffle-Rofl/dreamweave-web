/**
 * perf-park - log in, @teleloc to a location (or @telepoi), wait for arrival and the scene to settle,
 * print the resulting collisionState, then close the browser so the character's saved position is that
 * location. Phase 0 uses it to put the test character in a dungeon before
 * `measure-perf.ts --no-reset` (measure-perf's own reset always re-parks at Holtburg).
 *
 * Usage: npx tsx tools/perf-park.ts --cmd "@teleloc 0x005E029C [29.9 -70.2 -18] 1 0 0 0" [--gpu] [--settle-ms 20000]
 * Local stack only; AC_ACCOUNT default testacjs (needs admin).
 */
import { adminCommand, enterWorld, sessionArgs } from './lib/game-session.ts';

const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(`--${n}`); return i > -1 ? args[i + 1] : undefined; };
const CMD = arg('cmd');
if (!CMD) { console.error('--cmd required'); process.exit(1); }
const SETTLE = Number(arg('settle-ms') ?? 20000);
const { browser, page } = await enterWorld({ gpu: sessionArgs(args).gpu, timeoutMs: 420000 });
let done = false;
page.on('console', (m) => { if (/Sent LoginComplete/.test(m.text())) done = true; });
await adminCommand(page, CMD);
for (let i = 0; i < 120 && !done; i++) await page.waitForTimeout(500);
await page.waitForTimeout(SETTLE);
console.log(JSON.stringify({ arrived: done, state: await page.evaluate('window.acDebug.collisionState()') }));
await browser.close();
