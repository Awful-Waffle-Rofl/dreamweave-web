/**
 * DreamWeave perf (worker-drawn portal tunnel): which renderer draws a tunnel.
 *
 * The tunnel shown while logging in or teleporting is drawn from the main
 * thread's requestAnimationFrame, so every main-thread stall while the world
 * loads froze it (worst gap 433-450 ms unthrottled, about 1.9 s at a 4x CPU
 * throttle). With `?portalworker=1` a Web Worker draws it on an
 * OffscreenCanvas from the same DAT bytes with the same code, so a stall of
 * the main thread's JavaScript no longer stops it. It does not hide a
 * synchronous shader compile or a very large texture upload.
 *
 * OFF BY DEFAULT: the worker path runs only with `?portalworker=1`. Without
 * it nothing is primed, no worker exists, and every tunnel is today's
 * `new PortalSpaceRenderer(...)` with today's arguments.
 *
 * selectPortalTunnelPath is the one decision, made once per tunnel at mount.
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';
import { PortalSpaceRenderer } from '../../effects/PortalSpaceRenderer.js';
import { currentObjectAmbientScale } from '../../models/RetailLighting.js';
import type { SetupModelRenderer } from '../../models/SetupModelRenderer.js';
import type { ContextHealth } from '../../ui/ContextHealth.js';
import { debugBag } from '../../utils/debugGlobals.js';
import { isDreamWeave } from '../edition.js';
import { recordPortalTunnelAssets } from './PortalTunnelAssets.js';
import { PortalTunnelHost, type TunnelHostDeps } from './PortalTunnelHost.js';
import {
  PortalTunnelProxy, type PortalSpaceTunnel, type PortalTunnelGameHooks, type PortalTunnelMountArgs, type PortalTunnelProxyDeps,
} from './PortalTunnelProxy.js';

export type { PortalSpaceTunnel, PortalTunnelGameHooks } from './PortalTunnelProxy.js';

/** Every condition the worker path needs; any false one means today's main-thread renderer. */
export interface PortalTunnelPathInputs {
  /** `?portalworker=1` on the page URL. */
  switchOn: boolean;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** `Worker` exists. */
  hasWorker: boolean;
  /** HTMLCanvasElement.prototype.transferControlToOffscreen exists. */
  hasOffscreen: boolean;
  /** The worker reported `ready` (its tunnel built from complete assets). */
  workerReady: boolean;
  /** The worker's WebGL context is lost and not restored. */
  contextLost: boolean;
}

/** THE selection: the worker draws this tunnel only if every condition holds. */
export function selectPortalTunnelPath(i: PortalTunnelPathInputs): 'worker' | 'main' {
  return i.switchOn && i.dreamWeave && i.hasWorker && i.hasOffscreen && i.workerReady && !i.contextLost ? 'worker' : 'main';
}

/** `?portalworker=1`: anything else (absent, 0, empty) is off. */
export function portalWorkerSwitchOn(search: string): boolean {
  return new URLSearchParams(search).get('portalworker') === '1';
}

/** The page facts the selection and the worker read; tests replace them (setPortalTunnelEnvForTest). */
export interface PortalTunnelEnv {
  search(): string;
  dreamWeave(): boolean;
  hasWorker(): boolean;
  hasOffscreen(): boolean;
  hostDeps(record: () => ReturnType<typeof recordPortalTunnelAssets>, onFrames: (t: number[]) => void): TunnelHostDeps;
  proxyDeps(): PortalTunnelProxyDeps;
}

const defaultEnv: PortalTunnelEnv = {
  search: () => (typeof location !== 'undefined' ? location.search : ''),
  dreamWeave: () => isDreamWeave(),
  hasWorker: () => typeof Worker !== 'undefined',
  hasOffscreen: () => typeof HTMLCanvasElement !== 'undefined'
    && typeof (HTMLCanvasElement.prototype as Partial<HTMLCanvasElement>).transferControlToOffscreen === 'function',
  hostDeps: (record, onFrames) => ({
    makeWorker: () => new Worker(new URL('./portalTunnel.worker.ts', import.meta.url), { type: 'module', name: 'acjs-portal-tunnel' }),
    makeCanvas: () => document.createElement('canvas'),
    record,
    timeOrigin: performance.timeOrigin,
    cssSize: () => ({ w: window.innerWidth, h: window.innerHeight }),
    dpr: () => window.devicePixelRatio,
    onFrames,
    health: () => (window as unknown as { __acHealth?: ContextHealth }).__acHealth ?? null,
    log: console,
  }),
  proxyDeps: () => ({
    ambientScale: currentObjectAmbientScale,
    dpr: () => window.devicePixelRatio,
    createFallback: (a) => new PortalSpaceRenderer(a.width, a.height, a.setupModelRenderer, a.portalDb, a.gameFovDeg),
  }),
};

let env: PortalTunnelEnv = defaultEnv;

/** Tests: replace page facts (null restores the real ones) and forget any primed worker. */
export function setPortalTunnelEnvForTest(e: Partial<PortalTunnelEnv> | null): void {
  resetPortalTunnelForTest();
  env = e ? { ...defaultEnv, ...e } : defaultEnv;
}

/** One frame the tunnel worker presented, on the page's performance.now() clock (tools/lib/perf-measure-lib.ts TunnelFrame). */
export interface PortalTunnelFrame { t: number; source: 'worker' }

