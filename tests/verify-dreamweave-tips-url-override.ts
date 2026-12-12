/**
 * DreamWeave tutorial tips: the `?tips=0` page-URL override and the live tools' default that sends it (owner request
 * 2026-12-12: the new-player card was on every live-tool screenshot).
 *
 * Covers: the pure gate (honoured in a dev or agent build, ignored in the player build, only the value 0); the real
 * `notify` entry point on a manual clock (override on -> no card and nothing written to storage, whatever the stored
 * state; override absent -> the card, as the positive control; player build -> the override is ignored; an explicit
 * "tips on" ends the override); and the tools' URL builders (`gameUrl`, `doorUrl`: tips=0 by default, with the opt-outs
 * `--param tips=1`, `AC_TIPS=1` and a URL that names `tips`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { tipsOffByUrl } from '../packages/renderer/src/dreamweave/tips/urlOverride.js';
import { WORLD_ENTRY_DELAY_MS } from '../packages/renderer/src/dreamweave/tips/engine.js';
import { TIPS_STORE_KEY } from '../packages/renderer/src/dreamweave/tips/store.js';
import { notify, resetTips, resetTipsHost, setTipsEnabled, tipsEnabled } from '../packages/renderer/src/dreamweave/tips/index.js';
import { doorUrl, gameUrl, withParams, withToolTipsOff } from '../tools/lib/game-session.ts';

afterEach(() => {
  resetTipsHost();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('tipsOffByUrl (the gate, same shape as localStreamEnabled)', () => {
  const dev = { urlOverrides: true, agentBuild: false };
  const agent = { urlOverrides: false, agentBuild: true };
  const player = { urlOverrides: false, agentBuild: false };

  it('honours ?tips=0 in a dev build and in an agent build', () => {
    expect(tipsOffByUrl('?ace&account=a&tips=0', dev)).toBe(true);
    expect(tipsOffByUrl('?tips=0', agent)).toBe(true);
    expect(tipsOffByUrl('?tips=0', { urlOverrides: true, agentBuild: true })).toBe(true);
  });

  it('ignores ?tips=0 in the player build', () => {
    expect(tipsOffByUrl('?tips=0', player)).toBe(false);
    expect(tipsOffByUrl('?ace&account=a&tips=0&diag=1', player)).toBe(false);
  });

  it('does nothing for any other value or no param, in every build', () => {
    for (const flags of [dev, agent, player]) {
      for (const q of ['', '?', '?tips=1', '?tips=', '?tips=00', '?tips=false', '?tips=off', '?tip=0', '?xtips=0', '?localStream=0']) {
        expect(tipsOffByUrl(q, flags), `${JSON.stringify(q)} ${JSON.stringify(flags)}`).toBe(false);
      }
    }
  });
});

// -- the real entry point ------------------------------------------------------------------------------------------

/**
 * `notify` on a stubbed browser: a manual clock, a recording storage, and a `window` that holds the page query and the
 * poll the host registers. `defaultDeps` (the wiring under test) reads exactly these globals.
 */
async function page(search: string, stored?: unknown) {
  resetTipsHost();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
  const doc = win.document as Document;
  let now = 0;
  let poll: (() => void) | null = null;
  const store = new Map<string, string>();
  if (stored !== undefined) store.set(TIPS_STORE_KEY, JSON.stringify(stored));
  const writes: string[] = [];
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { writes.push(k); store.set(k, v); },
  } as unknown as Storage;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', {
    location: { search },
    setInterval: (cb: () => void) => { poll = cb; return 1; },
    clearInterval: () => { poll = null; },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  });
  return {
    store, writes,
    at: (t: number): void => { now = t; poll?.(); },
    polling: () => poll !== null,
    card: (): Element | null => doc.querySelector('.dwtip-card'),
  };
}

describe('the real notify entry point with ?tips=0 (dev build: vitest runs with DEV on)', () => {
  it('positive control: without the override the welcome card shows after the settle delay', async () => {
    const p = await page('?ace&account=a');
    notify({ type: 'worldEntered' });
    expect(p.polling()).toBe(true);
    p.at(WORLD_ENTRY_DELAY_MS);
    expect(p.card()).not.toBeNull();
    expect(tipsEnabled()).toBe(true);
  });

  it('?tips=0: no card, no poll, tipsEnabled() false, and NOTHING is written to storage', async () => {
    const p = await page('?ace&account=a&tips=0');
    notify({ type: 'worldEntered' });
    expect(p.polling()).toBe(false);
    p.at(WORLD_ENTRY_DELAY_MS * 10);
    expect(p.card()).toBeNull();
    expect(tipsEnabled()).toBe(false);
    expect(p.writes).toEqual([]);
    expect(p.store.has(TIPS_STORE_KEY)).toBe(false);
  });

  it('?tips=0 over a stored state that has tips on: no card, and the stored state is left exactly as it was', async () => {
    const stored = { v: 1, disabled: false, seen: ['welcome'] };
    const p = await page('?tips=0', stored);
    notify({ type: 'worldEntered' });
    p.at(1e6);
    expect(p.card()).toBeNull();
    expect(p.writes).toEqual([]);
    expect(JSON.parse(p.store.get(TIPS_STORE_KEY)!)).toEqual(stored);
  });

  it('?tips=1 leaves the stored disabled state in charge', async () => {
    const p = await page('?tips=1', { v: 1, disabled: true, seen: [] });
    notify({ type: 'worldEntered' });
    p.at(1e6);
    expect(p.card()).toBeNull();
    expect(tipsEnabled()).toBe(false);
  });

  it('before the host exists, tipsEnabled() already reports the override; an explicit "tips on" ends it for the page', async () => {
    const p = await page('?tips=0');
    expect(tipsEnabled()).toBe(false);
    setTipsEnabled(true);
    expect(tipsEnabled()).toBe(true);
    expect(JSON.parse(p.store.get(TIPS_STORE_KEY)!)).toMatchObject({ disabled: false });
    notify({ type: 'worldEntered' });
    p.at(WORLD_ENTRY_DELAY_MS);
    expect(p.card()).not.toBeNull();
  });

  it('"Show all tips again" before the host exists also ends the override', async () => {
    const p = await page('?tips=0');
    resetTips();
    notify({ type: 'worldEntered' });
    p.at(WORLD_ENTRY_DELAY_MS);
    expect(p.card()).not.toBeNull();
  });
});

