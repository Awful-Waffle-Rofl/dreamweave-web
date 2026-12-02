/**
 * The Veil cloud bake, page side: a worker when the page has one, the main thread otherwise (and when the
 * worker errors). Resolves with the six RGBA8 cube faces (clouds.ts bakeFaces).
 */
import { CUBE_SIZE } from './constants.js';
import { bakeFaces } from './clouds.js';
import type { VeilBakeReply, VeilBakeRequest } from './veilBake.worker.js';

/** Where the bake runs; tests replace makeWorker. */
export interface VeilBakeDeps {
  /** A started worker, or null when the page has none. */
  makeWorker(): Worker | null;
}

const defaultDeps: VeilBakeDeps = {
  makeWorker: () => (typeof Worker === 'undefined'
    ? null
    : new Worker(new URL('./veilBake.worker.ts', import.meta.url), { type: 'module', name: 'dw-veil-bake' })),
};

export function bakeVeilCube(size: number = CUBE_SIZE, deps: VeilBakeDeps = defaultDeps): Promise<Uint8Array[]> {
  let worker: Worker | null = null;
  try { worker = deps.makeWorker(); } catch { worker = null; }
  if (!worker) return Promise.resolve(bakeFaces(size));
  const w = worker;
  return new Promise<Uint8Array[]>((resolve) => {
    w.onmessage = (e: MessageEvent<VeilBakeReply>) => { w.terminate(); resolve(e.data.faces); };
    w.onerror = () => { w.terminate(); resolve(bakeFaces(size)); };
    const req: VeilBakeRequest = { size };
    w.postMessage(req);
  });
}
