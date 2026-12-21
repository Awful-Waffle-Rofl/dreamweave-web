/**
 * verify-test-play.ts - the pure parts of `npm run test-play` (tools/lib/test-play.ts): settings merge, the URL it opens,
 * the password never printed, the dat/ plan, and that the URL it builds is one the page reads only where overrides are on.
 */

import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { DEFAULT_BRIDGE, IDENTITY_PATH, probeServer, DEFAULT_PORT, maskedUrl, openCommand, planDat, playUrl, redactPassword, resolveSettings, viteArgs, viteEnv } from '../tools/lib/test-play.ts';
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

  it('drops the edition define so the DreamWeave boot gate (game-folder step) is off', () => {
    const env = viteEnv({ VITE_ACJS_EDITION: 'dreamweave', PATH: '/bin' });
    expect(env.VITE_ACJS_EDITION).toBeUndefined();
    expect(env.PATH).toBe('/bin');
  });

  it('opens with explorer.exe under WSL and Windows, open on macOS, xdg-open elsewhere', () => {
    const u = 'http://127.0.0.1:3000/?a=1&b=2';
    expect(openCommand(u, 'linux', true)).toEqual({ cmd: 'explorer.exe', args: [u] });
    expect(openCommand(u, 'win32', false).cmd).toBe('explorer.exe');
    expect(openCommand(u, 'darwin', false).cmd).toBe('open');
    expect(openCommand(u, 'linux', false).cmd).toBe('xdg-open');
  });
});

const PW = 'fixture-pw-1';

describe('probeServer (is the listener this tree?)', () => {
  const reply = (ok: boolean, body: string) => async () => ({ ok, text: async () => body });

  it('ours: serves urlLogin.ts with matchUrlCharacter, asked at the identity path', async () => {
    let asked = '';
    const f = async (u: string) => { asked = u; return { ok: true, text: async () => 'export function matchUrlCharacter() {}' }; };
    expect(await probeServer(3000, f)).toBe('ours');
    expect(asked).toBe(`http://127.0.0.1:3000${IDENTITY_PATH}`);
  });

  it('another tree (file without the token, or a 404, or the SPA fallback): other', async () => {
    expect(await probeServer(3000, reply(true, 'export function resolveUrlLogin() {}'))).toBe('other');
    expect(await probeServer(3000, reply(false, ''))).toBe('other');
    expect(await probeServer(3000, reply(true, '<!doctype html>'))).toBe('other');
  });

  it('nothing listening: down', async () => {
    expect(await probeServer(3000, async () => { throw new Error('ECONNREFUSED'); })).toBe('down');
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
