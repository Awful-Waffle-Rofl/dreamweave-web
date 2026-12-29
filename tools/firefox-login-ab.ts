/**
 * firefox-login-ab - how long does entering the world take in Firefox, BEFORE against AFTER, two pushed commits?
 *
 *   npx tsx tools/firefox-login-ab.ts --before <sha> --after <sha> [--order BAABBA] [--label <l>]
 *
 * Fetches both commits from GitHub, builds each as the queue's page is built (production, URL overrides on), serves them one at a time from ONE origin
 * (so the lab Firefox profile and its imported game files are shared), starts the lab Firefox and logs in: three warm-ups (the first imports the
 * game files and sets the graphics preset to High; then one per build at High), then the measured logins in `--order` (B = before, A = after).
 *
 * What it does NOT measure:
 *  - Logins go BY URL (`?ace&account=..`), which skips the front door. Nothing done on the login or character screens of the door shows here: a
 *    change that starts compiling there reads as "no change".
 *  - Logins are WARM: one Firefox for the whole run, each build logged in before it is measured, so compiled shaders may come from a cache. A
 *    first visit is not measured.
 *  - Only the page's own WebGL2 contexts are seen. A worker's contexts (the portal tunnel worker's) are not: their links are not counted.
 *
 * Per login: programs submitted up to 5 s after the world, links after that and links whose status the page never asked for (recording runs to
 * 30 s after the world; an unasked link is never counted as finished), tunnel length, longest block and the sum of blocks over 50 ms (from the
 * document's start and from the tunnel's start, both to world + 5 s), longest stop of the picture (the Gecko profiler's compositor screenshots,
 * read from outside the page) and when the last link finished relative to the world appearing. A link "finished" when the page first learned its
 * status, which is at or after the real finish.
 *
 * A run fails by itself: identical builds, a login on the wrong build or not at High (chosen and active), no tunnel start, or too few pictures.
 * A reloaded login is left out of the medians. The rules are in tools/lib/firefox-login-ab-lib.ts (selftest: tools/firefox-login-ab.selftest.ts).
 *
 * Run it through the queue on one PC: `sim submit --class exclusive --world --machine alt --no-page --budget 25m --source commit:<sha of this tool> --pull runs-out --
 * bash -c '[ -d node_modules ] || npm ci --no-audit --no-fund >/dev/null; npx tsx tools/firefox-login-ab.ts --before <sha> --after <sha>'`.
 * Needs AC_DW_FILES_DIR, AC_ACCOUNT, AC_PASSWORD and AC_BRIDGE (the queue sets them). Writes runs-out/<label>/result.json and one raw-*.json per
 * login (no URL, no credentials). Exit 0: every login was measured and each build has one to compare; 1: at least one was not; 2: it could not run.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BidiGamePage } from './lib/bidi-page.ts';
import {
  LINK_RECORD_AFTER_WORLD_MS, buildProblem, bundlesProblem, comparisonProblem, loginRow, orderProblem, presetProblem, summary, tunnelTimes,
  type Build, type LoginData, type LoginRaw, type Row,
} from './lib/firefox-login-ab-lib.ts';
import { enterWorldFirefox, type FirefoxWorld } from './lib/game-session-firefox.ts';
import { stopProfile } from './lib/firefox-profile.ts';
import { redactSecrets } from './lib/game-session.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { startStaticServer } from './lib/static-server.ts';
import { main as labFirefox } from './perf-firefox.ts';
import { profileScreenshots } from './portal-tunnel-proof.ts';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));
const REPO_URL = 'https://github.com/Awful-Waffle-Rofl/dreamweave-web';
const PORT = 3317; // one fixed origin: the profile imports the game files once per origin
const argv = process.argv.slice(2);
const arg = (name: string, dflt: string): string => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
const T0 = Date.now();
const log = (s: string): void => console.log(redactSecrets(`[ffab +${((Date.now() - T0) / 1000).toFixed(0)}s] ${s}`));

/** Installed before the page's scripts: main-thread gaps over 50 ms, program links, tunnel state changes. Times are epoch ms. */
const HOOK = `() => {
  if (window.top !== window || window.__ffab) return;
  const epoch = () => performance.timeOrigin + performance.now();
  const P = window.__ffab = { gaps: [], trans: [], links: [], installState: null };
  let last = epoch();
  const beat = () => { const t = epoch(); if (t - last > 50) P.gaps.push([last, t - last]); last = t; setTimeout(beat, 0); };
  setTimeout(beat, 0);
  const timer = setInterval(() => {
    const ui = window.__ac && window.__ac.gameUI, anim = ui && ui.teleportAnim;
    if (!anim || !ui.teleportTick || ui.__ffab) return;
    ui.__ffab = true; clearInterval(timer);
    let state = P.installState = ui.portalSpaceState;
    P.trans.push([epoch(), state]);
    const note = () => { const s = ui.portalSpaceState; if (s !== state) { state = s; P.trans.push([epoch(), s]); } };
    // begin() is where the tunnel really starts (outside the tick); end() and the tick move it on.
    for (const [o, name] of [[anim, 'begin'], [anim, 'end'], [ui, 'teleportTick']]) {
      const f = o[name];
      o[name] = function (...a) { const r = f.apply(this, a); note(); return r; };
    }
  }, 4);
  const proto = WebGL2RenderingContext.prototype, seen = new WeakMap();
  const link = proto.linkProgram, query = proto.getProgramParameter;
  proto.linkProgram = function (p) { link.call(this, p); const rec = { at: epoch(), done: null }; seen.set(p, rec); P.links.push(rec); };
  // A link is finished when the page first learns its status (LINK_STATUS blocks until it is; COMPLETION_STATUS_KHR says so without blocking).
  proto.getProgramParameter = function (p, name) { const v = query.call(this, p, name); const r = seen.get(p); if (r && r.done === null && (name === 0x8B82 || (name === 0x91B1 && v === true))) r.done = epoch(); return v; };
}`;

