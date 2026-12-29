/**
 * The portal tunnel's worker (tunnelWorkerCore.ts holds the logic): an OffscreenCanvas with its own WebGL2 context, drawing from the worker's own animation
 * frames so the picture keeps moving while the page's thread is busy.
 */
import { createTunnelCore } from '@ac/acgl2/world/TunnelCore.js';
import { TunnelWorkerCore, type TunnelPageMessage, type TunnelWorkerMessage } from './tunnelWorkerCore.js';

const scope = self as unknown as {
  postMessage(message: TunnelWorkerMessage): void;
  onmessage: ((event: MessageEvent<TunnelPageMessage>) => void) | null;
  requestAnimationFrame?: (callback: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
};

const core = new TunnelWorkerCore({
  post: (message) => scope.postMessage(message),
  clock: { now: () => performance.now(), timeOrigin: performance.timeOrigin },
  frames: {
    // A worker without animation frames cannot draw at the display's pace: the throw is reported and the page keeps drawing.
    request: (callback) => {
      if (!scope.requestAnimationFrame) throw new Error('no requestAnimationFrame in a worker');
      return scope.requestAnimationFrame(callback);
    },
    cancel: (id) => scope.cancelAnimationFrame?.(id),
  },
  createCore: createTunnelCore,
});

scope.onmessage = (event) => core.handle(event.data);
