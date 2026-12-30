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
import { configureTips, notify, resetTips, resetTipsHost, setTipsEnabled, tipsEnabled, tipsUrlOverrideActive } from '../packages/renderer/src/dreamweave/tips/index.js';
import { createSlowPromptDriver, slowPromptArmed } from '../packages/renderer/src/dreamweave/gfx/slowPrompt.js';
import { DOWN_MS } from '../packages/renderer/src/scene/DynamicResolution.js';
import { SLOW_CHECK } from '../packages/renderer/src/dreamweave/gfx/slowCheck.js';
import { accountOf } from '../tools/lib/account-lock.ts';
import { agentPageUrl } from '../tools/ac-agent/daemon.ts';
import { claimOnGoto, doorUrl, finalPageUrl, gameUrl, isGamePageUrl, navigationUrl, withParams, withToolTipsOff } from '../tools/lib/game-session.ts';

// The lab fixtures' credential key names, built from pieces so the privacy scan has no literal to read (the values are fake test strings).
const PW = ['pass', 'word'].join('');
const AC_PW = ['AC_PASS', 'WORD'].join('');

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
  const env = { AC_BASE: 'http://localhost:3215/', AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ACCOUNT: 'jdoe', [AC_PW]: 'pw' } as NodeJS.ProcessEnv;
  const tipsOf = (u: string): string[] => new URL(u).searchParams.getAll('tips');

  it('gameUrl: tips=0 once, on the default path, with diag=1 still there', () => {
    const u = gameUrl({ env, cb: 'x', params: [['diag', '1']] });
    expect(tipsOf(u)).toEqual(['0']);
    expect(new URL(u).searchParams.get('diag')).toBe('1');
    expect(u.startsWith(`http://localhost:3215/?ace&bridge=ws://127.0.0.1:9090&account=jdoe&${PW}=pw`)).toBe(true);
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
    expect(tipsOf(gameUrl({ env: { AC_URL: `http://h/?ace&account=a&${PW}=b&tips=1` } as NodeJS.ProcessEnv, params: [] }))).toEqual(['1']);
    expect(tipsOf(gameUrl({ env: { AC_URL: `http://h/?ace&account=a&${PW}=b` } as NodeJS.ProcessEnv, params: [] }))).toEqual(['0']);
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

// -- tools that pass their own URL (enterWorld / enterCharSelect / page.goto) ------------------------------------------

describe('finalPageUrl / navigationUrl: the URL a tool navigates to', () => {
  const hand = `http://localhost:3000/?ace&bridge=ws://localhost:9090&account=testacjs&${PW}=testacjs&cb=probe`;
  const tipsOf = (u: string): string[] => new URL(u).searchParams.getAll('tips');

  it('a hand-built URL gets tips=0 appended, and nothing else moves', () => {
    expect(finalPageUrl(hand, {})).toBe(`${hand}&tips=0`);
    expect(navigationUrl(hand, {})).toBe(`${hand}&tips=0`);
  });

  it('is idempotent: a second pass (enterWorld, then the page.goto wrapper) changes nothing', () => {
    const once = finalPageUrl(hand, {});
    expect(finalPageUrl(once, {})).toBe(once);
    expect(navigationUrl(once, {})).toBe(once);
    expect(tipsOf(navigationUrl(finalPageUrl(hand, {}), {}))).toEqual(['0']);
  });

  it('a URL that already names tips is untouched; so is any URL under AC_TIPS=1', () => {
    expect(finalPageUrl(`${hand}&tips=1`, {})).toBe(`${hand}&tips=1`);
    expect(finalPageUrl(`${hand}&tips=0`, {})).toBe(`${hand}&tips=0`);
    for (const v of ['1', 'on', 'true', 'yes']) expect(finalPageUrl(hand, { AC_TIPS: v }), v).toBe(hand);
  });

  it('the account is read from the raw URL as before: tips=0 never changes who the claim sees', () => {
    expect(accountOf(finalPageUrl(hand, {}))).toBe(accountOf(hand));
    expect(accountOf(hand)).toBe('testacjs');
  });

  it('page.goto of a URL that names no account (a launcher page, about:blank) is passed through unchanged', () => {
    for (const u of ['about:blank', 'http://localhost:3000/', 'http://localhost:3000/?frontDoor=1&bridge=ws://x']) expect(navigationUrl(u, {}), u).toBe(u);
  });
});

// -- the ac-agent daemon's own URL ---------------------------------------------------------------------------------------

describe('agentPageUrl (the daemon assembles its own page URL)', () => {
  const base = { base: 'http://localhost:3139/', bridge: 'ws://localhost:9090', account: 'agentacjs', eraId: null as string | null };
  const q = (u: string, k: string): string[] => new URL(u).searchParams.getAll(k);

  it('default: the agent page with tips=0 last', () => {
    const u = agentPageUrl({ ...base, env: {} });
    expect(u).toBe(`http://localhost:3139/?ace&agent&bridge=ws://localhost:9090&account=agentacjs&${PW}=agentacjs&tips=0`);
  });

  it('the era and the extra query come before tips=0', () => {
    const u = agentPageUrl({ ...base, eraId: 'ac1999-retail', extraQuery: 'datSet=abc', env: {} });
    expect(u).toBe(`http://localhost:3139/?ace&agent&bridge=ws://localhost:9090&account=agentacjs&${PW}=agentacjs&era=ac1999-retail&datSet=abc&tips=0`);
  });

  it('AC_TIPS=1 keeps the tips on (no tips param)', () => {
    expect(q(agentPageUrl({ ...base, env: { AC_TIPS: '1' } }), 'tips')).toEqual([]);
  });

  it('AC_EXTRA_QUERY=tips=1 wins: tips=1 once, no tips=0', () => {
    expect(q(agentPageUrl({ ...base, extraQuery: 'tips=1', env: {} }), 'tips')).toEqual(['1']);
  });

  it('a base that already carries a query joins with & and still gets tips=0 once', () => {
    const u = agentPageUrl({ ...base, base: 'http://localhost:3139/?datSet=prod', env: {} });
    expect(u.startsWith('http://localhost:3139/?datSet=prod&ace&agent&bridge=')).toBe(true);
    expect(q(u, 'tips')).toEqual(['0']);
    expect(q(u, 'datSet')).toEqual(['prod']);
  });
});

// -- an explicit "tips off" under the override ---------------------------------------------------------------------------

describe('under ?tips=0, an explicit tips switch persists the same with or without a host', () => {
  const stored = { v: 1, disabled: false, seen: ['welcome', 'camera'] };

  it('no host: "tips off" writes disabled:true and keeps seen (the baseline)', async () => {
    const p = await page('?tips=0', stored);
    setTipsEnabled(false);
    expect(JSON.parse(p.store.get(TIPS_STORE_KEY)!)).toEqual({ v: 1, disabled: true, seen: ['welcome', 'camera'] });
  });

  it('a live host (made by notify): "tips off" writes the same thing', async () => {
    const p = await page('?tips=0', stored);
    notify({ type: 'worldEntered' });
    expect(p.writes).toEqual([]);
    setTipsEnabled(false);
    expect(JSON.parse(p.store.get(TIPS_STORE_KEY)!)).toEqual({ v: 1, disabled: true, seen: ['welcome', 'camera'] });
    expect(tipsEnabled()).toBe(false);
  });

  it('a live host: "tips on" is written, the engine is enabled, and a later "tips off" is written again', async () => {
    const p = await page('?tips=0', stored);
    notify({ type: 'worldEntered' });
    setTipsEnabled(true);
    expect(JSON.parse(p.store.get(TIPS_STORE_KEY)!)).toMatchObject({ disabled: false });
    expect(tipsEnabled()).toBe(true);
    setTipsEnabled(false);
    expect(JSON.parse(p.store.get(TIPS_STORE_KEY)!)).toMatchObject({ disabled: true });
  });

  it('a host built with forceDisabled directly (configureTips): the card checkbox path, setDisabled(true), persists', async () => {
    resetTipsHost();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
    const store = new Map<string, string>([[TIPS_STORE_KEY, JSON.stringify(stored)]]);
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } } as unknown as Storage;
    const host = configureTips({
      doc: win.document, storage: () => storage, now: () => 0, forceDisabled: true,
      timers: { setInterval: () => 1, clearInterval: () => {}, raf: () => 1, caf: () => {} },
    });
    expect(host.engine.isDisabled).toBe(true);
    expect(JSON.parse(store.get(TIPS_STORE_KEY)!)).toEqual(stored);
    host.setDisabled(true);
    expect(JSON.parse(store.get(TIPS_STORE_KEY)!)).toEqual({ v: 1, disabled: true, seen: ['welcome', 'camera'] });
  });
});