describe('the real notify entry point in the player build', () => {
  it('ignores ?tips=0: the card shows and tipsEnabled() is true', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_ACJS_URL_OVERRIDES', '');
    const p = await page('?ace&account=a&tips=0');
    expect(tipsEnabled()).toBe(true);
    notify({ type: 'worldEntered' });
    p.at(WORLD_ENTRY_DELAY_MS);
    expect(p.card()).not.toBeNull();
  });

  it('a URL-overrides production-shaped build (VITE_ACJS_URL_OVERRIDES=1) honours it', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_ACJS_URL_OVERRIDES', '1');
    const p = await page('?tips=0');
    notify({ type: 'worldEntered' });
    p.at(1e6);
    expect(p.card()).toBeNull();
    expect(tipsEnabled()).toBe(false);
  });
});

// -- the tools' URL builders ---------------------------------------------------------------------------------------

describe('the live tools send tips=0 by default', () => {
  const env = { AC_BASE: 'http://localhost:3215/', AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ACCOUNT: 'jdoe', AC_PASSWORD: 'pw' } as NodeJS.ProcessEnv;
  const tipsOf = (u: string): string[] => new URL(u).searchParams.getAll('tips');

  it('gameUrl: tips=0 once, on the default path, with diag=1 still there', () => {
    const u = gameUrl({ env, cb: 'x', params: [['diag', '1']] });
    expect(tipsOf(u)).toEqual(['0']);
    expect(new URL(u).searchParams.get('diag')).toBe('1');
    expect(u.startsWith('http://localhost:3215/?ace&bridge=ws://127.0.0.1:9090&account=jdoe&password=pw')).toBe(true);
  });

  it('gameUrl: a caller that passes its own params (no diag helper) is covered too', () => {
    expect(tipsOf(gameUrl({ env, params: [['arrivalslice', '1']] }))).toEqual(['0']);
    expect(tipsOf(gameUrl({ env, params: [] }))).toEqual(['0']);
  });

  it('doorUrl: both the door page and the door-off page carry tips=0', () => {
    expect(tipsOf(doorUrl({ door: true, env, params: [] }))).toEqual(['0']);
    expect(tipsOf(doorUrl({ door: false, env, params: [['warmcensus', '1']] }))).toEqual(['0']);
  });

  it('opt-out: a --param tips=1 (it arrives as a param pair) is kept and no tips=0 is added', () => {
    const u = gameUrl({ env, params: [['tips', '1']] });
    expect(tipsOf(u)).toEqual(['1']);
    expect(tipsOf(doorUrl({ door: true, env, params: [['tips', '1']] }))).toEqual(['1']);
  });

  it('opt-out: AC_TIPS=1 / on / true / yes leave the URL without tips; 0, empty and junk do not', () => {
    for (const v of ['1', 'on', 'TRUE', 'yes', ' 1 ']) expect(tipsOf(gameUrl({ env: { ...env, AC_TIPS: v }, params: [] })), v).toEqual([]);
    for (const v of ['0', '', 'off', 'maybe']) expect(tipsOf(gameUrl({ env: { ...env, AC_TIPS: v }, params: [] })), v).toEqual(['0']);
    expect(tipsOf(doorUrl({ door: true, env: { ...env, AC_TIPS: '1' }, params: [] }))).toEqual([]);
  });

  it('opt-out: an AC_URL that already names tips is left alone, and one that does not gets tips=0', () => {
    expect(tipsOf(gameUrl({ env: { AC_URL: 'http://h/?ace&account=a&password=b&tips=1' } as NodeJS.ProcessEnv, params: [] }))).toEqual(['1']);
    expect(tipsOf(gameUrl({ env: { AC_URL: 'http://h/?ace&account=a&password=b' } as NodeJS.ProcessEnv, params: [] }))).toEqual(['0']);
  });

  it('withToolTipsOff is the one decision: appended last, nothing else changed', () => {
    const u = 'http://localhost:3215/?ace&account=a';
    expect(withParams(u, withToolTipsOff(u, [], {}))).toBe(`${u}&tips=0`);
    expect(withParams(u, withToolTipsOff(u, [['x', '1']], {}))).toBe(`${u}&x=1&tips=0`);
    expect(withToolTipsOff(u, [['tips', '1']], {})).toEqual([['tips', '1']]);
    expect(withToolTipsOff(`${u}&tips=1`, [], {})).toEqual([]);
    expect(withToolTipsOff(u, [], { AC_TIPS: '1' })).toEqual([]);
  });
});