/** The build's own JavaScript, as the page names it. */
const jsAssets = (dist: string): Set<string> => new Set(readdirSync(join(dist, 'assets')).filter((f) => f.endsWith('.js')).map((f) => `/assets/${f}`));

function build(sha: string, tmp: string): string {
  const dir = join(tmp, sha.slice(0, 9));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AC_PASSWORD')));
  const run = (cmd: string, args: string[], timeout: number, env: Record<string, string> = {}): void => {
    execFileSync(cmd, args, { cwd: dir, timeout, stdio: ['ignore', 'pipe', 'pipe'], env: { ...clean, ...env }, maxBuffer: 64 << 20 });
  };
  mkdirSync(dir, { recursive: true }); // the same sha twice reaches the identical-bundles refusal
  run('git', ['init', '-q'], 30_000);
  run('git', ['fetch', '-q', '--depth', '1', REPO_URL, sha], 180_000);
  run('git', ['checkout', '-q', 'FETCH_HEAD'], 60_000);
  run('npm', ['ci', '--no-audit', '--no-fund'], 420_000);
  run('npx', ['vite', 'build'], 420_000, { VITE_ACJS_EDITION: 'dreamweave', VITE_ACJS_URL_OVERRIDES: '1' });
  log(`built ${sha.slice(0, 9)}`);
  return join(dir, 'dist', 'web');
}

/** Thrown in place of `process.exit` inside the login helper, so the `finally` below runs. */
class ExitAsked extends Error { constructor(readonly code: number) { super(`the login helper asked to exit ${code}`); } }

