/**
 * DreamWeave perf: which renderer draws a portal tunnel
 * (dreamweave/perf/portalTunnelFactory.ts selectPortalTunnelPath).
 *
 * The worker path is ON by default in the DreamWeave edition: unless the page
 * URL says `?portalworker=0`, a DreamWeave page with Worker and
 * transferControlToOffscreen, a worker that reported ready and a live context
 * draws a tunnel off the main thread. Anything else (the off switch, the
 * upstream edition, a missing capability) is the main thread's
 * `new PortalSpaceRenderer(...)` with the same five arguments, and no worker
 * is ever created.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  selectPortalTunnelPath, portalWorkerSwitchOn, primePortalTunnelWorker, createPortalSpaceTunnel, portalTunnelHost,
  setPortalTunnelEnvForTest, type PortalTunnelPathInputs,
} from '../packages/renderer/src/dreamweave/perf/portalTunnelFactory.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { setDebugGlobalsEnabledForTest } from '../packages/renderer/src/utils/debugGlobals.js';

const ctorCalls: unknown[][] = [];
vi.mock('../packages/renderer/src/effects/PortalSpaceRenderer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/renderer/src/effects/PortalSpaceRenderer.js')>();
  class RecordingPortalSpaceRenderer {
    constructor(...args: unknown[]) { ctorCalls.push(args); }
  }
  return { ...real, PortalSpaceRenderer: RecordingPortalSpaceRenderer };
});

const KEYS: Array<keyof PortalTunnelPathInputs> = ['switchOn', 'dreamWeave', 'hasWorker', 'hasOffscreen', 'workerReady', 'contextLost'];
const GOOD: PortalTunnelPathInputs = { switchOn: true, dreamWeave: true, hasWorker: true, hasOffscreen: true, workerReady: true, contextLost: false };

const g = globalThis as Record<string, unknown>;
const SAVED_KEYS = ['location', 'Worker', 'HTMLCanvasElement', 'document', 'window'] as const;
const saved = Object.fromEntries(SAVED_KEYS.map((k) => [k, g[k]]));

/** What the real default host dependencies did on this page. */
const made = {
  workers: [] as Array<{ url: string; opts: unknown; posted: Array<{ msg: { type: string } & Record<string, unknown>; transfer?: unknown[] }> }>,
  transfers: 0,
  canvases: 0,
};

/**
 * A page: its URL, its edition and what the browser has. `document` and
 * `window` always exist (a real page has them), so the switch and the
 * capability checks, not a missing DOM, are what keeps the worker away.
 */
function page(o: { search: string; dreamWeave: boolean; worker: boolean; offscreen: boolean }): void {
  g.location = { search: o.search };
  if (o.dreamWeave) setEdition({ edition: 'dreamweave', features: { automation: false } }); else setEdition({ edition: 'webac', features: { automation: false } });
  g.Worker = o.worker ? class {
    onmessage = null; onerror = null; onmessageerror = null;
    readonly posted: Array<{ msg: { type: string } & Record<string, unknown>; transfer?: unknown[] }> = [];
    constructor(url: URL, opts: unknown) { made.workers.push({ url: String(url), opts, posted: this.posted }); }
    postMessage(msg: { type: string } & Record<string, unknown>, transfer?: unknown[]): void { this.posted.push({ msg, transfer }); }
    terminate(): void {}
  } : undefined;
  g.HTMLCanvasElement = o.offscreen ? class { transferControlToOffscreen(): unknown { return {}; } } : class {};
  g.document = {
    createElement: (tag: string) => {
      made.canvases++;
      return { tag, dataset: {}, style: {}, transferControlToOffscreen: () => { made.transfers++; return { offscreen: true }; } };
    },
  };
  g.window = { innerWidth: 1568, innerHeight: 775, devicePixelRatio: 1.25 };
}

const PORTAL_STUB = { getFileData: () => null, hasFile: () => false, listFileIds: () => [], fileCount: 0, getFileEntry: () => undefined } as never;

afterEach(() => {
  setPortalTunnelEnvForTest(null);
  setDebugGlobalsEnabledForTest(null);
  resetEdition();
  Object.assign(g, saved);
  ctorCalls.length = 0;
  made.workers.length = 0;
  made.transfers = 0;
  made.canvases = 0;
});