/** How many presented frames window.__ac.portalTunnel.frames keeps (the newest). */
export const PORTAL_TUNNEL_FRAMES_KEPT = 4000;
/** A worker that failed or no longer fits the page is replaced at most this many times a session. */
export const PORTAL_TUNNEL_MAX_REPLACEMENTS = 3;

export interface PortalTunnelPrimeArgs {
  /** The interface portal (the DAT GameUI's tunnel is built from). */
  portalDb: DatDatabase;
  /** client_highres.dat as the interface TextureManager has it now (mounted late when streamed). */
  highResDb: () => DatDatabase | null;
}

interface Session {
  args: PortalTunnelPrimeArgs;
  host: PortalTunnelHost;
  replacements: number;
  readonly frames: PortalTunnelFrame[];
  unsubscribe: () => void;
}

let session: Session | null = null;

function staticInputs(): Pick<PortalTunnelPathInputs, 'switchOn' | 'dreamWeave' | 'hasWorker' | 'hasOffscreen'> {
  return { switchOn: portalWorkerSwitchOn(env.search()), dreamWeave: env.dreamWeave(), hasWorker: env.hasWorker(), hasOffscreen: env.hasOffscreen() };
}

function newHost(s: Pick<Session, 'args' | 'frames'>): PortalTunnelHost {
  const onFrames = (times: number[]): void => {
    for (const t of times) s.frames.push({ t, source: 'worker' });
    if (s.frames.length > PORTAL_TUNNEL_FRAMES_KEPT) s.frames.splice(0, s.frames.length - PORTAL_TUNNEL_FRAMES_KEPT);
  };
  return new PortalTunnelHost(env.hostDeps(() => recordPortalTunnelAssets(s.args.portalDb, s.args.highResDb()), onFrames));
}

/**
 * Start the tunnel worker early (main.ts, once the interface portal is known)
 * so the first login's tunnel is already the worker's. Does nothing unless the
 * switch is on and the page can run it: with the switch off no worker is created.
 * Returns whether a worker is primed.
 */
export function primePortalTunnelWorker(args: PortalTunnelPrimeArgs): boolean {
  if (session) return true;
  const st = staticInputs();
  if (!(st.switchOn && st.dreamWeave && st.hasWorker && st.hasOffscreen)) return false;
  try {
    const frames: PortalTunnelFrame[] = [];
    const host = newHost({ args, frames });
    const s: Session = { args, host, replacements: 0, frames, unsubscribe: () => {} };
    // Streamed files landed: a recording that missed them can complete now.
    s.unsubscribe = onDatMissResolved(() => { if (s.host.awaitingAssets) s.host.tryAssets(); });
    session = s;
    return true;
  } catch (e) {
    console.warn('[AC] portal tunnel worker could not start; the tunnel draws on the main thread', e);
    return false;
  }
}

/**
 * Replace a worker that failed, or that no longer fits the page (pixel ratio,
 * context-level state). Returns true when it replaced it: a new worker is not
 * ready until it answers, so that mount draws on the main thread.
 */
function refreshSession(s: Session): boolean {
  const h = s.host;
  const stale = h.status === 'failed' || (h.status !== 'disposed' && !h.lost && !h.matchesPage());
  if (!stale || s.replacements >= PORTAL_TUNNEL_MAX_REPLACEMENTS) return false;
  s.replacements++;
  h.dispose();
  try {
    s.host = newHost(s);
  } catch (e) {
    console.warn('[AC] portal tunnel worker could not restart', e);
  }
  return true;
}

/** The primed worker's host (tests and probes). */
export function portalTunnelHost(): PortalTunnelHost | null { return session?.host ?? null; }

/**
 * GameUI.mountPortalSpaceTunnel's renderer: the worker's proxy when
 * selectPortalTunnelPath says so, else today's PortalSpaceRenderer built
 * from exactly today's arguments.
 */
export function createPortalSpaceTunnel(
  width: number,
  height: number,
  setupModelRenderer: SetupModelRenderer | null | undefined,
  portalDb: DatDatabase | null | undefined,
  gameFovDeg: number | undefined,
  game: PortalTunnelGameHooks,
): PortalSpaceTunnel {
  const s = session;
  const replaced = s ? refreshSession(s) : false;
  const host = s?.host ?? null;
  const path = selectPortalTunnelPath({
    ...staticInputs(),
    workerReady: !replaced && (host?.ready ?? false),
    contextLost: host?.lost ?? false,
  });
  if (path === 'worker' && s && host) {
    host.syncPrefs();
    // Tooling (tools/lib/perf-measure-lib.ts): the frames the worker presented, created only on the worker path.
    const bag = debugBag();
    const cur = bag.portalTunnel as { frames?: unknown } | undefined;
    if (!cur || cur.frames !== s.frames) bag.portalTunnel = { frames: s.frames };
    const args: PortalTunnelMountArgs = { width, height, setupModelRenderer, portalDb, gameFovDeg };
    return new PortalTunnelProxy(host, args, game, env.proxyDeps());
  }
  return new PortalSpaceRenderer(width, height, setupModelRenderer, portalDb, gameFovDeg);
}

/** Tests: drop the primed worker (disposed) and its listener. */
export function resetPortalTunnelForTest(): void {
  if (!session) return;
  session.unsubscribe();
  session.host.dispose();
  session = null;
}
