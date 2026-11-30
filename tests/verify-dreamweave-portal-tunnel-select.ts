/**
 * DreamWeave perf: which renderer draws a portal tunnel
 * (dreamweave/perf/portalTunnelFactory.ts selectPortalTunnelPath).
 *
 * The worker path is OFF by default: only `?portalworker=1`, in the DreamWeave
 * edition, with Worker and transferControlToOffscreen, a worker that reported
 * ready and a live context, draws a tunnel off the main thread. Anything else
 * is today's `new PortalSpaceRenderer(...)` with today's five arguments, and
 * with the switch absent no worker is ever created.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  selectPortalTunnelPath, portalWorkerSwitchOn, primePortalTunnelWorker, createPortalSpaceTunnel, portalTunnelHost,
  setPortalTunnelEnvForTest, type PortalTunnelPathInputs,
} from '../packages/renderer/src/dreamweave/perf/portalTunnelFactory.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';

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
const saved = { location: g.location, Worker: g.Worker, HTMLCanvasElement: g.HTMLCanvasElement };
let workersMade = 0;

/** A page: its URL, its edition and what the browser has. */
function page(o: { search: string; dreamWeave: boolean; worker: boolean; offscreen: boolean }): void {
  g.location = { search: o.search };
  if (o.dreamWeave) setEdition({ edition: 'dreamweave', features: { automation: false } }); else setEdition({ edition: 'webac', features: { automation: false } });
  g.Worker = o.worker ? class { constructor() { workersMade++; } } : undefined;
  g.HTMLCanvasElement = o.offscreen ? class { transferControlToOffscreen(): unknown { return {}; } } : class {};
}

afterEach(() => {
  setPortalTunnelEnvForTest(null);
  resetEdition();
  Object.assign(g, saved);
  ctorCalls.length = 0;
  workersMade = 0;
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
    ['switch off (the default)', { switchOn: false }],
    ['not the DreamWeave edition', { dreamWeave: false }],
    ['no Worker', { hasWorker: false }],
    ['no OffscreenCanvas transfer', { hasOffscreen: false }],
    ['worker not ready', { workerReady: false }],
    ['context lost', { contextLost: true }],
  ] as const)('%s: main thread', (_name, change) => {
    expect(selectPortalTunnelPath(GOOD)).toBe('worker');
    expect(selectPortalTunnelPath({ ...GOOD, ...change })).toBe('main');
  });

  it('the switch is exactly ?portalworker=1', () => {
    expect(portalWorkerSwitchOn('')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker=0')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker=')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker=true')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker=1')).toBe(true);
    expect(portalWorkerSwitchOn('?era=eor&portalworker=1&debug')).toBe(true);
  });
});

describe('the page as it is: nothing primed without every static condition', () => {
  it.each([
    ['no switch (default)', { search: '', dreamWeave: true, worker: true, offscreen: true }],
    ['?portalworker=0', { search: '?portalworker=0', dreamWeave: true, worker: true, offscreen: true }],
    ['upstream edition', { search: '?portalworker=1', dreamWeave: false, worker: true, offscreen: true }],
    ['no Worker', { search: '?portalworker=1', dreamWeave: true, worker: false, offscreen: true }],
    ['no transferControlToOffscreen', { search: '?portalworker=1', dreamWeave: true, worker: true, offscreen: false }],
  ] as const)('%s: no worker is created and every tunnel is today\'s renderer, built from today\'s arguments', (_n, p) => {
    page(p);
    expect(primePortalTunnelWorker({ portalDb: {} as never, highResDb: () => null })).toBe(false);
    expect(portalTunnelHost()).toBeNull();
    expect(workersMade).toBe(0);
    const smr = { tag: 'smr' } as never;
    const db = { tag: 'db' } as never;
    const t = createPortalSpaceTunnel(1568, 775, smr, db, 80, { snapshot: () => { throw new Error('not read'); }, pinned: () => false });
    // GameUI's former call: new PortalSpaceRenderer(window.innerWidth, window.innerHeight, psSetupModelRenderer, uiPortalDb, gameFov).
    expect(ctorCalls).toEqual([[1568, 775, smr, db, 80]]);
    expect(t.constructor.name).toBe('RecordingPortalSpaceRenderer');
    expect(workersMade).toBe(0);
  });
});