describe('selectPortalTunnelPath: the worker only when every condition holds', () => {
  it('truth table over all 64 combinations', () => {
    for (let mask = 0; mask < 64; mask++) {
      const i = Object.fromEntries(KEYS.map((k, b) => [k, (mask & (1 << b)) !== 0])) as unknown as PortalTunnelPathInputs;
      const want = i.switchOn && i.dreamWeave && i.hasWorker && i.hasOffscreen && i.workerReady && !i.contextLost;
      expect(selectPortalTunnelPath(i), JSON.stringify(i)).toBe(want ? 'worker' : 'main');
    }
  });

  it.each([
    ['switch off (?portalworker=0)', { switchOn: false }],
    ['not the DreamWeave edition', { dreamWeave: false }],
    ['no Worker', { hasWorker: false }],
    ['no OffscreenCanvas transfer', { hasOffscreen: false }],
    ['worker not ready', { workerReady: false }],
    ['context lost', { contextLost: true }],
  ] as const)('%s: main thread', (_name, change) => {
    expect(selectPortalTunnelPath(GOOD)).toBe('worker');
    expect(selectPortalTunnelPath({ ...GOOD, ...change })).toBe('main');
  });

  it('the switch is on unless the URL says exactly ?portalworker=0', () => {
    expect(portalWorkerSwitchOn('')).toBe(true); // absent: the default
    expect(portalWorkerSwitchOn('?era=eor&debug')).toBe(true);
    expect(portalWorkerSwitchOn('?portalworker=1')).toBe(true);
    expect(portalWorkerSwitchOn('?era=eor&portalworker=1&debug')).toBe(true);
    // Any other value is the default.
    expect(portalWorkerSwitchOn('?portalworker=')).toBe(true);
    expect(portalWorkerSwitchOn('?portalworker')).toBe(true);
    expect(portalWorkerSwitchOn('?portalworker=true')).toBe(true);
    expect(portalWorkerSwitchOn('?portalworker=00')).toBe(true);
    // The off switch.
    expect(portalWorkerSwitchOn('?portalworker=0')).toBe(false);
    expect(portalWorkerSwitchOn('?era=eor&portalworker=0&debug')).toBe(false);
  });
});

type Page = { search: string; dreamWeave: boolean; worker: boolean; offscreen: boolean };

/** The URL cases: absent, the off switch, the explicit on, and some other value (the default). */
const SEARCHES = ['', '?portalworker=0', '?portalworker=1', '?portalworker=yes'] as const;

/** The required behaviour: a worker iff the URL is not the off switch, the edition is DreamWeave, and the browser can run it. */
function wantsWorker(p: Page): boolean {
  return p.search !== '?portalworker=0' && p.dreamWeave && p.worker && p.offscreen;
}

const ALL_PAGES: Page[] = [];
for (const search of SEARCHES) {
  for (let mask = 0; mask < 8; mask++) ALL_PAGES.push({ search, dreamWeave: !!(mask & 1), worker: !!(mask & 2), offscreen: !!(mask & 4) });
}

