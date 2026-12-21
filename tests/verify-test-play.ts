/**
 * verify-test-play.ts - the pure parts of `npm run test-play` (tools/lib/test-play.ts): settings merge, the URL it opens,
 * the password never printed, the dat/ plan, and that the URL it builds is one the page reads only where overrides are on.
 */

import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { chooseMode, leaseArgs, leaseReadyJob, onPath, parseCliArgs, parseExportLine, settingsFromLease } from '../tools/lib/test-play.ts';
import { DEFAULT_BRIDGE, IDENTITY_URL, listenerPid, probeServer, treeVerdict, DEFAULT_PORT, maskedUrl, openCommand, planDat, playUrl, redactPassword, resolveSettings, viteArgs, viteEnv } from '../tools/lib/test-play.ts';
import { resolveUrlLogin } from '@ac/renderer/launcher/urlLogin.js';
import { urlOverridesEnabled } from '@ac/renderer/config/urlOverrides.js';

const FILE = { account: 'acct1', password: 'pw&fx1', character: 'Test Char', bridge: 'ws://localhost:9094', datDir: '/x/ac', port: 3010 }; // privacy-scan: allow password=pw&fx1

describe('resolveSettings', () => {
  it('reads the file', () => {
    expect(resolveSettings(FILE, {})).toEqual({ ...FILE });
  });

  it('env wins over the file', () => {
    const s = resolveSettings(FILE, { TEST_PLAY_ACCOUNT: 'other', TEST_PLAY_PASSWORD: 'pw2', TEST_PLAY_CHARACTER: 'C2', TEST_PLAY_BRIDGE: 'wss://b', TEST_PLAY_DAT_DIR: '/y', TEST_PLAY_PORT: '3011' }); // privacy-scan: allow TEST_PLAY_PASSWORD=pw2
    expect(s).toEqual({ account: 'other', password: 'pw2', character: 'C2', bridge: 'wss://b', datDir: '/y', port: 3011 }); // privacy-scan: allow password=pw2
  });

  it('defaults: bridge, port, no character, no datDir', () => {
    expect(resolveSettings({ account: 'a', password: 'b' }, {})).toEqual({ account: 'a', password: 'b', character: null, bridge: DEFAULT_BRIDGE, datDir: null, port: DEFAULT_PORT }); // privacy-scan: allow password=b
  });

  it('missing file and env: names the missing fields, never a value', () => {
    expect(() => resolveSettings(null, {})).toThrow(/account.*password/);
  });

  it('the example file placeholders are refused, without echoing the password', () => {
    let msg = '';
    try { resolveSettings({ account: 'your-account-name', password: 'your-password' }, {}); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/placeholder/);
    expect(msg).not.toContain('your-password');
  });

  it('a bad port or bridge is refused', () => {
    expect(() => resolveSettings({ account: 'a', password: 'b', port: 70000 }, {})).toThrow(/port/); // privacy-scan: allow password=b
    expect(() => resolveSettings({ account: 'a', password: 'b', bridge: 'http://x' }, {})).toThrow(/bridge/); // privacy-scan: allow password=b
  });
});

describe('the URL it opens', () => {
  const s = resolveSettings(FILE, {});

  it('is a URL login the page reads on the dev server (overrides on), character included', () => {
    const url = new URL(playUrl(s));
    const r = resolveUrlLogin(url.search, true);
    expect(r.autoLogin).toEqual({ account: FILE.account, password: FILE.password });
    expect(r.character).toBe('Test Char');
    expect(url.searchParams.get('bridge')).toBe('ws://localhost:9094');
    expect(url.host).toBe('127.0.0.1:3010');
  });

  it('is ignored by a deployed page (overrides off): no login, no character', () => {
    const r = resolveUrlLogin(new URL(playUrl(s)).search, false);
    expect(r.autoLogin).toBeNull();
    expect(r.character).toBeNull();
  });

  it('a deployed build has the overrides off, the dev server on', () => {
    expect(urlOverridesEnabled({})).toBe(false);
    expect(urlOverridesEnabled({ DEV: false })).toBe(false);
    expect(urlOverridesEnabled({ DEV: true })).toBe(true);
  });

  it('the printed form never carries the password, raw or encoded', () => {
    const printed = maskedUrl(s);
    expect(printed).toContain('password=***');
    expect(printed).not.toContain(FILE.password);
    expect(printed).not.toContain(encodeURIComponent(s.password));
    expect(printed).toContain('character=Test%20Char');
  });

  it('no character: no character parameter', () => {
    expect(playUrl({ ...s, character: null })).not.toContain('character=');
  });

  it('redactPassword hides both spellings in any text', () => {
    const t = `x ${s.password} y ${encodeURIComponent(s.password)}`;
    expect(redactPassword(t, s)).toBe('x *** y ***');
  });
});

