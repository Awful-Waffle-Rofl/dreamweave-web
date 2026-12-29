/**
 * firefox-login-ab - how long does entering the world take in Firefox, BEFORE against AFTER, two pushed commits?
 *
 *   npx tsx tools/firefox-login-ab.ts --before <sha> --after <sha> [--order BAABBA] [--label <l>]
 *
 * Fetches both commits from GitHub, builds each as the queue's page is built (production, URL overrides on), serves them one at a time from ONE origin
 * (so the lab Firefox profile and its imported game files are shared), starts the lab Firefox, and logs in by URL: one warm-up per build (the first
 * imports the game files; the graphics preset is then set to High and kept), then the measured logins in `--order` (B = before, A = after).
 * Per login: WebGL programs linked, tunnel length, longest main-thread block, sum of blocks over 50 ms, longest stop of the picture (the Gecko
 * profiler's compositor screenshots, read from outside the page) and when the last program finished linking relative to the world appearing.
 *
 * Run it through the queue on one PC: `sim submit --class exclusive --world --machine alt --no-page --budget 25m --source commit:<sha of this tool> --pull runs-out --
 * bash -c '[ -d node_modules ] || npm ci --no-audit --no-fund >/dev/null; npx tsx tools/firefox-login-ab.ts --before <sha> --after <sha>'`.
 * Needs AC_DW_FILES_DIR, AC_ACCOUNT, AC_PASSWORD and AC_BRIDGE (the queue sets them). Writes runs-out/<label>/result.json. Exit 0: every login
 * was measured; 1: at least one was not; 2: it could not run.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BidiGamePage } from './lib/bidi-page.ts';
import { enterWorldFirefox, type FirefoxWorld } from './lib/game-session-firefox.ts';
import { redactSecrets } from './lib/game-session.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { startStaticServer } from './lib/static-server.ts';
import { main as labFirefox } from './perf-firefox.ts';
import { distinctPictures, longestFreeze, profileScreenshots } from './portal-tunnel-proof.ts';

const PORT = 3317; // one fixed origin: the profile imports the game files once per origin
const argv = process.argv.slice(2);
const arg = (name: string, dflt: string): string => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
const T0 = Date.now();
const log = (s: string): void => console.log(redactSecrets(`[ffab +${((Date.now() - T0) / 1000).toFixed(0)}s] ${s}`));

/** Installed before the page's scripts: main-thread gaps over 50 ms, program links, tunnel state changes. Times are epoch ms. */
const HOOK = `() => {
  if (window.top !== window || window.__ffab) return;
  const epoch = () => performance.timeOrigin + performance.now();
  const P = window.__ffab = { gaps: [], trans: [], links: [] };
  let last = epoch();
  const beat = () => { const t = epoch(); if (t - last > 50) P.gaps.push([last, t - last]); last = t; setTimeout(beat, 0); };
  setTimeout(beat, 0);
  const timer = setInterval(() => {
    const ui = window.__ac && window.__ac.gameUI;
    if (!ui || !ui.teleportTick || ui.__ffab) return;
    ui.__ffab = true; clearInterval(timer);
    let state = ui.portalSpaceState;
    P.trans.push([epoch(), state]);
    const tick = ui.teleportTick;
    ui.teleportTick = function (...a) { const r = tick.apply(this, a); const s = ui.portalSpaceState; if (s !== state) { state = s; P.trans.push([epoch(), s]); } return r; };
  }, 4);
  const proto = WebGL2RenderingContext.prototype, seen = new WeakMap();
  const link = proto.linkProgram, query = proto.getProgramParameter;
  proto.linkProgram = function (p) { link.call(this, p); const rec = { at: epoch(), done: null }; seen.set(p, rec); P.links.push(rec); };
  // A link is finished when the page first learns its status (LINK_STATUS blocks until it is; COMPLETION_STATUS_KHR says so without blocking).
  proto.getProgramParameter = function (p, name) { const v = query.call(this, p, name); const r = seen.get(p); if (r && r.done === null && (name === 0x8B82 || (name === 0x91B1 && v === true))) r.done = epoch(); return v; };
}`;

interface Data { gaps: Array<[number, number]>; trans: Array<[number, number]>; links: Array<{ at: number; done: number | null }> }
interface Row {
  n: number; build: 'B' | 'A'; programs: number; tunnelMs: number; longestBlockMs: number; blockedMs: number; longestStopMs: number; lastLinkVsWorldMs: number;
  pictures: number; reloaded: boolean; preset: string; ranOwnBuild: boolean;
}
const COLUMNS = [['programs', 'programs'], ['tunnelMs', 'tunnel ms'], ['longestBlockMs', 'longest block ms'], ['blockedMs', 'blocks >50 ms, sum'], ['longestStopMs', 'longest picture stop ms'], ['lastLinkVsWorldMs', 'last link vs world ms']] as const;

