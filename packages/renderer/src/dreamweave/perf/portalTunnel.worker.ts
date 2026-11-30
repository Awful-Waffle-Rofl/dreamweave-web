/**
 * DreamWeave perf (worker-drawn portal tunnel): the worker entry. Wires
 * TunnelWorkerCore to this worker's globals, its OffscreenCanvas and the
 * real build chain: replayed DATs -> buildTunnelChain -> PortalSpaceRenderer
 * drawing into the transferred canvas (no window, updateStyle false).
 */
import { PortalSpaceRenderer } from '../../effects/PortalSpaceRenderer.js';
import { installRetailFog } from '../../effects/RetailFog.js';
import { setObjectAmbientScale } from '../../models/RetailLighting.js';
import { buildTunnelChain } from './PortalTunnelAssets.js';
import { ReplayDatSource, type ReplayMiss } from './RecordedDatSource.js';
import { applySamplerState, applyTunnelRenderState } from './PortalTunnelState.js';
import { TunnelWorkerCore } from './PortalTunnelWorkerCore.js';
import type { MainToWorker, WorkerToMain } from './PortalTunnelProtocol.js';

interface WorkerScope {
  postMessage(msg: WorkerToMain): void;
  onmessage: ((e: MessageEvent<MainToWorker>) => void) | null;
  requestAnimationFrame?: (cb: (ts: number) => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  close(): void;
}
const scope = self as unknown as WorkerScope;

// The main thread installs retail's fog chunks at boot (main.ts installRetailFog); three's chunks are per realm.
installRetailFog();

const hasRaf = typeof scope.requestAnimationFrame === 'function';

const core = new TunnelWorkerCore({
  post: (msg) => scope.postMessage(msg),
  now: () => performance.now(),
  timeOrigin: performance.timeOrigin,
  requestFrame: (cb) => (hasRaf ? scope.requestAnimationFrame!(cb) : (setTimeout(() => cb(), 16) as unknown as number)),
  cancelFrame: (id) => { if (hasRaf) scope.cancelAnimationFrame!(id); else clearTimeout(id); },
  applyRenderState: applyTunnelRenderState,
  applySampler: applySamplerState,
  setObjectAmbientScale,
  build: (init, assets) => {
    const misses: ReplayMiss[] = [];
    const portal = new ReplayDatSource(assets.portal, (m) => misses.push(m));
    const highRes = assets.highRes ? new ReplayDatSource(assets.highRes, (m) => misses.push(m)) : null;
    const chain = buildTunnelChain(portal.db, highRes?.db ?? null);
    const canvas = init.canvas;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); core.onContextLost(); });
    canvas.addEventListener('webglcontextrestored', () => core.onContextRestored());
    const target = new PortalSpaceRenderer(init.cssW, init.cssH, chain.setupModelRenderer, portal.db, undefined,
      { canvas, pixelRatio: init.dpr, updateStyle: false });
    return { target, misses: () => misses };
  },
  clearToBlack: (canvas) => {
    const gl = canvas.getContext('webgl2') as WebGL2RenderingContext | null;
    if (!gl || gl.isContextLost()) return;
    // PortalSpaceRenderer's clear colour is already black; three's cached clear state stays true.
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  },
  close: () => scope.close(),
});

scope.onmessage = (e) => core.handle(e.data);
