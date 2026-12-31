/**
 * tools/lib/game-session-firefox.ts (enterWorldFirefox) against a fake BiDi page: the happy path, the first-run import through setFiles with
 * browser-side paths, the import's error and stall exits, a login that never completes, a refused login, the staff check, the connect failures
 * and their lab exit codes, the phantom-session reload, and the ordering rule the file exists to keep: page.close() (which sends session.end) is
 * AWAITED before any process exit, and runs on every failure path.
 *
 * The fake page is driven by a virtual clock (waitForTimeout advances it, `now` reads it), so a 6-minute timeout or a 3-minute stall costs no time.
 * One block at the end runs the REAL BidiGamePage against a `ws` fake server whose script.evaluate runs the expression in a node:vm context, so
 * the page-side snapshot sources (IN_WORLD_JS, FIRST_RUN_SNAPSHOT_JS, ...) are proven to survive BidiGamePage's expression wrapper.
 */
import { runInNewContext } from 'node:vm';
import { WebSocket as WsClient, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { ANSWER_PERSIST_JS, DEFAULT_ATTACH_BIDI, FirefoxEnterError, enterWorldFirefox, importGameFilesFirefox, type EnterFirefoxDeps, type FirefoxPage } from '../tools/lib/game-session-firefox.ts';
import { BidiClosedError, BidiSessionBusyError, type BidiConsoleMessage } from '../tools/lib/bidi-page.ts';
import { FIRST_RUN_SNAPSHOT_JS, type FirstRunSnapshot } from '../tools/lib/dw-game-files.ts';
import { IN_WORLD_JS, LOGIN_SNAPSHOT_JS } from '../tools/lib/game-session.ts';
import { PERF_ACCOUNT, PERF_CHARACTER, STAFF_CHECK_JS, type AccountClaim } from '../tools/lib/account-lock.ts';
import { ALL_ROLES, DAT_FILE_NAMES, REQUIRED_ROLES } from '../packages/renderer/src/dreamweave/files/pins.ts';
import type { QueueContext } from '../tools/lib/queue-context.ts';

const URL_ = 'http://localhost:3000/?ace&account=jdoe&password=hunter22-secret';
const APPEAR_JS = "!!document.querySelector('.first-run-file-input') || !!window.__ac";
const REQUIRED_FILES = REQUIRED_ROLES.map((r) => DAT_FILE_NAMES[r]);
const ALL_FILES = ALL_ROLES.map((r) => DAT_FILE_NAMES[r]);

const snap = (o: Partial<FirstRunSnapshot> = {}): FirstRunSnapshot => ({ inputPresent: true, gameReady: false, continueVisible: false, errors: [], progressVisible: true, doneVisible: false, progressLine: 'Copying game files: 1%', ...o });

class FakePage {
  clock = 0;
  readonly events: string[] = [];
  readonly gotos: Array<{ url: string; opts: unknown }> = [];
  readonly setFilesCalls: Array<{ selector: string; files: string[] }> = [];
  viewport: [number, number] | null = null;
  continueClicks = 0;
  persistAnswered = 0;
  /** What the override expression answers (true = it took effect). */
  persistResult: unknown = true;
  browserName = 'firefox';
  browserVersion: string | undefined = '162.0';
  /** What the page says for each page-side source. A function sees the virtual clock. */
  inWorld: (t: number) => boolean = () => true;
  firstRun: (t: number, sinceSetFiles: number | null) => FirstRunSnapshot = () => snap({ inputPresent: false });
  staff: boolean | null = true;
  onGoto: (n: number, emit: (text: string) => void) => void = () => undefined;
  private handler: ((m: BidiConsoleMessage) => void) | null = null;
  private setAt: number | null = null;
  closes = 0;
  closeMs = 5;

  /** Expressions nobody scripted: recorded, and the afterEach below fails the test, so a forgotten script cannot pass vacuously (createCharacterIfNeeded swallows evaluate errors). */
  readonly unscripted: string[] = [];
  /** The character-create expressions createCharacterIfNeeded sent (they contain onCharacterCreated). */
  readonly creates: string[] = [];
  /** Called first in every evaluate with the 1-based count of calls for that expression: throw to inject a failure. */
  evalHook: (js: string, count: number) => void = () => undefined;
  private readonly evalCounts = new Map<string, number>();

  async evaluate(js: string): Promise<unknown> {
    const n = (this.evalCounts.get(js) ?? 0) + 1;
    this.evalCounts.set(js, n);
    this.evalHook(js, n);
    if (js.includes('onCharacterCreated')) { this.creates.push(js); return true; }
    if (js === IN_WORLD_JS) return this.inWorld(this.clock);
    if (js === APPEAR_JS) return true;
    if (js === ANSWER_PERSIST_JS) { this.events.push('persist-answered'); this.persistAnswered++; return this.persistResult; }
    if (js === FIRST_RUN_SNAPSHOT_JS) return this.firstRun(this.clock, this.setAt === null ? null : this.clock - this.setAt);
    if (js === LOGIN_SNAPSHOT_JS) return { screen: 'connecting', hasAc: true };
    if (js === STAFF_CHECK_JS) return this.staff;
    if (js.includes('.first-run-continue')) { this.continueClicks++; return true; }
    this.unscripted.push(js);
    throw new Error(`FakePage: unscripted evaluate ${js.slice(0, 80)}`);
  }
  async waitForTimeout(ms: number): Promise<void> { this.clock += ms; }
  async goto(url: string, opts?: unknown): Promise<void> { this.gotos.push({ url, opts }); this.events.push('goto'); this.onGoto(this.gotos.length, (t) => this.handler?.({ level: 'info', type: 'console', method: 'log', text: t, timestamp: 0 })); }
  async setViewport(w: number, h: number): Promise<void> { this.viewport = [w, h]; }
  async setFiles(selector: string, files: string[]): Promise<void> { this.setFilesCalls.push({ selector, files }); this.setAt = this.clock; this.events.push('setFiles'); }
  async onConsole(h: (m: BidiConsoleMessage) => void): Promise<() => void> { this.handler = h; return () => { this.handler = null; }; }
  async screenshot(): Promise<Buffer> { return Buffer.alloc(0); }
  async close(): Promise<void> { this.closes++; this.events.push('close-start'); await new Promise((r) => setTimeout(r, this.closeMs)); this.events.push('close-done'); }
}

interface Rig { page: FakePage; deps: EnterFirefoxDeps; exits: number[]; errors: string[]; logs: string[]; claimed: string[]; released: number; connects: Array<Record<string, unknown>> }
const rigs: Rig[] = [];
afterEach(() => {
  const bad = rigs.splice(0).flatMap((r) => r.page.unscripted);
  expect(bad, 'the test left an expression the FakePage does not script').toEqual([]);
});
function rig(env: Record<string, string | undefined> = {}, over: Partial<EnterFirefoxDeps> = {}): Rig {
  const page = new FakePage();
  const r: Rig = { page, deps: {}, exits: [], errors: [], logs: [], claimed: [], released: 0, connects: [] };
  rigs.push(r);
  const claim: AccountClaim = { path: '/x', account: 'jdoe', target: 't', release: () => { r.released++; } };
  r.deps = {
    env: { AC_ACCOUNT: 'jdoe', ...env },
    platform: 'linux',
    now: () => page.clock,
    log: (s) => { r.logs.push(s); },
    error: (s) => { r.errors.push(s); },
    exit: (c) => { page.events.push(`exit-${c}`); r.exits.push(c); },
    queue: () => null,
    claim: async ({ url }) => { r.claimed.push(url); page.events.push('claim'); return claim; },
    connect: async (o) => { r.connects.push(o as Record<string, unknown>); page.events.push('connect'); return page as unknown as FirefoxPage; },
    files: { isDir: () => true, list: () => ALL_FILES, sizeMb: () => 100 },
    toWindows: () => 'C:\\Users\\jdoe\\dw-files',
    ...over,
  };
  return r;
}

const QUEUE: QueueContext = { job: 'job-1', machine: 'midrange1', cls: 'exclusive', accounts: ['jdoe'] };

describe('enterWorldFirefox: the happy path', () => {
  it('claims the account BEFORE the socket, attaches at the lab default, sets the 1568x775 viewport, logs in by URL and returns the Firefox identity', async () => {
    const r = rig();
    r.page.inWorld = (t) => t >= 4000;
    const w = await enterWorldFirefox({ url: URL_ }, r.deps);
    expect(r.page.events.slice(0, 2)).toEqual(['claim', 'connect']);
    expect(r.connects[0]).toMatchObject({ url: DEFAULT_ATTACH_BIDI });
    expect(DEFAULT_ATTACH_BIDI).toBe('ws://127.0.0.1:9346/session');
    expect(r.page.viewport).toEqual([1568, 775]);
    expect(r.page.gotos).toEqual([{ url: URL_, opts: { waitUntil: 'domcontentloaded' } }]);
    expect(r.page.setFilesCalls).toEqual([]); // AC_DW_FILES_DIR unset: nothing is imported
    expect(w).toMatchObject({ url: URL_, profileMode: 'attached', browser: { name: 'firefox', version: '162.0' } });
    expect(w.ms).toBeGreaterThanOrEqual(4000);
    expect(r.page.closes).toBe(0); // the caller owns the page on success
    expect(r.released).toBe(0);
  });

  it('AC_ATTACH_BIDI picks the attach URL, an explicit option beats it, and a custom viewport is honoured', async () => {
    const a = rig({ AC_ATTACH_BIDI: 'ws://127.0.0.1:9999/session' });
    await enterWorldFirefox({ url: URL_ }, a.deps);
    expect(a.connects[0]).toMatchObject({ url: 'ws://127.0.0.1:9999/session' });
    const b = rig({ AC_ATTACH_BIDI: 'ws://127.0.0.1:9999/session' });
    await enterWorldFirefox({ url: URL_, attach: 'ws://127.0.0.1:1/session', viewport: { width: 800, height: 600 } }, b.deps);
    expect(b.connects[0]).toMatchObject({ url: 'ws://127.0.0.1:1/session' });
    expect(b.page.viewport).toEqual([800, 600]);
  });

  it('builds the URL with gameUrl when none is given (account, bridge and the diag param of withToolDiagnostics)', async () => {
    const r = rig({ AC_BASE: 'http://localhost:3215/', AC_BRIDGE: 'ws://localhost:9090', AC_ACCOUNT: 'jdoe', AC_PASSWORD: 'pw-for-test' });
    const w = await enterWorldFirefox({ cb: 'perf-ab' }, r.deps);
    expect(w.url).toMatch(/^http:\/\/localhost:3215\/\?ace&bridge=ws:\/\/localhost:9090&account=jdoe&password=pw-for-test/);
    expect(w.url).toContain('cb=perf-ab');
    expect(w.url).toContain('diag=1');
    expect(r.claimed[0]).toBe(w.url);
  });

  it('close() on the returned page ends the session (page.close) and THEN releases the account claim, once', async () => {
    const r = rig();
    const w = await enterWorldFirefox({ url: URL_ }, r.deps);
    await Promise.all([w.page.close(), w.close(), w.page.close()]);
    expect(r.page.closes).toBe(1);
    expect(r.released).toBe(1);
    expect(r.page.events.filter((e) => e.startsWith('close'))).toEqual(['close-start', 'close-done']);
  });

  it('reloads (a goto of the same URL) after reloadEveryMs without the world, like the Edge phantom-session retry', async () => {
    const r = rig();
    r.page.inWorld = () => r.page.gotos.length >= 2;
    await enterWorldFirefox({ url: URL_, pollMs: 2000, reloadEveryMs: 10_000 }, r.deps);
    expect(r.page.gotos.map((g) => g.url)).toEqual([URL_, URL_]);
    expect(r.logs.some((l) => /reloading/.test(l))).toBe(true);
  });
});

describe('the first-run game-file import', () => {
  const env = { AC_DW_FILES_DIR: '/home/jdoe/dw-files', AC_DW_FILES_DIR_BROWSER: 'C:\\Users\\jdoe\\dw-files' };

  it('hands the screen browser-side Windows paths through setFiles (never streamed), waits for the screen to close, then logs in', async () => {
    const r = rig(env);
    r.page.firstRun = (t, since) => since === null ? snap() : since >= 3000 ? snap({ inputPresent: false }) : snap({ progressLine: `Copying game files: ${Math.round(since / 30)}%` });
    r.page.inWorld = () => r.page.events.includes('setFiles');
    const w = await enterWorldFirefox({ url: URL_ }, r.deps);
    expect(r.page.setFilesCalls).toHaveLength(1);
    const { selector, files } = r.page.setFilesCalls[0];
    expect(selector).toBe('.first-run-file-input');
    expect(files).toEqual(ALL_ROLES.map((role) => `C:\\Users\\jdoe\\dw-files\\${DAT_FILE_NAMES[role]}`));
    expect(files.every((f) => /^C:\\/.test(f))).toBe(true);
    expect(r.logs.some((l) => /first-run screen closed/.test(l))).toBe(true);
    expect(w.ms).toBeLessThan(5000); // `ms` starts after the import
    expect([r.page.gotos.map((g) => g.url), w.url]).toEqual([[`${URL_}&fastboot=0`], `${URL_}&fastboot=0`]); // or the page never gets to this screen
  });

  it('maps the host directory with wslpath when no browser dir is given (WSL), and uses the host path on Windows', async () => {
    const wsl = rig({ AC_DW_FILES_DIR: '/home/jdoe/dw-files', WSL_DISTRO_NAME: 'Ubuntu' });
    wsl.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
    await enterWorldFirefox({ url: URL_ }, wsl.deps);
    expect(wsl.page.setFilesCalls[0].files[0]).toMatch(/^C:\\Users\\jdoe\\dw-files\\/);
    const win = rig({ AC_DW_FILES_DIR: 'C:\\Users\\jdoe\\dw-files' }, { platform: 'win32' });
    win.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
    await enterWorldFirefox({ url: URL_ }, win.deps);
    expect(win.page.setFilesCalls[0].files[0]).toBe(`C:\\Users\\jdoe\\dw-files\\${DAT_FILE_NAMES[ALL_ROLES[0]]}`);
  });

  // The first live smoke: AC_DW_FILES_DIR=/home/<user>/ace-dats under WSL with WSL_DISTRO_NAME NOT in the environment (a job runner's shell). The raw Linux path reached the Windows
  // Firefox and input.setFiles refused it (NS_ERROR_FILE_UNRECOGNIZED_PATH). /proc/version says WSL regardless of the environment.
  const WSL_KERNEL = 'Linux version 6.6.87.2-microsoft-standard-WSL2 (root@build) (gcc) #1 SMP';
  const UNC = (p: string): string => `\\\\wsl.localhost\\Ubuntu${p.replace(/\//g, '\\')}`;
  it('WSL without WSL_DISTRO_NAME (told by /proc/version): the files reach setFiles as Windows UNC paths, never as /home/... paths', async () => {
    const r = rig({ AC_DW_FILES_DIR: '/home/jdoe/ace-dats' }, { procVersion: () => WSL_KERNEL, toWindows: UNC });
    r.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
    await enterWorldFirefox({ url: URL_ }, r.deps);
    const files = r.page.setFilesCalls[0].files;
    expect(files).toEqual(ALL_ROLES.map((role) => `\\\\wsl.localhost\\Ubuntu\\home\\jdoe\\ace-dats\\${DAT_FILE_NAMES[role]}`));
    expect(files.some((f) => f.startsWith('/'))).toBe(false);
  });
  it('WSL told by WSL_INTEROP alone maps too, and native Linux (neither the variables nor a Microsoft kernel) keeps the host path without calling wslpath', async () => {
    const interop = rig({ AC_DW_FILES_DIR: '/home/jdoe/ace-dats', WSL_INTEROP: '/run/WSL/1_interop' }, { procVersion: () => '', toWindows: UNC });
    interop.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
    await enterWorldFirefox({ url: URL_ }, interop.deps);
    expect(interop.page.setFilesCalls[0].files[0]).toMatch(/^\\\\wsl\.localhost\\/);
    const native = rig({ AC_DW_FILES_DIR: '/home/jdoe/ace-dats' }, { procVersion: () => 'Linux version 6.5.0-generic (buildd@lcy02) (gcc 13)', toWindows: () => { throw new Error('must not be called'); } });
    native.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
    await enterWorldFirefox({ url: URL_ }, native.deps);
    expect(native.page.setFilesCalls[0].files[0]).toBe(`/home/jdoe/ace-dats/${DAT_FILE_NAMES[ALL_ROLES[0]]}`);
  });
  it('an explicit importStallMs ends a stalled import that early (60 s), where the default waits 180 s; the page is closed', async () => {
    const r = rig(env);
    r.page.firstRun = () => snap({ progressLine: 'Copying game files: 41%' });
    await expect(enterWorldFirefox({ url: URL_, importStallMs: 60_000 }, r.deps)).rejects.toThrow(/first-run import stalled: the progress line has not changed for 6\d s/);
    expect(r.page.closes).toBe(1);
    expect(r.page.clock).toBeLessThan(90_000);
  });

  it('a reload keeps fastboot=0, and the account claim still gets the URL as given', async () => {
    const r = rig(env);
    r.page.firstRun = () => snap({ inputPresent: false });
    r.page.inWorld = () => r.page.gotos.length >= 2;
    await enterWorldFirefox({ url: URL_, pollMs: 2000, reloadEveryMs: 10_000 }, r.deps);
    expect(r.page.gotos.map((g) => g.url)).toEqual([`${URL_}&fastboot=0`, `${URL_}&fastboot=0`]);
    expect(r.claimed).toEqual([URL_]);
  });
  it('answers navigator.storage.persist() BEFORE the files are set: the headless lab Firefox never settles that prompt, and the client awaits it before its worker starts (the 0% stall of the second live smoke)', async () => {
    const r = rig(env);
    r.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
    await enterWorldFirefox({ url: URL_ }, r.deps);
    expect(r.page.persistAnswered).toBe(1);
    expect(r.page.events.indexOf('persist-answered')).toBeGreaterThan(-1);
    expect(r.page.events.indexOf('persist-answered')).toBeLessThan(r.page.events.indexOf('setFiles'));
    // no first-run screen: nothing to import, nothing overridden
    const none = rig(env);
    none.page.firstRun = () => snap({ inputPresent: false });
    await enterWorldFirefox({ url: URL_ }, none.deps);
    expect(none.page.persistAnswered).toBe(0);
  });
  it('a persist() override that did not take effect (false, or a rejected evaluate) logs one line naming the likely 0% stall, and the import still goes on to setFiles', async () => {
    for (const how of ['false', 'rejects'] as const) {
      const r = rig(env);
      r.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
      if (how === 'false') r.page.persistResult = false;
      else r.page.evalHook = (js) => { if (js === ANSWER_PERSIST_JS) throw new Error('page gone'); };
      await enterWorldFirefox({ url: URL_ }, r.deps);
      expect(r.logs.filter((l) => /could not override navigator\.storage\.persist\(\).*0%/.test(l)), how).toHaveLength(1);
      expect(r.page.setFilesCalls, how).toHaveLength(1);
    }
    // the working override logs nothing of the kind
    const ok = rig(env);
    ok.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
    await enterWorldFirefox({ url: URL_ }, ok.deps);
    expect(ok.logs.some((l) => /could not override/.test(l))).toBe(false);
  });
  it('the persist() override really settles the call in a page whose persist() never does', async () => {
    const fake = { storage: { persist: () => new Promise<boolean>(() => undefined) } };
    const ran = runInNewContext(ANSWER_PERSIST_JS, { navigator: fake });
    expect(ran).toBe(true);
    await expect(Promise.race([fake.storage.persist(), new Promise((res) => setTimeout(() => res('pending'), 50))])).resolves.toBe(false);
  });
  it('skips the import when the page has no first-run screen (files already stored)', async () => {
    const r = rig(env);
    r.page.firstRun = () => snap({ inputPresent: false });
    await enterWorldFirefox({ url: URL_ }, r.deps);
    expect(r.page.setFilesCalls).toEqual([]);
    expect(r.logs.some((l) => /no first-run screen/.test(l))).toBe(true);
  });

  it('clicks Continue (a DOM click in an evaluate) when storage is not persisted, once the screen asks', async () => {
    const r = rig(env);
    r.page.firstRun = (_t, since) => since === null ? snap() : r.page.continueClicks > 0 ? snap({ inputPresent: false }) : snap({ continueVisible: true, progressVisible: false, doneVisible: true });
    await enterWorldFirefox({ url: URL_ }, r.deps);
    expect(r.page.continueClicks).toBe(1);
  });

  it('a directory without a required game file throws BEFORE any file is set, and the page is closed and the claim released', async () => {
    const r = rig(env, { files: { isDir: () => true, list: () => ALL_FILES.filter((f) => f !== REQUIRED_FILES[0]), sizeMb: () => 1 } });
    await expect(enterWorldFirefox({ url: URL_ }, r.deps)).rejects.toThrow(new RegExp(`has no ${REQUIRED_FILES[0].replace('.', '\\.')}`));
    expect(r.page.setFilesCalls).toEqual([]);
    expect(r.page.closes).toBe(1);
    expect(r.released).toBe(1);
  });

  it('an error list on the screen fails the import with the page text, and closes first', async () => {
    const r = rig(env);
    r.page.firstRun = (_t, since) => since === null ? snap() : snap({ errors: ['Not a portal file'], progressVisible: false });
    await expect(enterWorldFirefox({ url: URL_ }, r.deps)).rejects.toThrow(/first-run import failed: Not a portal file/);
    expect(r.page.closes).toBe(1);
    expect(r.released).toBe(1);
  });

  it('a progress line that stops moving stalls the import (stallCheck), and closes; a moving one does not', async () => {
    const stalled = rig(env);
    stalled.page.firstRun = () => snap({ progressLine: 'Copying game files: 41%' });
    await expect(enterWorldFirefox({ url: URL_ }, stalled.deps)).rejects.toThrow(/first-run import stalled: the progress line has not changed for 18\d s/);
    expect(stalled.page.closes).toBe(1);
    // A live copy: the line moves every 8 MB chunk, so even a very long import must not trip the guard.
    const moving = rig({ ...env, AC_DW_IMPORT_TIMEOUT_MS: '99999999' });
    moving.page.firstRun = (t, since) => since === null ? snap() : since > 600_000 ? snap({ inputPresent: false }) : snap({ progressLine: `Copying game files: ${since}` });
    await expect(importGameFilesFirefox(moving.page as unknown as FirefoxPage, {}, moving.deps)).resolves.toBe('imported');
  });

  it('the overall import timeout names AC_DW_IMPORT_TIMEOUT_MS', async () => {
    const r = rig({ ...env, AC_DW_IMPORT_TIMEOUT_MS: '20000' });
    let n = 0;
    r.page.firstRun = (_t, since) => since === null ? snap() : snap({ progressLine: `line ${n++}` });
    await expect(importGameFilesFirefox(r.page as unknown as FirefoxPage, {}, r.deps)).rejects.toThrow(/did not finish within 20 s.*AC_DW_IMPORT_TIMEOUT_MS/);
  });

  it('is disabled with no AC_DW_FILES_DIR', async () => {
    const r = rig();
    await expect(importGameFilesFirefox(r.page as unknown as FirefoxPage, {}, r.deps)).resolves.toBe('disabled');
  });
});

describe('a login that does not work', () => {
  it('never entering the world throws with the page snapshot and last console lines, password redacted, and closes first', async () => {
    const r = rig({ AC_PASSWORD: 'hunter22-secret' });
    r.page.inWorld = () => false;
    r.page.onGoto = (_n, emit) => emit('connect error: password=hunter22-secret');
    const err = (await enterWorldFirefox({ url: URL_, timeoutMs: 30_000, reloadEveryMs: 0 }, r.deps).catch((e) => e)) as Error;
    expect(err.message).toMatch(/never entered world within 30 s/);
    expect(err.message).toMatch(/page: \{"screen":"connecting"/);
    expect(err.message).toMatch(/last console: connect error/);
    expect(err.message).not.toContain('hunter22-secret');
    expect(r.page.closes).toBe(1);
    expect(r.released).toBe(1);
    expect(r.exits).toEqual([]);
  });

  it('a refused login outside a queue job throws the plain refusal (no exit), after closing', async () => {
    const r = rig();
    r.page.inWorld = () => false;
    r.page.onGoto = (_n, emit) => emit("You have been booted from Asheron's Call because the password was wrong");
    await expect(enterWorldFirefox({ url: URL_, timeoutMs: 60_000, reloadEveryMs: 0 }, r.deps)).rejects.toThrow(/login refused by the game server for 'jdoe'/);
    expect(r.page.closes).toBe(1);
    expect(r.exits).toEqual([]);
  });

  it('a refused login inside a queue job closes the page and only THEN exits 78', async () => {
    const r = rig({}, { queue: () => QUEUE });
    r.page.inWorld = () => false;
    r.page.onGoto = (_n, emit) => emit("You have been booted from Asheron's Call because the password was wrong");
    await expect(enterWorldFirefox({ url: URL_, timeoutMs: 60_000, reloadEveryMs: 0 }, r.deps)).rejects.toThrow(/exited 78/);
    expect(r.exits).toEqual([78]);
    expect(r.errors.join('\n')).toMatch(/queue-account-refused: reason=login-refused/);
    const ev = r.page.events;
    expect(ev.indexOf('close-done')).toBeGreaterThan(-1);
    expect(ev.indexOf('close-done')).toBeLessThan(ev.indexOf('exit-78')); // the session.end round trip finished before the process left
    expect(ev.filter((e) => e === 'close-start')).toHaveLength(1);
    expect(r.released).toBe(1);
  });
});

describe('the staff check (needsStaff)', () => {
  it('a plain-player account prints the setup line, closes, then exits 78', async () => {
    const r = rig();
    r.page.staff = false;
    await expect(enterWorldFirefox({ url: URL_, needsStaff: true }, r.deps)).rejects.toThrow(/exited 78/);
    expect(r.errors.join('\n')).toMatch(/account-setup: account 'jdoe' is not Developer or Admin/);
    expect(r.page.events.indexOf('close-done')).toBeLessThan(r.page.events.indexOf('exit-78'));
    expect(r.released).toBe(1);
  });

  it('a staff account passes; an unreadable flag outside a queue job says so once and continues', async () => {
    const ok = rig();
    ok.page.staff = true;
    await expect(enterWorldFirefox({ url: URL_, needsStaff: true }, ok.deps)).resolves.toBeTruthy();
    expect(ok.exits).toEqual([]);
    const unknown = rig();
    unknown.page.staff = null;
    await expect(enterWorldFirefox({ url: URL_, needsStaff: true }, unknown.deps)).resolves.toBeTruthy();
    expect(unknown.errors.join('\n')).toMatch(/could not check staff status for 'jdoe'/);
    expect(unknown.exits).toEqual([]);
  });

  it('an unreadable flag inside a queue job is a refusal (78) after the close', async () => {
    const r = rig({}, { queue: () => QUEUE });
    r.page.staff = null;
    await expect(enterWorldFirefox({ url: URL_, needsStaff: true }, r.deps)).rejects.toThrow(/exited 78/);
    expect(r.errors.join('\n')).toMatch(/reason=staff-unreadable/);
    expect(r.page.events.indexOf('close-done')).toBeLessThan(r.page.events.indexOf('exit-78'));
  });

  it('is not checked when needsStaff is off', async () => {
    const r = rig();
    r.page.staff = false;
    await expect(enterWorldFirefox({ url: URL_ }, r.deps)).resolves.toBeTruthy();
  });
});

describe('connecting to the lab Firefox', () => {
  const failing = (e: Error) => rig({}, { connect: async () => { throw e; } });

  it('a socket that never opens is exit 3 (no answer), with the start command; the claim is released', async () => {
    const r = failing(new BidiClosedError('ws://127.0.0.1:9346/session: socket error'));
    const e = await enterWorldFirefox({ url: URL_ }, r.deps).catch((x) => x);
    expect(e).toBeInstanceOf(FirefoxEnterError);
    expect(e.exitCode).toBe(3);
    expect(e.message).toMatch(/perf-firefox\.ts start/);
    expect(r.released).toBe(1);
  });

  it('a refused session.new (another client holds the one session) is exit 10, naming restart', async () => {
    const r = failing(new BidiSessionBusyError('session.new', 'session not created', 'Maximum number of active sessions'));
    const e = await enterWorldFirefox({ url: URL_ }, r.deps).catch((x) => x);
    expect(e).toBeInstanceOf(FirefoxEnterError);
    expect(e.exitCode).toBe(10);
    expect(e.message).toMatch(/perf-firefox\.ts restart/);
    expect(r.released).toBe(1);
  });

  it('anything else is exit 2', async () => {
    const r = failing(new Error('boom'));
    const e = await enterWorldFirefox({ url: URL_ }, r.deps).catch((x) => x);
    expect(e.exitCode).toBe(2);
  });

  it('a refused claim returns no page and never reaches the socket (claimAccountOrExit exits 75 itself; here the claim fake throws)', async () => {
    const r = rig({}, { claim: async () => { throw new Error('account-lock: held'); } });
    await expect(enterWorldFirefox({ url: URL_ }, r.deps)).rejects.toThrow(/account-lock: held/);
    expect(r.connects).toEqual([]);
  });

  it('only 78 is ever passed to exit by this path (no code outside the lab set)', async () => {
    const codes = new Set<number>();
    for (const setup of [(r: Rig) => { r.page.staff = false; }, (r: Rig) => { r.page.inWorld = () => false; r.page.onGoto = (_n, e) => e("booted from Asheron's Call because the password"); }]) {
      const r = rig({}, { queue: () => QUEUE });
      setup(r);
      await enterWorldFirefox({ url: URL_, needsStaff: true, timeoutMs: 20_000 }, r.deps).catch(() => undefined);
      r.exits.forEach((c) => codes.add(c));
    }
    expect([...codes]).toEqual([78]);
  });
});

describe('character creation and the caller onPoll', () => {
  const NAMED = 'http://localhost:3000/?ace&account=jdoe&password=pw';

  it('createCharacter sends the create expression for that name, once, and the world is only reached because it ran', async () => {
    const r = rig();
    r.page.inWorld = () => r.page.creates.length >= 1; // the account has no character until the create went out
    await enterWorldFirefox({ url: NAMED, createCharacter: 'Tester' }, r.deps);
    expect(r.page.creates).toHaveLength(1);
    expect(r.page.creates[0]).toContain('ui.wizard.name = "Tester"');
  });

  it("role 'perf' on the perf account creates PERF_CHARACTER; on any other account it creates nothing", async () => {
    const perf = rig({ AC_ACCOUNT: PERF_ACCOUNT });
    perf.page.inWorld = () => perf.page.creates.length >= 1;
    await enterWorldFirefox({ url: `http://localhost:3000/?ace&account=${encodeURIComponent(PERF_ACCOUNT)}&password=pw`, role: 'perf' }, perf.deps);
    expect(perf.page.creates).toHaveLength(1);
    expect(perf.page.creates[0]).toContain(`ui.wizard.name = ${JSON.stringify(PERF_CHARACTER)}`);
    const other = rig();
    await enterWorldFirefox({ url: NAMED, role: 'perf' }, other.deps);
    expect(other.page.creates).toEqual([]);
  });

  it('the caller onPoll runs on every poll AND after character creation (Edge would have replaced creation with it)', async () => {
    const r = rig();
    r.page.inWorld = (t) => t >= 4000;
    const order: string[] = [];
    const base = r.page.evaluate.bind(r.page);
    r.page.evaluate = async (js: string) => { if (js.includes('onCharacterCreated')) order.push('create'); return base(js); };
    await enterWorldFirefox({ url: NAMED, createCharacter: 'Tester', pollMs: 2000, onPoll: async () => { order.push('caller'); } }, r.deps);
    expect(order.filter((o) => o === 'caller')).toHaveLength(3); // polls at t=0, 2000, 4000
    expect(order.slice(0, 2)).toEqual(['create', 'caller']);
    expect(r.page.creates.length).toBeGreaterThanOrEqual(1);
  });
});

describe('closing and the claim', () => {
  it('a close() that throws still releases the claim, and the ORIGINAL failure is what rejects', async () => {
    const r = rig();
    r.page.close = async () => { r.page.events.push('close-threw'); throw new Error('socket gone'); };
    r.page.inWorld = () => false;
    await expect(enterWorldFirefox({ url: URL_, timeoutMs: 10_000, reloadEveryMs: 0 }, r.deps)).rejects.toThrow(/never entered world/);
    expect(r.released).toBe(1);
  });

  it('a close() that throws on the exit-78 path still releases the claim, and the exit follows the attempted close', async () => {
    const r = rig();
    r.page.close = async () => { r.page.events.push('close-threw'); throw new Error('socket gone'); };
    r.page.staff = false;
    await expect(enterWorldFirefox({ url: URL_, needsStaff: true }, r.deps)).rejects.toThrow(/exited 78/);
    expect(r.released).toBe(1);
    expect(r.page.events.indexOf('close-threw')).toBeLessThan(r.page.events.indexOf('exit-78'));
  });

  it('settleMs waits after entry (and is not part of `ms`)', async () => {
    const r = rig();
    const w = await enterWorldFirefox({ url: URL_, settleMs: 7000 }, r.deps);
    expect(r.page.clock).toBe(7000);
    expect(w.ms).toBe(0);
  });

  it('the world is re-checked once after the last poll: a world that arrives exactly at the deadline is still entered', async () => {
    const r = rig();
    r.page.inWorld = (t) => t >= 10_000;
    const w = await enterWorldFirefox({ url: URL_, timeoutMs: 10_000, pollMs: 2000, reloadEveryMs: 0 }, r.deps);
    expect(w.page).toBe(r.page);
    expect(r.page.clock).toBe(10_000);
  });
});

describe('a navigation in flight is retried, not fatal', () => {
  const NAV = 'Execution context was destroyed, most likely because of a navigation';
  const envFiles = { AC_DW_FILES_DIR: '/home/jdoe/dw-files', AC_DW_FILES_DIR_BROWSER: 'C:\\Users\\jdoe\\dw-files' };

  it('an evaluate that rejects during the appear poll is retried', async () => {
    const r = rig(envFiles);
    r.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
    r.page.evalHook = (js, n) => { if (js === APPEAR_JS && n === 1) throw new Error(NAV); };
    await enterWorldFirefox({ url: URL_ }, r.deps);
    expect(r.page.setFilesCalls).toHaveLength(1);
  });

  it('an evaluate that rejects inside the import loop is retried', async () => {
    const r = rig(envFiles);
    r.page.firstRun = (_t, since) => since === null ? snap() : snap({ inputPresent: false });
    r.page.evalHook = (js, n) => { if (js === FIRST_RUN_SNAPSHOT_JS && n === 2) throw new Error(NAV); }; // call 1 = the screen check, call 2 = the first loop poll
    await enterWorldFirefox({ url: URL_ }, r.deps);
    expect(r.logs.some((l) => /first-run screen closed/.test(l))).toBe(true);
  });

  it('an evaluate that rejects in the world poll is retried', async () => {
    const r = rig();
    r.page.evalHook = (js, n) => { if (js === IN_WORLD_JS && n === 1) throw new Error('no such frame'); };
    await enterWorldFirefox({ url: URL_ }, r.deps);
    expect(r.page.clock).toBeGreaterThan(0); // the first poll failed, the second one succeeded
  });

  it.each(['Execution context was destroyed', 'frame was detached', 'no such frame', 'Target page, context or browser closed', 'the navigation was discarded'])('an onPoll that rejects with "%s" is retried', async (msg) => {
    const r = rig();
    let n = 0;
    r.page.inWorld = () => n >= 2; // only a SECOND poll can enter: the first one threw
    await enterWorldFirefox({ url: URL_, onPoll: async () => { if (++n === 1) throw new Error(msg); } }, r.deps);
    expect(n).toBe(2);
  });

  it('any other onPoll error ends the wait (closed first), instead of being retried', async () => {
    const r = rig();
    r.page.inWorld = () => false;
    await expect(enterWorldFirefox({ url: URL_, onPoll: async () => { throw new Error('no such template: Wizard'); }, timeoutMs: 30_000 }, r.deps)).rejects.toThrow(/no such template/);
    expect(r.page.closes).toBe(1);
    expect(r.released).toBe(1);
  });
});

describe('a dead socket ends the run at once (BidiClosedError is never "not yet")', () => {
  const dead = (): Error => new BidiClosedError('script.evaluate: the socket is closed');
  const envFiles = { AC_DW_FILES_DIR: '/home/jdoe/dw-files', AC_DW_FILES_DIR_BROWSER: 'C:\\Users\\jdoe\\dw-files' };

  it('in the world poll: rejects with the socket error within a poll, not after the 360 s timeout; closed and claim released', async () => {
    const r = rig();
    r.page.inWorld = () => false;
    r.page.evalHook = (js, n) => { if (js === IN_WORLD_JS && n >= 2) throw dead(); };
    await expect(enterWorldFirefox({ url: URL_ }, r.deps)).rejects.toBeInstanceOf(BidiClosedError);
    expect(r.page.clock).toBeLessThanOrEqual(2000);
    expect(r.page.closes).toBe(1);
    expect(r.released).toBe(1);
  });

  it('in the import loop: rejects at once, not after AC_DW_IMPORT_TIMEOUT_MS', async () => {
    const r = rig(envFiles);
    r.page.firstRun = (_t, since) => since === null ? snap() : snap();
    r.page.evalHook = (js, n) => { if (js === FIRST_RUN_SNAPSHOT_JS && n >= 3) throw dead(); };
    await expect(enterWorldFirefox({ url: URL_ }, r.deps)).rejects.toBeInstanceOf(BidiClosedError);
    expect(r.page.clock).toBeLessThanOrEqual(5000);
    expect(r.page.closes).toBe(1);
    expect(r.released).toBe(1);
  });

  it('in the appear poll: rejects at once', async () => {
    const r = rig(envFiles);
    r.page.evalHook = (js) => { if (js === APPEAR_JS) throw dead(); };
    await expect(enterWorldFirefox({ url: URL_ }, r.deps)).rejects.toBeInstanceOf(BidiClosedError);
    expect(r.page.clock).toBe(0);
    expect(r.page.closes).toBe(1);
    expect(r.released).toBe(1);
  });
});

describe('an unmappable game-files directory', () => {
  it('under WSL with no wslpath result and no AC_DW_FILES_DIR_BROWSER, throws before any file is set; closed, claim released', async () => {
    const r = rig({ AC_DW_FILES_DIR: '/home/jdoe/dw-files', WSL_DISTRO_NAME: 'Ubuntu' }, { toWindows: () => null });
    r.page.firstRun = () => snap();
    await expect(enterWorldFirefox({ url: URL_ }, r.deps)).rejects.toThrow(/AC_DW_FILES_DIR_BROWSER/);
    expect(r.page.setFilesCalls).toEqual([]);
    expect(r.page.closes).toBe(1);
    expect(r.released).toBe(1);
  });
});

// --- the real BidiGamePage over a fake server: the page-side sources survive the wrapper -------------------------------------------------------

describe('enterWorldFirefox with the real BidiGamePage and a fake BiDi server', () => {
  let wss: WebSocketServer | undefined;
  afterEach(async () => { for (const c of wss?.clients ?? []) c.terminate(); await new Promise<void>((r) => (wss ? wss.close(() => r()) : r())); wss = undefined; });

  it('logs in over BiDi: the world check, the first-run snapshot and the file import all run through script.evaluate / input.setFiles, and close sends session.end', async () => {
    const received: Array<{ method: string; params: any }> = [];
    let active = false;
    let filesSet = false;
    let polls = 0;
    const document = {
      querySelector: (sel: string) => (sel === '.first-run-file-input' && !filesSet ? { sharedMarker: true } : null),
      querySelectorAll: () => [],
      getElementById: () => null,
    };
    const win: Record<string, unknown> = { get __ac() { return filesSet ? {} : undefined; } };
    const sandbox = { document, window: new Proxy(win, { get: (t, k) => (k === 'acDebug' ? { collisionState: () => (++polls > 2 ? { x: 5, loginComplete: true } : { x: 0 }) } : t[k as string]) }), Promise, JSON, setTimeout };
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', () => r()));
    const port = (wss.address() as { port: number }).port;
    wss.on('connection', (sock) => sock.on('message', async (raw) => {
      const m = JSON.parse(raw.toString()) as { id: number; method: string; params: any };
      received.push({ method: m.method, params: m.params });
      const ok = (result: unknown): void => sock.send(JSON.stringify({ type: 'success', id: m.id, result }));
      switch (m.method) {
        case 'session.new': if (active) { sock.send(JSON.stringify({ type: 'error', id: m.id, error: 'session not created', message: 'Maximum number of active sessions' })); return; } active = true; return ok({ sessionId: 's1', capabilities: { browserName: 'firefox', browserVersion: '162.0', platformName: 'windows' } });
        case 'session.end': active = false; return ok({});
        case 'browsingContext.getTree': return ok({ contexts: [{ context: 'ctx-1', children: [] }] });
        case 'script.evaluate': {
          const expr = m.params.expression as string;
          if (m.params.resultOwnership === 'root') return ok({ type: 'success', result: { type: 'node', sharedId: 'node-1' }, realm: 'r' });
          try {
            const value = await runInNewContext(expr, sandbox);
            return ok(value === undefined ? { type: 'success', result: { type: 'undefined' }, realm: 'r' } : { type: 'success', result: { type: 'string', value }, realm: 'r' });
          } catch (e) { return ok({ type: 'exception', realm: 'r', exceptionDetails: { text: `Error: ${(e as Error).message}`, exception: { type: 'error' } } }); }
        }
        case 'input.setFiles': filesSet = true; return ok({});
        default: return ok({});
      }
    }));
    const envv = { AC_ACCOUNT: 'jdoe', AC_DW_FILES_DIR: '/home/jdoe/dw-files', AC_DW_FILES_DIR_BROWSER: 'C:\\Users\\jdoe\\dw-files' };
    const deps: EnterFirefoxDeps = {
      env: envv, platform: 'linux', claim: async () => null, queue: () => null, log: () => undefined, error: () => undefined,
      files: { isDir: () => true, list: () => ALL_FILES, sizeMb: () => 1 },
    };
    // The real clock runs here (no `now` seam), polling every 10 ms.
    const w = await enterWorldFirefox({ url: URL_, attach: `ws://127.0.0.1:${port}/session`, pollMs: 10, bidi: { webSocket: (u) => new WsClient(u) as never, exitGuards: false } }, deps);
    expect(w.browser).toEqual({ name: 'firefox', version: '162.0' });
    const methods = received.map((m) => m.method);
    expect(methods).toContain('browsingContext.setViewport');
    expect(received.find((m) => m.method === 'browsingContext.setViewport')!.params.viewport).toEqual({ width: 1568, height: 775 });
    const nav = received.find((m) => m.method === 'browsingContext.navigate')!;
    expect(nav.params).toMatchObject({ url: `${URL_}&fastboot=0`, wait: 'interactive' }); // own game files: ownFilesPageUrl
    const sf = received.find((m) => m.method === 'input.setFiles')!;
    expect(sf.params.files[0]).toBe(`C:\\Users\\jdoe\\dw-files\\${DAT_FILE_NAMES[ALL_ROLES[0]]}`);
    expect(sf.params.element).toEqual({ sharedId: 'node-1' });
    expect(active).toBe(true); // the caller owns the session after entry
    await w.close();
    expect(active).toBe(false); // session.end reached the server
    expect(received.map((m) => m.method)).toContain('session.end');
  }, 20_000);
});