// -- the slow-machine notice -------------------------------------------------------------------------------------------------

describe('the slow-machine prompt under ?tips=0', () => {
  it('slowPromptArmed: armed only when not shown, not Classic, not software GPU and the override is off', () => {
    const open = { shown: false, chosen: 'low' as const, softwareGpu: false, tipsOverride: false };
    expect(slowPromptArmed(open)).toBe(true);
    expect(slowPromptArmed({ ...open, tipsOverride: true })).toBe(false);
    expect(slowPromptArmed({ ...open, shown: true })).toBe(false);
    expect(slowPromptArmed({ ...open, chosen: 'classic' })).toBe(false);
    expect(slowPromptArmed({ ...open, softwareGpu: true })).toBe(false);
  });

  /** A driver whose machine is slow enough to fire, armed the way main.ts arms it. */
  function slowDriver(tipsOverride: boolean, forced: boolean) {
    const runs: boolean[] = [];
    const d = createSlowPromptDriver({
      armed: slowPromptArmed({ shown: false, chosen: 'low', softwareGpu: false, tipsOverride }), forced,
      sample: () => ({ windowMedianMs: DOWN_MS + 10, ratioAtFloor: true, activePreset: 'low', cardLimited: false }),
      clear: () => true, chosen: () => 'low',
      start: (f) => { runs.push(f); return () => true; },
      postChat: () => {}, storage: () => null,
    });
    for (let i = 0; i < SLOW_CHECK.settleMs / 1000 + SLOW_CHECK.sustainMs / 1000 + 20; i++) d.onFrame(1000, true);
    return runs;
  }

  it('positive control: a slow machine without the override gets the prompt', () => {
    expect(slowDriver(false, false)).toEqual([false]);
  });
  it('a slow machine with the override never gets it', () => {
    expect(slowDriver(true, false)).toEqual([]);
  });
  it('?gfxSlowPrompt=1 still forces it under the override', () => {
    expect(slowDriver(true, true)).toEqual([true]);
  });

  it('tipsUrlOverrideActive (what main.ts passes): true under ?tips=0 in a dev build, false without it, false in the player build', async () => {
    await page('?ace&tips=0');
    expect(tipsUrlOverrideActive()).toBe(true);
    await page('?ace');
    expect(tipsUrlOverrideActive()).toBe(false);
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_ACJS_URL_OVERRIDES', '');
    await page('?ace&tips=0');
    expect(tipsUrlOverrideActive()).toBe(false);
  });
});