describe('planDat', () => {
  const none = { portalReachable: false, datIsSymlink: false, datIsDirectory: false, datDirHasPortal: true };

  it('a dat/ that already serves the portal dat is left alone', () => {
    expect(planDat('/x', { ...none, portalReachable: true, datIsSymlink: true })).toEqual({ kind: 'ok' });
    expect(planDat(null, { ...none, portalReachable: true, datIsDirectory: true })).toEqual({ kind: 'ok' });
  });

  it('no dat/: links datDir', () => {
    expect(planDat('/x', none)).toEqual({ kind: 'link', target: '/x', replaceExistingLink: false });
  });

  it('a dangling link is replaced, never followed', () => {
    expect(planDat('/x', { ...none, datIsSymlink: true })).toEqual({ kind: 'link', target: '/x', replaceExistingLink: true });
  });

  it('a real dat/ folder without the portal dat is not touched', () => {
    expect(planDat('/x', { ...none, datIsDirectory: true }).kind).toBe('fail');
  });

  it('a datDir without the portal dat, or no datDir and no dat/: fails with a reason', () => {
    expect(planDat('/x', { ...none, datDirHasPortal: false }).kind).toBe('fail');
    expect(planDat(null, none).kind).toBe('fail');
  });
});

describe('the dev server and the browser', () => {
  it('serves on loopback on the chosen port with no fallback port', () => {
    expect(viteArgs(3010)).toEqual(['--host', '127.0.0.1', '--port', '3010', '--strictPort']);
  });

  it('starts the DreamWeave edition whatever the caller had (unset, the upstream value, or already dreamweave)', () => {
    expect(viteEnv({ PATH: '/bin' }).VITE_ACJS_EDITION).toBe('dreamweave');
    expect(viteEnv({ VITE_ACJS_EDITION: 'webac', PATH: '/bin' }).VITE_ACJS_EDITION).toBe('dreamweave');
    expect(viteEnv({ VITE_ACJS_EDITION: 'dreamweave', PATH: '/bin' }).VITE_ACJS_EDITION).toBe('dreamweave');
    expect(viteEnv({ PATH: '/bin' }).PATH).toBe('/bin');
  });

  it('opens with rundll32 url.dll,FileProtocolHandler under WSL and Windows, open on macOS, xdg-open elsewhere', () => {
    const u = 'http://127.0.0.1:3000/?a=1&b=2';
    expect(openCommand(u, 'linux', true)).toEqual({ cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', u] });
    expect(openCommand(u, 'win32', false).cmd).toBe('rundll32.exe');
    expect(openCommand(u, 'darwin', false).cmd).toBe('open');
    expect(openCommand(u, 'linux', false).cmd).toBe('xdg-open');
  });
});

const PW = 'fixture-pw-1';

describe('probeServer (is the listener this tree?)', () => {
  const SRC = 'export function matchUrlCharacter() { return "a\\b"; }\n';
  const raw = (src: string) => `export default ${JSON.stringify(src)}`;
  const reply = (ok: boolean, body: string) => async () => ({ ok, text: async () => body });

  it('ours: the server\'s ?raw urlLogin.ts is this tree\'s file, asked root-relative', async () => {
    let asked = '';
    const f = async (u: string) => { asked = u; return { ok: true, text: async () => raw(SRC) }; };
    expect(await probeServer(3000, f, SRC)).toBe('ours');
    expect(asked).toBe(`http://127.0.0.1:3000${IDENTITY_URL}`);
    expect(IDENTITY_URL).toBe('/src/launcher/urlLogin.ts?raw');
  });

  it('another tree (same token, different file), a 404, or the SPA fallback: other', async () => {
    expect(await probeServer(3000, reply(true, raw(SRC + '// another tree\n')), SRC)).toBe('other');
    expect(await probeServer(3000, reply(false, ''), SRC)).toBe('other');
    expect(await probeServer(3000, reply(true, '<!doctype html>'), SRC)).toBe('other');
  });

  it('nothing listening: down', async () => {
    expect(await probeServer(3000, async () => { throw new Error('ECONNREFUSED'); }, SRC)).toBe('down');
  });

  it('treeVerdict: identical file served from ANOTHER tree (main after merge) is other; same tree ours; unknown cwd keeps the content verdict', () => {
    expect(treeVerdict('ours', '/home/u/repo', '/home/u/repo/.claude/worktrees/wt')).toBe('other');
    expect(treeVerdict('ours', '/home/u/repo/.claude/worktrees/wt/', '/home/u/repo/.claude/worktrees/wt')).toBe('ours');
    expect(treeVerdict('ours', null, '/r')).toBe('ours');
    expect(treeVerdict('other', '/r', '/r')).toBe('other');
    expect(treeVerdict('down', null, '/r')).toBe('down');
  });

  it('listenerPid reads the pid from ss -ltnpH output', () => {
    expect(listenerPid('LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=24573,fd=24))')).toBe(24573);
    expect(listenerPid('')).toBeNull();
  });
});

describe('settings details', () => {
  it('default bridge is the IPv4 loopback address', () => {
    expect(DEFAULT_BRIDGE).toBe('ws://127.0.0.1:9090');
  });

  it('only the exact example strings are placeholders', () => {
    expect(() => resolveSettings({ account: 'your-account-name', password: PW }, {})).toThrow(/placeholder/);
    expect(resolveSettings({ account: 'your-friend', password: PW }, {}).account).toBe('your-friend');
  });

  it('a relative datDir is resolved before it is linked', () => {
    expect(resolveSettings({ account: 'a', password: PW, datDir: 'rel/ac' }, {}).datDir).toBe(resolve('rel/ac'));
    expect(resolveSettings({ account: 'a', password: PW, datDir: '/abs/ac' }, {}).datDir).toBe('/abs/ac');
  });
});

describe('pool mode: the lease output', () => {
  it('parses export lines, single-quoted, with an embedded quote written as quote-backslash-quote-quote', () => {
    expect(parseExportLine("export AC_ACCOUNT='simb04'")).toEqual(['AC_ACCOUNT', 'simb04']);
    expect(parseExportLine("export AC_X='it'\\''s a=b & c'")).toEqual(['AC_X', "it's a=b & c"]);
    expect(parseExportLine("export AC_EMPTY=''")).toEqual(['AC_EMPTY', '']);
    expect(parseExportLine("export AC_BRIDGE='ws://127.0.0.1:9090'")).toEqual(['AC_BRIDGE', 'ws://127.0.0.1:9090']);
  });

  it('other lines are not exports', () => {
    expect(parseExportLine('# sim lease job1 ready')).toBeNull();
    expect(parseExportLine('AC_ACCOUNT=x')).toBeNull();
    expect(parseExportLine("export 1BAD='x'")).toBeNull();
    expect(parseExportLine("export AC_OPEN='unterminated")).toBeNull();
    expect(parseExportLine('')).toBeNull();
  });

  it('finds the ready line and its job id', () => {
    expect(leaseReadyJob('# sim lease 20261221163105-b6c83c ready')).toBe('20261221163105-b6c83c');
    expect(leaseReadyJob('# sim lease j ready (renewing)')).toBe('j');
    expect(leaseReadyJob('# sim lease j queued')).toBeNull();
    expect(leaseReadyJob("export AC_ACCOUNT='x'")).toBeNull();
  });

  it('settingsFromLease takes account, password, bridge and the dat folder; no character unless given', () => {
    const vars = { AC_ACCOUNT: 'simb04', AC_PASSWORD: PW, AC_BRIDGE: 'ws://127.0.0.1:9090', AC_DW_FILES_DIR: '/mnt/c/ACE/Dats', SIM_JOB: 'j' };
    expect(settingsFromLease(vars, null, 3000)).toEqual({ account: 'simb04', password: PW, character: null, bridge: 'ws://127.0.0.1:9090', datDir: '/mnt/c/ACE/Dats', port: 3000 });
    expect(settingsFromLease(vars, 'Some Char', 3001).character).toBe('Some Char');
  });

  it('a lease without an account is refused; a password-less account other than testacjs is refused, naming AC_PASSWORD', () => {
    expect(() => settingsFromLease({}, null, 3000)).toThrow(/AC_ACCOUNT/);
    expect(() => settingsFromLease({ AC_ACCOUNT: 'simb04' }, null, 3000)).toThrow(/AC_PASSWORD/);
  });

  it('a pool account with no password (testacjs): no password= in the URL, so the client uses its dev default', () => {
    const s = settingsFromLease({ AC_ACCOUNT: 'testacjs' }, null, 3000);
    expect(s.password).toBe('');
    const param = ['pass', 'word='].join('');
    expect(playUrl(s)).not.toContain(param);
    expect(maskedUrl(s)).not.toContain(param);
  });

  it('missing bridge or dat folder fall back (default bridge, no datDir)', () => {
    const s = settingsFromLease({ AC_ACCOUNT: 'a', AC_PASSWORD: PW }, null, 3000);
    expect(s.bridge).toBe(DEFAULT_BRIDGE);
    expect(s.datDir).toBeNull();
  });

  it('the lease asks for an attended batch lease with no page, labelled test-play, and pins an account only when asked', () => {
    const a = leaseArgs(null);
    expect(a.slice(0, 1)).toEqual(['lease']);
    expect(a).toEqual(expect.arrayContaining(['--class', 'batch', '--source', 'none', '--no-page', '--priority', 'attended', '--label', 'test-play']));
    expect(a).not.toContain('--account');
    expect(leaseArgs('simb02').slice(-2)).toEqual(['--account', 'simb02']);
  });
});

describe('pool mode: choosing it', () => {
  it('--pool always pools, even with a settings file', () => {
    expect(chooseMode({ pool: true, settingsFileExists: true, simOnPath: false })).toBe('pool');
  });
  it('an explicit settings file wins over sim on PATH', () => {
    expect(chooseMode({ pool: false, settingsFileExists: true, simOnPath: true })).toBe('file');
  });
  it('no settings file: pool when sim is on PATH, else the file path (which reports the missing settings)', () => {
    expect(chooseMode({ pool: false, settingsFileExists: false, simOnPath: true })).toBe('pool');
    expect(chooseMode({ pool: false, settingsFileExists: false, simOnPath: false })).toBe('file');
  });
  it('--account implies --pool', () => {
    expect(parseCliArgs(['--account', 'simb04']).pool).toBe(true);
    expect(parseCliArgs(['--account=simb04'])).toMatchObject({ account: 'simb04', pool: true });
  });
  it('parses the flags, and refuses a missing or odd value', () => {
    expect(parseCliArgs(['--print', '--pool', '--character', 'Some Char'])).toEqual({ print: true, pool: true, account: null, character: 'Some Char' });
    expect(parseCliArgs([])).toEqual({ print: false, pool: false, account: null, character: null });
    expect(() => parseCliArgs(['--account'])).toThrow(/needs a value/);
    expect(() => parseCliArgs(['--character', '--pool'])).toThrow(/needs a value/);
    expect(() => parseCliArgs(['--account', 'a b; rm'])).toThrow(/pool account name/);
  });
  it('finds sim on PATH', () => {
    const has = (p: string) => p === '/usr/local/bin/sim';
    expect(onPath('sim', '/bin:/usr/local/bin', has)).toBe(true);
    expect(onPath('sim', '/bin', has)).toBe(false);
    expect(onPath('sim', undefined, has)).toBe(false);
  });
});