function build(sha: string, tmp: string, repoUrl: string): string {
  const dir = join(tmp, sha.slice(0, 9));
  const run = (cmd: string, args: string[], timeout: number, env: Record<string, string> = {}): void => {
    execFileSync(cmd, args, { cwd: dir, timeout, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env }, maxBuffer: 64 << 20 });
  };
  mkdirSync(dir);
  run('git', ['init', '-q'], 30_000);
  run('git', ['fetch', '-q', '--depth', '1', repoUrl, sha], 180_000);
  run('git', ['checkout', '-q', 'FETCH_HEAD'], 60_000);
  run('npm', ['ci', '--no-audit', '--no-fund'], 420_000);
  run('npx', ['vite', 'build'], 420_000, { VITE_ACJS_EDITION: 'dreamweave', VITE_ACJS_URL_OVERRIDES: '1' });
  log(`built ${sha.slice(0, 9)}`);
  return join(dir, 'dist', 'web');
}

const median = (v: number[]): number => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

function summary(rows: Row[]): string[] {
  const out = ['metric | before median (min..max) | after median (min..max) | after - before | larger than the spread of equal logins'];
  for (const [key, name] of COLUMNS) {
    const b = rows.filter((r) => r.build === 'B').map((r) => r[key]), a = rows.filter((r) => r.build === 'A').map((r) => r[key]);
    if (!a.length || !b.length) continue;
    const spread = Math.max(Math.max(...a) - Math.min(...a), Math.max(...b) - Math.min(...b));
    const cell = (v: number[]): string => `${Math.round(median(v))} (${Math.round(Math.min(...v))}..${Math.round(Math.max(...v))})`;
    const d = median(a) - median(b);
    out.push(`${name} | ${cell(b)} | ${cell(a)} | ${Math.round(d)} | ${Math.abs(d) > spread ? 'yes' : 'no'} (spread ${Math.round(spread)})`);
  }
  return out;
}