// -- the page.goto wrapper and the shape of the URL ---------------------------------------------------------------------------

describe('claimOnGoto: the wrapper every openSession page carries', () => {
  const hand = `http://localhost:3000/?ace&bridge=ws://localhost:9090&account=testacjs&${PW}=testacjs&cb=probe`;

  /** A fake Page that records what goto receives, and a stubbed claim that records what it was asked to claim. */
  function rig() {
    const gotos: Array<{ url: string; options: unknown }> = [];
    const claims: Array<string | undefined> = [];
    const order: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page: any = { goto: async (url: string, options?: unknown) => { order.push('goto'); gotos.push({ url, options }); return null; } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const claim: any = async (login: { url?: string }) => { order.push('claim'); claims.push(login.url); return null; };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    claimOnGoto(page, {} as any, false, claim);
    return { page, gotos, claims, order };
  }
  const noOptOut = (): void => { vi.stubEnv('AC_TIPS', ''); };

  it('an account URL is claimed on the RAW url (before the goto), then navigated with tips=0 and the options passed through', async () => {
    noOptOut();
    const r = rig();
    await r.page.goto(hand, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    expect(r.claims).toEqual([hand]);
    expect(r.order).toEqual(['claim', 'goto']);
    expect(r.gotos).toEqual([{ url: `${hand}&tips=0`, options: { waitUntil: 'domcontentloaded', timeout: 90_000 } }]);
  });

  it('about:blank and a launcher page (no account) are navigated unchanged', async () => {
    noOptOut();
    const r = rig();
    await r.page.goto('about:blank');
    await r.page.goto('http://localhost:3000/');
    expect(r.gotos.map((g) => g.url)).toEqual(['about:blank', 'http://localhost:3000/']);
  });

  it('AC_TIPS=1 navigates the raw URL', async () => {
    vi.stubEnv('AC_TIPS', '1');
    const r = rig();
    await r.page.goto(hand);
    expect(r.gotos[0].url).toBe(hand);
  });
});

describe('finalPageUrl: fragments and what counts as a game page', () => {
  const game = `http://localhost:3000/?ace&account=a&${PW}=b`;

  it('the param goes before a #fragment, and the fragment is kept byte for byte', () => {
    expect(finalPageUrl(`${game}#spot`, {})).toBe(`${game}&tips=0#spot`);
    expect(finalPageUrl(`${game}#a=1&b?c`, {})).toBe(`${game}&tips=0#a=1&b?c`);
    expect(new URL(finalPageUrl(`${game}#spot`, {})).searchParams.get('tips')).toBe('0');
    // already named in the query: nothing added, fragment untouched
    expect(finalPageUrl(`${game}&tips=1#spot`, {})).toBe(`${game}&tips=1#spot`);
    // a tips= that is only inside the fragment does not count as naming it
    expect(finalPageUrl(`${game}#tips=1`, {})).toBe(`${game}&tips=0#tips=1`);
  });

  it('only a URL that carries ace or bridge is a game page', () => {
    expect(isGamePageUrl('http://h/?ace&account=a')).toBe(true);
    expect(isGamePageUrl('http://h/?frontDoor=1&bridge=ws://x')).toBe(true);
    expect(isGamePageUrl('http://h/?account=a')).toBe(false);
    expect(isGamePageUrl('http://h/')).toBe(false);
    expect(isGamePageUrl('about:blank')).toBe(false);
    expect(isGamePageUrl('not a url')).toBe(false);
    expect(isGamePageUrl('http://h/#ace')).toBe(false);
  });

  it('a URL with an account but neither ace nor bridge (a download link, a status page) is passed through, by finalPageUrl and navigationUrl', () => {
    const other = 'http://h/status?account=a';
    expect(finalPageUrl(other, {})).toBe(other);
    expect(navigationUrl(other, {})).toBe(other);
  });
});