async function run(): Promise<number> {
  const known = ['--before', '--after', '--order', '--label'];
  const unknown = argv.filter((a, i) => i % 2 === 0 && !known.includes(a));
  const shas = { B: arg('--before', ''), A: arg('--after', '') };
  const order = arg('--order', 'BAABBA');
  const usage = unknown.length ? `unknown option ${unknown.join(' ')}` : !/^[0-9a-f]{40}$/.test(shas.B) || !/^[0-9a-f]{40}$/.test(shas.A) ? '--before and --after must be full 40-hex shas' : orderProblem(order);
  if (usage) { console.error(`${usage}\nusage: firefox-login-ab --before <sha> --after <sha> [--order BAABBA] [--label l]`); return 2; }
  const out = resolve('runs-out', arg('--label', 'firefox-login-ab'));
  mkdirSync(out, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), 'ffab-'));
  const rows: Row[] = [], failed: string[] = [];
  const write = (name: string, v: unknown): void => writeFileSync(join(out, name), redactSecrets(JSON.stringify(v)) + '\n');
  const notes = ['logins by URL: the front door is skipped', 'warm logins: a first visit is not measured', 'worker WebGL contexts are not seen'];
  const save = (): void => write('result.json', { shas, notes, rows, failed, summary: summary(rows) });
  let server: Awaited<ReturnType<typeof startStaticServer>> | null = null;
  let fox: FirefoxWorld | null = null;

  // Firefox and the build folders go on EVERY way out: the finally below, process.exit from a helper, or a signal. Synchronous, for the exit event.
  let firefoxMayRun = false, cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    if (firefoxMayRun) {
      const r = spawnSync(process.execPath, ['--import', 'tsx', join(REPO, 'tools', 'perf-firefox.ts'), 'stop'], { cwd: REPO, stdio: 'inherit', timeout: 90_000 });
      if (r.status !== 0) log(`perf-firefox stop exited ${r.status ?? r.signal}`);
    }
    rmSync(tmp, { recursive: true, force: true });
    log('cleaned up');
  };
  process.on('exit', cleanup);
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) process.prependListener(sig, () => process.exit(code));

  try {
    const dist = { B: build(shas.B, tmp), A: build(shas.A, tmp) };
    const assets = { B: jsAssets(dist.B), A: jsAssets(dist.A) };
    const same = bundlesProblem(assets.B, assets.A);
    if (same) { log(same); return 2; }
    server = await startStaticServer(PORT, dist.B);
    process.env.AC_BASE = server.url;
    const url = await perfLoginUrl('ff-login-ab', process.env, [['degmul', '1'], ['renderAdapt', '0']]);
    firefoxMayRun = true; // a start that fails can still leave a Firefox behind
    const startCode = await labFirefox(['start']);
    if (startCode === 10) firefoxMayRun = false; // not ours: something else holds the port
    if (startCode !== 0) return 2;

    let page: BidiGamePage | null = null;
    const connect = async (o: Parameters<typeof BidiGamePage.connect>[0]): Promise<BidiGamePage> => { page = await BidiGamePage.connect(o); await page.client.send('script.addPreloadScript', { functionDeclaration: HOOK }); return page; };
    const send = (m: string, p: object, t?: number): Promise<unknown> => page!.client.send(m, p as Record<string, unknown>, t);
    const inWorld = `!!window.__ffab && window.__ffab.trans.some((t) => t[1] >= 2 && t[1] <= 5) && window.__ac.gameUI.portalSpaceState === 0`;
    const gfx = `JSON.stringify({ ...((({ chosen, active }) => ({ chosen, active }))(window.__ac.gfx.get())), detected: (JSON.parse(localStorage.getItem('dw.gfx.tierMeta.v1') || '{}')).detectedTier })`;
    const scripts = `JSON.stringify(performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => /^\\/assets\\/.*\\.js$/.test(p)))`;
    const other = (k: Build): Build => (k === 'A' ? 'B' : 'A');
    /** Load the page and wait for the world; `true` when it had to load it a second time (a phantom session). `profile` starts the recording just before the load. */
    const enter = async (profile: boolean): Promise<boolean> => {
      await page!.goto('about:blank');
      await page!.waitForTimeout(10_000);
      if (profile) await send('moz:profiler.start', { features: ['screenshots'], threads: ['GeckoMain', 'Compositor', 'Renderer'], interval: 10, entries: 8_000_000 });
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
    /** A warm-up on the wrong build, or (once High is set) not at High, ends the run. */
    const warmed = async (k: Build, atHigh: boolean): Promise<void> => {
      await page!.waitForTimeout(8000);
      const preset = await page!.evaluate(gfx) as string;
      log(`warm-up ${k}: preset ${preset}`);
      const problem = buildProblem(JSON.parse(await page!.evaluate(scripts) as string) as string[], assets[k], assets[other(k)]) ?? (atHigh ? presetProblem(preset) : null);
      if (problem) throw new Error(`warm-up ${k}: ${problem}`);
    };

    server.setRoot(dist.B);
    fox = await enterWorldFirefox({ url, viewport: { width: 1920, height: 1080 } }, { connect, exit: (c) => { throw new ExitAsked(c); } });
    log(`first login in the world; firefox ${fox.browser.version}`);
    await warmed('B', false); // the preset here is whatever the profile had
    await page!.evaluate(`window.__ac.gfx.setPreset('high', { clearOverrides: true })`);
    for (const k of ['A', 'B'] as const) {
      server.setRoot(dist[k]);
      await enter(false);
      await warmed(k, true);
    }

    for (const [n, k] of ([...order] as Build[]).entries()) {
      server.setRoot(dist[k]);
      let profiling = true;
      try {
        const reloaded = await enter(true);
        // Record links to 30 s after the world.
        const at = tunnelTimes(JSON.parse(await page!.evaluate('JSON.stringify(window.__ffab)') as string) as LoginData);
        while (await page!.evaluate('performance.timeOrigin + performance.now()') as number < at.world + LINK_RECORD_AFTER_WORLD_MS) await page!.waitForTimeout(1000);
        const data = JSON.parse(await page!.evaluate('JSON.stringify(window.__ffab)') as string) as LoginData;
        const preset = await page!.evaluate(gfx) as string;
        const ran = JSON.parse(await page!.evaluate(scripts) as string) as string[];
        profiling = false;
        const profile = await stopProfile(send);
        const pictures = profileScreenshots(JSON.parse(profile.toString('utf8'))).map(({ t, hash }) => ({ t, hash }));
        const raw: LoginRaw = { data, pictures, scripts: ran, preset, reloaded };
        write(`raw-${n}${k}.json`, { ...raw, own: [...assets[k]], other: [...assets[other(k)]] });
        const row = loginRow(n, k, raw, assets[k], assets[other(k)]);
        rows.push(row);
        log(`login ${n} ${k}: ${JSON.stringify(row)}`);
      } catch (e) {
        failed.push(`login ${n} ${k}: ${(e as Error).message}`);
        log(failed.at(-1)!);
        // Stopping writes the profile to disk, and it holds the login URL: stopProfile removes it.
        if (profiling) await stopProfile(send).catch((err) => log(`could not stop the profiler: ${(err as Error).message}`));
      }
      save();
    }
    for (const line of summary(rows)) console.log(line);
    const nothing = comparisonProblem(rows);
    if (nothing) log(nothing);
    return failed.length || nothing ? 1 : 0;
  } catch (e) {
    log(`FAILED ${(e as Error).stack ?? String(e)}`);
    return e instanceof ExitAsked ? e.code : 2;
  } finally {
    save();
    await fox?.close().catch(() => undefined);
    cleanup();
    await server?.close();
  }
}

process.exit(await run());