async function run(): Promise<number> {
  const shas = { B: arg('--before', ''), A: arg('--after', '') };
  if (!/^[0-9a-f]{40}$/.test(shas.B) || !/^[0-9a-f]{40}$/.test(shas.A)) { console.error('usage: firefox-login-ab --before <40-hex sha> --after <40-hex sha> [--order BAABBA] [--label l]'); return 2; }
  const order = [...arg('--order', 'BAABBA')] as Array<'B' | 'A'>;
  const out = resolve('runs-out', arg('--label', 'firefox-login-ab'));
  mkdirSync(out, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), 'ffab-'));
  const rows: Row[] = [], failed: string[] = [];
  const save = (): void => writeFileSync(join(out, 'result.json'), redactSecrets(JSON.stringify({ shas, rows, failed, summary: summary(rows) }, null, 2)) + '\n');
  let server: Awaited<ReturnType<typeof startStaticServer>> | null = null;
  let fox: FirefoxWorld | null = null;
  let started = false;
  try {
    const repoUrl = arg('--repo-url', 'https://github.com/Awful-Waffle-Rofl/dreamweave-web');
    const dist = { B: build(shas.B, tmp, repoUrl), A: build(shas.A, tmp, repoUrl) };
    server = await startStaticServer(PORT, dist.B);
    process.env.AC_BASE = server.url;
    const url = await perfLoginUrl('ff-login-ab', process.env, [['degmul', '1'], ['renderAdapt', '0']]);
    if (await labFirefox(['start']) !== 0) return 2;
    started = true;

    let page: BidiGamePage | null = null;
    const connect = async (o: Parameters<typeof BidiGamePage.connect>[0]): Promise<BidiGamePage> => { page = await BidiGamePage.connect(o); await page.client.send('script.addPreloadScript', { functionDeclaration: HOOK }); return page; };
    const inWorld = `!!window.__ffab && window.__ffab.trans.some((t) => t[1] >= 2 && t[1] <= 5) && window.__ac.gameUI.portalSpaceState === 0`;
    const gfx = `JSON.stringify({ ...((({ chosen, active }) => ({ chosen, active }))(window.__ac.gfx.get())), detected: (JSON.parse(localStorage.getItem('dw.gfx.tierMeta.v1') || '{}')).detectedTier })`;
    /** Load the page and wait for the world; `true` when it had to load it a second time (a phantom session). */
    const enter = async (): Promise<boolean> => {
      await page!.goto('about:blank');
      await page!.waitForTimeout(10_000);
      await page!.goto(url, { waitUntil: 'domcontentloaded' });
      let reloaded = false;
      const end = Date.now() + 180_000;
      const retry = Date.now() + 90_000;
      while (Date.now() < end) {
        if (await page!.evaluate(inWorld).catch(() => false)) return reloaded;
        if (!reloaded && Date.now() > retry && !(await page!.evaluate('!!(window.__ac && window.__ac.gameUI)').catch(() => false))) { reloaded = true; await page!.goto(url, { waitUntil: 'domcontentloaded' }); }
        await page!.waitForTimeout(250);
      }
      throw new Error('not in the world within 180 s');
    };

    server.setRoot(dist.B);
    fox = await enterWorldFirefox({ url, viewport: { width: 1920, height: 1080 } }, { connect });
    log(`warm-up B in the world; firefox ${fox.browser.version}; preset as first found ${await page!.evaluate(gfx)}`);
    await page!.evaluate(`window.__ac.gfx.setPreset('high', { clearOverrides: true })`);
    for (const k of ['A', 'B'] as const) {
      server.setRoot(dist[k]);
      await enter();
      await page!.waitForTimeout(8000);
      log(`warm-up ${k} at ${await page!.evaluate(gfx)}`);
    }

    for (const [n, k] of order.entries()) {
      server.setRoot(dist[k]);
      try {
        await page!.goto('about:blank');
        await page!.client.send('moz:profiler.start', { features: ['screenshots'], threads: ['GeckoMain', 'Compositor', 'Renderer'], interval: 10, entries: 8_000_000 });
        const reloaded = await enter();
        await page!.waitForTimeout(8000);
        const d = JSON.parse(await page!.evaluate('JSON.stringify(window.__ffab)') as string) as Data;
        const preset = await page!.evaluate(gfx) as string;
        const scripts = JSON.parse(await page!.evaluate(`JSON.stringify(performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => /^\\/assets\\/.*\\.js$/.test(p)))`) as string) as string[];
        const { path } = await page!.client.send('moz:profiler.stop', {}, 180_000) as { path: string };
        const local = path.startsWith('/') ? path : execFileSync('wslpath', ['-u', path]).toString().trim();
        let raw = readFileSync(local);
        if (raw[0] === 0x1f && raw[1] === 0x8b) raw = gunzipSync(raw);
        rmSync(local, { force: true });
        const pictures = profileScreenshots(JSON.parse(raw.toString('utf8')));
        const up = d.trans.find(([, s]) => s >= 2 && s <= 5)?.[0];
        const world = up === undefined ? undefined : (d.trans.find(([t, s]) => t > up && s === 6) ?? d.trans.find(([t, s]) => t > up && s === 0))?.[0];
        if (up === undefined || world === undefined || !d.links.length) throw new Error(`no tunnel or no program link seen (${d.links.length} links)`);
        const end = world + 5000;
        const links = d.links.filter((l) => l.at < end);
        const from = Math.min(links[0]?.at ?? up, up);
        const gaps = d.gaps.filter(([t, ms]) => t + ms > from && t < end).map(([, ms]) => ms);
        const distinct = distinctPictures(pictures);
        const other = dist[k === 'A' ? 'B' : 'A'];
        const row: Row = {
          n, build: k, programs: links.length, tunnelMs: Math.round(world - up), longestBlockMs: Math.round(Math.max(0, ...gaps)), blockedMs: Math.round(gaps.reduce((s, g) => s + g, 0)),
          longestStopMs: Math.round(longestFreeze(distinct, up, world + 3000, world + 3000)), lastLinkVsWorldMs: Math.round(Math.max(...links.map((l) => l.done ?? l.at)) - world),
          pictures: distinct.filter((p) => p.t >= up && p.t < world + 3000).length, reloaded, preset,
          ranOwnBuild: scripts.length > 0 && scripts.every((f) => existsSync(join(dist[k], f))) && (shas.A === shas.B || scripts.some((f) => !existsSync(join(other, f)))),
        };
        rows.push(row);
        log(`login ${n} ${k}: ${JSON.stringify(row)}`);
      } catch (e) {
        failed.push(`login ${n} ${k}: ${(e as Error).message}`);
        log(failed.at(-1)!);
        await page!.client.send('moz:profiler.stop', {}, 180_000).catch(() => undefined);
      }
      save();
    }
    for (const line of summary(rows)) console.log(line);
    return failed.length ? 1 : 0;
  } catch (e) {
    log(`FAILED ${(e as Error).stack ?? String(e)}`);
    return 2;
  } finally {
    save();
    await fox?.close().catch(() => undefined);
    if (started) await labFirefox(['stop']).catch((e) => log(`firefox stop failed: ${(e as Error).message}`));
    await server?.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

process.exit(await run());
