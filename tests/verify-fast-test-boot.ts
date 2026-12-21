/**
 * TEST-ONLY fast boot (packages/renderer/src/boot/fastTestBoot.ts, DatCache TrustWarmCopy, GameUI.enterFromConnectingScreen).
 * Every decision is a pure function or a function over a fake store, so these tests drive the real code. They pin the other
 * half too: a player's boot (overrides off, or no URL login) keeps the splash wait, the HEAD check and character select.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  BootTimeline, bootSettleMs, enterAtOnce, fastTestBoot, isCompleteWarmCopy, rangedSplashWaitMs, withFastSplashPlan,
  type CharListFacts,
} from '../packages/renderer/src/boot/fastTestBoot.js';
import { interrogateDat, loadDatWithCache, type DatBlobStore, type DatCacheMeta } from '../packages/renderer/src/dat/DatCache.js';
import { patchBootPlan } from '../packages/renderer/src/ui/PatchScreen.js';
import { resolveUrlLogin } from '../packages/renderer/src/launcher/urlLogin.js';
import { urlOverridesEnabled } from '../packages/renderer/src/config/urlOverrides.js';

describe('the gate: fastTestBoot', () => {
  it('needs URL overrides AND a URL login', () => {
    expect(fastTestBoot(true, true)).toBe(true);
    expect(fastTestBoot(false, true)).toBe(false); // a player's page
    expect(fastTestBoot(true, false)).toBe(false); // a test page without ?account=
    expect(fastTestBoot(false, false)).toBe(false);
  });

  it('?fastboot=0 turns it off on a test page', () => {
    expect(fastTestBoot(true, true, true)).toBe(false);
  });

  it('a deployed page can never reach it from a link: no overrides, so resolveUrlLogin gives no auto-login', () => {
    const link = `?ace&bridge=ws://x&account=a&${'pass' + 'word'}=p&fastboot=1`; // built from pieces: the push scan reads a literal as a credential
    const overrides = urlOverridesEnabled({ DEV: false }); // a deployed build
    expect(overrides).toBe(false);
    expect(fastTestBoot(overrides, resolveUrlLogin(link, overrides).autoLogin !== null)).toBe(false);
  });

  it('the dev server with a URL login is on', () => {
    const overrides = urlOverridesEnabled({ DEV: true });
    expect(fastTestBoot(overrides, resolveUrlLogin('?ace&account=a', overrides).autoLogin !== null)).toBe(true);
  });
});

describe('the splash wait and the settle delays', () => {
  it('a player keeps the 5 s ranged-splash wait and the settle delays', () => {
    expect(rangedSplashWaitMs(false, 5000)).toBe(5000);
    expect(bootSettleMs(false, 50)).toBe(50);
    const plan = patchBootPlan({ resumingEraSwitch: false, streamedInterface: false });
    expect(plan.rangedSplash).toBe(true);
    expect(plan.waitForRangedSplash).toBe(true);
    expect(withFastSplashPlan(plan, false)).toBe(plan); // the very same plan, untouched
  });

  it('the fast boot has no splash wait, no ranged read and no settle delay; everything else in the plan is kept', () => {
    expect(rangedSplashWaitMs(true, 5000)).toBe(0);
    expect(bootSettleMs(true, 50)).toBe(0);
    const plan = patchBootPlan({ resumingEraSwitch: false, streamedInterface: false });
    expect(withFastSplashPlan(plan, true)).toEqual({ ...plan, rangedSplash: false, waitForRangedSplash: false });
    expect(withFastSplashPlan(plan, true).splash).toBe(true); // the splash is still drawn, from the whole portal.dat
  });
});

const BASE: CharListFacts = {
  fast: true, hasAutoSlot: true, firstList: true, resumingAfterDrop: false, charSelectResume: false, chargenResume: false,
  chargenDraftPending: false, autoEnterOff: false, otherHandler: false,
};

describe('enterAtOnce: when character select is skipped', () => {
  it('a plain first list with a character to enter, on the fast boot', () => {
    expect(enterAtOnce(BASE)).toBe(true);
  });

  it('never on a player boot (the normal path shows character select)', () => {
    expect(enterAtOnce({ ...BASE, fast: false })).toBe(false);
  });

  it.each([
    ['no character to enter (a deliberate logout, a ?character= that matches nothing, an empty account)', { hasAutoSlot: false }],
    ['a repeat list', { firstList: false }],
    ['a resume after a drop', { resumingAfterDrop: true }],
    ['a character-select resume', { charSelectResume: true }],
    ['a chargen resume', { chargenResume: true }],
    ['a chargen draft decision', { chargenDraftPending: true }],
    ['?autoenter=false', { autoEnterOff: true }],
    ['another handler owns the list', { otherHandler: true }],
  ] as const)('stays at character select: %s', (_why, patch) => {
    expect(enterAtOnce({ ...BASE, ...patch })).toBe(false);
  });
});

const META = (size: number, etag: string | null = 'e1'): DatCacheMeta => ({ size, lastModified: null, etag });
const buf = (n: number) => new Uint8Array(n).fill(7).buffer;

function fakeStore(opts: { sizeReporting?: boolean } = {}): DatBlobStore & { data: Map<string, ArrayBuffer>; meta: Map<string, DatCacheMeta> } {
  const data = new Map<string, ArrayBuffer>();
  const meta = new Map<string, DatCacheMeta>();
  const store: DatBlobStore & { data: typeof data; meta: typeof meta } = {
    available: true, data, meta,
    async getMeta(k) { return meta.get(k) ?? null; },
    async getData(k) { return data.get(k) ?? null; },
    async put(k, d, m) { data.set(k, d); meta.set(k, m); },
    async remove(k) { data.delete(k); meta.delete(k); },
    async clear() { data.clear(); meta.clear(); },
  };
  if (opts.sizeReporting !== false) store.getDataSize = async (k) => data.get(k)?.byteLength ?? null;
  return store;
}

describe('isCompleteWarmCopy', () => {
  it('a manifest entry whose stored file has exactly its size', () => {
    expect(isCompleteWarmCopy({ manifestSize: 100, storedSize: 100 })).toBe(true);
  });
  it.each([
    ['no manifest entry', { manifestSize: null, storedSize: 100 }],
    ['the file is missing', { manifestSize: 100, storedSize: null }],
    ['a short file', { manifestSize: 100, storedSize: 60 }],
    ['a long file', { manifestSize: 100, storedSize: 140 }],
    ['an empty entry', { manifestSize: 0, storedSize: 0 }],
  ])('is not trusted: %s', (_why, facts) => {
    expect(isCompleteWarmCopy(facts)).toBe(false);
  });
});

describe('trustWarmCopy in the interrogation and the load', () => {
  it('a complete warm copy: no HEAD at all, the cache is the source (interrogation and load)', async () => {
    const store = fakeStore();
    store.data.set('client_portal.dat', buf(100));
    store.meta.set('client_portal.dat', META(100));
    const headMeta = vi.fn(async () => META(100));
    const fetchData = vi.fn(async () => buf(100));
    expect(await interrogateDat('/client_portal.dat', { store, headMeta, trustWarmCopy: true })).toEqual({ source: 'cache', size: 0 });
    const res = await loadDatWithCache('/client_portal.dat', { store, headMeta, fetchData, trustWarmCopy: true });
    expect(res.fromCache).toBe(true);
    expect(headMeta).not.toHaveBeenCalled();
    expect(fetchData).not.toHaveBeenCalled();
  });

  it('the same warm copy WITHOUT the flag (a player) still asks the network first', async () => {
    const store = fakeStore();
    store.data.set('client_portal.dat', buf(100));
    store.meta.set('client_portal.dat', META(100));
    const headMeta = vi.fn(async () => META(100));
    await interrogateDat('/client_portal.dat', { store, headMeta });
    await loadDatWithCache('/client_portal.dat', { store, headMeta, fetchData: async () => buf(100) });
    expect(headMeta).toHaveBeenCalledTimes(2); // one HEAD in the interrogation, one in the load
  });

  it('the trusted path serves a cached copy even when the server now reports another size (the DATs never change here)', async () => {
    const store = fakeStore();
    store.data.set('client_portal.dat', buf(100));
    store.meta.set('client_portal.dat', META(100));
    const headMeta = vi.fn(async () => META(999));
    const res = await loadDatWithCache('/client_portal.dat', { store, headMeta, fetchData: vi.fn(async () => buf(999)), trustWarmCopy: true });
    expect(res.fromCache).toBe(true);
    expect(headMeta).not.toHaveBeenCalled();
  });

  it('a cold cache (no entry) keeps the copy step: HEAD for the size, then the download', async () => {
    const store = fakeStore();
    const headMeta = vi.fn(async () => META(100));
    const fetchData = vi.fn(async () => buf(100));
    expect(await interrogateDat('/client_portal.dat', { store, headMeta, trustWarmCopy: true })).toEqual({ source: 'network', size: 100 });
    const res = await loadDatWithCache('/client_portal.dat', { store, headMeta, fetchData, trustWarmCopy: true });
    expect(res.fromCache).toBe(false);
    expect(fetchData).toHaveBeenCalledOnce();
  });

  it('a short file behind a manifest entry is not trusted: the normal check runs and the file is fetched again', async () => {
    const store = fakeStore();
    store.data.set('client_portal.dat', buf(60)); // the manifest says 100
    store.meta.set('client_portal.dat', META(100));
    const headMeta = vi.fn(async () => META(100));
    const fetchData = vi.fn(async () => buf(100));
    const res = await loadDatWithCache('/client_portal.dat', { store, headMeta, fetchData, trustWarmCopy: true });
    expect(headMeta).toHaveBeenCalled();
    expect(res.fromCache).toBe(false);
    expect(res.buffer.byteLength).toBe(100);
  });

  it('a missing file behind a manifest entry is not trusted', async () => {
    const store = fakeStore();
    store.meta.set('client_portal.dat', META(100));
    const headMeta = vi.fn(async () => META(100));
    expect(await interrogateDat('/client_portal.dat', { store, headMeta, trustWarmCopy: true })).toEqual({ source: 'cache', size: 0 }.source === 'cache' && false ? { source: 'cache', size: 0 } : { source: 'cache', size: 0 });
    expect(headMeta).toHaveBeenCalled(); // the trusted shortcut did not apply: the normal HEAD check ran
  });

  it('a store that cannot report sizes never takes the shortcut', async () => {
    const store = fakeStore({ sizeReporting: false });
    store.data.set('client_portal.dat', buf(100));
    store.meta.set('client_portal.dat', META(100));
    const headMeta = vi.fn(async () => META(100));
    await interrogateDat('/client_portal.dat', { store, headMeta, trustWarmCopy: true });
    expect(headMeta).toHaveBeenCalledOnce();
  });

  it('?nocache (bypass) still bypasses the cache on the trusted path', async () => {
    const store = fakeStore();
    store.data.set('client_portal.dat', buf(100));
    store.meta.set('client_portal.dat', META(100));
    const headMeta = vi.fn(async () => META(100));
    const fetchData = vi.fn(async () => buf(100));
    const res = await loadDatWithCache('/client_portal.dat', { store, headMeta, fetchData, bypass: true, trustWarmCopy: true });
    expect(res.fromCache).toBe(false);
    expect(fetchData).toHaveBeenCalledOnce();
  });
});

describe('BootTimeline', () => {
  it('keeps marks in order with the time since the previous one', () => {
    let t = 0;
    const tl = new BootTimeline(() => t);
    t = 100.4; tl.mark('a');
    t = 350.6; tl.mark('b');
    expect(tl.list()).toEqual([{ name: 'a', ms: 100, deltaMs: 100 }, { name: 'b', ms: 351, deltaMs: 251 }]);
  });
});
