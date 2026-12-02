/**
 * The Veil bake, page side: a worker when the page has one, the main thread otherwise (and when the worker errors
 * or answers without what was asked). bakeVeilCube resolves with the six RGBA8 cube faces (clouds.ts bakeFaces);
 * bakeVeil resolves with the faces and the star vertex data (stars.ts prepareStars over catalog.ts buildCatalog),
 * both made in the worker so the main thread pays neither.
 */
import { buildCatalog } from './catalog.js';
import { CUBE_SIZE } from './constants.js';
import { bakeFaces } from './clouds.js';
import { prepareStars, type VeilStars } from './stars.js';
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

function run(req: VeilBakeRequest, deps: VeilBakeDeps, local: () => VeilBakeReply): Promise<VeilBakeReply> {
  let worker: Worker | null = null;
  try { worker = deps.makeWorker(); } catch { worker = null; }
  if (!worker) return Promise.resolve(local());
  const w = worker;
  return new Promise<VeilBakeReply>((resolve) => {
    w.onmessage = (e: MessageEvent<VeilBakeReply>) => {
      w.terminate();
      resolve(req.stars && !e.data.stars ? local() : e.data);
    };
    w.onerror = () => { w.terminate(); resolve(local()); };
    w.postMessage(req);
  });
}

export function bakeVeilCube(size: number = CUBE_SIZE, deps: VeilBakeDeps = defaultDeps): Promise<Uint8Array[]> {
  return run({ size }, deps, () => ({ faces: bakeFaces(size) })).then((r) => r.faces);
}

/** The faces and the stars, from one worker (or the main thread when there is none). */
export function bakeVeil(size: number = CUBE_SIZE, deps: VeilBakeDeps = defaultDeps): Promise<{ faces: Uint8Array[]; stars: VeilStars }> {
  return run({ size, stars: true }, deps, () => ({ faces: bakeFaces(size), stars: prepareStars(buildCatalog()) }))
    .then((r) => ({ faces: r.faces, stars: r.stars! }));
}