describe('the page as it is, through the real default host dependencies', () => {
  it('truth table: 4 URL cases x 2 editions x Worker x offscreen -> worker only where required', () => {
    const got = ALL_PAGES.map((p) => {
      page(p);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let primed: boolean;
      try {
        primed = primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null });
      } finally {
        warn.mockRestore();
      }
      const row = { page: p, primed, workers: made.workers.length };
      setPortalTunnelEnvForTest(null);
      resetEdition();
      made.workers.length = 0;
      made.transfers = 0;
      made.canvases = 0;
      return row;
    });
    expect(got).toEqual(ALL_PAGES.map((p) => ({ page: p, primed: wantsWorker(p), workers: wantsWorker(p) ? 1 : 0 })));
    // The table is not vacuous: both editions, both outcomes.
    expect(got.filter((r) => r.primed).map((r) => r.page.search)).toEqual(['', '?portalworker=1', '?portalworker=yes']);
  });

  const offRows: Array<[string, Page]> = ALL_PAGES.filter((p) => !wantsWorker(p)).map((p) => [JSON.stringify(p), p]);

  it.each(offRows)('%s: no worker, no canvas transfer, and the main-thread renderer from the same arguments', (_n, p) => {
    page(p);
    expect(primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null })).toBe(false);
    expect(portalTunnelHost()).toBeNull();
    const smr = { tag: 'smr' } as never;
    const db = { tag: 'db' } as never;
    const t = createPortalSpaceTunnel(1568, 775, smr, db, 80, { snapshot: () => { throw new Error('not read'); }, pinned: () => false });
    // GameUI's former call: new PortalSpaceRenderer(window.innerWidth, window.innerHeight, psSetupModelRenderer, uiPortalDb, gameFov).
    expect(ctorCalls).toEqual([[1568, 775, smr, db, 80]]);
    expect(t.constructor.name).toBe('RecordingPortalSpaceRenderer');
    expect(made.workers).toHaveLength(0);
    expect(made.transfers).toBe(0);
    expect(made.canvases).toBe(0);
  });

  it.each(['', '?portalworker=1', '?portalworker=yes'])(
    'search %j, DreamWeave, Worker and offscreen present -> one worker, one transfer, init from the page',
    (search) => {
      page({ search, dreamWeave: true, worker: true, offscreen: true });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null })).toBe(true);
        expect(primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null })).toBe(true); // idempotent
      } finally {
        warn.mockRestore();
      }
      expect(made.workers).toHaveLength(1);
      expect(made.transfers).toBe(1);
      expect(made.canvases).toBe(1);
      const w = made.workers[0];
      expect(w.url).toMatch(/portalTunnel\.worker\.ts$/);
      expect(w.opts).toEqual({ type: 'module', name: 'acjs-portal-tunnel' });
      expect(w.posted.map((x) => x.msg.type)).toEqual(['init']); // the stub DAT has no tunnel: no assets
      expect(w.posted[0].transfer).toEqual([{ offscreen: true }]);
      expect(w.posted[0].msg).toMatchObject({ cssW: 1568, cssH: 775, dpr: 1.25, mainTimeOrigin: performance.timeOrigin });
      // Not ready yet: the tunnel is still the main thread's renderer.
      const t = createPortalSpaceTunnel(1568, 775, null, null, undefined, { snapshot: () => { throw new Error('not read'); }, pinned: () => false });
      expect(t.constructor.name).toBe('RecordingPortalSpaceRenderer');
    },
  );
});

describe('window.__ac.portalTunnel (debug globals on)', () => {
  const tooling = (): unknown => (g.window as { __ac?: { portalTunnel?: unknown } }).__ac?.portalTunnel;

  it.each([
    ['absent (the default): exposed', '', true],
    ['?portalworker=1: exposed', '?portalworker=1', true],
    ['?portalworker=0 (the off switch): undefined', '?portalworker=0', false],
  ] as const)('%s', (_n, search, exposed) => {
    page({ search, dreamWeave: true, worker: true, offscreen: true });
    setDebugGlobalsEnabledForTest(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null });
    } finally {
      warn.mockRestore();
    }
    if (exposed) expect(tooling()).toMatchObject({ frames: [], swaps: [] });
    else expect(tooling()).toBeUndefined();
  });

  it('upstream edition: not exposed and no worker, even with ?portalworker=1', () => {
    page({ search: '?portalworker=1', dreamWeave: false, worker: true, offscreen: true });
    setDebugGlobalsEnabledForTest(true);
    expect(primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null })).toBe(false);
    expect(tooling()).toBeUndefined();
    expect(made.workers).toHaveLength(0);
  });
});

describe('a browser that cannot run the worker, now that the path is the default', () => {
  it.each([
    ['no Worker', { worker: false, offscreen: true }],
    ['no transferControlToOffscreen', { worker: true, offscreen: false }],
    ['neither', { worker: false, offscreen: false }],
  ] as const)('%s, DreamWeave, no URL param: falls back to the main thread with no worker and no warning', (_n, caps) => {
    page({ search: '', dreamWeave: true, ...caps });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null })).toBe(false);
      const t = createPortalSpaceTunnel(1568, 775, null, null, 80, { snapshot: () => { throw new Error('not read'); }, pinned: () => false });
      expect(t.constructor.name).toBe('RecordingPortalSpaceRenderer');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(made.workers).toHaveLength(0);
    expect(made.canvases).toBe(0);
  });

  it('a Worker constructor that throws (e.g. a blocked worker): prime returns false, one warning, main-thread tunnel', () => {
    page({ search: '', dreamWeave: true, worker: true, offscreen: true });
    g.Worker = class { constructor() { throw new Error('blocked'); } };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null })).toBe(false);
      expect(portalTunnelHost()).toBeNull();
      const t = createPortalSpaceTunnel(1568, 775, null, null, 80, { snapshot: () => { throw new Error('not read'); }, pinned: () => false });
      expect(t.constructor.name).toBe('RecordingPortalSpaceRenderer');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
