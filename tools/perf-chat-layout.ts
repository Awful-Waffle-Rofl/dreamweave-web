/**
 * perf-chat-layout - how much layout / style recalculation a chat burst costs per animation frame.
 * Logs in (tools/lib/game-session.ts enterWorld), sends N chat lines back to back the way
 * tools/perf-soak.ts does (`@soak chat <i> <text>` through acDebug.sendChat, which the server echoes
 * into the chat window), and samples the browser's CDP Performance.getMetrics LayoutCount and
 * RecalcStyleCount once per animation frame: each sample waits for the next rAF tick of a page-side
 * frame counter, then reads the metrics. A sample whose counter jumped by k frames (the CDP round trip
 * outlasted a frame) has its delta spread over those k frames (perFrameDeltas in tools/lib/perf-measure-lib.ts),
 * and maxFramesSpanned says how often that happened.
 *
 * Phases: idle (--idle-ms of nothing, the baseline), burst (the sends plus --tail-ms for the echoes).
 * Refuses --attach (unmuted) and any non-local target (exit 2; AC_ALLOW_REMOTE=1 overrides); the browser
 * is launched with --mute-audio by launchBrowser.
 *
 * Usage: npx tsx tools/perf-chat-layout.ts [--lines 60] [--gap-ms 0] [--idle-ms 3000] [--tail-ms 3000] [--gpu] [--tag name]
 * Writes verification/perf/chat-layout-<utc>[-tag].json. Local stack only; AC_ACCOUNT default testacjs.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, gameUrl, sessionArgs } from './lib/game-session.ts';
import { assertLocalTarget, perFrameDeltas, refuseAttach, type CounterSample } from './lib/perf-measure-lib.ts';

const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(`--${n}`); return i > -1 ? args[i + 1] : undefined; };
const LINES = Number(arg('lines') ?? 60);
const GAP_MS = Number(arg('gap-ms') ?? 0);
const IDLE_MS = Number(arg('idle-ms') ?? 3000);
const TAIL_MS = Number(arg('tail-ms') ?? 3000);
const TAG = arg('tag');
refuseAttach('perf-chat-layout', args);
const sess = sessionArgs(args);
const TARGET_URL = gameUrl({ cb: 'chatlayout' });
assertLocalTarget('perf-chat-layout', TARGET_URL);

const { browser, page } = await enterWorld({ gpu: sess.gpu, url: TARGET_URL });
const cdp = await page.context().newCDPSession(page);
await cdp.send('Performance.enable');

// A page-side frame counter and a "next frame" wait that returns it.
await page.evaluate(`(() => { window.__rafN = 0; const w = []; window.__rafWait = () => new Promise((r) => w.push(r));
  requestAnimationFrame(function tick() { window.__rafN++; for (const r of w.splice(0)) r(window.__rafN); requestAnimationFrame(tick); }); })()`);

interface Sample extends CounterSample { layoutS: number; styleS: number }
async function sampleOnce(): Promise<Sample> {
  const frame = await page.evaluate('window.__rafWait()') as number;
  const m = (await cdp.send('Performance.getMetrics')).metrics as Array<{ name: string; value: number }>;
  const v = (n: string) => m.find((x) => x.name === n)?.value ?? 0;
  return { frame, layout: v('LayoutCount'), style: v('RecalcStyleCount'), layoutS: v('LayoutDuration'), styleS: v('RecalcStyleDuration') };
}
async function sampleFor(ms: number, into: Sample[]): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) into.push(await sampleOnce());
}
const summarize = (s: Sample[]) => ({
  ...perFrameDeltas(s),
  layoutMs: Math.round(((s[s.length - 1]?.layoutS ?? 0) - (s[0]?.layoutS ?? 0)) * 1000),
  styleMs: Math.round(((s[s.length - 1]?.styleS ?? 0) - (s[0]?.styleS ?? 0)) * 1000),
});

const idle: Sample[] = [];
await sampleFor(IDLE_MS, idle);

const burst: Sample[] = [];
burst.push(await sampleOnce());
let sending = true;
const sampler = (async () => { while (sending) burst.push(await sampleOnce()); })();
const sendStart = Date.now();
for (let i = 0; i < LINES; i++) {
  await adminCommand(page, `soak chat ${i} the quick brown fox jumps over the lazy dog`);
  if (GAP_MS > 0) await page.waitForTimeout(GAP_MS);
}
const sendMs = Date.now() - sendStart;
await page.waitForTimeout(TAIL_MS); // the echoes land and the chat window re-lays out
sending = false;
await sampler;
const chatRows = await page.evaluate(`document.querySelectorAll('#hud-chat *').length`) as number;
await browser.close();

const out = { tool: 'tools/perf-chat-layout.ts', args, lines: LINES, gapMs: GAP_MS, sendMs, hudChatElements: chatRows, idle: summarize(idle), burst: summarize(burst) };
console.log(JSON.stringify(out, null, 1));
mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
const file = resolve(REPO, `verification/perf/chat-layout-${new Date().toISOString().replace(/[:.]/g, '-')}${TAG ? '-' + TAG : ''}.json`);
writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
console.log('wrote', file);
