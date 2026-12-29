/**
 * The page's real pieces behind tunnelOverlay.ts: the module worker, the overlay canvas in the document and the clock. Tests give their own.
 */
import { onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import type { OverlayCanvas, TunnelOverlayDeps, TunnelWorkerPort } from './tunnelOverlay.js';

/** What the overlay needs of the page. */
export type PortalWorkerPage = Pick<TunnelOverlayDeps, 'makeWorker' | 'makeCanvas' | 'afterFirstTunnel' | 'now' | 'timeOrigin' | 'onFilesArrived' | 'loadCollect'>;

/**
 * The overlay canvas: over the world and its overlays and under every HUD window (ZLayer.PORTAL_TUNNEL), never taking the mouse. Its drawing buffer is the
 * worker's; CSS sizes it like the game canvas. A child of `body`, so the Screen Brightness filter there reaches it too.
 * NO BACKGROUND: the worker's frames are opaque, and until one reaches the screen the main thread's picture must show through. A black background here was
 * a black frame at the hand-over in Firefox (tools/portal-tunnel-proof.ts, the login tunnel).
 */
export function mountOverlayCanvas(doc: Document): HTMLCanvasElement {
  const canvas = doc.createElement('canvas');
  canvas.id = 'portal-tunnel-overlay';
  Object.assign(canvas.style, {
    position: 'fixed', left: '0', top: '0', width: '100%', height: '100%', display: 'none', opacity: '0',
    pointerEvents: 'none', zIndex: zLayer(ZLayer.PORTAL_TUNNEL),
  });
  doc.body.appendChild(canvas);
  return canvas;
}

export function pagePortalWorker(): PortalWorkerPage {
  return {
    makeWorker: () => (typeof Worker === 'undefined'
      ? null
      : new Worker(new URL('./tunnel.worker.ts', import.meta.url), { type: 'module', name: 'dw-portal-tunnel' }) as unknown as TunnelWorkerPort),
    makeCanvas: (): OverlayCanvas | null => (typeof document === 'undefined' ? null : mountOverlayCanvas(document)),
    afterFirstTunnel: typeof navigator !== 'undefined' && /\bFirefox\//.test(navigator.userAgent ?? ''),
    now: () => performance.now(),
    timeOrigin: performance.timeOrigin,
    onFilesArrived: onDatMissResolved,
    loadCollect: () => import('@ac/acgl2').then((m) => m.tunnelFiles),
  };
}
